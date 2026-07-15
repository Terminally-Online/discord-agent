import type { AppConfig } from "../config.js";

// The ambient gate scores whether the agent should chime into a conversation it
// was NOT addressed in. Rather than collapse that judgment into a single opaque
// label, the local model extracts a set of PREDICATES about the threaded
// conversation between the parties, and a deterministic scoring function here
// combines them. This keeps the decision legible (you can see which predicates
// fired) and tunable (adjust one weight without disturbing the rest).
//
// Positive predicates are reasons to engage; negative predicates are reasons to
// stay out. Every positive weight sits exactly at the default gate threshold
// (ambient.minConfidence 0.85) or above, so the resting policy is: one clear
// reason to speak and nothing against it. Suppressors do not hard-veto, but
// once one fires, overriding it takes at least two distinct reasons to speak.

export interface Predicates {
  // Engage (+)
  openQuestionUnanswered: boolean; // a question the group needs answered, hanging
  miscommunication: boolean; // one party doesn't understand what another shared
  factualErrorPresent: boolean; // a clear factual error worth correcting
  someoneStuck: boolean; // someone blocked / explicitly asking for help
  // Stay out (-)
  questionDirectedAtSpecificPerson: boolean; // aimed at a human — for them to answer
  banterOnly: boolean; // jokes, small talk, "me too", musing for its own sake
  wouldRepeatOrAddNothing: boolean; // nothing new or useful to add
}

const WEIGHTS: Record<keyof Predicates, number> = {
  // Positive — the situations worth speaking up for.
  miscommunication: 0.9,
  openQuestionUnanswered: 0.85,
  factualErrorPresent: 0.85,
  someoneStuck: 0.85,
  // Negative — heavy, but not an absolute veto.
  banterOnly: -0.6,
  questionDirectedAtSpecificPerson: -0.5,
  wouldRepeatOrAddNothing: -0.3,
};

const PREDICATE_KEYS = Object.keys(WEIGHTS) as Array<keyof Predicates>;

// JSON schema handed to Ollama's structured-output mode so the model is forced
// to return exactly these booleans (no prose, no missing fields).
const RESPONSE_SCHEMA = {
  type: "object",
  properties: Object.fromEntries(
    PREDICATE_KEYS.map((k) => [k, { type: "boolean" }]),
  ),
  required: PREDICATE_KEYS,
} as const;

function clamp01(n: number): number {
  return Math.max(0, Math.min(1, n));
}

function buildSystem(name: string): string {
  return `You analyze a Discord conversation that "${name}" (a member of a tight-knit crew) was NOT addressed in, and decide what is TRUE about it. ${name} speaks up on its own only when it genuinely helps — the bar is HIGH, and most conversations do not need it.

You do not decide whether to respond. You only report facts about the thread by setting each boolean. Judge the conversation as a whole, weighted toward the latest message.

Engage signals (set true only when clearly true):
- openQuestionUnanswered: a question the GROUP needs answered is hanging, with no one having answered it.
- miscommunication: one person shared something or asked something and another person clearly did not understand it (confusion, "wait what?", "huh?", "what do you mean", talking past each other). This is where ${name} can help by drawing out the missing detail.
- factualErrorPresent: someone stated something clearly and verifiably wrong that is worth correcting.
- someoneStuck: someone is blocked or explicitly asking for help and isn't getting it.

Stay-out signals (set true when they apply — they keep ${name} from butting in):
- questionDirectedAtSpecificPerson: a question or statement aimed at a particular person (even without an @-mention — a question right after two people were talking is for them). Their conversation to have.
- banterOnly: jokes, small talk, "me too", reactions, musing for its own sake. Being clever is never a reason to talk.
- wouldRepeatOrAddNothing: anything ${name} would add is already said, or there's no substantive contribution to make.

Report what is true. Multiple can be true at once.`;
}

function buildPrompt(channelName: string, transcript: string, latest: string): string {
  return `Channel: #${channelName}
Conversation:
${transcript}
Latest message: ${latest}

Report the predicates as JSON.`;
}

function score(p: Predicates): number {
  let s = 0;
  for (const k of PREDICATE_KEYS) {
    if (p[k]) s += WEIGHTS[k];
  }
  return clamp01(s);
}

export interface AmbientResult {
  score: number;
  predicates: Predicates;
  fired: string[];
}

export async function ambientConfidence(args: {
  classifier: AppConfig["daemon"]["classifier"];
  agentName: string;
  channelName: string;
  transcript: string;
  latest: string;
}): Promise<AmbientResult> {
  const res = await fetch(`${args.classifier.endpoint}/api/generate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: args.classifier.model,
      system: buildSystem(args.agentName),
      prompt: buildPrompt(args.channelName, args.transcript, args.latest),
      stream: false,
      format: RESPONSE_SCHEMA,
      options: { temperature: 0 },
    }),
  });
  if (!res.ok) {
    throw new Error(`ollama classifier ${res.status}: ${await res.text()}`);
  }
  const data = (await res.json()) as { response?: string };

  let raw: Partial<Record<keyof Predicates, unknown>> = {};
  try {
    raw = JSON.parse(data.response ?? "{}") as typeof raw;
  } catch {
    // Malformed output → no predicates → score 0 (fail closed, stay silent).
  }

  const predicates = Object.fromEntries(
    PREDICATE_KEYS.map((k) => [k, raw[k] === true]),
  ) as unknown as Predicates;

  const fired = PREDICATE_KEYS.filter((k) => predicates[k]);
  return { score: score(predicates), predicates, fired };
}
