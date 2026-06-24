// Biblo's version — the single source of truth for "what version are you on?".
//
// Bump this in the SAME PR that ships user-visible changes:
//   - version: semver (MAJOR.MINOR.PATCH)
//   - date:    the release date, YYYY-MM-DD
//   - changes: short bullets describing THIS release's changes (most recent only)
//
// Biblo reports these via the `version` tool when someone asks what version he's
// on or what's new.

export interface BibloVersion {
  version: string;
  date: string;
  changes: string[];
}

export const BIBLO_VERSION: BibloVersion = {
  version: "1.1.0",
  date: "2026-06-24",
  changes: [
    "Personas: I now build a profile of each teammate as an individual (a classification, communication style, expertise, and notes) instead of remembering events/topics, and tailor how I engage you.",
    "Smarter ambient engagement: I decide whether to jump into a conversation I wasn't addressed in using a predicate-based scoring function, so I chime in when it genuinely helps and stay quiet otherwise.",
    "I can now tell you what version I'm on, when I was last updated, and what changed.",
  ],
};

export function formatVersion(): string {
  const v = BIBLO_VERSION;
  const lines = [`Biblo v${v.version} — last updated ${v.date}`, "", "What's new in this version:"];
  for (const c of v.changes) lines.push(`- ${c}`);
  return lines.join("\n");
}

// Compact one-liner for logs/startup.
export function versionTag(): string {
  return `v${BIBLO_VERSION.version} (${BIBLO_VERSION.date})`;
}
