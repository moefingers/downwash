// Rules in one file that say mostly the same thing say it once. Two badges that differ in colour
// share a selector list for what they share, and each keeps what's its own. Nothing else about
// them changes, so no name is needed and no element moves.

import { conditionKey, type Decl, type Entry } from "../css/cascade.ts";
import { compress } from "../css/longhands.ts";

/** A rule to print: one class, or several sharing a block. */
export interface Block {
  names: string[];
  entries: Entry[];
}

export interface Factorable {
  id: string;
  entries: Entry[];
}

function atomKey(entry: Entry, decl: Decl): string {
  return JSON.stringify([entry.subject, conditionKey(entry), decl.prop, decl.value]);
}

function atoms(entries: Entry[]): Set<string> {
  const out = new Set<string>();
  for (const entry of entries) for (const decl of entry.decls) out.add(atomKey(entry, decl));
  return out;
}

/** The entries limited to some atoms, or to everything but them. */
function pick(entries: Entry[], keep: (key: string) => boolean): Entry[] {
  const out: Entry[] = [];
  for (const entry of entries) {
    const decls = entry.decls.filter((decl) => keep(atomKey(entry, decl)));
    if (decls.length > 0) out.push({ ...entry, decls });
  }
  return out;
}

/** How many lines a set of entries prints as: what a reader weighs. */
function lines(entries: Entry[]): number {
  return entries.reduce((total, entry) => total + compress(new Map(entry.decls.map(({ prop, value }) => [prop, value]))).length, 0);
}

export interface FactorOptions {
  /** A shared block must be at least this many lines. */
  minShared?: number;
  /** And at least this share of each rule that joins it. */
  minShare?: number;
}

/** Rules that share a block: its members, in print order, and the declarations they share. */
export interface FactorGroup {
  names: string[];
  shared: Set<string>;
}

/**
 * Blocks in print order. A group's shared block goes where its first member stood, and each member
 * keeps what's left of it where it stood, so anything that came between still comes between.
 */
export function factor(rules: Factorable[], options: FactorOptions = {}): Block[] {
  return factorWith(rules, factorGroups(rules, options));
}

/** The groups worth a shared block, each rule in one at most. */
export function factorGroups(rules: Factorable[], options: FactorOptions = {}): FactorGroup[] {
  const { minShared = 5, minShare = 0.6 } = options;
  const taken = new Set<string>();
  const groups: FactorGroup[] = [];
  for (let i = 0; i < rules.length; i++) {
    const first = rules[i]!;
    if (taken.has(first.id)) continue;
    let shared = atoms(first.entries);
    const members = [first];
    if (lines(first.entries) < minShared) continue;
    for (let j = i + 1; j < rules.length; j++) {
      const other = rules[j]!;
      if (taken.has(other.id)) continue;
      const theirs = atoms(other.entries);
      const next = new Set([...shared].filter((key) => theirs.has(key)));
      if (next.size === 0) continue;
      const nextLines = lines(pick(first.entries, (key) => next.has(key)));
      if (nextLines < minShared) continue;
      const enough = [...members, other].every((member) => nextLines >= minShare * lines(member.entries));
      if (!enough) continue;
      shared = next;
      members.push(other);
    }
    if (members.length < 2) continue;
    for (const member of members) taken.add(member.id);
    groups.push({ names: members.map((member) => member.id), shared });
  }
  return groups;
}

/** Blocks in print order with only these groups sharing a block; every other rule prints whole. */
export function factorWith(rules: Factorable[], groups: FactorGroup[]): Block[] {
  const sharedAt = new Map<string, FactorGroup>();
  const remove = new Map<string, Set<string>>();
  for (const group of groups) {
    sharedAt.set(group.names[0]!, group);
    for (const name of group.names) remove.set(name, group.shared);
  }
  const blocks: Block[] = [];
  for (const rule of rules) {
    const group = sharedAt.get(rule.id);
    if (group) blocks.push({ names: group.names, entries: pick(rule.entries, (key) => group.shared.has(key)) });
    const gone = remove.get(rule.id);
    const own = gone ? pick(rule.entries, (key) => !gone.has(key)) : rule.entries;
    if (own.length > 0) blocks.push({ names: [rule.id], entries: own });
  }
  return blocks;
}
