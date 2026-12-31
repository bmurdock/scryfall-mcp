import { recordCardFetch } from "../src/services/card-lookup.js";
import { describe, expect, it, vi } from "vitest";
import { FindSynergisticCardsTool } from "../src/tools/find-synergistic-cards.js";
import { buildSynergyQueries } from "../src/tools/find-synergistic-cards/query-builder.js";
import { formatResultsWithSynergyExplanations } from "../src/tools/find-synergistic-cards/result-formatter.js";
import { RateLimitError, ScryfallAPIError } from "../src/types/mcp-types.js";
import type { SynergyCard, SynergyQuery } from "../src/tools/find-synergistic-cards/types.js";
import type { ScryfallCard } from "../src/types/scryfall-api.js";

function createCard(
  id: string,
  layer?: SynergyCard["_synergy_layer"],
  overrides: Partial<SynergyCard> = {}
): SynergyCard {
  return {
    object: "card",
    id,
    oracle_id: `${id}-oracle`,
    name: `Card ${id.toUpperCase()}`,
    lang: "en",
    released_at: "2024-01-01",
    uri: `https://api.scryfall.com/cards/${id}`,
    scryfall_uri: `https://scryfall.com/card/tst/${id}`,
    layout: "normal",
    highres_image: false,
    image_status: "missing",
    cmc: 2,
    type_line: "Artifact",
    colors: [],
    color_identity: [],
    keywords: [],
    legalities: {
      standard: "legal",
      future: "legal",
      historic: "legal",
      timeless: "legal",
      gladiator: "legal",
      pioneer: "legal",
      modern: "legal",
      legacy: "legal",
      pauper: "legal",
      vintage: "legal",
      penny: "legal",
      commander: "legal",
      oathbreaker: "legal",
      standardbrawl: "legal",
      brawl: "legal",
      competitivebrawl: "legal",
      tlr: "legal",
      alchemy: "legal",
      paupercommander: "legal",
      duel: "legal",
      oldschool: "legal",
      premodern: "legal",
      predh: "legal",
    },
    games: ["paper"],
    reserved: false,
    foil: false,
    nonfoil: true,
    finishes: ["nonfoil"],
    oversized: false,
    promo: false,
    reprint: false,
    variation: false,
    set_id: "set-id",
    set: "tst",
    set_name: "Test Set",
    set_type: "expansion",
    set_uri: "https://api.scryfall.com/sets/tst",
    set_search_uri: "https://api.scryfall.com/cards/search?q=e%3Atst",
    scryfall_set_uri: "https://scryfall.com/sets/tst",
    rulings_uri: `https://api.scryfall.com/cards/${id}/rulings`,
    prints_search_uri: `https://api.scryfall.com/cards/search?order=released&q=oracleid%3A${id}-oracle&unique=prints`,
    collector_number: id,
    digital: false,
    rarity: "rare",
    border_color: "black",
    frame: "2015",
    full_art: false,
    textless: false,
    booster: true,
    story_spotlight: false,
    prices: {},
    related_uris: {},
    _synergy_layer: layer,
    ...overrides,
  };
}

function makeCard(overrides: Partial<ScryfallCard>): ScryfallCard {
  return {
    ...createCard("focus"),
    ...overrides,
  };
}

