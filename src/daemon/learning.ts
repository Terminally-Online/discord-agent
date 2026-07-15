import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "../paths.js";
import type { AppConfig } from "../config.js";
import { audit } from "../audit.js";
import { cosine, embed } from "./embed.js";

const STORE_PATH = join(ROOT, "learning.jsonl");

interface Example {
  vec: number[];
  label: number;
  text: string;
  ts: string;
}

type LearningConfig = AppConfig["daemon"]["learning"];

export class LearningStore {
  private examples: Example[] = [];

  constructor(
    private readonly endpoint: string,
    private readonly cfg: LearningConfig,
  ) {
    this.load();
  }

  private load(): void {
    let raw: string;
    try {
      raw = readFileSync(STORE_PATH, "utf8");
    } catch {
      return;
    }
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        this.examples.push(JSON.parse(trimmed) as Example);
      } catch {
        // skip corrupt line
      }
    }
  }

  size(): number {
    return this.examples.length;
  }

  async embed(text: string): Promise<number[]> {
    return embed(this.endpoint, this.cfg.embedModel, text);
  }

  async addExample(text: string, label: number): Promise<void> {
    const vec = await this.embed(text);
    const example: Example = {
      vec,
      label,
      text: text.slice(0, 500),
      ts: new Date().toISOString(),
    };
    this.examples.push(example);
    try {
      appendFileSync(STORE_PATH, JSON.stringify(example) + "\n", "utf8");
    } catch {
      // persistence failure must not crash the daemon
    }
    audit("learning.example", "ok", { label, count: this.examples.length });
  }

  rewriteFile(): void {
    try {
      const body = this.examples.map((e) => JSON.stringify(e)).join("\n");
      writeFileSync(STORE_PATH, body + (body ? "\n" : ""), "utf8");
    } catch {
      // best effort
    }
  }

  async adjustmentFor(vec: number[]): Promise<{ adjustment: number; neighbors: number }> {
    if (this.examples.length === 0) return { adjustment: 0, neighbors: 0 };
    const scored = this.examples
      .map((e) => ({ sim: cosine(vec, e.vec), label: e.label }))
      .filter((s) => s.sim > 0.5)
      .sort((a, b) => b.sim - a.sim)
      .slice(0, this.cfg.k);
    if (scored.length === 0) return { adjustment: 0, neighbors: 0 };
    let weighted = 0;
    let weight = 0;
    for (const s of scored) {
      weighted += s.sim * s.label;
      weight += s.sim;
    }
    const raw = weight === 0 ? 0 : weighted / weight;
    return { adjustment: this.cfg.alpha * raw, neighbors: scored.length };
  }
}

interface Pending {
  text: string;
  ts: number;
}

// Ceiling on tracked deletable messages, independent of the time window, so a
// misconfigured window or a very chatty deployment can't grow the map forever.
const MAX_DELETABLE = 1000;

export class FeedbackTracker {
  private readonly awaiting = new Map<string, Pending>();
  private readonly pending = new Map<string, Pending>();
  // Kept separate from `pending`: deletions arrive on cleanup passes hours
  // later, long after the reaction window closed, and must still count even if
  // a reaction or reply already resolved the message.
  private readonly deletable = new Map<string, Pending>();

  constructor(
    private readonly store: LearningStore,
    private readonly cfg: LearningConfig,
  ) {}

  noteDecisionToRespond(channelId: string, text: string, now: number): void {
    this.awaiting.set(channelId, { text, ts: now });
  }

  bindBibloMessage(channelId: string, messageId: string, now: number): void {
    const a = this.awaiting.get(channelId);
    if (!a) return;
    if (now - a.ts > 30_000) {
      this.awaiting.delete(channelId);
      return;
    }
    this.pending.set(messageId, { text: a.text, ts: now });
    this.deletable.set(messageId, { text: a.text, ts: now });
    if (this.deletable.size > MAX_DELETABLE) {
      const oldest = this.deletable.keys().next().value;
      if (oldest !== undefined) this.deletable.delete(oldest);
    }
    this.awaiting.delete(channelId);
  }

  hasPending(messageId: string): boolean {
    return this.pending.has(messageId);
  }

  async resolveByReaction(messageId: string, emoji: string): Promise<void> {
    const p = this.pending.get(messageId);
    if (!p) return;
    let label = 0;
    if (this.cfg.positiveEmojis.includes(emoji)) label = 1;
    else if (this.cfg.negativeEmojis.includes(emoji)) label = -1;
    if (label === 0) return;
    this.pending.delete(messageId);
    await this.store.addExample(p.text, label);
  }

  async resolveByReply(messageId: string): Promise<void> {
    const p = this.pending.get(messageId);
    if (!p) return;
    this.pending.delete(messageId);
    await this.store.addExample(p.text, 0.6);
  }

  // Someone deleting one of Biblo's ambient messages is the strongest
  // disapproval signal there is, stronger than any emoji.
  async resolveByDelete(messageId: string): Promise<void> {
    const p = this.deletable.get(messageId);
    if (!p) return;
    this.deletable.delete(messageId);
    this.pending.delete(messageId);
    await this.store.addExample(p.text, -1);
    audit("learning.delete", "ok", { messageId });
  }

  sweep(now: number): void {
    for (const [id, p] of this.pending) {
      if (now - p.ts > this.cfg.outcomeWindowMs) this.pending.delete(id);
    }
    for (const [id, p] of this.deletable) {
      if (now - p.ts > this.cfg.deleteWindowMs) this.deletable.delete(id);
    }
    for (const [ch, a] of this.awaiting) {
      if (now - a.ts > 30_000) this.awaiting.delete(ch);
    }
  }
}
