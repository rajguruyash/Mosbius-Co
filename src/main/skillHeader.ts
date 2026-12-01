/**
 * The header (frontmatter) of a Claude Code skill, subagent or command, read the way Claude Code 2.1.330 reads it (its
 * parser was looked at in the program, and the cases tried against it: test/fixtures/skill-headers):
 *   one byte-order mark is dropped; the file starts with `---` and a line end; the header runs to the next `---`,
 *   wherever that stands; it is read as YAML and, if that fails, read again with the values that hold YAML's own signs
 *   quoted and leading tabs turned into spaces. So a key counts however it is written: quoted, escaped, indented, in
 *   braces, tagged or through an alias.
 * On purpose it reads more widely than that: a header after blank lines, one that ends at a line starting `---`, and
 * merge keys count too. Where no reading works, a key counts if its name appears in the header at all.
 */
import { load } from 'js-yaml';

export interface SkillHeader {
  /** Which of the keys asked about the header sets at its top level. */
  found: string[];
  /** Every value the readings give each of them. */
  values: Record<string, unknown[]>;
  /** A header that no reading could take apart, so keys in it are found by name. */
  unreadable: boolean;
}

/** The text of a header, and where it stands in the file: from `start` up to the `---` at `end`. */
export interface HeaderBlock { block: string; start: number; end: number }

/** Every stretch a reader might take for the header, the longest last. */
export function headerBlocks(markdown: string): HeaderBlock[] {
  const open = /^﻿?\s*---\s*\n/.exec(markdown);
  if (!open) return [];
  const rest = markdown.slice(open[0].length);
  const ends = [
    rest.indexOf('---'), // Claude Code: the next `---`, even in the middle of a line
    /^---/m.exec(rest)?.index ?? -1,
    /^---[ \t]*\r?$/m.exec(rest)?.index ?? -1
  ];
  return [...new Set(ends.filter((at) => at >= 0))].sort((a, b) => a - b)
    .map((at) => ({ block: rest.slice(0, at), start: open[0].length, end: open[0].length + at }));
}

const isList = (text: string): boolean => { try { return Array.isArray(load(text)); } catch { return false; } };

/** Claude Code's second try: a plain `name: value` line whose value holds YAML's own signs is quoted; leading tabs become spaces. */
const secondTry = (block: string): string => block.split('\n').map((line) => {
  const match = /^([a-zA-Z_-]+):\s+(\S.*)$/.exec(line);
  if (!match) return line;
  const [, key, value] = match;
  const quoted = (value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"));
  if (quoted || (value.startsWith('[') && value.endsWith(']') && isList(value)) || !/[{}[\]*&#!|>%@`]|: /.test(value)) return line;
  return `${key}: "${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}).join('\n').replace(/^\t+/gm, (tabs) => '  '.repeat(tabs.length));

/** The header as each try reads it (a header that is not a table sets nothing); empty when no try works. */
export function readings(block: string): Record<string, unknown>[] {
  const read: Record<string, unknown>[] = [];
  for (const text of [block, secondTry(block)]) {
    try {
      // `json`: a key written twice is read, the last one counting, as Claude Code accepts it
      const value = load(text, { json: true });
      read.push(value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
    } catch { /* this try cannot read it */ }
  }
  return read;
}

/** Whether `key` appears as a name anywhere in the text, with double-quoted YAML's escapes and line joins undone. */
function mentions(block: string, key: string, flags = ''): boolean {
  const text = block.replace(/\\\r?\n[ \t]*/g, '').replace(/\\x([0-9a-fA-F]{2})|\\u([0-9a-fA-F]{4})|\\U([0-9a-fA-F]{8})/g,
    (_all, x?: string, u?: string, long?: string) => String.fromCodePoint(Math.min(parseInt((x ?? u ?? long) as string, 16), 0x10ffff)));
  return new RegExp(`(?<![A-Za-z0-9_-])${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_-])`, flags).test(text);
}

/** Every top-level key the header sets; where it cannot be read, those of `suspects` named in it, in any case. */
export function headerKeys(markdown: string, suspects: readonly string[]): string[] {
  const keys = new Set<string>();
  for (const { block } of headerBlocks(markdown)) {
    const read = readings(block);
    for (const key of read.length ? read.flatMap((r) => Object.keys(r)) : suspects.filter((s) => mentions(block, s, 'i'))) keys.add(key);
  }
  return [...keys];
}

export function headerSets(markdown: string, keys: readonly string[]): SkillHeader {
  const found = new Set<string>();
  const values: Record<string, unknown[]> = {};
  let unreadable = false;
  for (const { block } of headerBlocks(markdown)) {
    const read = readings(block);
    if (!read.length) unreadable = true;
    for (const key of keys) {
      const setting = read.filter((r) => Object.prototype.hasOwnProperty.call(r, key));
      if (setting.length) (values[key] ??= []).push(...setting.map((r) => r[key]));
      if (setting.length || (!read.length && mentions(block, key))) found.add(key);
    }
  }
  return { found: keys.filter((k) => found.has(k)), values, unreadable };
}
