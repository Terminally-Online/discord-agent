#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  ChannelType,
  type GuildBasedChannel,
  type TextChannel,
} from "discord.js";
import { loadConfig } from "./config.js";
import {
  asTextChannel,
  getClient,
  getGuild,
  resolveChannel,
  shutdown,
} from "./discord.js";
import {
  assertChannelAllowed,
  assertNoBlockedMentions,
  assertWriteAllowed,
  GuardError,
} from "./guards.js";
import { audit } from "./audit.js";
import {
  listPeople,
  removePerson,
  resolvePerson,
  upsertPerson,
  type Person,
} from "./registry.js";

const server = new McpServer({ name: "discord-mcp", version: "1.0.0" });

function ok(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

function fail(text: string) {
  return { content: [{ type: "text" as const, text }], isError: true };
}

function wrap<A extends Record<string, unknown>>(
  name: string,
  handler: (args: A) => Promise<string>,
) {
  return async (args: A) => {
    try {
      const text = await handler(args);
      audit(name, "ok", { args: redact(args) });
      return ok(text);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      audit(name, err instanceof GuardError ? "denied" : "error", {
        args: redact(args),
        error: message,
      });
      return fail(message);
    }
  };
}

function redact(args: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === "string" && v.length > 200) copy[k] = v.slice(0, 200) + "…";
    else copy[k] = v;
  }
  return copy;
}

async function resolveMentionIds(queries: string[] | undefined): Promise<{
  ids: string[];
  unresolved: string[];
}> {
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
  return { ids, unresolved };
}

async function resolveRoleIds(queries: string[] | undefined): Promise<string[]> {
  if (!queries || queries.length === 0) return [];
  const guild = await getGuild();
  const roles = await guild.roles.fetch();
  const out: string[] = [];
  for (const q of queries) {
    const role =
      roles.get(q) ??
      roles.find((r) => r.name.toLowerCase() === q.replace(/^@/, "").toLowerCase());
    if (role) out.push(role.id);
  }
  return out;
}

function jumpLink(guildId: string, channelId: string, messageId: string): string {
  return `https://discord.com/channels/${guildId}/${channelId}/${messageId}`;
}

// ---- whoami / introspection ---------------------------------------------

server.registerTool(
  "discord_whoami",
  {
    title: "Bot identity",
    description:
      "Return the bot's identity and the guild it operates in. Use to verify setup and connectivity.",
    inputSchema: {},
  },
  wrap("discord_whoami", async () => {
    const client = await getClient();
    const guild = await getGuild();
    return JSON.stringify(
      {
        bot: { id: client.user?.id, tag: client.user?.tag },
        guild: { id: guild.id, name: guild.name, memberCount: guild.memberCount },
      },
      null,
      2,
    );
  }),
);

server.registerTool(
  "discord_list_channels",
  {
    title: "List channels",
    description:
      "List text channels in the guild with their allowlist status. Only allowed channels can be written to (unless channels.mode is 'all').",
    inputSchema: {},
  },
  wrap("discord_list_channels", async () => {
    const config = loadConfig();
    const guild = await getGuild();
    const all = await guild.channels.fetch();
    const rows: unknown[] = [];
    for (const ch of all.values()) {
      if (!ch || !ch.isTextBased()) continue;
      let allowed = true;
      try {
        assertChannelAllowed(config, ch as GuildBasedChannel);
      } catch {
        allowed = false;
      }
      rows.push({ id: ch.id, name: ch.name, type: ChannelType[ch.type], allowed });
    }
    return JSON.stringify(rows, null, 2);
  }),
);

// ---- registry -------------------------------------------------------------

server.registerTool(
  "discord_list_people",
  {
    title: "List people",
    description: "List everyone in the people registry (name, aliases, role, team, notes).",
    inputSchema: {},
  },
  wrap("discord_list_people", async () => JSON.stringify(listPeople(), null, 2)),
);

server.registerTool(
  "discord_resolve_person",
  {
    title: "Resolve person",
    description:
      "Resolve a name, alias, or ID to a registry entry. Use before mentioning or DMing someone.",
    inputSchema: { query: z.string().describe("Name, alias, or Discord user ID") },
  },
  wrap("discord_resolve_person", async ({ query }) => {
    const person = resolvePerson(query);
    if (!person) throw new Error(`No registry match for "${query}".`);
    return JSON.stringify(person, null, 2);
  }),
);

