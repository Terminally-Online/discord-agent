import {
  joinVoiceChannel,
  entersState,
  EndBehaviorType,
  VoiceConnectionStatus,
  type VoiceConnection,
} from "@discordjs/voice";
import prism from "prism-media";
import type { Guild } from "discord.js";
import { audit } from "../audit.js";
import { transcribePcm, type SttConfig } from "./stt.js";

interface Line {
  speaker: string;
  ts: number;
  text: string;
}

// 48kHz * 2ch * 2 bytes; require at least this many seconds of audio to bother.
function minBytes(ms: number): number {
  return Math.floor((48000 * 2 * 2 * ms) / 1000);
}

// Whisper hallucinates these on silence/noise — drop them so empty audio doesn't
// produce phantom transcript lines.
const HALLUCINATIONS = new Set([
  "you", "thank you", "thanks", "thanks for watching", "thank you for watching",
  "thank you very much", "please subscribe", "bye", "goodbye", "okay", "ok",
  "oh", "mm", "mhm", "hmm", "uh", "um", "so", "yeah", "silence", "music",
]);

function isHallucination(text: string): boolean {
  const norm = text.toLowerCase().replace(/[.!?,…\s]+$/g, "").trim();
  if (!norm) return true;
  if (/^[\[(].*[\])]$/.test(norm)) return true;
  if (norm.length <= 2) return true;
  if (HALLUCINATIONS.has(norm)) return true;
  return false;
}

export class VoiceManager {
  private connection: VoiceConnection | null = null;
  private transcript: Line[] = [];
  private capturing = new Set<string>();
  private pending: Promise<void>[] = [];
  private names = new Map<string, string>();
  private speakerSet = new Set<string>();
  private lastSpeakersValue: string[] = [];
  private channelName = "";
  private voiceChannelIdValue = "";
  private originTextChannelIdValue = "";
  private silenceMsValue = 1200;
  private startedAt = 0;

  constructor(private readonly stt: SttConfig) {}

  isActive(): boolean {
    return this.connection !== null;
  }

  currentChannel(): string {
    return this.channelName;
  }

  voiceChannelId(): string {
    return this.voiceChannelIdValue;
  }

  originTextChannelId(): string {
    return this.originTextChannelIdValue;
  }

  lineCount(): number {
    return this.transcript.length;
  }

  lastSpeakers(): string[] {
    return this.lastSpeakersValue;
  }

  async join(
    guild: Guild,
    channelId: string,
    channelName: string,
    originTextChannelId: string,
    minUtteranceMs: number,
    silenceMs: number,
  ): Promise<void> {
    if (this.connection) this.leaveConnection();

    const members = await guild.members.fetch();
    this.names.clear();
    for (const m of members.values()) this.names.set(m.id, m.displayName);

    this.connection = joinVoiceChannel({
      channelId,
      guildId: guild.id,
      adapterCreator: guild.voiceAdapterCreator,
      selfDeaf: false,
      selfMute: true,
    });
    await entersState(this.connection, VoiceConnectionStatus.Ready, 20000);

    this.transcript = [];
    this.pending = [];
    this.speakerSet = new Set();
    this.channelName = channelName;
    this.voiceChannelIdValue = channelId;
    this.originTextChannelIdValue = originTextChannelId;
    this.silenceMsValue = silenceMs;
    this.startedAt = Date.now();

    const receiver = this.connection.receiver;
    receiver.speaking.on("start", (userId: string) => {
      this.capture(receiver, userId, minUtteranceMs, silenceMs);
    });
    audit("voice.join", "ok", { channel: channelName });
  }

  private capture(
    receiver: VoiceConnection["receiver"],
    userId: string,
    minUtteranceMs: number,
    silenceMs: number,
  ): void {
    if (this.capturing.has(userId)) return;
    this.capturing.add(userId);

    const opus = receiver.subscribe(userId, {
      end: { behavior: EndBehaviorType.AfterSilence, duration: silenceMs },
    });
    const decoder = new prism.opus.Decoder({ rate: 48000, channels: 2, frameSize: 960 });
    const chunks: Buffer[] = [];
    const pcm = opus.pipe(decoder);

    pcm.on("data", (d: Buffer) => chunks.push(d));
    pcm.on("error", () => {
      this.capturing.delete(userId);
    });
    pcm.on("end", () => {
      this.capturing.delete(userId);
      const buf = Buffer.concat(chunks);
      const who = this.names.get(userId) ?? `user-${userId}`;
      // Sampled loudness (cheap): every ~100th sample is plenty to tell
      // speech (hundreds–thousands) from silence (~0).
      let sum = 0;
      let n = 0;
      for (let i = 0; i + 1 < buf.length; i += 200) {
        sum += Math.abs(buf.readInt16LE(i));
        n++;
      }
      const loudness = n ? Math.round(sum / n) : 0;
      audit("voice.capture", "ok", {
        user: who,
        bytes: buf.length,
        ms: Math.round((buf.length / (48000 * 2 * 2)) * 1000),
        loudness,
      });
      if (buf.length < minBytes(minUtteranceMs)) return;

      // Track the transcription so leave()/auto-wrap can wait for it instead of
      // reading an empty transcript before whisper finishes.
      const work = (async () => {
        try {
          const text = await transcribePcm(buf, this.stt);
          const clean = text.trim();
          const kept = clean.length > 0 && !isHallucination(clean);
          audit("voice.transcribed", "ok", { user: who, text: clean.slice(0, 120), kept });
          if (kept) {
            this.transcript.push({ speaker: who, ts: Date.now(), text: clean });
            this.speakerSet.add(who);
          }
        } catch (err) {
          audit("voice.transcribe", "error", {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      })();
      this.pending.push(work);
      void work.finally(() => {
        const i = this.pending.indexOf(work);
        if (i >= 0) this.pending.splice(i, 1);
      });
    });
  }

  formatted(): string {
    if (this.transcript.length === 0) return "(nothing transcribed yet)";
    return this.transcript
      .map((l) => {
        const mins = Math.max(0, Math.round((l.ts - this.startedAt) / 60000));
        return `[+${mins}m] ${l.speaker}: ${l.text}`;
      })
      .join("\n");
  }

  private leaveConnection(): void {
    try {
      this.connection?.destroy();
    } catch {
      // already gone
    }
    this.connection = null;
    this.capturing.clear();
  }

  async leave(): Promise<string> {
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    // Let an utterance that ran right up to the leave hit its silence-end and
    // enqueue its transcription.
    await sleep(this.silenceMsValue + 1500);
    audit("voice.wrap_wait", "ok", { pending: this.pending.length });
    // Poll until every queued transcription has finished (or a generous cap).
    const deadline = Date.now() + 240000;
    while (this.pending.length > 0 && Date.now() < deadline) {
      await sleep(2000);
    }
    const out = this.formatted();
    this.lastSpeakersValue = [...this.speakerSet];
    this.leaveConnection();
    audit("voice.leave", "ok", { channel: this.channelName, lines: this.transcript.length });
    this.channelName = "";
    this.voiceChannelIdValue = "";
    this.originTextChannelIdValue = "";
    this.pending = [];
    return out;
  }
}
