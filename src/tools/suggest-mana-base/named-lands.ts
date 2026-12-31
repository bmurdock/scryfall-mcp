import { priceObservation, usdCents } from '../../services/card-lookup.js';
import type { ScryfallClient } from '../../services/scryfall-client.js';
import type { ScryfallCard } from '../../types/scryfall-api.js';
import { ValidationError } from '../../types/mcp-types.js';
import { cardTypeLine, isFrontFaceLand } from '../../utils/card-faces.js';
import { cardOracleId } from '../../utils/card-identity.js';
import { fitsIdentity } from '../../utils/commander.js';
import { landSource, type SourceReport } from './sources.js';
import type { LandRecommendation, ManaBaseParams, ManaBaseRecommendations, SuggestManaBaseInput } from './types.js';

const ceilings: Record<string, number> = { budget: 5, moderate: 15, expensive: 50 };

export function validateLandOptions(input: SuggestManaBaseInput, format?: string) {
  const { named_lands, max_price } = input;
  if (named_lands !== undefined && typeof named_lands !== 'boolean') {
    throw new ValidationError('named_lands must be a boolean.');
  }
  if (max_price !== undefined && (!Number.isFinite(max_price) || max_price < 0)) {
    throw new ValidationError('max_price must be a non-negative USD amount.');
  }
  if (max_price !== undefined && named_lands !== true) {
    throw new ValidationError('max_price requires named land recommendations.');
  }
  if ((named_lands || max_price !== undefined) && format !== 'commander') {
    throw new ValidationError('Named land recommendations and max_price require Commander format.');
  }
  return { named_lands, max_price };
}

function eligible(card: ScryfallCard, identity: string, cap: number) {
  if (!isFrontFaceLand(card) || card.legalities?.commander !== 'legal' || !fitsIdentity(card, identity)) return false;
  if (!card.games?.includes('paper') || card.digital || card.oversized || card.nonfoil === false) return false;
  if (!card.set || !card.collector_number || !card.scryfall_uri?.startsWith('https://scryfall.com/card/')) return false;
  const cents = usdCents(card);
  return cents !== undefined && cents / 100 <= cap;
}

function quoted(card: ScryfallCard, count: number, reason: string, produces: string[], tapped: boolean): LandRecommendation {
  return {
    name: card.name, count, reason, produces, tapped, usd: Number(card.prices.usd),
    set: card.set, collector_number: card.collector_number, scryfall_uri: card.scryfall_uri,
    price_fetched_at: priceObservation(card).fetchedAt,
  };
}

function unfilled(name: string, count: number): LandRecommendation {
  return {
    name: 'Unfilled ' + name, count, unfilled: true,
    reason: 'No further verified paper printing with a current USD quote and the required mana or utility in this sample.',
  };
}

function basicRows(slots: LandRecommendation[], cards: ScryfallCard[], identity: string) {
  return slots.map(slot => {
    const card = cards.find(candidate => candidate.name === slot.name && /\bBasic Land\b/.test(cardTypeLine(candidate)));
    if (!card) return unfilled(slot.reason + ' slots', slot.count);
    const source = landSource(card, identity);
    return quoted(card, slot.count, slot.reason, [...source.colors], source.tapped);
  });
}