server.registerTool(
  "discord_add_person",
  {
    title: "Add or update person",
    description:
      "Add a new person to the registry or update an existing one (matched by Discord user ID).",
    inputSchema: {
      id: z.string().describe("Discord user ID (Developer Mode -> right-click user -> Copy User ID)"),
      name: z.string().describe("Canonical display name"),
      aliases: z.array(z.string()).optional().describe("Other names/handles to match on"),
      role: z.string().optional(),
      team: z.string().optional(),
      notes: z.string().optional(),
    },
  },
  wrap("discord_add_person", async (args) => {
    const person: Person = {
      id: args.id,
      name: args.name,
      aliases: args.aliases ?? [],
      role: args.role,
      team: args.team,
      notes: args.notes,
    };
    upsertPerson(person);
    return `Saved ${person.name} (${person.id}).`;
  }),
);

server.registerTool(
  "discord_remove_person",
  {
    title: "Remove person",
    description: "Remove a person from the registry by name, alias, or ID.",
    inputSchema: { query: z.string() },
  },
  wrap("discord_remove_person", async ({ query }) => {
    const removed = removePerson(query);
    if (!removed) throw new Error(`No registry match for "${query}".`);
    return `Removed ${removed.name} (${removed.id}).`;
  }),
);

// ---- reading --------------------------------------------------------------

server.registerTool(
  "discord_read_channel",
  {
    title: "Read channel history",
    description:
      "Fetch recent messages from a channel (by name or ID) for context. Returns author, content, and timestamps.",
    inputSchema: {
      channel: z.string().describe("Channel name or ID"),
      limit: z.number().int().min(1).max(100).optional(),
    },
  },
  wrap("discord_read_channel", async ({ channel, limit }) => {
    const config = loadConfig();
    const resolved = await resolveChannel(channel);
    assertChannelAllowed(config, resolved);
    const text = asTextChannel(resolved);
    const cap = Math.min(limit ?? config.readHistoryLimit, 100);
    const messages = await text.messages.fetch({ limit: cap });
    const rows = [...messages.values()]
      .reverse()
      .map((m) => ({
        id: m.id,
        author: m.author.tag,
        authorId: m.author.id,
        content: m.content,
        createdAt: m.createdAt.toISOString(),
        attachments: m.attachments.size,
      }));
    return JSON.stringify(rows, null, 2);
  }),
);

// ---- writing --------------------------------------------------------------

server.registerTool(
  "discord_send_message",
  {
    title: "Send message",
    description:
      "Send a message to a channel, optionally @-mentioning people (resolved from the registry) and roles. " +
      "Channel must be allowlisted. @everyone/@here is blocked unless explicitly enabled in config.",
    inputSchema: {
      channel: z.string().describe("Channel name or ID"),
      content: z.string().describe("Message body. Mentions are prepended automatically."),
      mentions: z
        .array(z.string())
        .optional()
        .describe("Names, aliases, or IDs of people to @-mention"),
      roles: z.array(z.string()).optional().describe("Role names or IDs to @-mention"),
      replyToMessageId: z.string().optional().describe("Message ID to reply to"),
    },
  },
  wrap("discord_send_message", async (args) => {
    const config = loadConfig();
    const resolved = await resolveChannel(args.channel);
    assertChannelAllowed(config, resolved);
    assertNoBlockedMentions(config, args.content);
    const text = asTextChannel(resolved);

    const { ids, unresolved } = await resolveMentionIds(args.mentions);
    if (unresolved.length) {
      throw new GuardError(
        `Could not resolve these mentions in the registry: ${unresolved.join(", ")}. ` +
          `Add them with discord_add_person or pass a Discord user ID.`,
      );
    }
    const roleIds = config.mentions.allowRoles ? await resolveRoleIds(args.roles) : [];

    const prefix = [
      ...ids.map((id) => `<@${id}>`),
      ...roleIds.map((id) => `<@&${id}>`),
    ].join(" ");
    const body = prefix ? `${prefix} ${args.content}` : args.content;

    const sent = await text.send({
      content: body,
      allowedMentions: { users: ids, roles: roleIds, parse: [] },
      reply: args.replyToMessageId
        ? { messageReference: args.replyToMessageId, failIfNotExists: false }
        : undefined,
    });
    return `Sent to #${text.name}: ${jumpLink(text.guildId, text.id, sent.id)}`;
  }),
);

server.registerTool(
  "discord_send_dm",
  {
    title: "Send direct message",
    description:
      "Send a direct message to a person in the registry. The bot and recipient must share a server and the recipient must allow DMs.",
    inputSchema: {
      person: z.string().describe("Name, alias, or ID of the recipient"),
      content: z.string(),
    },
  },
  wrap("discord_send_dm", async ({ person, content }) => {
    const config = loadConfig();
    assertWriteAllowed(config, "allowDM");
    let userId = person;
    if (!/^\d{17,20}$/.test(person)) {
      const match = resolvePerson(person);
      if (!match) throw new GuardError(`No registry match for "${person}".`);
      userId = match.id;
    }
    const client = await getClient();
    const user = await client.users.fetch(userId);
    const dm = await user.createDM();
    const sent = await dm.send({ content, allowedMentions: { parse: [] } });
    return `DM sent to ${user.tag} (message ${sent.id}).`;
  }),
);

