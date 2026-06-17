import {
  Client,
  GatewayIntentBits,
  Partials,
  type Guild,
  type GuildBasedChannel,
  type TextChannel,
} from "discord.js";
import { BOT_TOKEN, GUILD_ID } from "./config.js";

let client: Client | null = null;
let ready: Promise<Client> | null = null;

export function getClient(): Promise<Client> {
  if (ready) return ready;

  client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.GuildMembers,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.DirectMessages,
      GatewayIntentBits.GuildMessageReactions,
      GatewayIntentBits.GuildVoiceStates,
    ],
    partials: [Partials.Channel, Partials.Message, Partials.Reaction, Partials.User],
  });

  ready = new Promise<Client>((resolve, reject) => {
    client!.once("clientReady", () => resolve(client!));
    client!.once("error", reject);
    client!.login(BOT_TOKEN()).catch(reject);
  });

  return ready;
}

export async function getGuild(): Promise<Guild> {
  const c = await getClient();
  const guild = await c.guilds.fetch(GUILD_ID());
  return guild;
}

export async function resolveChannel(
  idOrName: string,
): Promise<GuildBasedChannel> {
  const guild = await getGuild();
  let channel = guild.channels.cache.get(idOrName) ?? null;
  if (!channel) {
    try {
      channel = await guild.channels.fetch(idOrName);
    } catch {
      channel = null;
    }
  }
  if (!channel) {
    const wanted = idOrName.replace(/^#/, "").toLowerCase();
    const all = await guild.channels.fetch();
    channel =
      all.find((ch) => ch?.name?.toLowerCase() === wanted) ??
      all.find((ch) => ch?.name?.toLowerCase().includes(wanted)) ??
      null;
  }
  if (!channel) {
    throw new Error(`Channel not found in guild: ${idOrName}`);
  }
  return channel;
}

export function asTextChannel(channel: GuildBasedChannel): TextChannel {
  if (!channel.isTextBased()) {
    throw new Error(`Channel ${channel.id} is not text-based.`);
  }
  return channel as TextChannel;
}

export async function shutdown(): Promise<void> {
  if (client) await client.destroy();
}