describe("buildSynergyQueries", () => {
  it.each([
    ["Clarion Conqueror", 3, "3", "3", 'o:"haste"'],
    ["Darksteel Colossus", 11, "11", "11", 'o:"defender"'],
  ] as const)("avoids inferring an archetype from stats on either printing of %s", (name, cmc, power, toughness, expected) => {
    const stats = { name, type_line: "Creature", cmc, power, toughness };
    const face = { object: "card_face" as const, ...stats };
    const params = { focus_card: name, synergy_type: "archetype", include_lands: true, arena_only: false };
    const regular = buildSynergyQueries(makeCard(stats), params);
    const reversible = buildSynergyQueries(makeCard({
      name: name + " // " + name, layout: "reversible_card", type_line: undefined, cmc: undefined, card_faces: [face, face],
    }), params);
    expect(regular.join(" ")).not.toContain(expected);
    expect(reversible).toEqual(regular);
  });

  it("renders semantic patterns as Oracle regular expressions and ordinary symbols as literals", () => {
    const queries = buildSynergyQueries(makeCard({
      oracle_text: "Sacrifice a creature. Mill three cards. Put a +1/+1 counter on target creature.",
    }), { focus_card: "Card FOCUS", format: "commander", include_lands: true, arena_only: false });
    expect(queries).toContain('legal:commander ci:c o:/whenever.*is sacrificed/');
    expect(queries).toContain('legal:commander ci:c o:/graveyard.*battlefield/');
    expect(queries).toContain('legal:commander ci:c o:"+1/+1 counter"');
    expect(queries.some(q => q.includes('.*') && q.includes('o:"'))).toBe(false);
  });

  it("builds Sanar-style fallback queries from oracle text and creature types", () => {
    const params = {
      focus_card: "Sanar, Unfinished Genius",
      synergy_type: "theme",
      format: "brawl",
      include_lands: true,
      arena_only: true,
    };
    const queries = buildSynergyQueries(makeCard({
      name: "Sanar, Unfinished Genius // Wild Idea",
      layout: "prepare",
      type_line: "Legendary Creature — Goblin Sorcerer // Sorcery",
      card_faces: [
        { object: "card_face", name: "Sanar, Unfinished Genius", type_line: "Legendary Creature — Goblin Sorcerer",
          oracle_text: "Sanar enters prepared.\n{T}: Create a Treasure token. Activate only if you've cast an instant or sorcery spell this turn." },
        { object: "card_face", name: "Wild Idea", type_line: "Sorcery", oracle_text: "Search your library for an instant or sorcery card." },
      ],
      color_identity: ["U", "R"],
    }), params);

    expect(queries).toContain('legal:brawl game:arena ci<=ur o:"instant or sorcery"');
    expect(queries).toContain('legal:brawl game:arena ci<=ur o:Treasure');
    expect(queries).toContain('legal:brawl game:arena ci<=ur t:goblin');
    expect(queries).toContain('legal:brawl game:arena ci<=ur t:wizard');
    expect(queries.every(query => query.includes('ci<=ur'))).toBe(true);
  });

  it("applies explicit color identity constraints to theme-only synergy queries", () => {
    const params = {
      focus_card: "instant sorcery treasure",
      synergy_type: "theme",
      format: "brawl",
      include_lands: false,
      arena_only: true,
      color_identity: "UR",
    };

    const queries = buildSynergyQueries(null, params);

    expect(queries.length).toBeGreaterThan(0);
    expect(queries.every(query => query.startsWith('legal:brawl -t:land game:arena ci<=ur '))).toBe(true);
  });

  it("leaves theme-only searches unrestricted when no color identity is supplied", () => {
    const queries = buildSynergyQueries(null, {
      focus_card: "artifact token theme",
      include_lands: true,
      arena_only: false,
    });

    expect(queries).not.toHaveLength(0);
    expect(queries.every(query => !query.includes("ci:"))).toBe(true);
  });

  it("restricts a colorless focus card to colorless identities instead of leaving results unrestricted", () => {
    const params = {
      focus_card: "Karn, the Great Creator",
      format: "standardbrawl",
      include_lands: true,
      arena_only: false,
    };

    const queries = buildSynergyQueries(makeCard({
      name: "Karn, the Great Creator",
      type_line: "Legendary Planeswalker — Karn",
      color_identity: [],
    }), params);

    expect(queries).not.toHaveLength(0);
    expect(queries.every(query => query.includes('ci:c'))).toBe(true);
  });

  it.each(["C", "colorless"])('supports explicit colorless identity %s', colorIdentity => {
    const queries = buildSynergyQueries(null, {
      focus_card: "artifact theme",
      include_lands: true,
      arena_only: false,
      color_identity: colorIdentity,
    });

    expect(queries).not.toHaveLength(0);
    expect(queries.every(query => query.includes('ci:c'))).toBe(true);
  });
});

