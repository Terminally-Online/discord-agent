import { appendFileSync } from "node:fs";
import { AUDIT_PATH } from "./paths.js";

export type AuditOutcome = "ok" | "error" | "denied";

export interface AuditEntry {
  ts: string;
  tool: string;
  outcome: AuditOutcome;
  detail: Record<string, unknown>;
}

export function audit(
  tool: string,
  outcome: AuditOutcome,
  detail: Record<string, unknown>,
): void {
  const entry: AuditEntry = {
    ts: new Date().toISOString(),
    tool,
    outcome,
    detail,
  };
  try {
    appendFileSync(AUDIT_PATH, JSON.stringify(entry) + "\n", "utf8");
  } catch {
    // Auditing must never crash a tool call; failures are swallowed.
  }
}
