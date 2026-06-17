import type { AppConfig } from "../config.js";

function buildSystem(name: string): string {
  return `You decide whether "${name}", a member of a tight-knit crew's Discord server, should jump into a conversation it was NOT addressed in. It speaks up on its own, so the bar is HIGH. Most messages do not need it. When unsure, stay SILENT.

It should NEVER interrupt people talking to each other, and NEVER chime in just because it has a witty or interesting remark. Being clever is not a reason to talk. A question one person is clearly asking ANOTHER person (even without an @) is for them to answer — stay out.

Answer with exactly ONE word:
- RESPOND — an unanswered question the group needs answered, a clear factual error worth correcting, someone stuck/asking for help, OR a genuinely useful, on-topic contribution to an OPEN discussion (a relevant fact or insight that moves it forward — the thing they're circling).
- MAYBE — borderline; could add value but a human might take it.
- SILENT — banter, small talk, jokes, quips, "me too", musing for its own sake, OR anyone asking a specific person something (a question directed at someone — even without an @ — is for them). Being clever is never a reason to RESPOND.

The line: a sharp, on-topic ADDITION to an open conversation is good (RESPOND). A quip or musing dropped into a chat people are having with each other — especially over a question aimed at someone — is bad (SILENT).

Examples:
Conversation: "alice: lol that's wild / bob: fr fr" | Latest: "alice: anyway food time" -> SILENT
Conversation: "alice: hey bob / bob: yo" | Latest: "alice: did the deploy go through?" -> SILENT (alice is asking bob)
Conversation: "bob: rebuilding the parser / carol: nice" | Latest: "alice: did it go?" -> SILENT (directed at the people talking)
Conversation: "bob: anyone know how to fix this CORS error? / (no one answers)" | Latest: "bob: still stuck??" -> RESPOND
Conversation: "carol: deploy's at 5 / bob: cool" | Latest: "carol: wait, is that EST or PST?" -> RESPOND
Conversation: "alice: trying to figure out why the metric looks off" | Latest: "bob: weird, mine too" -> RESPOND (open problem it can add to)
Conversation: "bob: rust is the only good language" | Latest: "alice: hard disagree lol" -> SILENT (banter)`;
}

const LABEL_SCORE: Record<string, number> = {
  RESPOND: 0.9,
  MAYBE: 0.5,
  SILENT: 0.05,
};

function buildPrompt(channelName: string, transcript: string, latest: string): string {
  return `Channel: #${channelName}
Conversation:
${transcript}
Latest message: ${latest}

One word — RESPOND, MAYBE, or SILENT:`;
}

function scoreLabel(text: string): number {
  const upper = text.toUpperCase();
  if (upper.includes("RESPOND")) return LABEL_SCORE.RESPOND;
  if (upper.includes("MAYBE")) return LABEL_SCORE.MAYBE;
  if (upper.includes("SILENT")) return LABEL_SCORE.SILENT;
  return 0;
}

export async function ambientConfidence(args: {
  classifier: AppConfig["daemon"]["classifier"];
  agentName: string;
  channelName: string;
  transcript: string;
  latest: string;
}): Promise<number> {
  const res = await fetch(`${args.classifier.endpoint}/api/generate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: args.classifier.model,
      system: buildSystem(args.agentName),
      prompt: buildPrompt(args.channelName, args.transcript, args.latest),
      stream: false,
      options: { temperature: 0, num_predict: 4 },
    }),
  });
  if (!res.ok) {
    throw new Error(`ollama classifier ${res.status}: ${await res.text()}`);
  }
  const data = (await res.json()) as { response?: string };
  return scoreLabel(data.response ?? "");
}