describe("FindSynergisticCardsTool", () => {
  it("does not use a fuzzy match's colors to constrain an explicit theme", async () => {
    const focus = makeCard({ name: "Treasure Mage", color_identity: ["U"] });
    const red = createCard("maker", undefined, { color_identity: ["R"] });
    const searchCards = vi.fn(async () => ({ data: [red] }));
    const tool = new FindSynergisticCardsTool({ getCard: async () => focus, searchCards } as never);
    const args = { focus_card: "Treasure", synergy_type: "theme", limit: 1 };
    const result = await tool.execute(args);
    expect(searchCards).toHaveBeenCalledWith(expect.objectContaining({ query: 'o:"Treasure"' }));
    expect(result.content[0].text).toContain(red.name);
    const restricted = await tool.execute({ ...args, color_identity: "U" });
    expect(restricted.content[0].text).not.toContain(red.name);
  });

  it("searches the requested theme before a fuzzy card match can fill the limit", async () => {
    const focus = makeCard({ name: "Treasure Mage", type_line: "Creature — Human Wizard", color_identity: ["U"] });
    const searchCards = vi.fn(async ({ query }: { query: string }) => ({
      data: [createCard(query.includes('o:"Treasure"') ? "treasure-maker" : "unrelated-wizard")],
    }));
    const tool = new FindSynergisticCardsTool({ getCard: async () => focus, searchCards } as never);
    const result = await tool.execute({ focus_card: "Treasure", synergy_type: "theme", limit: 1 });
    expect(searchCards).toHaveBeenCalledTimes(1);
    expect(searchCards.mock.calls[0][0].query).toContain('o:"Treasure"');
    expect(result.content[0].text).toContain("Card TREASURE-MAKER");
    expect(result.content[0].text).toContain("Thematic Support");
    expect(result.content[0].text).not.toContain("UNRELATED-WIZARD");
  });

  it("keeps partial theme hits even if unrelated Wizards would outrank them", async () => {
    const focus = makeCard({ name: "Treasure Mage", type_line: "Creature — Human Wizard" });
    const searchCards = vi.fn(async ({ query }: { query: string }) => ({
      data: query.includes("t:wizard")
        ? [createCard("wizard-one"), createCard("wizard-two")]
        : [createCard("treasure-maker")],
    }));
    const tool = new FindSynergisticCardsTool({ getCard: async () => focus, searchCards } as never);
    const result = await tool.execute({ focus_card: "Treasure", synergy_type: "theme", limit: 2 });
    expect(result.content[0].text).toContain("Card TREASURE-MAKER");
    expect(result.content[0].text).not.toContain("Card WIZARD");
  });

  it("keeps Oracle-derived candidates as a fallback when the theme has no hits", async () => {
    const focus = makeCard({ name: "Treasure Mage", type_line: "Creature — Human Wizard" });
    const searchCards = vi.fn(async ({ query }: { query: string }) => ({
      data: query.includes("t:wizard") ? [createCard("wizard")] : [],
    }));
    const tool = new FindSynergisticCardsTool({ getCard: async () => focus, searchCards } as never);
    const result = await tool.execute({ focus_card: "Treasure", synergy_type: "theme", limit: 1 });
    expect(searchCards.mock.calls[0][0].query).toContain('o:"Treasure"');
    expect(result.content[0].text).toContain("Card WIZARD");
  });

  it("preserves a separate fallback budget when a theme fills the primary query cap", async () => {
    const focus = makeCard({ name: "Treasure Mage", type_line: "Creature — Human Wizard" });
    const searchCards = vi.fn(async ({ query }: { query: string }) => ({
      data: query.endsWith("t:wizard") ? [createCard("wizard")] : [],
    }));
    const tool = new FindSynergisticCardsTool({ getCard: async () => focus, searchCards } as never);
    const result = await tool.execute({
      focus_card: "artifact token graveyard counter", synergy_type: "theme", limit: 1,
    });
    expect(result.content[0].text).toContain("Card WIZARD");
    expect(searchCards).toHaveBeenCalledTimes(16);
    expect(result.structuredContent?.query_count).toBe(16);
    expect(searchCards.mock.calls[15][0].query).toMatch(/t:wizard$/);
  });

  it("reports attempted searches and preserves quote timestamps without mutating cached cards", async () => {
    const focus = makeCard({ name: "Focus", oracle_text: "Flying, trample, haste" });
    const candidate = createCard("eligible");
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2023-10-20T00:00:00Z"));
    recordCardFetch(candidate);
    clock.mockRestore();
    const searchCards = vi.fn(async () => ({ data: [candidate] }));
    const tool = new FindSynergisticCardsTool({ getCard: async () => focus, searchCards } as never);
    const result = await tool.execute({ focus_card: "Focus", limit: 1 });
    expect(searchCards).toHaveBeenCalledTimes(1);
    expect(result.structuredContent).toMatchObject({
      query_count: 1, cards: [{ name: candidate.name, price_fetched_at: "2023-10-20T00:00:00.000Z" }],
    });
    expect(result.structuredContent?.cards[0].prices).toEqual({});
    expect(result.content[0].text).not.toContain("💰");
    expect(candidate).not.toHaveProperty("_synergy_query");
  });

  it("counts only eligible logical cards toward the limit and stops as soon as it is met", async () => {
    const focus = makeCard({ name: "Focus", oracle_text: "Flying, trample, haste" });
    const searchCards = vi.fn()
      .mockResolvedValueOnce({ data: [
        createCard("variant", undefined, { name: "Translated Focus", oracle_id: focus.oracle_id, games: ["arena"] }),
        createCard("a", undefined, { games: ["arena"] }),
        createCard("a2", undefined, { oracle_id: "a-oracle", games: ["arena"] }),
        createCard("paper", undefined, { games: ["paper"], oracle_id: "b-oracle" }),
      ] })
      .mockResolvedValueOnce({ data: [createCard("b", undefined, { games: ["arena"] })] });
    const tool = new FindSynergisticCardsTool({ getCard: async () => focus, searchCards } as never);
    const result = await tool.execute({ focus_card: "Focus", limit: 2, arena_only: true });
    expect(searchCards).toHaveBeenCalledTimes(2);
    expect(result.content[0].text).toContain("Card A");
    expect(result.content[0].text).toContain("Card B");
    expect(result.content[0].text).not.toMatch(/Translated Focus|Card A2|Card PAPER/);
  });

  it("falls back when all primary theme results are ineligible and keeps looking past rejected hits", async () => {
    const offColor = createCard("red", undefined, { color_identity: ["R"] });
    const searchCards = vi.fn(async ({ query }: { query: string }) => ({
      data: query.endsWith("o:create") ? [createCard("valid")] : [offColor],
    }));
    const tool = new FindSynergisticCardsTool({
      getCard: vi.fn().mockRejectedValue(new ScryfallAPIError("not found", 404)),
      searchCards,
    } as never);
    const result = await tool.execute({ focus_card: "token", color_identity: "U", limit: 1 });
    expect(result.content[0].text).toContain("Card VALID");
    expect(result.content[0].text).toContain("Filtered 1 cards");
    expect(result.content[0].text).not.toContain("Card RED");
  });

  it.each([
    ["Thematic Support", "Thematic support card", null],
    ["Mechanical Synergies", "Mechanical synergy match", makeCard({ type_line: "Creature", oracle_text: "Flying" })],
  ] as const)("attributes the first hit to %s", async (heading, explanation, focus) => {
    const tool = new FindSynergisticCardsTool({
      getCard: focus ? vi.fn().mockResolvedValue(focus) : vi.fn().mockRejectedValue(new ScryfallAPIError("not found", 404)),
      searchCards: async () => ({ data: [createCard("first")] }),
    } as never);
    const result = await tool.execute({ focus_card: focus?.name ?? "artifact token", limit: 1 });
    expect(result.content[0].text).toContain(heading);
    expect(result.content[0].text).toContain(explanation);
    expect(result.content[0].text).not.toContain("Strategic Synergies");
  });

  it("deduplicates and caps query candidates before execution", () => {
    const tool = new FindSynergisticCardsTool({} as never);
    const prioritizeQueries = (tool as unknown as {
      prioritizeQueries: (queries: SynergyQuery[], maxQueries: number) => SynergyQuery[];
    }).prioritizeQueries.bind(tool);

    expect(prioritizeQueries([
      { query: " q:a ", layer: "semantic" }, { query: "q:a", layer: "exact" },
      { query: "q:b", layer: "exact" }, { query: "q:c", layer: "thematic" },
    ], 2)).toEqual([{ query: "q:a", layer: "semantic" }, { query: "q:b", layer: "exact" }]);
  });

  it("uses a larger first-query budget because synergy searches are serialized", () => {
    const tool = new FindSynergisticCardsTool({} as never);

    expect(
      (tool as unknown as {
        getPerQueryLimit: (
          queryIndex: number,
          targetUniqueResults: number,
          currentUniqueResults: number
        ) => number;
      }).getPerQueryLimit(0, 15, 0)
    ).toBe(20);
  });

  it("shrinks later query budgets to the remaining unique-result need", () => {
    const tool = new FindSynergisticCardsTool({} as never);

    expect(
      (tool as unknown as {
        getPerQueryLimit: (
          queryIndex: number,
          targetUniqueResults: number,
          currentUniqueResults: number
        ) => number;
      }).getPerQueryLimit(2, 15, 11)
    ).toBe(8);
  });

  it("shares slots across searches even when the first query fills the limit", async () => {
    const searchCards = vi.fn().mockResolvedValueOnce({
      object: "list",
      total_cards: 2,
      has_more: false,
      data: [createCard("a"), createCard("b")],
    }).mockResolvedValueOnce({ data: [createCard("a"), createCard("c")] });

    const tool = new FindSynergisticCardsTool({
      getCard: vi.fn().mockRejectedValue(new ScryfallAPIError("not found", 404, "not_found")),
      searchCards,
    } as never);

    const result = await tool.execute({ focus_card: "artifact token theme", limit: 2 });

    expect(searchCards).toHaveBeenCalledTimes(2);
    expect(result.content[0].text).toContain("**Card A**");
    expect(result.content[0].text).toContain("**Card C**");
    expect(result.content[0].text).not.toContain("**Card B**");
  });

  it("adds a partial-failure note when some search queries fail", async () => {
    const searchCards = vi
      .fn()
      .mockRejectedValueOnce(new Error("temporary outage"))
      .mockResolvedValue({
        object: "list",
        total_cards: 1,
        has_more: false,
        data: [createCard("ok-card")],
      });

    const tool = new FindSynergisticCardsTool({
      getCard: vi.fn().mockRejectedValue(new ScryfallAPIError("not found", 404, "not_found")),
      searchCards,
    } as never);

    const result = await tool.execute({ focus_card: "artifact token theme", limit: 2 });

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain("Some Scryfall searches failed");
  });

  it("fails fast on rate-limit errors instead of treating them as partial synergy misses", async () => {
    const searchCards = vi.fn().mockRejectedValue(new RateLimitError("Rate limit exceeded", 7));

    const tool = new FindSynergisticCardsTool({
      getCard: vi.fn().mockRejectedValue(new ScryfallAPIError("not found", 404, "not_found")),
      searchCards,
    } as never);

    const result = await tool.execute({ focus_card: "artifact token theme", limit: 2 });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Rate limit exceeded");
    expect(result.content[0].text).toContain("Retry after 7s");
  });

  it("does not emit duplicate cards when multiple queries return the same card id", async () => {
    const duplicateCard = createCard("same-id");
    const searchCards = vi
      .fn()
      .mockResolvedValueOnce({
        object: "list",
        total_cards: 1,
        has_more: false,
        data: [duplicateCard],
      })
      .mockResolvedValueOnce({
        object: "list",
        total_cards: 1,
        has_more: false,
        data: [duplicateCard],
      })
      .mockResolvedValue({
        object: "list",
        total_cards: 0,
        has_more: false,
        data: [],
      });

    const tool = new FindSynergisticCardsTool({
      getCard: vi.fn().mockRejectedValue(new ScryfallAPIError("not found", 404, "not_found")),
      searchCards,
    } as never);

    const result = await tool.execute({ focus_card: "artifact token theme", limit: 3 });
    const duplicateMentions = (result.content[0].text.match(/Card SAME-ID/g) || []).length;
    expect(result.isError).toBeUndefined();
    expect(duplicateMentions).toBe(1);
  });

  it("filters off-color, non-Arena, and format-illegal synergy results before formatting", async () => {
    const allowed = createCard("allowed", "semantic", {
      name: "Allowed Izzet Card",
      color_identity: ["U", "R"],
      games: ["arena"],
    });
    const offColor = createCard("off-color", "semantic", {
      name: "Off Color Card",
      color_identity: ["B"],
      games: ["arena"],
    });
    const nonArena = createCard("non-arena", "semantic", {
      name: "Non Arena Card",
      color_identity: ["U"],
      games: ["paper"],
    });
    const illegal = createCard("illegal", "semantic", {
      name: "Illegal Card",
      color_identity: ["R"],
      games: ["arena"],
      legalities: {
        ...createCard("legality-source").legalities,
        brawl: "not_legal",
      },
    });
    const searchCards = vi.fn().mockResolvedValueOnce({
      object: "list",
      total_cards: 4,
      has_more: false,
      data: [allowed, offColor, nonArena, illegal],
    });

    const tool = new FindSynergisticCardsTool({
      getCard: vi.fn().mockRejectedValue(new ScryfallAPIError("not found", 404, "not_found")),
      searchCards,
    } as never);

    const result = await tool.execute({
      focus_card: "instant sorcery treasure",
      format: "brawl",
      arena_only: true,
      color_identity: "UR",
      limit: 5,
    });

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain("Allowed Izzet Card");
    expect(result.content[0].text).not.toContain("Off Color Card");
    expect(result.content[0].text).not.toContain("Non Arena Card");
    expect(result.content[0].text).not.toContain("Illegal Card");
    expect(result.content[0].text).toContain(
      "Filtered 3 cards that did not match legality, Arena, or color-identity constraints."
    );
  });

  it("filters colored cards for a colorless focus card while leaving theme searches unrestricted", async () => {
    const colorlessFocus = makeCard({
      name: "Karn, the Great Creator",
      type_line: "Legendary Planeswalker — Karn",
      color_identity: [],
    });
    const colorlessCandidate = createCard("colorless-candidate", "semantic", { name: "Colorless Candidate" });
    const coloredCandidate = createCard("colored-candidate", "semantic", {
      name: "Colored Candidate",
      color_identity: ["U"],
    });
    const searchCards = vi.fn().mockResolvedValue({
      object: "list",
      total_cards: 2,
      has_more: false,
      data: [colorlessCandidate, coloredCandidate],
    });
    const tool = new FindSynergisticCardsTool({
      getCard: vi.fn().mockResolvedValue(colorlessFocus),
      searchCards,
    } as never);

    const args = { focus_card: "Karn, the Great Creator", limit: 2 };
    for (const format of [undefined, "modern"]) {
      const open = await tool.execute({ ...args, format });
      expect(open.content[0].text).toContain("Colored Candidate");
      expect(searchCards.mock.calls.at(-1)?.[0].query).not.toContain("ci:");
    }
    const result = await tool.execute({ ...args, format: "commander" });

    expect(result.content[0].text).toContain("Colorless Candidate");
    expect(result.content[0].text).not.toContain("Colored Candidate");
    expect(result.content[0].text).toContain("Filtered 1 cards");
  });
});

