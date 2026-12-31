import { CARD_ID, isCardName, usdCents } from '../services/card-lookup.js';
import type { ScryfallClient } from '../services/scryfall-client.js';
import { currentRequestSignal } from '../services/request-context.js';
import { RateLimitError, ScryfallAPIError, ValidationError } from '../types/mcp-types.js';
import type { MagicFormat, ScryfallCard } from '../types/scryfall-api.js';
import { formatPriceEvidence } from '../utils/formatters.js';
import { validateCount } from '../utils/validators.js';
import type { DeckCardEntry } from './deck-list.js';
import { cardOracleId, isSameLogicalCard } from '../utils/card-identity.js';

interface PricedEntry {
  card: ScryfallCard;
  quantity: number;
  cents: number;
  specified: boolean;
  evidence: string;
}

export interface BudgetOptions {
  budget_usd?: number;
  max_card_price?: number;
  swap_limit?: number;
}

export const swapLimit = {
  type: 'integer', minimum: 0, maximum: 5, default: 3,
  description: 'Maximum entries to check for cheaper printings when over a budget or card cap. Zero disables swap searches.',
};

function amount(value: unknown, label: string) {
  if (value === undefined) return;
  if (typeof value !== 'number' || value < 0 || !Number.isSafeInteger(Math.round(value * 100))
    || Math.round(value * 100) / 100 !== value) {
    throw new ValidationError(label + ' must be a non-negative USD amount with at most two decimal places.');
  }
  return value;
}

export function budgetOptions(input: BudgetOptions) {
  return {
    budget_usd: amount(input.budget_usd, 'budget_usd'),
    max_card_price: amount(input.max_card_price, 'max_card_price'),
    swap_limit: validateCount(input.swap_limit, 'Swap limit', swapLimit),
  };
}

function collectQuotes(entries: DeckCardEntry[], cards: Map<string, ScryfallCard>, fuzzy: Set<string>) {
  const priced: PricedEntry[] = [];
  const missing = [];
  let unresolved = 0;
  let uncertain = 0;
  for (const entry of entries) {
    const card = cards.get(entry.printing ?? entry.name);
    if (!card) {
      unresolved += entry.quantity;
      continue;
    }
    if (fuzzy.has(entry.printing ?? entry.name)) {
      uncertain += entry.quantity;
      continue;
    }
    const cents = usdCents(card);
    const specified = !!entry.printing || !isCardName(entry.name);
    const evidence = formatPriceEvidence(card);
    if (cents === undefined) {
      missing.push({ name: card.name, quantity: entry.quantity, evidence, specified });
    } else {
      priced.push({ card, quantity: entry.quantity, cents, specified, evidence });
    }
  }
  return { priced, missing, unresolved, uncertain };
}

type Options = ReturnType<typeof budgetOptions> & { format?: string };

async function cheaperPrinting(client: ScryfallClient, target: PricedEntry, format: MagicFormat, maxPrice?: number) {
  const { card, cents, quantity } = target;
  const limit = Math.min(cents - 1, Math.round((maxPrice ?? Infinity) * 100));
  if (limit < 1) return;
  const oracleId = cardOracleId(card);
  const same = oracleId && CARD_ID.test(oracleId) ? 'oracleid:' + oracleId : '!' + JSON.stringify(card.name);
  const query = [same, 'game:paper', 'is:nonfoil', 'f:' + format, 'usd>0', 'usd<=' + limit / 100].join(' ');
  const { data } = await client.searchCards({ query, order: 'usd', direction: 'asc', unique: 'prints', limit: 175 });
  let best: ScryfallCard | undefined;
  let price = limit + 1;
  for (const other of data) {
    const value = usdCents(other);
    if (value === undefined || value >= price || other.id === card.id || !isSameLogicalCard(card, other)) continue;
    if (!other.set || !other.collector_number || (other.set === card.set && other.collector_number === card.collector_number)) continue;
    if (other.legalities?.[format] !== 'legal' || !other.games?.includes('paper') || other.nonfoil === false
      || other.digital || other.oversized || !other.scryfall_uri?.startsWith('https://scryfall.com/card/')) continue;
    best = other;
    price = value;
  }
  if (!best) return;
  return {
    from: card.name, from_usd: cents / 100, from_evidence: target.evidence, specified: target.specified,
    to: best.name, to_usd: price / 100, to_evidence: formatPriceEvidence(best), scryfall_uri: best.scryfall_uri,
    quantity, savings_usd: (cents - price) * quantity / 100, query, reason: 'Same card, cheaper printing',
  };
}

function swapTargets(priced: PricedEntry[], options: Options, overBudget: boolean) {
  const exceeds = (row: PricedEntry) => row.cents / 100 > (options.max_card_price ?? Infinity);
  return priced.filter(row => exceeds(row) || overBudget)
    .sort((a, b) => Number(exceeds(b)) - Number(exceeds(a)) || b.cents * b.quantity - a.cents * a.quantity)
    .slice(0, options.swap_limit);
}

async function findSwaps(client: ScryfallClient, targets: PricedEntry[], options: Options, excess: number) {
  const swaps: NonNullable<Awaited<ReturnType<typeof cheaperPrinting>>>[] = [];
  const notes: string[] = [];
  if (!targets.length) return { swaps, notes };
  if (!options.format) return { swaps, notes: ['Set format to check legality before suggesting swaps.'] };

  try {
    for (const target of targets) {
      if (excess <= 0 && target.cents / 100 <= (options.max_card_price ?? Infinity)) break;
      const match = await cheaperPrinting(client, target, options.format as MagicFormat, options.max_card_price);
      if (!match) {
        notes.push('No qualifying cheaper printing found for ' + target.card.name + '.');
        continue;
      }
      swaps.push(match);
      excess -= Math.round(match.savings_usd * 100);
    }
  } catch (error) {
    currentRequestSignal()?.throwIfAborted();
    if (!(error instanceof RateLimitError || error instanceof ScryfallAPIError)) throw error;
    notes.push('Swap search interrupted by ' + (error instanceof RateLimitError ? 'a rate limit.' : 'a Scryfall error.'));
  }
  return { swaps, notes };
}

