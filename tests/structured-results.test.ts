import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createConfiguredServer } from '../src/server.js';
import type { ScryfallCard } from '../src/types/scryfall-api.js';

const bolt = {
  id: 'bolt-en', oracle_id: 'bolt', name: 'Lightning Bolt', lang: 'en',
  scryfall_uri: 'https://scryfall.com/card/m11/149/lightning-bolt', mana_cost: '{R}', cmc: 1,
  type_line: 'Instant', oracle_text: 'Lightning Bolt deals 3 damage to any target.',
  set_name: 'Magic 2011', set: 'm11', collector_number: '149', rarity: 'common',
  legalities: { modern: 'legal', standard: 'not_legal', brawl: 'legal' },
  prices: { usd: '0.83', eur: null, tix: null }, games: ['arena'], color_identity: ['R'],
};
const translated = {
  ...bolt, id: 'bolt-de', lang: 'de', printed_name: 'Blitzschlag',
  scryfall_uri: 'https://scryfall.com/card/m11/149/de/blitzschlag',
};
const reversibleFace = {
  object: 'card_face', name: 'Adrix and Nev, Twincasters', type_line: 'Legendary Creature — Merfolk Wizard',
  mana_cost: '{2}{G}{U}', cmc: 4, oracle_id: 'adrix-oracle', oracle_text: 'Ward {2}', power: '2', toughness: '2',
};
const reversible = {
  object: 'card', id: 'adrix-printing', layout: 'reversible_card', lang: 'en', set: 'sld', collector_number: '1544',
  name: [reversibleFace.name, reversibleFace.name].join(' // '), card_faces: [reversibleFace, reversibleFace],
  scryfall_uri: 'https://scryfall.com/card/sld/1544', color_identity: ['G', 'U'], rarity: 'mythic',
  set_name: 'Secret Lair Drop', legalities: { commander: 'legal' }, prices: { usd: '10.00' }, games: ['paper'],
};

