import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "../paths.js";

const PATH = join(ROOT, "watermarks.json");

// Tracks the last message ID the daemon has observed per channel, persisted so
// that after a restart (or being offline) the initiative sweep knows where it
// left off and can catch up on anything it missed.
export class Watermarks {
  private map = new Map<string, string>();
  private dirty = false;
  private timer: NodeJS.Timeout | null = null;

  constructor() {
    try {
      const obj = JSON.parse(readFileSync(PATH, "utf8")) as Record<string, string>;
      for (const [k, v] of Object.entries(obj)) this.map.set(k, v);
    } catch {
      // no prior watermarks
    }
  }

  get(channelId: string): string | undefined {
    return this.map.get(channelId);
  }

  set(channelId: string, messageId: string): void {
    this.map.set(channelId, messageId);
    this.schedule();
  }

  bump(channelId: string, messageId: string): void {
    const cur = this.map.get(channelId);
    if (!cur || BigInt(messageId) > BigInt(cur)) {
      this.map.set(channelId, messageId);
      this.schedule();
    }
  }

  private schedule(): void {
    this.dirty = true;
    if (this.timer) return;
    this.timer = setTimeout(() => this.flush(), 5000);
    this.timer.unref?.();
  }

  flush(): void {
    this.timer = null;
    if (!this.dirty) return;
    this.dirty = false;
    try {
      writeFileSync(PATH, JSON.stringify(Object.fromEntries(this.map)));
    } catch {
      // best effort
    }
  }
}
