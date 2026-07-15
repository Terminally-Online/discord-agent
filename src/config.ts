import { readFileSync } from "node:fs";
import { CONFIG_PATH, CONFIG_DEFAULTS_PATH, ENV_PATH } from "./paths.js";

type Json = Record<string, unknown>;

function isPlainObject(value: unknown): value is Json {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value)
  );
}

function deepMerge(defaults: Json, overrides: Json): Json {
  const out: Json = { ...defaults };
  for (const [key, value] of Object.entries(overrides)) {
    const base = out[key];
    out[key] =
      isPlainObject(base) && isPlainObject(value)
        ? deepMerge(base, value)
        : value;
  }
  return out;
}

export interface AppConfig {
  channels: {
    mode: "allowlist" | "all";
    allowlist: string[];
  };
  mentions: {
    allowEveryone: boolean;
    allowRoles: boolean;
  };
  write: {
    allowEdit: boolean;
    allowDelete: boolean;
    allowReactions: boolean;
    allowPins: boolean;
    allowDM: boolean;
    allowThreads: boolean;
  };
  readHistoryLimit: number;
  daemon: {
    agentName: string;
    context: string;
    respondModel: string;
    classifier: {
      provider: "ollama";
      model: string;
      endpoint: string;
    };
    contextMessages: number;
    ambientChannels: string[];
    ambient: {
      perChannelCooldownMs: number;
      maxResponsesPerChannelPerHour: number;
      minConfidence: number;
      continuityBoost: number;
    };
    learning: {
      enabled: boolean;
      embedModel: string;
      k: number;
      alpha: number;
      outcomeWindowMs: number;
      deleteWindowMs: number;
      positiveEmojis: string[];
      negativeEmojis: string[];
    };
    persona: {
      enabled: boolean;
      profileIntervalMs: number;
      minNewMessages: number;
      maxPerRun: number;
    };
    brainTools: string[];
    conversationWindowMs: number;
    inherit: {
      enabled: boolean;
      settingSources: Array<"user" | "project" | "local">;
      disallowedToolPatterns: string[];
    };
    initiative: {
      enabled: boolean;
      intervalMs: number;
      freshnessWindowMs: number;
      maxPerSweep: number;
    };
    voice: {
      whisperBin: string;
      ffmpegBin: string;
      model: string;
      minUtteranceMs: number;
      silenceMs: number;
      allowedChannels: string[];
      autoJoin: boolean;
      chimeCooldownMs: number;
      chimeMinConfidence: number;
      notesChannel: string;
      vocabHint: string;
    };
  };
}

function loadEnv(): void {
  let raw: string;
  try {
    raw = readFileSync(ENV_PATH, "utf8");
  } catch {
    return;
  }
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

loadEnv();

export function loadConfig(): AppConfig {
  const defaults = JSON.parse(readFileSync(CONFIG_DEFAULTS_PATH, "utf8")) as Json;
  const overrides = JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as Json;
  return deepMerge(defaults, overrides) as unknown as AppConfig;
}

export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(
      `Missing required environment variable ${name}. Set it in ${ENV_PATH}.`,
    );
  }
  return value;
}

export const BOT_TOKEN = (): string => requireEnv("DISCORD_BOT_TOKEN");
export const GUILD_ID = (): string => requireEnv("DISCORD_GUILD_ID");
