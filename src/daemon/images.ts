import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Message } from "discord.js";

const EXT: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
};

export async function collectImageFiles(
  message: Message,
  maxImages = 4,
  maxBytes = 8_000_000,
): Promise<string[]> {
  const paths: string[] = [];
  let i = 0;
  for (const att of message.attachments.values()) {
    if (paths.length >= maxImages) break;
    const ct = (att.contentType ?? "").split(";")[0].trim().toLowerCase();
    const ext = EXT[ct];
    if (!ext) continue;
    if (att.size > maxBytes) continue;
    try {
      const res = await fetch(att.url);
      if (!res.ok) continue;
      const buf = Buffer.from(await res.arrayBuffer());
      const path = join(tmpdir(), `biblo-${message.id}-${i++}.${ext}`);
      writeFileSync(path, buf);
      paths.push(path);
    } catch {
      // skip unreadable attachment
    }
  }
  return paths;
}