// produced_mana includes filtering, conditional and restricted abilities.
// Only count direct tap abilities and intrinsic basic land types for new picks.
function directMana(line: string) {
  if (!/^\(?\{T\}(?:, Pay 1 life)?: Add /i.test(line)) return false;
  if (/activate only|spend this mana|only to cast|if you control/i.test(line)) return false;
  if (/any color/i.test(line)) return /any color(?: in your commander's color identity)?\./i.test(line);
  return true;
}

function candidate(card: ScryfallCard, colors: string) {
  const text = card.card_faces?.[0]?.oracle_text ?? card.oracle_text ?? '';
  const direct = text.split('\n').filter(directMana).join('\n');
  const source = landSource({
    ...card, card_faces: undefined, type_line: cardTypeLine(card).split(' // ')[0],
    oracle_text: direct, produced_mana: [],
  }, colors.replace('C', ''));
  const produces = [...source.colors].filter(color => colors.includes(color));
  const tapped = landSource(card, colors).tapped;
  const lifeCost = /pay \d+ life|deals \d+ damage to you/i.test(text);
  const utility = /\bdraw a card|\bscry \d|\bsurveil \d|\bexile target|\bdestroy target|\bcreate (?:a|two)|\bbecomes? a|\bchannel\b/i.test(text);
  return { card, produces, tapped, utility, lifeCost, cents: Math.round(Number(card.prices.usd) * 100) };
}

type Candidate = ReturnType<typeof candidate>;

function chooseNonbasics(pool: Candidate[], slots: number, utility: boolean, coverage: Record<string, number>,
  targets: Record<string, number>) {
  const rows: LandRecommendation[] = [];
  const score = (land: Candidate) => land.produces.reduce((sum, color) =>
    sum + Math.max(0, (targets[color] ?? 0) - coverage[color]), 0);
  while (rows.length < slots) {
    const options = pool.filter(land => utility ? land.utility : land.produces.length >= 2);
    options.sort((a, b) => Number(a.tapped) - Number(b.tapped)
      || score(b) - score(a) || b.produces.length - a.produces.length
      || Number(a.lifeCost) - Number(b.lifeCost)
      || (a.card.edhrec_rank ?? Infinity) - (b.card.edhrec_rank ?? Infinity)
      || a.cents - b.cents || a.card.name.localeCompare(b.card.name));
    const best = options[0];
    if (!best) {
      rows.push(unfilled(utility ? 'utility slots' : 'fixing slots', slots - rows.length));
      break;
    }
    pool.splice(pool.indexOf(best), 1);
    for (const color of best.produces) coverage[color]++;
    const reason = (utility ? 'Utility' : 'Fixing') + ' for ' + best.produces.join('/')
      + (best.tapped ? ' (may enter tapped)' : '')
      + (best.lifeCost ? ' (check life cost or damage)' : '');
    rows.push(quoted(best.card, 1, reason, best.produces, best.tapped));
  }
  return rows;
}

function nonbasicPool(cards: ScryfallCard[], colors: string) {
  const seen = new Set<string>();
  return cards.filter(card => {
    const id = cardOracleId(card);
    if (/\bBasic Land\b/.test(cardTypeLine(card)) || seen.has(card.name) || (id && seen.has(id))) return false;
    seen.add(card.name);
    if (id) seen.add(id);
    return true;
  }).map(card => candidate(card, colors)).filter(land => land.produces.length);
}

export async function nameLands(client: ScryfallClient | undefined, params: ManaBaseParams,
  distribution: Record<string, number>, slots: ManaBaseRecommendations, report?: SourceReport) {
  const nonbasics = (distribution.dual ?? 0) + distribution.utility;
  if (!params.named_lands) return;
  if (!client?.searchCards) throw new ValidationError('Named lands require a Scryfall client.');

  const cap = Math.min(ceilings[params.budget] ?? Infinity, params.max_price ?? Infinity);
  const identity = params.color_requirements.toLowerCase();
  const colors = Object.keys(distribution).filter(key => key.length === 1).join('');
  const { cards, queries } = await searchLands(client, identity, cap, slots.basics.length, nonbasics);
  const recommendations = fillSlots(cards, colors, distribution, slots, report);
  const rows = Object.values(recommendations).flat();
  const unfilledSlots = rows.reduce((sum, row) => sum + (row.unfilled ? row.count : 0), 0);
  const cents = rows.reduce((sum, row) => sum + Math.round((row.usd ?? 0) * 100) * row.count, 0);
  return {
    recommendations,
    pricing: { queries, max_price: Number.isFinite(cap) ? cap : null, known_usd: cents ? cents / 100 : null, unfilled_slots: unfilledSlots },
  };
}

async function searchLands(client: ScryfallClient, identity: string, cap: number, basics: number, nonbasics: number) {
  const base = `t:land ci<=${identity} f:commander game:paper is:nonfoil usd>0 prefer:usd-low`
    + (Number.isFinite(cap) ? ' usd<=' + cap : '');
  const queries: string[] = [];
  const cards: ScryfallCard[] = [];
  if (basics) queries.push(base + ' t:basic');
  if (nonbasics) queries.push(base + ' -t:basic');
  for (const query of queries) {
    const result = await client.searchCards({ query, limit: 175, unique: 'cards', order: 'edhrec' });
    cards.push(...result.data.filter(card => eligible(card, identity, cap)));
  }
  cards.sort((a, b) => Number(a.prices.usd) - Number(b.prices.usd));
  return { cards, queries };
}

function fillSlots(cards: ScryfallCard[], colors: string, distribution: Record<string, number>,
  slots: ManaBaseRecommendations, report?: SourceReport): ManaBaseRecommendations {
  const pool = nonbasicPool(cards, colors);
  const coverage = Object.fromEntries([...colors].map(color => [color, distribution[color] ?? 0]));
  const targets: Record<string, number> = {};
  for (const row of report?.requirements ?? []) targets[row.colors] = Math.max(targets[row.colors] ?? 0, row.target);
  return {
    basics: basicRows(slots.basics, cards, colors),
    duals: chooseNonbasics(pool, distribution.dual ?? 0, false, coverage, targets),
    utility: chooseNonbasics(pool, distribution.utility, true, coverage, targets),
    budget_alternatives: [],
  };
}
