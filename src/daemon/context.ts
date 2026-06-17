import type { Message, TextBasedChannel } from "discord.js";

export async function recentTranscript(
  channel: TextBasedChannel,
  limit: number,
  beforeId?: string,
): Promise<string> {
  if (!("messages" in channel)) return "";
  const fetched = await channel.messages.fetch({ limit, before: beforeId });
  const lines = [...fetched.values()]
    .reverse()
    .map((m: Message) => {
      const author = m.member?.displayName ?? m.author.username;
      const tag = m.author.bot ? " (bot)" : "";
      const attach = m.attachments.size ? ` [${m.attachments.size} attachment(s)]` : "";
      return `${author}${tag}: ${m.content}${attach}`;
    });
  return lines.join("\n");
}
