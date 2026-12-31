import type { Tool } from '@modelcontextprotocol/sdk/types.js';

const text = { type: 'string' };
const integer = { type: 'integer' };
const flag = { type: 'boolean' };
const strings = { type: 'array', items: text };
const prices = { type: 'object', additionalProperties: { type: ['string', 'null'] } };
const legalities = { type: 'object', additionalProperties: text };
const printing = {
  id: text, oracle_id: text, scryfall_uri: text, name: text, printed_name: text,
  lang: text, set: text, collector_number: text,
};
const printingFields = ['id', 'name', 'lang', 'set', 'collector_number', 'scryfall_uri'];

export const cardOutput = {
  type: 'object',
  properties: {
    ...printing, fuzzy: flag, type_line: text, mana_cost: text, oracle_text: text, power: text, toughness: text,
    rarity: text, set_name: text, arena_id: integer, prices, price_fetched_at: text, legalities,
    image_url: text, color_identity: strings, games: strings,
  },
  required: [...printingFields, 'type_line', 'set_name', 'rarity', 'prices', 'legalities'],
} satisfies Tool['outputSchema'];

export const cardDetailOutput = {
  ...cardOutput,
  required: [...cardOutput.required, 'fuzzy'],
  properties: {
    ...cardOutput.properties,
    rulings: {
      type: 'object',
      properties: {
        status: { enum: ['complete', 'partial', 'rate_limited', 'unavailable'] },
        url: text, retry_after_seconds: integer, message: text,
        entries: {
          type: 'array', items: {
            type: 'object',
            properties: { source: { const: 'wotc' }, published_at: text, comment: text },
            required: ['source', 'published_at', 'comment'],
          },
        },
      },
      required: ['status', 'entries', 'message'],
    },
  },
} satisfies Tool['outputSchema'];

export const searchOutput = {
  type: 'object',
  properties: {
    total_cards: integer, has_more: flag, warnings: strings,
    cards: { type: 'array', items: cardOutput },
    page_info: {
      type: 'object', properties: { current_page: integer, total_pages: integer, next_page: text },
      required: ['current_page'],
    },
  },
  required: ['total_cards', 'has_more', 'cards', 'page_info'],
} satisfies Tool['outputSchema'];

export const pricesOutput = {
  type: 'object',
  properties: { ...printing, prices, price_fetched_at: text, currency: text, fuzzy: flag, legalities },
  required: [...printingFields, 'prices', 'currency', 'fuzzy'],
} satisfies Tool['outputSchema'];

export const setsOutput = {
  type: 'object',
  properties: {
    sets: { type: 'array', items: {
      type: 'object',
      properties: { name: text, code: text, type: text, released_at: text, card_count: integer, digital: flag, icon_url: text },
      required: ['name', 'code', 'type', 'card_count', 'digital'],
    } },
  },
  required: ['sets'],
} satisfies Tool['outputSchema'];

export const widgetOutput = {
  type: 'object',
  properties: {
    query: text, totalCards: integer, hasMore: flag,
    cards: { type: 'array', items: {
      type: 'object',
      properties: {
        id: text, name: text, manaCost: text, typeLine: text, set: text, rarity: text,
        imageUrl: text, artist: text, scryfallUrl: text,
      },
      required: ['id', 'name', 'typeLine', 'set', 'rarity', 'scryfallUrl'],
    } },
  },
  required: ['query', 'totalCards', 'hasMore', 'cards'],
} satisfies Tool['outputSchema'];

export const rulesOutput = {
  type: 'object',
  properties: {
    query: text, effective_date: { type: ['string', 'null'] }, total_matches: integer,
    results: { type: 'array', maxItems: 10, items: {
      type: 'object', properties: { line_number: integer, section: text, line: text, context: strings },
      required: ['line_number', 'section', 'line', 'context'],
    } },
  },
  required: ['query', 'effective_date', 'total_matches', 'results'],
} satisfies Tool['outputSchema'];

export const brawlOutput = {
  type: 'object',
  properties: {
    name: text, format: text, color_identity: strings, is_valid: flag, commander_eligible: flag,
    format_legal: flag, arena_available: flag, issues: strings,
  },
  required: ['name', 'format', 'color_identity', 'is_valid', 'commander_eligible', 'format_legal', 'arena_available', 'issues'],
} satisfies Tool['outputSchema'];

export const queryOutput = {
  type: 'object',
  properties: {
    status: { enum: ['generated', 'partial', 'unrecognized'] }, query: text, unmatched: strings,
    confidence: { type: 'number', description: 'Heuristic interpretation confidence' },
    tested: flag, total_cards: integer, alternatives: strings, warning: text,
  },
  required: ['status', 'unmatched', 'confidence', 'tested'],
} satisfies Tool['outputSchema'];

const numeric = { type: 'number' };
const counts = { type: 'object', additionalProperties: integer };
const arrayOf = (items: object) => ({ type: 'array', items });
const recordOf = (properties: Record<string, object>, required = Object.keys(properties)) =>
  ({ type: 'object' as const, properties, required });

const deckCard = recordOf({
  ...printing, roles: strings, game_changer: { type: ['boolean', 'null'] }, oracle_text: text, mana_value: numeric, mana_cost: text,
  type_line: text, color_identity: strings, prices, price_fetched_at: text,
}, ['name', 'roles', 'oracle_text', 'mana_value', 'type_line', 'color_identity']);
const report = { warnings: strings, recommendations: strings };
const batchFields = {
  ...report, analysis_type: text, total_cards: integer,
  cards: arrayOf(recordOf({ ...deckCard.properties, requested_name: text, legalities },
    [...deckCard.required, 'requested_name'])),
};
export const batchOutput = recordOf({
  ...batchFields, format: text, legality: { type: 'object', additionalProperties: counts },
  pricing: recordOf({ currency: text, known_total: { type: ['number', 'null'] }, priced: integer, unpriced: integer }),
  composition: recordOf({ mana_curve: counts, color_symbols: counts, color_identity: counts, multiple_costs: flag }),
  synergy: recordOf({ types: counts, keywords: counts, mechanics: counts }),
}, Object.keys(batchFields));

