#!/usr/bin/env node
import type { MessageReaction, PartialMessageReaction, User, PartialUser } from "discord.js";
import { getClient, getGuild, shutdown } from "../discord.js";
import { loadConfig } from "../config.js";
import { audit } from "../audit.js";
import { Router } from "./router.js";
import { FeedbackTracker, LearningStore } from "./learning.js";
import { PersonaStore } from "../persona.js";
import { versionTag } from "../version.js";
import { VoiceManager } from "./voice.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const client = await getClient();
  const guild = await getGuild();

  const store = new LearningStore(
    config.daemon.classifier.endpoint,
    config.daemon.learning,
  );
  const feedback = new FeedbackTracker(store, config.daemon.learning);
  const persona = new PersonaStore();
  const voice = new VoiceManager({
    whisperBin: config.daemon.voice.whisperBin,
    ffmpegBin: config.daemon.voice.ffmpegBin,
    model: config.daemon.voice.model,
    vocabHint: config.daemon.voice.vocabHint,
  });
  const router = new Router(client, guild.name, store, feedback, persona, voice);

  process.stderr.write(
    `biblo daemon online ${versionTag()} as ${client.user?.tag} in ${guild.name} (learned: ${store.size()}, personas: ${persona.size()})\n`,
  );
  audit("daemon.online", "ok", {
    bot: client.user?.tag,
    guild: guild.name,
    version: versionTag(),
    learnedExamples: store.size(),
    personas: persona.size(),
  });

  client.on("messageCreate", (message) => {
    router.handle(message).catch((err) => {
      audit("daemon.handle", "error", {
        error: err instanceof Error ? err.message : String(err),
      });
    });
  });

  client.on(
    "messageReactionAdd",
    async (
      reaction: MessageReaction | PartialMessageReaction,
      user: User | PartialUser,
    ) => {
      try {
        if (user.id === client.user?.id) return;
        if (reaction.partial) await reaction.fetch();
        const emoji = reaction.emoji.name;
        if (!emoji) return;
        if (!feedback.hasPending(reaction.message.id)) return;
        await feedback.resolveByReaction(reaction.message.id, emoji);
      } catch (err) {
        audit("daemon.reaction", "error", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    },
  );

  client.on("messageDelete", (message) => {
    feedback.resolveByDelete(message.id).catch((err) => {
      audit("daemon.delete", "error", {
        error: err instanceof Error ? err.message : String(err),
      });
    });
  });

  client.on("messageDeleteBulk", (messages) => {
    for (const id of messages.keys()) {
      feedback.resolveByDelete(id).catch((err) => {
        audit("daemon.delete", "error", {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }
  });

  client.on("voiceStateUpdate", () => {
    router.onVoiceState().catch((err) =>
      audit("voice.event", "error", {
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  });

  // Heartbeat: auto-join allowed calls (incl. people already present at boot),
  // chime into live meetings, and wrap up empty rooms.
  setInterval(() => {
    router.voiceHeartbeat().catch((err) =>
      audit("voice.heartbeat", "error", {
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }, 25_000);

  client.on("error", (err) => {
    audit("daemon.client", "error", { error: err.message });
  });

  setInterval(() => feedback.sweep(Date.now()), 60_000);

  // Periodic profiling pass: (re)classify individuals from their recent messages.
  const personaCfg = config.daemon.persona;
  if (personaCfg.enabled) {
    setInterval(() => {
      router.runProfiling().catch((err) =>
        audit("persona.profile", "error", {
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }, personaCfg.profileIntervalMs);
    process.stderr.write(
      `persona profiling on: every ${Math.round(personaCfg.profileIntervalMs / 1000)}s\n`,
    );
  }

  const init = config.daemon.initiative;
  if (init.enabled) {
    // Initial catch-up shortly after the gateway settles, then on a heartbeat.
    setTimeout(() => {
      router.runSweep().catch((err) =>
        audit("daemon.sweep", "error", {
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }, 20_000).unref?.();
    setInterval(() => {
      router.runSweep().catch((err) =>
        audit("daemon.sweep", "error", {
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }, init.intervalMs);
    process.stderr.write(
      `initiative on: sweeping every ${Math.round(init.intervalMs / 1000)}s\n`,
    );
  }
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
  process.stderr.write(`biblo daemon failed to start: ${String(err)}\n`);
  process.exit(1);
});