describe("Oracle evidence for synergy candidates", () => {
  const upkeep = createCard("ring", "semantic", {
    name: "The One Ring", oracle_text: "At the beginning of your upkeep, you lose 1 life for each burden counter on The One Ring.",
  });
  const params = { include_lands: false, arena_only: false, synergy_type: "mechanic" };

  it.each([
    ["Obeka, Brute Chronologist", "{T}: The player whose turn it is may end the turn."],
    ["Extra Upkeep", "Skip your upkeep step."],
    ["Ordinary upkeep", "At the beginning of your upkeep, you gain 1 life."],
  ])("does not attribute extra upkeep steps to %s", (name, oracle_text) => {
    const focus = makeCard({ name, oracle_text });
    const queries = buildSynergyQueries(focus, { ...params, focus_card: name });
    expect(queries.join(" ")).not.toContain("beginning of your upkeep");
    const text = formatResultsWithSynergyExplanations({ object: "list", total_cards: 1, has_more: false, data: [upkeep] }, focus);
    expect(text).not.toContain("extra upkeep");
  });

  it("matches additional steps from Oracle text and warns that repeating costs can hurt", async () => {
    const focus = makeCard({ name: "Obeka, Splitter of Seconds",
      oracle_text: "Whenever Obeka deals combat damage to a player, you get that many additional upkeep steps after this phase." });
    const searchCards = vi.fn().mockResolvedValue({ data: [upkeep] });
    const tool = new FindSynergisticCardsTool({ getCard: async () => focus, searchCards } as never);
    const result = await tool.execute({ ...params, focus_card: focus.name, limit: 1 });
    expect(searchCards).toHaveBeenCalledWith(expect.objectContaining({ query: expect.stringContaining("beginning of your upkeep") }));
    expect(result.content[0].text).toContain("additional upkeep");
    expect(result.content[0].text).toContain("drawbacks");
    expect(result.content[0].text).not.toContain("Benefits from");
  });

  it("checks each face and distinguishes extra combat from an ordinary attack", () => {
    const focus = makeCard({ layout: "modal_dfc", name: "Front // Back", card_faces: [
      { object: "card_face", name: "Front", type_line: "Creature", oracle_text: "Vigilance" },
      { object: "card_face", name: "Back", type_line: "Enchantment", oracle_text: "After this phase, there is an additional combat phase." },
    ] });
    const queries = buildSynergyQueries(focus, { ...params, focus_card: focus.name }).join(" ");
    expect(queries).toContain('o:"vigilance"');
    expect(queries).toContain("combat damage");
    const candidate = createCard("attacker", "semantic", { card_faces: [
      { object: "card_face", name: "Attacker", type_line: "Creature", oracle_text: "Whenever this creature attacks, draw a card." },
    ] });
    const response = { object: "list" as const, total_cards: 1, has_more: false, data: [candidate] };
    expect(formatResultsWithSynergyExplanations(response, focus)).toContain("additional combat");
    const attack = makeCard({ oracle_text: "Whenever this creature attacks, scry 1." });
    const text = formatResultsWithSynergyExplanations(response, attack);
    expect(text).toContain("draw a card");
    expect(text).not.toMatch(/(?:extra|additional) combat/);
  });

  it("does not claim that there are no matches when every search failed", async () => {
    const tool = new FindSynergisticCardsTool({
      getCard: async () => makeCard({ oracle_text: "Flying" }),
      searchCards: vi.fn().mockRejectedValue(new Error("Unavailable")),
    } as never);
    const result = await tool.execute({ ...params, focus_card: "Card FOCUS" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("All candidate searches failed");
  });

  it("distinguishes an unsupported pattern from a search that returned no cards", async () => {
    const searchCards = vi.fn();
    const tool = new FindSynergisticCardsTool({
      getCard: async () => makeCard({ type_line: "Creature — Bear", oracle_text: "" }), searchCards,
    } as never);
    const result = await tool.execute({ ...params, focus_card: "Card FOCUS" });
    expect(searchCards).not.toHaveBeenCalled();
    expect(result.content[0].text).toContain("No candidate search was run");
    expect(result.content[0].text).not.toContain("No synergistic cards found");
  });
});

describe("formatResultsWithSynergyExplanations", () => {
  it("groups layered results without repeated filtering changing visible output", () => {
    const output = formatResultsWithSynergyExplanations(
      {
        object: "list",
        total_cards: 3,
        has_more: false,
        data: [
          createCard("semantic", "semantic"),
          createCard("exact", "exact"),
          createCard("theme", "thematic"),
        ],
      },
      null
    );

    expect(output).toContain("Strategic Synergies");
    expect(output).toContain("Mechanical Synergies");
    expect(output).toContain("Thematic Support");
    expect(output).toContain("Card SEMANTIC");
    expect(output).toContain("Card EXACT");
    expect(output).toContain("Card THEME");
  });
});
