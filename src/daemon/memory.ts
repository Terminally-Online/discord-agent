import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "../paths.js";
import { audit } from "../audit.js";
import { cosine, embed } from "./embed.js";

const MEMORY_PATH = join(ROOT, "memory.jsonl");

interface Memory {
  text: string;
  subject: string;
  source: string;
  vec: number[];
  ts: string;
}

export class MemoryStore {
  private memories: Memory[] = [];

  constructor(
    private readonly endpoint: string,
    private readonly embedModel: string,
  ) {
    this.load();
  }

  private load(): void {
    let raw: string;
    try {
      raw = readFileSync(MEMORY_PATH, "utf8");
    } catch {
      return;
    }
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        this.memories.push(JSON.parse(trimmed) as Memory);
      } catch {
        // skip corrupt line
      }
    }
  }

  size(): number {
    return this.memories.length;
  }

  async remember(text: string, subject: string, source: string): Promise<void> {
    const clean = text.trim();
    if (!clean) return;
    const norm = clean.toLowerCase();
    if (this.memories.some((m) => m.text.toLowerCase() === norm)) return;
    const vec = await embed(this.endpoint, this.embedModel, clean);
    const memory: Memory = {
      text: clean,
      subject: subject.trim() || "general",
      source,
      vec,
      ts: new Date().toISOString(),
    };
    this.memories.push(memory);
    try {
      appendFileSync(MEMORY_PATH, JSON.stringify(memory) + "\n", "utf8");
    } catch {
      // persistence failure must not crash the daemon
    }
    audit("memory.remember", "ok", { subject: memory.subject, count: this.memories.length });
  }

  async recall(query: string, k: number): Promise<string[]> {
    if (this.memories.length === 0) return [];
    const vec = await embed(this.endpoint, this.embedModel, query);
    return this.memories
      .map((m) => ({ sim: cosine(vec, m.vec), m }))
      .filter((s) => s.sim > 0.45)
      .sort((a, b) => b.sim - a.sim)
      .slice(0, k)
      .map((s) => (s.m.subject === "general" ? s.m.text : `[${s.m.subject}] ${s.m.text}`));
  }
}
