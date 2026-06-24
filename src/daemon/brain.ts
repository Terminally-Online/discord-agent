import { query } from "@anthropic-ai/claude-agent-sdk";
import { bibloSystemPrompt } from "./identity.js";
import { buildBibloServer, type ToolContext } from "./tools.js";
import type { PersonaStore } from "../persona.js";
import type { VoiceManager } from "./voice.js";
import { audit } from "../audit.js";

export async function respondAsBiblo(args: {
  model: string;
  agentName: string;
  context: string;
  ctx: ToolContext;
  guildName: string;
  isDM: boolean;
  speaker: string;
  trigger: string;
  transcript: string;
  latest: string;
  persona: PersonaStore;
  personas: string[];
  extraTools: string[];
  inherit: {
    enabled: boolean;
    settingSources: Array<"user" | "project" | "local">;
    disallowedToolPatterns: string[];
  };
  imagePaths: string[];
  voice: VoiceManager;
}): Promise<void> {
  const { server, allowedTools } = buildBibloServer(args.ctx, args.persona, args.voice);
  const system = bibloSystemPrompt({
    agentName: args.agentName,
    context: args.context,
    guildName: args.guildName,
    channelName: args.ctx.channelName,
    isDM: args.isDM,
    speaker: args.speaker,
    trigger: args.trigger,
  });

  const personaBlock = args.personas.length
    ? `Who you're talking to (your read on them — use it to tailor how you engage, don't recite it):\n${args.personas.map((p) => `- ${p}`).join("\n")}\n\n`
    : "";

  const imageNote = args.imagePaths.length
    ? `\n${args.speaker} attached ${args.imagePaths.length} image(s). Use the Read tool to view each one before responding:\n${args.imagePaths.map((p) => `- ${p}`).join("\n")}\n`
    : "";

  const promptText = `${personaBlock}Recent conversation in this channel:
${args.transcript}

The message you are responding to, from ${args.speaker}:
${args.latest}
${imageNote}
Respond as ${args.agentName}. If you learn something durable about WHO a person is, update their profile with the update_persona tool. Only the reply tool reaches Discord.`;

  const options: Parameters<typeof query>[0]["options"] = {
    model: args.model,
    systemPrompt: system,
    mcpServers: { biblo: server },
    permissionMode: "bypassPermissions",
    maxTurns: 12,
  };

  if (args.inherit.enabled) {
    // Inherit the operator's full Claude Code kit: skills, agents, and every
    // configured MCP server. bypassPermissions + no allowedTools allowlist means
    // all inherited tools are callable. The Discord MCP is blocked so the brain
    // never spawns a second copy of Biblo's own bot.
    options.settingSources = args.inherit.settingSources;
    options.disallowedTools = args.inherit.disallowedToolPatterns;
  } else {
    options.allowedTools = [...allowedTools, ...args.extraTools];
  }

  try {
    for await (const message of query({ prompt: promptText, options })) {
      if (message.type === "result" && message.subtype !== "success") {
        audit("daemon.brain", "error", {
          channel: args.ctx.channelName,
          subtype: message.subtype,
        });
      }
    }
  } catch (err) {
    audit("daemon.brain", "error", {
      channel: args.ctx.channelName,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
