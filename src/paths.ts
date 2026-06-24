import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

export const ROOT = dirname(here);

export const CONFIG_PATH = join(ROOT, "config.json");
export const CONFIG_DEFAULTS_PATH = join(ROOT, "config.example.json");
export const PEOPLE_PATH = join(ROOT, "people.json");
export const PERSONA_PATH = join(ROOT, "personas.json");
export const ENV_PATH = join(ROOT, ".env");
export const AUDIT_PATH = join(ROOT, "audit.log");