server.registerTool(
  "discord_create_thread",
  {
    title: "Create thread",
    description: "Create a thread in a channel, optionally with a starter message.",
    inputSchema: {
      channel: z.string().describe("Channel name or ID"),
      name: z.string().describe("Thread name"),
      message: z.string().optional().describe("Optional starter message posted in the thread"),
    },
  },
  wrap("discord_create_thread", async ({ channel, name, message }) => {
    const config = loadConfig();
    assertWriteAllowed(config, "allowThreads");
    const resolved = await resolveChannel(channel);
    assertChannelAllowed(config, resolved);
    const text = asTextChannel(resolved);
    const thread = await text.threads.create({
      name,
      type: ChannelType.PublicThread,
    });
    if (message) await thread.send({ content: message, allowedMentions: { parse: [] } });
    return `Created thread "${name}" (${thread.id}) in #${text.name}.`;
  }),
);

server.registerTool(
  "discord_edit_message",
  {
    title: "Edit message",
    description: "Edit a message previously sent by the bot.",
    inputSchema: {
      channel: z.string(),
      messageId: z.string(),
      content: z.string(),
    },
  },
  wrap("discord_edit_message", async ({ channel, messageId, content }) => {
    const config = loadConfig();
    assertWriteAllowed(config, "allowEdit");
    assertNoBlockedMentions(config, content);
    const resolved = await resolveChannel(channel);
    assertChannelAllowed(config, resolved);
    const text = asTextChannel(resolved);
    const client = await getClient();
    const msg = await text.messages.fetch(messageId);
    if (msg.author.id !== client.user?.id) {
      throw new GuardError("Can only edit messages authored by the bot.");
    }
    await msg.edit({ content, allowedMentions: { parse: [] } });
    return `Edited message ${messageId} in #${text.name}.`;
  }),
);

server.registerTool(
  "discord_delete_message",
  {
    title: "Delete message",
    description: "Delete a message by ID (requires Manage Messages for others' messages).",
    inputSchema: { channel: z.string(), messageId: z.string() },
  },
  wrap("discord_delete_message", async ({ channel, messageId }) => {
    const config = loadConfig();
    assertWriteAllowed(config, "allowDelete");
    const resolved = await resolveChannel(channel);
    assertChannelAllowed(config, resolved);
    const text = asTextChannel(resolved);
    const msg = await text.messages.fetch(messageId);
    await msg.delete();
    return `Deleted message ${messageId} in #${text.name}.`;
  }),
);

server.registerTool(
  "discord_add_reaction",
  {
    title: "Add reaction",
    description: "React to a message with an emoji (unicode like 👍 or custom name:id).",
    inputSchema: { channel: z.string(), messageId: z.string(), emoji: z.string() },
  },
  wrap("discord_add_reaction", async ({ channel, messageId, emoji }) => {
    const config = loadConfig();
    assertWriteAllowed(config, "allowReactions");
    const resolved = await resolveChannel(channel);
    assertChannelAllowed(config, resolved);
    const text = asTextChannel(resolved);
    const msg = await text.messages.fetch(messageId);
    await msg.react(emoji);
    return `Reacted ${emoji} on message ${messageId}.`;
  }),
);

server.registerTool(
  "discord_pin_message",
  {
    title: "Pin or unpin message",
    description: "Pin or unpin a message in a channel.",
    inputSchema: {
      channel: z.string(),
      messageId: z.string(),
      unpin: z.boolean().optional().describe("Set true to unpin instead of pin"),
    },
  },
  wrap("discord_pin_message", async ({ channel, messageId, unpin }) => {
    const config = loadConfig();
    assertWriteAllowed(config, "allowPins");
    const resolved = await resolveChannel(channel);
    assertChannelAllowed(config, resolved);
    const text = asTextChannel(resolved);
    const msg = await text.messages.fetch(messageId);
    if (unpin) await msg.unpin();
    else await msg.pin();
    return `${unpin ? "Unpinned" : "Pinned"} message ${messageId} in #${text.name}.`;
  }),
);

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

process.on("SIGINT", async () => {
  await shutdown();
  process.exit(0);
});
process.on("SIGTERM", async () => {
  await shutdown();
  process.exit(0);
});

main().catch((err) => {
  process.stderr.write(`discord-mcp failed to start: ${String(err)}\n`);
  process.exit(1);
});
