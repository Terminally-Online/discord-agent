import { readFileSync, writeFileSync } from "node:fs";
import { PERSONA_PATH } from "./paths.js";
import { resolvePerson, type Person } from "./registry.js";
import { audit } from "./audit.js";

// A persona is Biblo's own evolving model of an INDIVIDUAL — not events or
// topics. It's keyed by Discord user ID and joined to the human-curated people
// registry by that ID. The agent writes this file; the registry stays curated.

export interface Persona {
  id: string;
  label: string; // free-form classification, e.g. "founder", "deep-builder", "lurker"
  commStyle: string; // how they talk + how to engage them
  expertise: string; // what they work on / are good at / focused on
  notes: string; // freeform, anything that doesn't fit above
  updatedAt: string;
}

export type PersonaPatch = Partial<Omit<Persona, "id" | "updatedAt">>;

interface PersonaFile {
  personas: Persona[];
}

const FIELDS: Array<keyof PersonaPatch> = ["label", "commStyle", "expertise", "notes"];

export class PersonaStore {
  private personas = new Map<string, Persona>();

  constructor(private readonly nowIso: () => string = () => new Date().toISOString()) {
    this.load();
  }

  private load(): void {
    let raw: string;
    try {
      raw = readFileSync(PERSONA_PATH, "utf8");
    } catch {
      return;
    }
    try {
      const file = JSON.parse(raw) as PersonaFile;
      for (const p of file.personas ?? []) {
        if (p.id) this.personas.set(p.id, p);
      }
    } catch {
      // corrupt file — start empty rather than crash
    }
  }

  private persist(): void {
    const file: PersonaFile = { personas: [...this.personas.values()] };
    try {
      writeFileSync(PERSONA_PATH, JSON.stringify(file, null, 2) + "\n", "utf8");
    } catch {
      // persistence failure must not crash the daemon
    }
  }

  size(): number {
    return this.personas.size;
  }

  get(id: string): Persona | null {
    return this.personas.get(id) ?? null;
  }

  // Merge a patch onto a persona — only non-empty fields overwrite, so the
  // in-the-moment tool and the background profiling pass never clobber each
  // other by writing blanks.
  merge(id: string, patch: PersonaPatch): Persona {
    const existing = this.personas.get(id);
    const next: Persona = existing ?? {
      id,
      label: "",
      commStyle: "",
      expertise: "",
      notes: "",
      updatedAt: this.nowIso(),
    };
    for (const f of FIELDS) {
      const v = patch[f];
      if (typeof v === "string" && v.trim()) next[f] = v.trim();
    }
    next.updatedAt = this.nowIso();
    this.personas.set(id, next);
    this.persist();
    audit("persona.merge", "ok", { id, label: next.label });
    return next;
  }

  // A compact one-line profile for prompt injection, joined with the registry
  // so the display name is the curated one. Returns null if we know nothing.
  format(id: string, fallbackName?: string): string | null {
    const p = this.personas.get(id);
    if (!p) return null;
    const person = resolvePerson(id);
    const name = person?.name ?? fallbackName ?? id;
    const bits: string[] = [];
    if (p.label) bits.push(p.label);
    if (p.commStyle) bits.push(`style: ${p.commStyle}`);
    if (p.expertise) bits.push(`focus: ${p.expertise}`);
    if (p.notes) bits.push(p.notes);
    if (bits.length === 0) return null;
    return `${name} — ${bits.join("; ")}`;
  }

  // Personas for a set of user IDs, de-duplicated, formatted for the prompt.
  formatMany(ids: Array<{ id: string; name?: string }>): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const { id, name } of ids) {
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const line = this.format(id, name);
      if (line) out.push(line);
    }
    return out;
  }
}

// ---- classification (local model) ----

const CLASSIFY_SCHEMA = {
  type: "object",
  properties: {
    label: { type: "string" },
    commStyle: { type: "string" },
    expertise: { type: "string" },
    notes: { type: "string" },
  },
  required: ["label", "commStyle", "expertise", "notes"],
} as const;

function classifySystem(agentName: string): string {
  return `You build a concise profile of ONE person on a tight-knit crew's Discord server, for ${agentName} (a teammate) to understand them better. You are profiling the PERSON, not summarizing the conversation — ignore one-off events and topics, capture what is durably true about who they are.

Return JSON with these fields, each a short phrase (a few words, not sentences); leave a field as "" if the messages don't support a confident judgment:
- label: a single concise classification of this person's role/disposition on the crew (e.g. "founder", "deep-builder", "operator", "connector", "lurker", "newcomer"). Your own words.
- commStyle: how they communicate and how best to engage them (e.g. "terse, dry humor, no fluff", "asks lots of questions", "long detailed messages").
- expertise: what they work on, are good at, or are currently focused on.
- notes: anything else durable and useful about them that doesn't fit above.

Be conservative — do not invent traits. Base everything only on the messages shown.`;
}

export async function classifyPerson(args: {
  endpoint: string;
  model: string;
  agentName: string;
  personName: string;
  existing: Persona | null;
  messages: string;
}): Promise<PersonaPatch | null> {
  const priorBlock = args.existing
    ? `\nWhat you currently believe about ${args.personName} (refine, don't blindly repeat):\n- label: ${args.existing.label}\n- commStyle: ${args.existing.commStyle}\n- expertise: ${args.existing.expertise}\n- notes: ${args.existing.notes}\n`
    : "";
  const prompt = `Person: ${args.personName}
${priorBlock}
Recent messages from ${args.personName}:
${args.messages}

Profile ${args.personName} as JSON.`;

  const res = await fetch(`${args.endpoint}/api/generate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: args.model,
      system: classifySystem(args.agentName),
      prompt,
      stream: false,
      format: CLASSIFY_SCHEMA,
      options: { temperature: 0 },
    }),
  });
  if (!res.ok) {
    throw new Error(`ollama persona ${res.status}: ${await res.text()}`);
  }
  const data = (await res.json()) as { response?: string };
  try {
    const parsed = JSON.parse(data.response ?? "{}") as PersonaPatch;
    return {
      label: typeof parsed.label === "string" ? parsed.label : "",
      commStyle: typeof parsed.commStyle === "string" ? parsed.commStyle : "",
      expertise: typeof parsed.expertise === "string" ? parsed.expertise : "",
      notes: typeof parsed.notes === "string" ? parsed.notes : "",
    };
  } catch {
    return null;
  }
}

export type { Person };
