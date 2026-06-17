import type { GuildBasedChannel } from "discord.js";
import type { AppConfig } from "./config.js";

export class GuardError extends Error {}

export function assertChannelAllowed(
  config: AppConfig,
  channel: GuildBasedChannel,
): void {
  if (config.channels.mode === "all") return;
  const allow = config.channels.allowlist.map((c) => c.replace(/^#/, ""));
  const ok =
    allow.includes(channel.id) ||
    allow.some((a) => a.toLowerCase() === channel.name?.toLowerCase());
  if (!ok) {
    throw new GuardError(
      `Channel #${channel.name} (${channel.id}) is not in the allowlist. ` +
        `Add it to config.json channels.allowlist or set channels.mode to "all".`,
    );
  }
}

const EVERYONE_RE = /@everyone|@here/i;

export function assertNoBlockedMentions(
  config: AppConfig,
  content: string,
): void {
  if (!config.mentions.allowEveryone && EVERYONE_RE.test(content)) {
    throw new GuardError(
      "Message contains @everyone/@here, which is disabled. " +
        "Set mentions.allowEveryone to true in config.json to permit it.",
    );
  }
}

export function assertWriteAllowed(
  config: AppConfig,
  capability: keyof AppConfig["write"],
): void {
  if (!config.write[capability]) {
    throw new GuardError(
      `Capability "${capability}" is disabled in config.json (write.${capability}).`,
    );
  }
}
