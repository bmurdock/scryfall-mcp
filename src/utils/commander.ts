import type { ScryfallClient } from '../services/scryfall-client.js';
import type { ScryfallCard } from '../types/scryfall-api.js';
import { ValidationError } from '../types/mcp-types.js';
import { validateCardIdentifier } from './validators.js';

export const commanderInput = {
  type: 'string', maxLength: 200, description: 'Exact commander name or printing. Supplies deck identity and defaults format to Commander.',
};

export function normalizeColorIdentity(value: string | undefined): string | undefined {
  if (typeof value !== 'string' || !value.trim()) {
    return undefined;
  }

  const normalized = value.trim().toLowerCase();
  if (normalized === 'c' || normalized === 'colorless') return 'c';

  const namedIdentities: Record<string, string> = {
    white: 'w',
    blue: 'u',
    black: 'b',
    red: 'r',
    green: 'g',
    azorius: 'wu',
    dimir: 'ub',
    rakdos: 'br',
    gruul: 'rg',
    selesnya: 'gw',
    orzhov: 'wb',
    izzet: 'ur',
    golgari: 'bg',
    boros: 'rw',
    simic: 'gu',
    esper: 'wub',
    grixis: 'ubr',
    jund: 'brg',
    naya: 'rgw',
    bant: 'gwu',
    abzan: 'wbg',
    jeskai: 'urw',
    sultai: 'bgu',
    mardu: 'rwb',
    temur: 'gur',
  };

  const colors = new Set<string>();
  for (const word of normalized.split(/[^a-z]+/)) {
    const symbols = Object.hasOwn(namedIdentities, word) ? namedIdentities[word] : word;
    if (!/^[wubrg]+$/.test(symbols)) return undefined;
    for (const color of symbols) colors.add(color);
  }

  return colors.size > 0
    ? [...colors].sort((a, b) => 'wubrg'.indexOf(a) - 'wubrg'.indexOf(b)).join('')
    : undefined;
}

export function identityOf(card: ScryfallCard) {
  if (!Array.isArray(card.color_identity) || card.color_identity.some(color => !/^[WUBRG]$/.test(color))) throw new ValidationError('Card identity unavailable. Specify color_identity.');
  return card.color_identity.join('').toLowerCase() || 'c';
}

export function fitsIdentity(card: ScryfallCard, identity?: string) {
  if (!identity) return true;
  return card.color_identity?.every(color => identity.includes(color.toLowerCase())) ?? false;
}

function deckIdentity(allowed: string, requested: unknown, name: string) {
  if (requested === undefined) return allowed;
  const identity = normalizeColorIdentity(typeof requested === 'string' ? requested : undefined);
  if (!identity || (identity !== 'c' && [...identity].some(color => !allowed.includes(color)))) {
    throw new ValidationError('Requested colors must fit the color identity of ' + name + ' (' + allowed.toUpperCase() + ').');
  }
  return identity;
}

export async function commanderContext(client: ScryfallClient | undefined, args: unknown, mode: 'search' | 'mana' | 'synergy' = 'search') {
  if (!args || typeof args !== 'object' || !('commander' in args) || args.commander === undefined) return { args };
  if (typeof args.commander !== 'string') throw new ValidationError('Commander must be a card name.');
  const identifier = args.commander.trim();
  validateCardIdentifier(identifier);
  if (!client) throw new ValidationError('Commander lookup requires a Scryfall client.');
  const input = args as Record<string, unknown>;
  const format = input.format === undefined ? 'commander' : input.format;
  if (typeof format !== 'string' || !['commander', 'brawl', 'standardbrawl'].includes(format.trim().toLowerCase())) {
    throw new ValidationError('Use commander only with Commander or Brawl formats.');
  }
  const card = await client.getCard({ identifier, match: 'exact' });
  const allowed = identityOf(card);
  const requested = mode === 'mana' ? input.color_requirements : input.color_identity;
  const identity = deckIdentity(allowed, requested, card.name);
  const resolved = { ...input, format: format.trim().toLowerCase() };
  if (mode === 'mana') return { card, args: { ...resolved, color_requirements: identity.toUpperCase() } };
  const focus = mode === 'synergy' && input.focus_card === undefined ? { focus_card: card.name } : {};
  return { card, args: { ...resolved, ...focus, color_identity: identity } };
}