describe('structured tool results through the MCP SDK', () => {
  let client: Client;
  let server: Awaited<ReturnType<typeof createConfiguredServer>>;

  beforeEach(async () => {
    server = await createConfiguredServer();
    Object.assign((server.appServer as unknown as { scryfallClient: object }).scryfallClient, {
      getCard: async ({ lang, identifier }: { lang?: string; identifier: string }) =>
        identifier === 'sld/1544' ? reversible : lang === 'de' ? translated : bolt,
      getRulings: async (id: string) => ({
        url: 'https://api.scryfall.com/cards/' + id + '/rulings', has_more: false,
        entries: [{ source: 'wotc', published_at: '2025-01-01', comment: 'Example ruling.' }],
      }),
      getRandomCard: async () => bolt,
      searchCards: async ({ query }: { query: string }) => {
        const data = query === 'nomatches' ? [] : query === 'layout:reversible_card' ? [reversible] : [bolt, translated];
        return { data, has_more: false, total_cards: data.length };
      },
      getSets: async ({ query }: { query?: string }) => query === 'nomatches' ? [] : [
        { name: 'Magic 2011', code: 'm11', set_type: 'core', card_count: 249, digital: false, icon_svg_uri: 'https://svgs.scryfall.io/sets/m11.svg' },
      ],
    });
    client = new Client({ name: 'output-contract-test', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.sdkServer.connect(b);
    await client.connect(a);
  });

  afterEach(async () => {
    await client.close();
    await server.sdkServer.close();
    await server.appServer.destroy();
  });

  it('keeps localizations distinct in text, JSON, and native MCP output', async () => {
    await client.listTools();
    const args = { query: '!"Lightning Bolt" s:m11', unique: 'prints', include_multilingual: true };
    const text = await client.callTool({ name: 'search_cards', arguments: args });
    const json = await client.callTool({ name: 'search_cards', arguments: { ...args, format: 'json' } });
    const display = (text.content as { text: string }[])[0].text;
    expect(display).toContain('M11 #149 · en');
    expect(display).toContain('M11 #149 · de');
    expect(display).toContain('Blitzschlag');
    const printings: Pick<ScryfallCard, 'id' | 'oracle_id' | 'scryfall_uri' | 'lang' | 'printed_name'>[] = [bolt, translated];
    expect(text.structuredContent).toMatchObject({
      cards: printings.map(({ id, oracle_id, scryfall_uri, lang, printed_name }) =>
        ({ id, oracle_id, scryfall_uri, lang, ...(printed_name && { printed_name }) })),
    });
    expect(json.structuredContent).toEqual(text.structuredContent);
    expect(JSON.parse((json.content as { text: string }[])[0].text)).toEqual(json.structuredContent);
    const detail = await client.callTool({ name: 'get_card', arguments: { identifier: bolt.name, lang: 'de', include_image: false } });
    expect(detail.structuredContent).toMatchObject({ id: 'bolt-de', lang: 'de', printed_name: 'Blitzschlag', legalities: { standard: 'not_legal' } });
    expect(detail.structuredContent).not.toHaveProperty('image_url', expect.any(String));
    expect((detail.content as { text: string }[])[0].text).toContain('M11 #149 · de');
  });

  it('supports reversible printings with characteristics on the faces only', async () => {
    await client.listTools();
    const widget = await client.callTool({ name: 'show_card_search', arguments: { query: 'layout:reversible_card' } });
    expect(widget.structuredContent).toMatchObject({
      cards: [{ typeLine: reversibleFace.type_line, manaCost: reversibleFace.mana_cost }],
    });
    const view = await client.callTool({ name: 'get_card', arguments: { identifier: 'sld/1544' } });
    expect(view.structuredContent).toMatchObject({
      oracle_id: reversibleFace.oracle_id, type_line: reversibleFace.type_line, mana_cost: reversibleFace.mana_cost,
    });
    const batch = await client.callTool({ name: 'batch_card_analysis', arguments: {
      card_list: ['sld/1544'], analysis_type: 'comprehensive',
    } });
    expect(batch.isError).toBeFalsy();
    const text = (batch.content as { text: string }[])[0].text;
    expect(text).toContain('Merfolk: 1 card\n');
    expect(text).toContain('Green: 1 symbol\n');
    expect(text).toContain('4: 1 card\n');
    expect(text).not.toContain('alternative costs');
  });

  it('advertises schemas, validates successful and empty results, and preserves tool errors', async () => {
    const { tools } = await client.listTools();
    const cases = [
      ['analyze_deck_composition', { deck_list: '2 Lightning Bolt (M11) 149 #Burn' }, {
        role_counts: { interaction: 2 },
        synergy: { distinct: 1, linked: 0, cards: [{ name: bolt.name, partners: [] }] },
        pricing: { known_total: 1.66, specified_copies: 2, complete: true, swaps: [] },
        total_cards: 2, recommendations_omitted: false, sections: { mainboard: [{ printing: 'm11/149', tags: ['Burn'] }] },
        cards: [{ id: bolt.id, quantity: 2, roles: ['direct damage'] }],
      }],
      ['batch_card_analysis', { card_list: [bolt.name, bolt.name], format: 'modern', analysis_type: 'comprehensive' }, {
        pricing: { known_total: 1.66, priced: 2 }, legality: { modern: { legal: 2 } },
        composition: { color_symbols: { R: 2 } }, synergy: { types: { instant: 2 } },
      }],
      ['analyze_deck_composition', { format: 'commander', deck_list: 'Commander\nAdrix and Nev, Twincasters (SLD) 1544\nDeck\n99 Lightning Bolt' }, {
        land_estimate: { method: 'karsten', land_count: 35, average_cmc: 1, dedicated_lands: 0 },
        mana_sources: { library_size: 99, pip_counts: { R: 99, G: 1, U: 1 }, trials: 4096 },
      }],
      ['suggest_mana_base', { deck_list: 'Commander\nAdrix and Nev, Twincasters (SLD) 1544\nDeck\nLightning Bolt' }, {
        mana_sources: { listed: 1, land_slots: 0, trials: 0, casting: [], pip_counts: { G: 1, U: 1, R: 1 } },
        verification_query: 't:land ci<=gu f:commander',
      }],
      ['suggest_mana_base', { format: 'commander', color_requirements: 'R', average_cmc: 1, cheap_draw_ramp_count: 0 }, {
        land_count: 35, land_estimate: { method: 'karsten', cheap_draw_ramp_count: 0 },
      }],
      ['suggest_mana_base', { color_requirements: 'BR', format: 'commander', named_lands: true, max_price: 1 }, {
        land_pricing: { known_usd: null, unfilled_slots: 40, max_price: 1 },
        land_recommendations: { duals: [{ count: 4, unfilled: true }] },
      }],
      ['suggest_mana_base', { color_requirements: 'UR' }, {
        land_count: expect.any(Number), land_recommendations: { basics: expect.any(Array) }, verification_query: 't:land ci<=ur',
      }],
      ['search_format_staples', { format: 'modern', limit: 1 }, {
        cards: [{ name: bolt.name, oracle_id: bolt.oracle_id }], recommendations: [bolt.name], sampled: 2,
      }],
      ['search_alternatives', { target_card: bolt.name, direction: 'similar' }, {
        target: { name: bolt.name }, cards: [], recommendations: [],
      }],
      ['find_synergistic_cards', { focus_card: bolt.name, synergy_type: 'combo' }, {
        cards: [], warnings: expect.arrayContaining([expect.stringContaining('Unverified')]),
      }],
      ['get_card', { identifier: bolt.name }, { id: 'bolt-en', lang: 'en' }],
      ['random_card', {}, { id: 'bolt-en' }],
      ['search_cards', { query: 'nomatches' }, { cards: [], has_more: false, total_cards: 0 }],
      ['show_card_search', { query: 'bolt' }, { totalCards: 2 }],
      ['get_card', { identifier: bolt.name, lang: 'de', include_rulings: true }, {
        id: 'bolt-de', rulings: { status: 'complete', url: 'https://api.scryfall.com/cards/bolt-de/rulings',
          entries: [{ source: 'wotc', published_at: '2025-01-01', comment: 'Example ruling.' }] },
      }],
      ['get_card_prices', { card_identifier: bolt.name }, { id: 'bolt-en', fuzzy: false, prices: { usd: '0.83', eur: null } }],
      ['search_sets', { query: 'm11' }, { sets: [{ code: 'm11' }] }],
      ['search_sets', { query: 'nomatches' }, { sets: [] }],
      ['query_rules', { query: 'What does flying do?' }, { results: expect.arrayContaining([expect.objectContaining({ line: '702.9. Flying' })]) }],
      ['query_rules', { query: 'nomatches' }, { results: [], total_matches: 0 }],
      ['validate_brawl_commander', { card_identifier: bolt.name, format: 'brawl' }, { is_valid: false, format_legal: true }],
      ['build_scryfall_query', { natural_query: 'green creature spells' }, { query: 'c:g t:creature is:spell', status: 'generated' }],
      ['build_scryfall_query', { natural_query: 'xyzzyplugh' }, { status: 'unrecognized' }],
    ] as const;
    expect(tools.map(tool => tool.name).sort()).toEqual([...new Set(cases.map(([name]) => name))].sort());
    for (const [name, args, expected] of cases) {
      expect(tools.find(tool => tool.name === name)?.outputSchema, name).toMatchObject({ type: 'object' });
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError, name).toBeFalsy();
      expect(result.structuredContent, name).toMatchObject(expected);
      expect(result.content, name).toMatchObject([{ type: 'text', text: expect.any(String) }]);
    }
    for (const name of new Set(cases.map(([name]) => name))) {
      const args = name === 'random_card' ? { format: 'bogus' } : name === 'search_sets' ? { type: 'bogus' } : {};
      const error = await client.callTool({ name, arguments: args });
      expect(error.isError, name).toBe(true);
      expect(error.structuredContent, name).toBeUndefined();
    }
  });
});