const candidates = { ...report, cards: arrayOf(deckCard), query: text, sampled: integer, evidence: text };
export const staplesOutput = recordOf({ ...candidates, tier: text, format: text });
export const alternativesOutput = recordOf({ ...candidates, target: deckCard, direction: text, fuzzy: flag });
const synergyFields = {
  ...report, focus_card: text, query_count: integer, failed_searches: integer, filtered_printings: integer,
  cards: arrayOf(recordOf({ ...deckCard.properties, layer: text, query: text, evidence: text },
    [...deckCard.required, 'layer', 'evidence'])),
};
export const synergyOutput = recordOf({ ...synergyFields, focus: deckCard }, Object.keys(synergyFields));

const manaSources = recordOf({
  library_size: integer, listed: integer, land_slots: integer, tapped_slots: integer,
  pip_counts: { type: 'object', additionalProperties: numeric }, omitted_spells: integer,
  requirements: arrayOf(recordOf({
    colors: text, pips: integer, turn: integer, cost: text, sources: integer, untapped: integer,
    target: integer, shortfall: integer,
  })),
  trials: integer, casting: arrayOf(recordOf({ cost: text, turn: integer, probability: numeric })),
  assumptions: strings,
});
const commanderEstimate = recordOf({
  method: { const: 'karsten' }, explanation: text, land_count: integer,
  average_cmc: numeric, cheap_draw_ramp_count: integer, modal_land_credit: numeric,
});
const lands = arrayOf(recordOf({
  name: text, count: integer, reason: text, unfilled: flag, usd: numeric, set: text, collector_number: text,
  scryfall_uri: text, price_fetched_at: text, produces: strings, tapped: flag,
}, ['name', 'count', 'reason']));
const manaFields = {
  ...report, land_count: integer, color_distribution: counts, verification_query: text,
  land_recommendations: recordOf({ basics: lands, duals: lands, utility: lands, budget_alternatives: lands }),
};
export const manaOutput = recordOf({
  ...manaFields,
  land_pricing: recordOf({
    queries: strings, max_price: { type: ['number', 'null'] }, known_usd: { type: ['number', 'null'] }, unfilled_slots: integer,
  }),
  mana_sources: manaSources,
  land_estimate: { anyOf: [
    commanderEstimate,
    recordOf({ method: { const: 'strategy' }, explanation: text, land_count: integer }),
  ] },
}, Object.keys(manaFields));

const row = recordOf({
  name: text, quantity: integer, set: text, printing: text, line: integer, tags: strings, annotations: strings,
}, ['name', 'quantity', 'line', 'tags', 'annotations']);
const rows = arrayOf(row);
const deckPricing = {
  currency: { const: 'usd' }, known_total: { type: ['number', 'null'] }, complete: flag, priced: integer,
  specified_copies: integer, estimated_copies: integer, unpriced: integer, unresolved: integer, fuzzy: integer,
  missing: arrayOf(recordOf({ name: text, quantity: integer, evidence: text, specified: flag })),
  budget_status: { enum: ['not_requested', 'over', 'within', 'unknown'] },
  over_budget_by: numeric, projected_over_budget_by: numeric,
  over_cap: arrayOf(recordOf({ name: text, price: numeric, quantity: integer })),
  savings_usd: numeric, projected_known_total: { type: ['number', 'null'] }, notes: strings,
  swaps: arrayOf(recordOf({
    from: text, from_usd: numeric, from_evidence: text, specified: flag,
    to: text, to_usd: numeric, to_evidence: text, scryfall_uri: text,
    quantity: integer, savings_usd: numeric, query: text, reason: text,
  })),
};
const deckFields = {
  game_changers: arrayOf(recordOf({ name: text, quantity: integer })),
  pricing: recordOf({ ...deckPricing, budget_usd: numeric, max_card_price: numeric }, Object.keys(deckPricing)),
  ...report, requested_cards: integer, total_cards: integer, mana_curve: counts,
  type_breakdown: counts, color_breakdown: counts, rarity_breakdown: counts,
  playable_land_sources: integer, average_cmc: numeric, recommendations_omitted: flag,
  cards: arrayOf(recordOf({ ...deckCard.properties, requested_name: text, quantity: integer, commander: flag },
    [...deckCard.required, 'requested_name', 'quantity', 'commander'])),
  sections: recordOf({ commander: rows, mainboard: rows, sideboard: rows, companion: rows, maybeboard: rows }),
  diagnostics: arrayOf(recordOf({ line: integer, message: text })),
  unresolved: strings, unpriced: strings,
  quotes: arrayOf(recordOf({ name: text, price: numeric, quantity: integer, evidence: text, specified: flag })),
  role_counts: counts,
  synergy: recordOf({
    distinct: integer, linked: integer,
    cards: arrayOf(recordOf({ name: text, partners: strings, reasons: strings, cautions: strings })),
  }),
  key_cards: arrayOf(recordOf({ name: text, reasons: strings })),
};
export const deckOutput = recordOf({
  ...deckFields, format: text, strategy: text,
  mana_sources: manaSources,
  land_estimate: recordOf({ ...commanderEstimate.properties, dedicated_lands: integer }),
}, Object.keys(deckFields));
