import { readFileSync, writeFileSync } from "node:fs";
import { PEOPLE_PATH } from "./paths.js";

export interface Person {
  id: string;
  name: string;
  aliases: string[];
  role?: string;
  team?: string;
  notes?: string;
}

interface RegistryFile {
  people: Person[];
}

function read(): RegistryFile {
  const raw = JSON.parse(readFileSync(PEOPLE_PATH, "utf8")) as RegistryFile;
  if (!Array.isArray(raw.people)) return { people: [] };
  return raw;
}

function write(data: RegistryFile): void {
  writeFileSync(PEOPLE_PATH, JSON.stringify(data, null, 2) + "\n", "utf8");
}

export function listPeople(): Person[] {
  return read().people;
}

function norm(value: string): string {
  return value.trim().toLowerCase();
}

export function resolvePerson(query: string): Person | null {
  const q = norm(query);
  const people = read().people;
  for (const p of people) {
    if (p.id === query) return p;
    if (norm(p.name) === q) return p;
    if (p.aliases.some((a) => norm(a) === q)) return p;
  }
  for (const p of people) {
    if (norm(p.name).includes(q)) return p;
    if (p.aliases.some((a) => norm(a).includes(q))) return p;
  }
  return null;
}

export function upsertPerson(person: Person): Person {
  const data = read();
  const idx = data.people.findIndex((p) => p.id === person.id);
  if (idx === -1) {
    data.people.push(person);
  } else {
    data.people[idx] = { ...data.people[idx], ...person };
  }
  write(data);
  return person;
}

export function removePerson(query: string): Person | null {
  const data = read();
  const target = resolvePerson(query);
  if (!target) return null;
  data.people = data.people.filter((p) => p.id !== target.id);
  write(data);
  return target;
}
