import type { ScryfallCard } from '../types/scryfall-api.js';
import { SET_CODE } from '../utils/card-identity.js';
import { ValidationError } from '../types/mcp-types.js';

export interface DeckCardEntry {
  name: string;
  quantity: number;
  printing?: string;
  commander?: boolean;
}

export interface DeckRow extends DeckCardEntry {
  line: number;
  set?: string;
  tags: string[];
  annotations: string[];
}

type Section = 'commander' | 'mainboard' | 'sideboard' | 'companion' | 'maybeboard';
const headers = new Map<string, Section>([
  ['commander', 'commander'], ['commanders', 'commander'], ['commander(s)', 'commander'],
  ['deck', 'mainboard'], ['main', 'mainboard'], ['maindeck', 'mainboard'], ['mainboard', 'mainboard'],
  ['sideboard', 'sideboard'], ['companion', 'companion'], ['companions', 'companion'],
  ['maybeboard', 'maybeboard'], ['maybe', 'maybeboard'], ['considering', 'maybeboard'],
]);

function sectionName(value: string) {
  const label = value.toLowerCase().replace(/^(?:\/\/|#|\[)/, '').replace(/[:\]]$/, '')
    .replace(/\(\d+\)$/, '').replaceAll(/\s/g, '');
  return headers.get(label);
}

// Counted type headings are common in text exports. An unadorned name
// such as "Land Tax" must still go through normal card lookup.
const categories = new Set([
  'creature', 'artifact', 'enchantment', 'planeswalker', 'instant', 'sorcery',
  'sorceries', 'land', 'spell', 'battle',
]);

function categoryHeading(line: string) {
  const heading = /^([a-z]+)(?:\s*\(\d+\)|:)$/i.exec(line)?.[1];
  if (!heading) return undefined;
  const label = heading.toLowerCase();
  return categories.has(label) || categories.has(label.replace(/s$/, '')) ? heading : undefined;
}

function readMetadata(value: string, row: DeckRow) {
  const tags = value.split(/\s#/);
  row.tags.push(...tags.slice(1).map(tag => tag.trim()).filter(Boolean));
  const name = tags[0].replace(/\s(?:\[([^[\]]+)\]|\*([^*]+)\*)/g, (_, category?: string, flag?: string) => {
    if (category) {
      for (const tag of category.split(',')) {
        const [label, ...notes] = tag.split('{');
        if (label.trim()) row.tags.push(label.trim());
        row.annotations.push(...notes.map(note => note.replaceAll('}', '').trim()));
      }
    }
    if (flag) row.annotations.push(flag);
    return '';
  });
  return name.trim();
}

function readQuantity(value: string, line: number) {
  // The leading number belongs to the card when these names appear without a quantity.
  if (/^(?:1996 World Champion|\+2 Mace)(?:\s|$)/i.test(value)) return { quantity: 1, remainder: value };
  const prefix = /^(\d+)x?\s+/i.exec(value);
  const quantity = prefix ? Number.parseInt(prefix[1], 10) : 1;
  if (!Number.isSafeInteger(quantity) || quantity < 1 || /^[+-]?\d+(?:\.\d+)?x?$/i.test(value)
      || /^(?:[+-]\d+|\d+\.\d+)x?\s/i.test(value)) {
    throw new ValidationError('Line ' + line + ': use a positive safe integer quantity followed by a card name.');
  }
  return { quantity, remainder: value.slice(prefix?.[0].length ?? 0) };
}

function parseRow(value: string, line: number): DeckRow {
  const { quantity, remainder } = readQuantity(value, line);
  const row: DeckRow = { line, name: '', quantity, tags: [], annotations: [] };
  const name = readMetadata(remainder, row);
  const suffix = /\s\(([a-z0-9]+)\)(?:\s+([^\s/]+))?$/i.exec(name);
  row.name = suffix ? name.slice(0, suffix.index).trimEnd() : name;
  if (!row.name || /^[#*]/.test(row.name) || row.name.includes('[')) {
    throw new ValidationError('Line ' + line + ': check the card name and close category tags with ].');
  }
  if (suffix) {
    row.set = suffix[1].toLowerCase();
    if (!SET_CODE.test(row.set)) throw new ValidationError('Line ' + line + ': set code must be 3-8 alphanumeric characters.');
    if (suffix[2]) row.printing = row.set + '/' + suffix[2];
  }
  return row;
}

const prefixes = new Map<string, Section>([
  ['sb', 'sideboard'], ['mb', 'mainboard'], ['cmdr', 'commander'], ['cm', 'commander'],
]);

function rowSection(row: DeckRow, current: Section, prefix?: string): Section {
  if (prefix) return prefixes.get(prefix.toLowerCase()) ?? current;
  // A category on an inactive card must never pull it into the analyzed deck.
  if (current !== 'mainboard') return current;
  if (row.annotations.some(flag => /^cmdr$/i.test(flag))) return 'commander';
  return row.tags.map(sectionName).find(Boolean) ?? current;
}

function mergeEntry(entries: Map<string, DeckCardEntry>, row: DeckRow, section: Section) {
  const { name, quantity, printing } = row;
  const key = JSON.stringify([name, printing, section]);
  const entry = entries.get(key) ?? { name, quantity: 0 };
  entry.quantity += quantity;
  if (printing) entry.printing = printing;
  if (section === 'commander') entry.commander = true;
  entries.set(key, entry);
}

function* deckLines(deckList: string) {
  let about = false;
  for (const [index, raw] of deckList.split(/\r\n?|\n/).entries()) {
    const line = raw.trim();
    if (!line) continue;
    if (/^about$/i.test(line)) {
      about = true;
      continue;
    }
    if (about && /^name\s/i.test(line)) continue;
    about = false;
    if (/^(?:#|\/\/)/.test(line) && !sectionName(line)) continue;
    yield { line, number: index + 1 };
  }
}

export function parseDeckList(deckList: string) {
  const sections: Record<Section, DeckRow[]> = {
    commander: [], mainboard: [], sideboard: [], companion: [], maybeboard: [],
  };
  const diagnostics: { line: number; message: string }[] = [];
  const entries = new Map<string, DeckCardEntry>();
  let current: Section = 'mainboard';
  let category: string | undefined;
  for (const { line, number } of deckLines(deckList)) {
    const header = sectionName(line);
    if (header) {
      current = header;
      category = undefined;
      continue;
    }
    const heading = categoryHeading(line);
    if (heading) {
      category = heading;
      continue;
    }
    const prefix = /^(sb|mb|cmdr|cm):\s*/i.exec(line);
    const row = parseRow(line.slice(prefix?.[0].length ?? 0), number);
    if (category && !prefix && !row.tags.includes(category)) row.tags.push(category);
    const section = rowSection(row, current, prefix?.[1]);
    sections[section].push(row);
    if (section !== 'mainboard' && section !== 'commander') continue;
    if (row.set && !row.printing) {
      diagnostics.push({ line: row.line, message: 'Set only. Add a collector number for an exact printing. Using name lookup.' });
    }
    mergeEntry(entries, row, section);
  }
  return { sections, diagnostics, entries: [...entries.values()] };
}

export function parseDeckListEntries(deckList: string) {
  return parseDeckList(deckList).entries;
}

export const MAX_DECK_LIST_BYTES = 64 * 1024;

export function matchesPrintingName(card: ScryfallCard, name: string): boolean {
  const normalize = (value: string) => value.toLowerCase().replaceAll('’', "'")
    .split(/\/{2,}/).map(face => face.trim()).join(' // ');
  const expected = normalize(name);
  return [card, ...card.card_faces ?? []].some(face =>
    normalize(face.name) === expected || (face.printed_name && normalize(face.printed_name) === expected));
}
