import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { ChannelType, type Message, type TextChannel } from "discord.js";
import { getClient, getGuild, resolveChannel, asTextChannel } from "../discord.js";
import { loadConfig } from "../config.js";
import { listPeople, resolvePerson } from "../registry.js";
import { assertNoBlockedMentions } from "../guards.js";
import { audit } from "../audit.js";
import { recentTranscript } from "./context.js";
import type { PersonaStore } from "../persona.js";
import { formatVersion } from "../version.js";
import type { VoiceManager } from "./voice.js";

export interface ToolContext {
  channelId: string;
  channelName: string;
  triggerMessageId: string;
  speakerId: string;
}

interface MentionPlan {
  ids: string[];
  prefix: string;
  unresolved: string[];
}

function planMentions(queries: string[] | undefined): MentionPlan {
  const ids: string[] = [];
  const unresolved: string[] = [];
  for (const q of queries ?? []) {
    if (/^\d{17,20}$/.test(q)) {
      ids.push(q);
      continue;
    }
    const person = resolvePerson(q);
    if (person) ids.push(person.id);
    else unresolved.push(q);
  }
  return { ids, prefix: ids.map((id) => `<@${id}>`).join(" "), unresolved };
}

function ok(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

export function buildBibloServer(
  ctx: ToolContext,
  persona: PersonaStore,
  voice: VoiceManager,
) {
  const replyTool = tool(
    "reply",
    "Send a message into the channel you were triggered in. This is how you actually respond — plain text you write is never delivered.",
    {
      content: z.string().describe("Your message"),
      mentions: z
        .array(z.string())
        .optional()
        .describe("Names of people to @-mention (resolved from the registry)"),
    },
    async ({ content, mentions }) => {
      const config = loadConfig();
      assertNoBlockedMentions(config, content);
      const channel = asTextChannel(await resolveChannel(ctx.channelId));
      const plan = planMentions(mentions);
      const body = plan.prefix ? `${plan.prefix} ${content}` : content;
      const sent = await channel.send({
        content: body,
        allowedMentions: { users: plan.ids, parse: [] },
      });
      audit("daemon.reply", "ok", { channel: ctx.channelName, messageId: sent.id });
      return ok(`Sent (message ${sent.id}).`);
    },
  );

  const reactTool = tool(
    "react",
    "Add an emoji reaction to the message that triggered you.",
    { emoji: z.string().describe("A unicode emoji, e.g. 🔥") },
    async ({ emoji }) => {
      const channel = asTextChannel(await resolveChannel(ctx.channelId));
      const msg: Message = await channel.messages.fetch(ctx.triggerMessageId);
      await msg.react(emoji);
      audit("daemon.react", "ok", { channel: ctx.channelName, emoji });
      return ok("Reacted.");
    },
  );

  const readMoreTool = tool(
    "read_more",
    "Read further back in this channel's history for context. Each line is prefixed with the message ID, and your own messages are marked (you) — useful for finding messages to clean up.",
    { limit: z.number().int().min(1).max(80).describe("How many messages back") },
    async ({ limit }) => {
      const client = await getClient();
      const channel = asTextChannel(await resolveChannel(ctx.channelId));
      const before = ctx.triggerMessageId !== "0" ? ctx.triggerMessageId : undefined;
      const fetched = await channel.messages.fetch({ limit: Math.min(limit, 80), before });
      const lines = [...fetched.values()].reverse().map((m: Message) => {
        const who = m.member?.displayName ?? m.author.username;
        const mine = m.author.id === client.user?.id ? " (you)" : "";
        const attach = m.attachments.size ? ` [${m.attachments.size} img]` : "";
        return `[${m.id}] ${who}${mine}: ${m.content}${attach}`;
      });
      return ok(lines.join("\n") || "(no earlier messages)");
    },
  );

  const deleteOwnTool = tool(
    "delete_message",
    "Delete one of YOUR OWN messages by ID — e.g. to clean up a test post or a mistake. You can only delete messages you sent; use read_more to find the IDs.",
    {
      messageId: z.string(),
      channel: z.string().optional().describe("Channel name/ID; defaults to the current channel"),
    },
    async ({ messageId, channel }) => {
      const client = await getClient();
      const target = asTextChannel(await resolveChannel(channel ?? ctx.channelId));
      const msg = await target.messages.fetch(messageId);
      if (msg.author.id !== client.user?.id) {
        return ok("Refused — that message isn't mine. I only delete my own.");
      }
      await msg.delete();
      audit("daemon.delete", "ok", { channel: target.name, messageId });
      return ok(`Deleted my message ${messageId}.`);
    },
  );

  const sendElsewhereTool = tool(
    "send_to_channel",
    "Post a message in a different channel (by name or ID).",
    {
      channel: z.string(),
      content: z.string(),
      mentions: z.array(z.string()).optional(),
    },
    async ({ channel, content, mentions }) => {
      const config = loadConfig();
      assertNoBlockedMentions(config, content);
      const target = asTextChannel(await resolveChannel(channel));
      const plan = planMentions(mentions);
      const body = plan.prefix ? `${plan.prefix} ${content}` : content;
      const sent = await target.send({
        content: body,
        allowedMentions: { users: plan.ids, parse: [] },
      });
      audit("daemon.send_to_channel", "ok", { channel: target.name, messageId: sent.id });
      return ok(`Sent to #${target.name} (message ${sent.id}).`);
    },
  );

  const dmTool = tool(
    "dm",
    "Send a direct message to a person in the registry.",
    { person: z.string(), content: z.string() },
    async ({ person, content }) => {
      const match = /^\d{17,20}$/.test(person) ? null : resolvePerson(person);
      const userId = match?.id ?? person;
      const client = await getClient();
      const user = await client.users.fetch(userId);
      const dm = await user.createDM();
      const sent = await dm.send({ content, allowedMentions: { parse: [] } });
      audit("daemon.dm", "ok", { to: user.tag, messageId: sent.id });
      return ok(`DM sent to ${user.tag}.`);
    },
  );

  const peopleTool = tool(
    "list_people",
    "List the people in the registry (names, aliases, roles).",
    {},
    async () => ok(JSON.stringify(listPeople(), null, 2)),
  );

  const openThreadTool = tool(
    "open_thread",
    "Open a real Discord thread in the current channel — use this for tickets, focused topics, or anything that deserves its own space. Posts your opening message as the first entry.",
    {
      name: z.string().describe("Short thread title, e.g. 'BUG-001: random logouts'"),
      opening: z.string().describe("The first message in the thread (the ticket body / kickoff)"),
      mentions: z.array(z.string()).optional().describe("People to @-mention in the opener"),
    },
    async ({ name, opening, mentions }) => {
      const config = loadConfig();
      assertNoBlockedMentions(config, opening);
      const channel = asTextChannel(await resolveChannel(ctx.channelId));
      const thread = await channel.threads.create({
        name: name.slice(0, 100),
        type: ChannelType.PublicThread,
      });
      const plan = planMentions(mentions);
      const body = plan.prefix ? `${plan.prefix} ${opening}` : opening;
      await thread.send({ content: body, allowedMentions: { users: plan.ids, parse: [] } });
      audit("daemon.open_thread", "ok", { channel: ctx.channelName, thread: thread.id, name });
      return ok(`Opened thread "${name}" (${thread.id}).`);
    },
  );

  const updatePersonaTool = tool(
    "update_persona",
    "Update your profile of an INDIVIDUAL teammate — who they are, not what happened. Use this when you learn something durable about a person: their role/disposition, how they communicate, what they work on. Only include the fields you're updating; blanks are ignored, so you never wipe what you already knew.",
    {
      person: z.string().describe("The person's name, alias, or Discord user ID"),
      label: z
        .string()
        .optional()
        .describe("A concise classification of their role/disposition, e.g. 'founder', 'deep-builder', 'lurker'"),
      commStyle: z
        .string()
        .optional()
        .describe("How they communicate and how best to engage them"),
      expertise: z
        .string()
        .optional()
        .describe("What they work on, are good at, or are focused on"),
      notes: z.string().optional().describe("Anything else durable and useful about them"),
    },
    async ({ person, label, commStyle, expertise, notes }) => {
      const match = /^\d{17,20}$/.test(person) ? null : resolvePerson(person);
      const id = match?.id ?? person;
      const updated = persona.merge(id, { label, commStyle, expertise, notes });
      return ok(`Updated persona for ${match?.name ?? id}: ${updated.label || "(no label)"}.`);
    },
  );

  const getPersonaTool = tool(
    "get_persona",
    "Look up your profile of a specific person — what you know about who they are.",
    { person: z.string().describe("The person's name, alias, or Discord user ID") },
    async ({ person }) => {
      const match = /^\d{17,20}$/.test(person) ? null : resolvePerson(person);
      const id = match?.id ?? person;
      const line = persona.format(id, match?.name);
      return ok(line ?? "(no persona for that person yet)");
    },
  );

  const joinVoiceTool = tool(
    "join_voice",
    "Join a voice channel and start listening + transcribing the meeting. With no channel, joins the voice channel the person talking to you is currently in.",
    { channel: z.string().optional().describe("Voice channel name or ID; omit to join the caller's current call") },
    async ({ channel }) => {
      const guild = await getGuild();
      const cfg = loadConfig().daemon.voice;
      let vcId: string;
      let vcName: string;
      if (channel) {
        const resolved = await resolveChannel(channel);
        if (
          resolved.type !== ChannelType.GuildVoice &&
          resolved.type !== ChannelType.GuildStageVoice
        ) {
          return ok(`#${resolved.name} isn't a voice channel.`);
        }
        vcId = resolved.id;
        vcName = resolved.name;
      } else {
        const member = await guild.members.fetch(ctx.speakerId);
        const vc = member.voice.channel;
        if (!vc) {
          return ok("You're not in a voice channel — hop in one and ask again, or name a channel.");
        }
        vcId = vc.id;
        vcName = vc.name;
      }
      const allowed = cfg.allowedChannels.map((s) => s.toLowerCase());
      if (!allowed.includes(vcName.toLowerCase()) && !allowed.includes(vcId)) {
        return ok(
          `I'm not allowed in ${vcName} — I can only hop into: ${cfg.allowedChannels.join(", ")}.`,
        );
      }
      await voice.join(guild, vcId, vcName, ctx.channelId, cfg.minUtteranceMs, cfg.silenceMs);
      return ok(`Joined ${vcName} — listening and transcribing. I'll wrap up and post notes when everyone leaves, or whenever you tell me to.`);
    },
  );

  const voiceStatusTool = tool(
    "voice_status",
    "Check whether you're currently in a voice call and how much has been transcribed.",
    {},
    async () =>
      ok(
        voice.isActive()
          ? `In ${voice.currentChannel()} — ${voice.lineCount()} utterances transcribed so far.`
          : "Not in a call right now.",
      ),
  );

  const meetingTranscriptTool = tool(
    "meeting_transcript",
    "Get the current meeting transcript so far WITHOUT leaving the call (for a mid-meeting summary).",
    {},
    async () => ok(voice.isActive() ? voice.formatted() : "Not in a call right now."),
  );

  const leaveVoiceTool = tool(
    "leave_voice",
    "Leave the voice call and get the full transcript back. After calling this, write up the takeaways (summary, decisions, action items) and post them with reply or open_thread.",
    {},
    async () => {
      if (!voice.isActive()) return ok("I'm not in a call.");
      const transcript = await voice.leave();
      return ok(`Left the call. Full transcript:\n\n${transcript}`);
    },
  );

  const versionTool = tool(
    "version",
    "Get your own version info — the version number, the date you were last updated, and what changed in your most recent update. Call this when someone asks what version you're on, when you were last updated, or what's new.",
    {},
    async () => ok(formatVersion()),
  );

  const skipTool = tool(
    "skip",
    "Decide not to respond. Call this when you genuinely have nothing worth adding.",
    { reason: z.string().optional() },
    async ({ reason }) => {
      audit("daemon.skip", "ok", { channel: ctx.channelName, reason: reason ?? "" });
      return ok("Skipped.");
    },
  );

  const server = createSdkMcpServer({
    name: "biblo",
    version: "1.0.0",
    tools: [
      replyTool,
      reactTool,
      readMoreTool,
      sendElsewhereTool,
      dmTool,
      peopleTool,
      openThreadTool,
      deleteOwnTool,
      joinVoiceTool,
      voiceStatusTool,
      meetingTranscriptTool,
      leaveVoiceTool,
      updatePersonaTool,
      getPersonaTool,
      versionTool,
      skipTool,
    ],
  });

  const allowedTools = [
    "reply",
    "react",
    "read_more",
    "send_to_channel",
    "dm",
    "list_people",
    "open_thread",
    "delete_message",
    "join_voice",
    "voice_status",
    "meeting_transcript",
    "leave_voice",
    "update_persona",
    "get_persona",
    "version",
    "skip",
  ].map((n) => `mcp__biblo__${n}`);

  return { server, allowedTools };
}