function budgetStatus(budget: number | undefined, complete: boolean, excess: number) {
  if (budget === undefined) return 'not_requested';
  if (excess > 0) return 'over';
  return complete ? 'within' : 'unknown';
}

export async function deckBudget(client: ScryfallClient, entries: DeckCardEntry[],
  cards: Map<string, ScryfallCard>, options: Options, fuzzy: Set<string>) {
  const { priced, missing, unresolved, uncertain } = collectQuotes(entries, cards, fuzzy);
  const { budget_usd, max_card_price } = options;
  const total = priced.reduce((sum, row) => sum + row.cents * row.quantity, 0);
  const copies = priced.reduce((sum, row) => sum + row.quantity, 0);
  const specified = priced.reduce((sum, row) => sum + (row.specified ? row.quantity : 0), 0);
  const complete = !missing.length && !unresolved && !uncertain;
  const excess = budget_usd === undefined ? 0 : Math.max(0, total - Math.round(budget_usd * 100));
  const overCap = priced.filter(row => row.cents / 100 > (max_card_price ?? Infinity));
  const targets = unresolved || uncertain ? [] : swapTargets(priced, options, excess > 0);
  const { swaps, notes } = await findSwaps(client, targets, options, excess);
  const savings = swaps.reduce((sum, swap) => sum + Math.round(swap.savings_usd * 100), 0);
  const pricing = {
    currency: 'usd', known_total: copies ? total / 100 : null, complete, priced: copies, specified_copies: specified,
    estimated_copies: copies - specified, unpriced: missing.reduce((sum, row) => sum + row.quantity, 0),
    unresolved, fuzzy: uncertain, missing, budget_usd, max_card_price, over_budget_by: excess / 100,
    budget_status: budgetStatus(budget_usd, complete, excess),
    projected_over_budget_by: Math.max(0, excess - savings) / 100,
    over_cap: overCap.map(row => ({ name: row.card.name, price: row.cents / 100, quantity: row.quantity })),
    swaps, notes, savings_usd: savings / 100, projected_known_total: copies ? (total - savings) / 100 : null,
  };
  const quotes = priced.map(({ card, quantity, cents, evidence, specified }) =>
    ({ name: card.name, quantity, price: cents / 100, evidence, specified })).sort((a, b) => b.price - a.price);
  const unpriced = missing.map(row => row.name + (row.evidence ? ' (' + row.evidence + ')' : ''));
  return { pricing, quotes, unpriced };
}

export type DeckBudget = Awaited<ReturnType<typeof deckBudget>>;

export function formatBudget(p: DeckBudget['pricing']) {
  const lines = ['**Active deck cost (USD, nonfoil)**'];
  if (p.known_total === null) {
    lines.push('No current USD quotes available.');
  } else {
    const label = p.complete ? 'Estimated total' : 'Known subtotal';
    lines.push(`${label} $${p.known_total.toFixed(2)}. Priced copies: ${p.priced} (${p.specified_copies} requested printings, ${p.estimated_copies} name-based estimates).`);
  }
  if (!p.complete) lines.push(`Incomplete pricing. Copies without quotes: ${p.unpriced}. Unresolved copies: ${p.unresolved}. Fuzzy copies: ${p.fuzzy}. These copies are excluded from the subtotal.`);
  if (p.budget_usd !== undefined) {
    let status = p.complete ? 'Within budget.' : 'Remaining cost unknown.';
    if (p.over_budget_by) status = `At least $${p.over_budget_by.toFixed(2)} over budget.`;
    lines.push(`Budget $${p.budget_usd.toFixed(2)}. ` + status);
  }
  if (p.max_card_price !== undefined) {
    lines.push(`Per-card ceiling $${p.max_card_price.toFixed(2)}. ${p.over_cap.length} quoted entries above it.`);
    for (const row of p.over_cap) lines.push(`• ${row.quantity}x ${row.name} at $${row.price.toFixed(2)} each.`);
  }
  return [...lines, ...formatSwaps(p), ...p.notes].join('\n') + '\n\n';
}

function formatSwaps(p: DeckBudget['pricing']) {
  const lines: string[] = [];
  for (const swap of p.swaps) {
    lines.push(`• ${swap.quantity}x ${swap.from} ($${swap.from_usd.toFixed(2)} each, ${swap.from_evidence}) → [${swap.to}](${swap.scryfall_uri}) ($${swap.to_usd.toFixed(2)} each, ${swap.to_evidence}). ${swap.reason}. Estimated savings $${swap.savings_usd.toFixed(2)}.`);
  }
  if (p.swaps.length && p.projected_known_total !== null) {
    lines.push(`Estimated savings $${p.savings_usd.toFixed(2)}. Projected known subtotal $${p.projected_known_total.toFixed(2)}. Check printing preferences before swapping.`);
  }
  if (p.swaps.length && p.projected_over_budget_by) {
    lines.push(`Still at least $${p.projected_over_budget_by.toFixed(2)} over budget after these swaps.`);
  }
  return lines;
}
