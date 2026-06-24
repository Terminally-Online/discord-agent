import { ChannelType, type Client, type Message, type TextChannel } from "discord.js";
import { loadConfig } from "../config.js";
import { getGuild } from "../discord.js";
import { audit } from "../audit.js";
import { Watermarks } from "./watermarks.js";
import { recentTranscript } from "./context.js";
import { ambientConfidence } from "./classifier.js";
import { respondAsBiblo } from "./brain.js";
import type { ToolContext } from "./tools.js";
import { FeedbackTracker, LearningStore } from "./learning.js";
import { PersonaStore, classifyPerson } from "../persona.js";
import { resolvePerson } from "../registry.js";
import type { VoiceManager } from "./voice.js";
import { collectImageFiles } from "./images.js";

interface ChannelRate {
  lastResponseAt: number;
  windowStart: number;
  countInWindow: number;
}

const HOUR_MS = 3_600_000;
const EMPTY_CONFIRM_MS = 5_000;

function clamp01(n: number): number {
  return Math.max(0, Math.min(1, n));
}

function nameRegex(name: string): RegExp {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`\\b${escaped}\\b`, "i");
}

export class Router {
  private readonly rates = new Map<string, ChannelRate>();
  private readonly conversations = new Map<string, { userId: string; at: number }>();
  private readonly watermarks = new Watermarks();
  private wrapping = false;
  private joining = false;
  private chiming = false;
  private profiling = false;
  private lastMeetingLineCount = 0;
  private lastChimeAt = 0;

  // Rolling buffer of each person's recent messages, fed to the periodic
  // profiling pass. Keyed by user ID; trimmed to the last N lines per person.
  private readonly recentByUser = new Map<
    string,
    { name: string; lines: string[]; lastProfiledCount: number; total: number }
  >();
  private static readonly USER_BUFFER = 40;

  constructor(
    private readonly client: Client,
    private readonly guildName: string,
    private readonly store: LearningStore,
    private readonly feedback: FeedbackTracker,
    private readonly persona: PersonaStore,
    private readonly voice: VoiceManager,
  ) {}

  async handle(message: Message): Promise<void> {
    const now = Date.now();

    // Track the latest message seen per channel so the initiative sweep knows
    // where it left off and won't reprocess anything handled live.
    if (message.channel.type !== ChannelType.DM) {
      this.watermarks.bump(message.channelId, message.id);
    }

    if (message.author.id === this.client.user?.id) {
      this.feedback.bindBibloMessage(message.channelId, message.id, now);
      return;
    }
    if (message.author.bot) return;
    if (!message.content && message.attachments.size === 0) return;

    this.observe(message);

    const refId = message.reference?.messageId;
    if (refId && this.feedback.hasPending(refId)) {
      this.feedback.resolveByReply(refId).catch(() => {});
    }

    // If someone OTHER than the person we were in a 1:1 with speaks, the thread
    // is no longer a back-and-forth with us — drop the continuity boost so we
    // don't keep butting into their conversation.
    const convo = this.conversations.get(message.channelId);
    if (convo && convo.userId !== message.author.id) {
      this.conversations.delete(message.channelId);
    }

    const config = loadConfig();
    const isDM = message.channel.type === ChannelType.DM;
    const mentioned = this.client.user
      ? message.mentions.has(this.client.user.id)
      : false;
    const repliedToBiblo =
      message.mentions.repliedUser?.id === this.client.user?.id;

    const channelName = isDM
      ? "dm"
      : (message.channel as TextChannel).name ?? message.channelId;

    const namedInText =
      !isDM && nameRegex(config.daemon.agentName).test(message.content);

    let trigger: string | null = null;
    if (isDM) trigger = "a direct message to you";
    else if (mentioned) trigger = "you were @-mentioned";
    else if (repliedToBiblo) trigger = "someone replied to a message you sent";
    else if (namedInText)
      trigger =
        "someone addressed you by name (not a formal @ping). Acknowledge it — a brief reply or a reaction is plenty, or skip only if it's clearly not directed at you";

    if (trigger) {
      await this.dispatch(message, channelName, isDM, trigger);
      return;
    }

    if (this.isAmbientChannel(config.daemon.ambientChannels, message)) {
      await this.maybeAmbient(message, channelName, config);
    }
  }

  private isAmbientChannel(allow: string[], message: Message): boolean {
    if (message.channel.type === ChannelType.DM) return false;
    if (allow.includes("*")) return true;
    const name = (message.channel as TextChannel).name?.toLowerCase();
    return allow.some(
      (a) => a === message.channelId || a.replace(/^#/, "").toLowerCase() === name,
    );
  }

  private async maybeAmbient(
    message: Message,
    channelName: string,
    config: ReturnType<typeof loadConfig>,
  ): Promise<void> {
    const now = Date.now();
    const rate = this.rates.get(message.channelId) ?? {
      lastResponseAt: 0,
      windowStart: now,
      countInWindow: 0,
    };
    const { perChannelCooldownMs, maxResponsesPerChannelPerHour, minConfidence } =
      config.daemon.ambient;

    // Continuity: if we're in an active 1:1 with this person, we boost the gate
    // (so genuine follow-ups land) and waive the cooldown for a snappy reply —
    // but the gate still runs, so banter and cross-talk stay filtered.
    const convo = this.conversations.get(message.channelId);
    const inThread =
      !!convo &&
      convo.userId === message.author.id &&
      now - convo.at < config.daemon.conversationWindowMs;

    if (!inThread && now - rate.lastResponseAt < perChannelCooldownMs) return;
    if (now - rate.windowStart > HOUR_MS) {
      rate.windowStart = now;
      rate.countInWindow = 0;
    }
    if (rate.countInWindow >= maxResponsesPerChannelPerHour) return;

    const transcript = await recentTranscript(
      message.channel,
      config.daemon.contextMessages,
    );
    const speaker = message.member?.displayName ?? message.author.username;
    const latest = `${speaker}: ${message.content}`;
    const situation = `${transcript}\n${latest}`;

    let confidence = 0;
    let fired: string[] = [];
    try {
      const result = await ambientConfidence({
        classifier: config.daemon.classifier,
        agentName: config.daemon.agentName,
        channelName,
        transcript,
        latest,
      });
      confidence = result.score;
      fired = result.fired;
    } catch (err) {
      audit("daemon.ambient_gate", "error", {
        channel: channelName,
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    let adjustment = 0;
    let neighbors = 0;
    if (config.daemon.learning.enabled) {
      try {
        const vec = await this.store.embed(situation);
        const adj = await this.store.adjustmentFor(vec);
        adjustment = adj.adjustment;
        neighbors = adj.neighbors;
      } catch (err) {
        audit("daemon.learning", "error", {
          channel: channelName,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const boost = inThread ? config.daemon.ambient.continuityBoost : 0;
    const finalScore = clamp01(confidence + adjustment + boost);
    audit("daemon.ambient_gate", "ok", {
      channel: channelName,
      base: Number(confidence.toFixed(2)),
      fired,
      adjustment: Number(adjustment.toFixed(2)),
      boost,
      neighbors,
      final: Number(finalScore.toFixed(2)),
      threshold: minConfidence,
    });

    if (finalScore < minConfidence) return;

    rate.lastResponseAt = now;
    rate.countInWindow += 1;
    this.rates.set(message.channelId, rate);

    this.feedback.noteDecisionToRespond(message.channelId, situation, now);

    await this.dispatch(
      message,
      channelName,
      false,
      `you judged this a worth-chiming-in moment in an ongoing conversation`,
    );
  }

  // Fired on every voice-state change and on a periodic heartbeat.
  async onVoiceState(): Promise<void> {
    if (this.voice.isActive()) await this.checkEmptyAndWrap();
    else await this.maybeAutoJoin();
  }

  async voiceHeartbeat(): Promise<void> {
    if (this.voice.isActive()) {
      await this.checkEmptyAndWrap();
      if (this.voice.isActive()) await this.meetingTick();
    } else {
      await this.maybeAutoJoin();
    }
  }

  private async maybeAutoJoin(): Promise<void> {
    const config = loadConfig();
    if (!config.daemon.voice.autoJoin || this.joining || this.voice.isActive()) return;
    const allowed = config.daemon.voice.allowedChannels.map((s) => s.toLowerCase());
    try {
      const guild = await getGuild();
      // Source of truth is the voice-state cache (populated via GuildVoiceStates),
      // not channel.members (which also needs the member cache warmed).
      for (const state of guild.voiceStates.cache.values()) {
        if (!state.channelId) continue;
        const ch =
          guild.channels.cache.get(state.channelId) ??
          (await guild.channels.fetch(state.channelId).catch(() => null));
        if (!ch || !ch.isVoiceBased()) continue;
        if (!allowed.includes(ch.name.toLowerCase()) && !allowed.includes(ch.id)) continue;
        const member =
          state.member ?? (await guild.members.fetch(state.id).catch(() => null));
        if (!member || member.user.bot) continue;

        this.joining = true;
        try {
          const cfg = config.daemon.voice;
          await this.voice.join(guild, ch.id, ch.name, ch.id, cfg.minUtteranceMs, cfg.silenceMs);
          this.lastMeetingLineCount = 0;
          this.lastChimeAt = 0;
          audit("voice.autojoin", "ok", { channel: ch.name });
        } finally {
          this.joining = false;
        }
        return;
      }
    } catch (err) {
      audit("voice.autojoin", "error", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async humanCountInVoice(vcId: string): Promise<number> {
    const guild = await getGuild();
    let count = 0;
    for (const state of guild.voiceStates.cache.values()) {
      if (state.channelId !== vcId) continue;
      const isBot = state.member?.user.bot ?? state.id === this.client.user?.id;
      if (!isBot) count++;
    }
    return count;
  }

  private async checkEmptyAndWrap(): Promise<void> {
    if (!this.voice.isActive() || this.wrapping) return;
    const vcId = this.voice.voiceChannelId();
    if (!vcId) return;
    try {
      const guild = await getGuild();
      const ch =
        guild.channels.cache.get(vcId) ??
        (await guild.channels.fetch(vcId).catch(() => null));
      if (!ch || !ch.isVoiceBased()) return;
      if ((await this.humanCountInVoice(vcId)) > 0) return;

      this.wrapping = true;
      await new Promise((r) => setTimeout(r, EMPTY_CONFIRM_MS));
      if (!this.voice.isActive() || this.voice.voiceChannelId() !== vcId) return;
      if ((await this.humanCountInVoice(vcId)) > 0) {
        audit("voice.autowrap", "ok", { skipped: "transient_empty" });
        return;
      }

      const origin = this.voice.originTextChannelId();
      const vcName = ch.name;
      const transcript = await this.voice.leave();
      await this.autoWrap(origin, vcName, transcript);
    } catch (err) {
      audit("voice.autowrap", "error", {
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.wrapping = false;
    }
  }

  private async meetingTick(): Promise<void> {
    if (this.chiming) return;
    const config = loadConfig();
    const lines = this.voice.lineCount();
    if (lines === 0 || lines === this.lastMeetingLineCount) return;
    this.lastMeetingLineCount = lines;
    if (Date.now() - this.lastChimeAt < config.daemon.voice.chimeCooldownMs) return;

    const transcript = this.voice.formatted();
    let conf = 0;
    try {
      // The gate now extracts predicates about the conversation between the
      // parties. For a live meeting we want it to judge the transcript itself —
      // passing a synthetic "should Biblo speak?" line as the latest message
      // would read as a question directed at Biblo and trip the
      // questionDirectedAtSpecificPerson suppressor, silencing real chimes.
      const lastLine = transcript.split("\n").filter(Boolean).pop() ?? "";
      const result = await ambientConfidence({
        classifier: config.daemon.classifier,
        agentName: config.daemon.agentName,
        channelName: "live meeting",
        transcript,
        latest: lastLine,
      });
      conf = result.score;
    } catch {
      return;
    }
    if (conf < config.daemon.voice.chimeMinConfidence) return;

    this.chiming = true;
    this.lastChimeAt = Date.now();
    try {
      const vcId = this.voice.voiceChannelId();
      await respondAsBiblo({
        model: config.daemon.respondModel,
        agentName: config.daemon.agentName,
        context: config.daemon.context,
        ctx: {
          channelId: vcId,
          channelName: this.voice.currentChannel(),
          triggerMessageId: "0",
          speakerId: "",
        },
        guildName: this.guildName,
        isDM: false,
        speaker: "the meeting",
        trigger:
          "you are silently listening to a LIVE voice meeting and may have something worth adding right now. You CANNOT speak with voice — only text. Post ONE short message into the call's text chat with the reply tool: answer a question that's hanging, correct a clear factual error, surface info they're missing, or ask a brief clarifying question if you've lost the thread. If there's nothing genuinely useful to add, skip — do not chime in just to be present.",
        transcript: "",
        latest: `Live meeting transcript so far:\n\n${transcript}`,
        persona: this.persona,
        personas: [],
        extraTools: config.daemon.brainTools,
        inherit: config.daemon.inherit,
        imagePaths: [],
        voice: this.voice,
      });
    } catch (err) {
      audit("voice.chime", "error", {
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.chiming = false;
    }
  }

  private async autoWrap(
    originChannelId: string,
    vcName: string,
    transcript: string,
  ): Promise<void> {
    if (!transcript || transcript.startsWith("(nothing")) {
      audit("voice.autowrap", "ok", { channel: vcName, posted: false });
      return;
    }
    const config = loadConfig();
    const notesChannel = config.daemon.voice.notesChannel;
    const speakers = this.voice.lastSpeakers();
    const who = speakers.length ? speakers.join(", ") : "the participants";
    await respondAsBiblo({
      model: config.daemon.respondModel,
      agentName: config.daemon.agentName,
      context: config.daemon.context,
      ctx: {
        channelId: notesChannel,
        channelName: notesChannel,
        triggerMessageId: "0",
        speakerId: "",
      },
      guildName: this.guildName,
      isDM: false,
      speaker: "system",
      trigger: `the voice call in "${vcName}" just ended. Participants: ${who}. Write tight meeting notes from the transcript below and post them with the reply tool in #${notesChannel}, @-mentioning the participants (${who}) via the mentions argument so they see it.

Categorize carefully — this is where it's easy to get wrong:
- Summary: what was discussed AND anything already done. Past-tense / completed work ("already reached out to X", "finished Y", "shipped Z") goes HERE.
- Decisions: choices the group actually made.
- Action items: ONLY open tasks still to be done, each with an owner. Do NOT turn completed work into an action item. If something was already done, it is not an action item. If there are no real open tasks, write "none".

The transcript is auto-generated and may garble names, company names, or jargon — don't overstate confidence on mangled proper nouns, and don't invent detail that isn't there. Clean and tight, no filler.`,
      transcript: "",
      latest: `[voice call ended] Full meeting transcript:\n\n${transcript}`,
      persona: this.persona,
      personas: [],
      extraTools: config.daemon.brainTools,
      inherit: config.daemon.inherit,
      imagePaths: [],
      voice: this.voice,
    });
    audit("voice.autowrap", "ok", { channel: vcName, posted: true });
  }

  async runSweep(): Promise<void> {
    const config = loadConfig();
    if (!config.daemon.initiative.enabled) return;
    const botId = this.client.user?.id;
    if (!botId) return;

    const guild = await getGuild();
    const channels = await guild.channels.fetch();
    let acted = 0;

    for (const ch of channels.values()) {
      if (acted >= config.daemon.initiative.maxPerSweep) break;
      if (!ch || !ch.isTextBased()) continue;
      const text = ch as TextChannel;
      try {
        const wm = this.watermarks.get(text.id);
        if (!wm) {
          const latest = await text.messages.fetch({ limit: 1 });
          const last = latest.first();
          if (last) this.watermarks.set(text.id, last.id);
          continue;
        }

        const since = await text.messages.fetch({ after: wm, limit: 30 });
        if (since.size === 0) continue;

        const ordered = [...since.values()].sort((a, b) =>
          BigInt(a.id) > BigInt(b.id) ? 1 : -1,
        );
        this.watermarks.set(text.id, ordered[ordered.length - 1].id);

        const humans = ordered.filter((m) => !m.author.bot);
        if (humans.length === 0) continue;

        const channelName = text.name ?? text.id;

        // Catch-up: was Biblo addressed (mentioned / replied-to) while away?
        const addressed = [...humans]
          .reverse()
          .find(
            (m) =>
              m.mentions.has(botId) ||
              m.mentions.repliedUser?.id === botId ||
              nameRegex(config.daemon.agentName).test(m.content),
          );
        if (addressed) {
          acted++;
          await this.dispatch(
            addressed,
            channelName,
            false,
            "you were addressed while you were away — catch up on what was said and respond",
          );
          continue;
        }

        // Proactive: consider chiming into the latest fresh message.
        const latestHuman = humans[humans.length - 1];
        const age = Date.now() - latestHuman.createdTimestamp;
        if (age > config.daemon.initiative.freshnessWindowMs) continue;
        const before = this.rates.get(text.id)?.lastResponseAt ?? 0;
        await this.maybeAmbient(latestHuman, channelName, config);
        if ((this.rates.get(text.id)?.lastResponseAt ?? 0) > before) acted++;
      } catch (err) {
        audit("daemon.sweep", "error", {
          channel: text.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (acted > 0) audit("daemon.sweep", "ok", { acted });
  }

  // Append a human message to the speaker's rolling buffer for the profiling
  // pass. Cheap and bounded — we never refetch history.
  private observe(message: Message): void {
    const content = message.content?.trim();
    if (!content) return;
    const id = message.author.id;
    const name = message.member?.displayName ?? message.author.username;
    const entry =
      this.recentByUser.get(id) ?? { name, lines: [], lastProfiledCount: 0, total: 0 };
    entry.name = name;
    entry.lines.push(content);
    entry.total += 1;
    if (entry.lines.length > Router.USER_BUFFER) {
      entry.lines.splice(0, entry.lines.length - Router.USER_BUFFER);
    }
    this.recentByUser.set(id, entry);
  }

  // Periodic profiling pass: (re)classify individuals who have said enough new
  // things since we last looked. Runs on the local model, merges into the
  // persona store. Skips people not in the curated registry so we only profile
  // known teammates.
  async runProfiling(): Promise<void> {
    const config = loadConfig();
    const cfg = config.daemon.persona;
    if (!cfg.enabled || this.profiling) return;
    this.profiling = true;
    let profiled = 0;
    try {
      for (const [id, entry] of this.recentByUser) {
        if (profiled >= cfg.maxPerRun) break;
        if (entry.total - entry.lastProfiledCount < cfg.minNewMessages) continue;
        if (!resolvePerson(id)) continue;
        try {
          const patch = await classifyPerson({
            endpoint: config.daemon.classifier.endpoint,
            model: config.daemon.classifier.model,
            agentName: config.daemon.agentName,
            personName: entry.name,
            existing: this.persona.get(id),
            messages: entry.lines.join("\n"),
          });
          if (patch) {
            this.persona.merge(id, patch);
            profiled++;
          }
          entry.lastProfiledCount = entry.total;
        } catch (err) {
          audit("persona.profile", "error", {
            person: entry.name,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    } finally {
      this.profiling = false;
    }
    if (profiled > 0) audit("persona.profile", "ok", { profiled });
  }

  // Personas to inject for a response: the speaker plus anyone they @-mentioned
  // (resolvable to a known person).
  private personasFor(message: Message, speaker: string): string[] {
    const targets: Array<{ id: string; name?: string }> = [
      { id: message.author.id, name: speaker },
    ];
    for (const user of message.mentions.users.values()) {
      if (user.id === this.client.user?.id) continue;
      targets.push({ id: user.id, name: user.username });
    }
    return this.persona.formatMany(targets);
  }

  private async dispatch(
    message: Message,
    channelName: string,
    isDM: boolean,
    trigger: string,
  ): Promise<void> {
    const config = loadConfig();
    const speaker = message.member?.displayName ?? message.author.username;
    if (!isDM) {
      this.conversations.set(message.channelId, {
        userId: message.author.id,
        at: Date.now(),
      });
    }
    // Keep the typing indicator alive for the whole time he's working (Discord's
    // indicator only lasts ~10s, so refresh it) — so a slow research task doesn't
    // look like dead air.
    const channel = message.channel;
    const keepTyping =
      "sendTyping" in channel
        ? setInterval(() => void (channel as TextChannel).sendTyping().catch(() => {}), 7000)
        : null;
    if ("sendTyping" in channel) (channel as TextChannel).sendTyping().catch(() => {});
    const transcript = await recentTranscript(
      message.channel,
      config.daemon.contextMessages,
    );
    const latest = `${speaker}: ${message.content}`;
    const personas = config.daemon.persona.enabled
      ? this.personasFor(message, speaker)
      : [];
    const imagePaths = await collectImageFiles(message).catch(() => []);
    const ctx: ToolContext = {
      channelId: message.channelId,
      channelName,
      triggerMessageId: message.id,
      speakerId: message.author.id,
    };
    try {
      await respondAsBiblo({
        model: config.daemon.respondModel,
        agentName: config.daemon.agentName,
        context: config.daemon.context,
        ctx,
        guildName: this.guildName,
        isDM,
        speaker,
        trigger,
        transcript,
        latest,
        persona: this.persona,
        personas,
        extraTools: config.daemon.brainTools,
        inherit: config.daemon.inherit,
        imagePaths,
        voice: this.voice,
      });
    } finally {
      if (keepTyping) clearInterval(keepTyping);
      if (!isDM) {
        this.conversations.set(message.channelId, {
          userId: message.author.id,
          at: Date.now(),
        });
      }
    }
  }
}
