import { normalizeColorIdentity } from '../../utils/commander.js';
export { normalizeColorIdentity } from '../../utils/commander.js';
import { synergyProfile, type Mechanic } from '../../utils/card-synergy.js';
import { comboQueries } from './combos.js';
import { ScryfallCard } from '../../types/scryfall-api.js';
import { cardOracleText, cardTypeLine } from '../../utils/card-faces.js';
import { SynergyLayer, SynergyParams, SynergyQuery } from './types.js';

function extractCreatureTypes(typeLine: string): string[] {
  const commonTypes = [
    'human', 'elf', 'goblin', 'zombie', 'spirit', 'angel', 'demon', 'dragon',
    'wizard', 'warrior', 'knight', 'soldier', 'beast', 'elemental', 'vampire',
    'merfolk', 'pirate', 'dinosaur', 'cat', 'bird', 'horror', 'construct',
    'artifact', 'enchantment', 'planeswalker', 'giant', 'dwarf', 'troll',
    'ogre', 'orc', 'minotaur', 'centaur', 'sphinx', 'hydra', 'phoenix'
  ];

  return commonTypes.filter(type => typeLine.includes(type));
}

function extractKeywords(oracleText: string): string[] {
  const keywords = [
    'flying', 'trample', 'haste', 'vigilance', 'lifelink', 'deathtouch',
    'first strike', 'double strike', 'hexproof', 'indestructible',
    'flash', 'prowess', 'menace', 'reach', 'defender', 'ward', 'protection',
    'shroud', 'fear', 'intimidate', 'landwalk', 'horsemanship', 'shadow',
    'banding', 'rampage', 'bushido', 'ninjutsu', 'splice', 'affinity',
    'convoke', 'delve', 'emerge', 'improvise', 'undaunted'
  ];

  return keywords.filter(keyword => oracleText.includes(keyword));
}

function extractMechanics(oracleText: string): string[] {
  const mechanics = [
    'proliferate', 'scry', 'surveil', 'explore', 'adapt', 'amass',
    'convoke', 'delve', 'emerge', 'escape', 'flashback', 'madness',
    'morph', 'suspend', 'unearth', 'cycling', 'kicker', 'multikicker',
    'cascade', 'storm', 'dredge', 'buyback', 'echo', 'evoke',
    'splice', 'ripple', 'rebound', 'retrace', 'overload', 'cipher',
    'populate', 'scavenge', 'unleash', 'detain', 'extort', 'evolve',
    'bloodrush', 'battalion', 'devotion', 'inspired', 'tribute',
    'dash', 'exploit', 'manifest', 'bolster', 'support', 'surge',
    'awaken', 'devoid', 'ingest', 'myriad', 'crew', 'fabricate',
    'energy', 'revolt', 'improvise', 'aftermath', 'embalm', 'eternalize',
    'afflict', 'exert', 'explore', 'enrage', 'raid', 'ascend',
    'assist', 'jump-start', 'mentor', 'undergrowth', 'spectacle',
    'riot', 'addendum', 'afterlife', 'amass', 'proliferate', 'adapt',
    'escape', 'mutate', 'companion', 'cycling', 'keyword counter',
    'foretell', 'boast', 'disturb', 'daybound', 'nightbound',
    'cleave', 'training', 'channel', 'ninjutsu', 'reconfigure',
    'compleated', 'casualty', 'connive', 'hideaway', 'blitz',
    'prototype', 'unearth', 'powerstone', 'enlist', 'domain',
    'kicker', 'toxic', 'corrupted', 'backup', 'bargain', 'craft'
  ];

  const foundMechanics: string[] = [];

  for (const mechanic of mechanics) {
    const regex = new RegExp(String.raw`\b${mechanic}(?:\s|\d|$)`, 'i');
    if (regex.test(oracleText)) {
      foundMechanics.push(mechanic);
    }
  }

  const mechanicPatterns = [
    { pattern: /\+1\/\+1 counter/i, mechanic: '+1/+1 counters' },
    { pattern: /enters the battlefield/i, mechanic: 'enters the battlefield' },
    { pattern: /leaves the battlefield/i, mechanic: 'leaves the battlefield' },
    { pattern: /sacrifice.*creature/i, mechanic: 'sacrifice creatures' },
    { pattern: /whenever.*dies/i, mechanic: 'death triggers' },
    { pattern: /whenever.*attacks/i, mechanic: 'attack triggers' },
    { pattern: /whenever.*deals damage/i, mechanic: 'damage triggers' },
    { pattern: /whenever you cast/i, mechanic: 'spell triggers' },
    { pattern: /draw.*cards?/i, mechanic: 'card draw' },
    { pattern: /discard.*cards?/i, mechanic: 'discard' },
    { pattern: /mill.*cards?/i, mechanic: 'mill' },
    { pattern: /create.*token/i, mechanic: 'token creation' },
    { pattern: /return.*from.*graveyard/i, mechanic: 'graveyard recursion' },
    { pattern: /costs.*less/i, mechanic: 'cost reduction' },
    { pattern: /add.*mana/i, mechanic: 'mana generation' },
    { pattern: /destroy target/i, mechanic: 'destruction' },
    { pattern: /exile.*until/i, mechanic: 'temporary exile' },
    { pattern: /double.*damage/i, mechanic: 'damage doubling' },
    { pattern: /prevent.*damage/i, mechanic: 'damage prevention' },
    { pattern: /can't be blocked/i, mechanic: 'evasion' },
    { pattern: /flying/i, mechanic: 'flying' },
    { pattern: /trample/i, mechanic: 'trample' },
    { pattern: /haste/i, mechanic: 'haste' },
    { pattern: /vigilance/i, mechanic: 'vigilance' },
    { pattern: /lifelink/i, mechanic: 'lifelink' },
    { pattern: /deathtouch/i, mechanic: 'deathtouch' },
    { pattern: /first strike/i, mechanic: 'first strike' },
    { pattern: /double strike/i, mechanic: 'double strike' },
    { pattern: /hexproof/i, mechanic: 'hexproof' },
    { pattern: /indestructible/i, mechanic: 'indestructible' },
    { pattern: /flash/i, mechanic: 'flash' },
    { pattern: /prowess/i, mechanic: 'prowess' },
    { pattern: /menace/i, mechanic: 'menace' },
    { pattern: /reach/i, mechanic: 'reach' },
    { pattern: /defender/i, mechanic: 'defender' },
    { pattern: /ward/i, mechanic: 'ward' }
  ];

  for (const { pattern, mechanic } of mechanicPatterns) {
    if (pattern.test(oracleText) && !foundMechanics.includes(mechanic)) {
      foundMechanics.push(mechanic);
    }
  }

  return foundMechanics;
}

function getColorName(colorCode: string): string {
  const colorMap: Record<string, string> = {
    W: 'white',
    U: 'blue',
    B: 'black',
    R: 'red',
    G: 'green'
  };

  return colorMap[colorCode.toUpperCase()] || colorCode;
}

export function resolveColorIdentityConstraint(
  params: Pick<SynergyParams, 'focus_card' | 'synergy_type' | 'color_identity' | 'format'>,
  focusCard: ScryfallCard | null
): string | undefined {
  if (params.color_identity !== undefined) {
    return normalizeColorIdentity(params.color_identity);
  }

  if (!focusCard?.color_identity || !['commander', 'brawl', 'standardbrawl'].includes(params.format ?? '')) {
    return undefined;
  }

  // A partial name can supply fallback ideas without defining the deck's colors.
  const requested = params.focus_card.toLowerCase();
  if (params.synergy_type === 'theme' && ![
    focusCard.name, ...focusCard.name.split(' // '), focusCard.id,
    `${focusCard.set}/${focusCard.collector_number}`,
  ].some(name => name?.toLowerCase() === requested)) {
    return undefined;
  }

  return focusCard.color_identity.length === 0
    ? 'c'
    : normalizeColorIdentity(focusCard.color_identity.join(''));
}

export const additionalUpkeep = /\b(?:extra|additional) upkeep steps?\b/i;
export const additionalCombat = /\b(?:extra|additional) combat phases?\b/i;

function getSemanticSynergies(focusCard: ScryfallCard, baseQuery: string): string[] {
  const queries: string[] = [];
  const oracleText = cardOracleText(focusCard).toLowerCase();

  const synergyPatterns = [
    {
      triggers: [additionalUpkeep.source],
      matches: ['beginning of your upkeep', 'during your upkeep']
    },
    {
      triggers: ['at the beginning of your upkeep'],
      matches: ['additional upkeep step', 'extra upkeep step']
    },
    {
      triggers: [additionalCombat.source],
      matches: [/whenever [^,.]* attacks/, 'combat damage to a player']
    },
    {
      triggers: ['end the turn'],
      matches: ['at the beginning of the next end step']
    },
    {
      triggers: ['extra end step', 'additional end step'],
      matches: ['at the beginning of your end step', 'at the beginning of the end step']
    },
    {
      triggers: ['create.*token', 'token.*creature', 'populate', 'amass'],
      matches: ['whenever a creature enters', 'creature tokens you control', 'token creatures', 'creatures you control']
    },
    {
      triggers: ['enters the battlefield', 'enters tapped', 'when.*enters'],
      matches: ['whenever a creature enters', /whenever.*enters the battlefield/, 'creature entering']
    },
    {
      triggers: ['leaves the battlefield', 'dies', 'when.*dies'],
      matches: ['whenever a creature dies', /whenever.*leaves the battlefield/, 'creature dying']
    },
    {
      triggers: ['whenever you cast', 'instant or sorcery', 'noncreature spell'],
      matches: ['prowess', 'magecraft', 'whenever you cast an instant or sorcery']
    },
    {
      triggers: ['sacrifice', 'sacrificed', 'sacrifice.*creature'],
      matches: [/whenever.*is sacrificed/, /sacrifice.*creature/, 'aristocrats']
    },
    {
      triggers: ['you gain life', 'whenever you gain life', 'lifelink'],
      matches: ['whenever you gain life', 'lifegain', 'lifelink']
    },
    {
      triggers: ['draw.*card', 'whenever you draw', 'card draw'],
      matches: ['whenever you draw', 'draw additional', 'card advantage']
    },
    {
      triggers: ['add.*mana', 'mana.*to your mana pool', 'treasure', 'ritual'],
      matches: ['x spell', /costs.*less/, 'mana value', 'expensive spell']
    },
    {
      triggers: ['enters your graveyard', 'creature.*graveyard', 'mill'],
      matches: ['from your graveyard', /graveyard.*battlefield/, 'flashback', 'unearth']
    },
    {
      triggers: [String.raw`\+1/\+1 counter`, 'put.*counter', 'counter.*creature'],
      matches: ['+1/+1 counter', 'proliferate', /counter.*creature/, 'adapt', 'evolve']
    }
  ];

  for (const pattern of synergyPatterns) {
    const matchesTrigger = pattern.triggers.some(trigger => new RegExp(trigger, 'i').test(oracleText));

    if (matchesTrigger) {
      for (const synergy of pattern.matches) {
        const expression = synergy instanceof RegExp ? `/${synergy.source}/` : JSON.stringify(synergy);
        queries.push(`${baseQuery}o:${expression}`);
      }
    }
  }

  return queries.filter(q => q.trim().length > 0);
}

function getThemeBasedSynergies(theme: string, baseQuery: string, synergyType?: string): string[] {
  const queries: string[] = [];
  const normalizedTheme = theme.toLowerCase();
  const words = normalizedTheme.split(/\s+/);

  if (normalizedTheme.includes('tribal') || synergyType === 'tribal') {
    const creatureType = words.find(word =>
      !['tribal', 'deck', 'theme', 'synergy'].includes(word)
    );
    if (creatureType) {
      queries.push(
        `${baseQuery}t:${creatureType}`,
        `${baseQuery}o:"${creatureType}"`,
        `${baseQuery}o:"${creatureType}s you control"`,
      );
    }
  }

  if (theme.length <= 20) {
    queries.push(`${baseQuery}o:"${theme}"`);
  }

  for (const word of words) {
    if (word.length >= 4 && !['tribal', 'deck', 'theme', 'synergy', 'cards'].includes(word)) {
      queries.push(
        `${baseQuery}o:"${word}"`,
        `${baseQuery}t:"${word}"`,
      );
    }
  }

  if (normalizedTheme.includes('counter')) {
    queries.push(`${baseQuery}(o:"counter" OR o:"+1/+1" OR o:"proliferate")`);
  }

  if (normalizedTheme.includes('artifact')) {
    queries.push(
      `${baseQuery}t:artifact`,
      `${baseQuery}(o:"artifact" OR o:"metalcraft" OR o:"affinity")`,
      `${baseQuery}(o:"equipment" OR o:"attach" OR o:"equip")`,
      `${baseQuery}(o:"construct" OR o:"golem" OR o:"thopter")`,
      `${baseQuery}(t:"artifact creature" OR o:"fabricate")`,
    );
  }

  if (normalizedTheme.includes('graveyard')) {
    queries.push(`${baseQuery}(o:"graveyard" OR o:"from your graveyard" OR o:"flashback" OR o:"unearth")`);
  }

  if (normalizedTheme.includes('token')) {
    queries.push(`${baseQuery}(o:"token" OR o:"create" OR o:"populate")`);
  }

  if (normalizedTheme.includes('burn') || normalizedTheme.includes('damage')) {
    queries.push(`${baseQuery}(o:"damage" OR o:"burn" OR o:"deals damage")`);
  }

  if (normalizedTheme.includes('lifegain') || normalizedTheme.includes('life')) {
    queries.push(`${baseQuery}(o:"gain life" OR o:"lifelink" OR o:"life")`);
  }

  return queries.filter(q => q.trim().length > 0);
}

function attackSupport(oracle: string, base: string): SynergyQuery[] {
  const trigger = /\bwhenever [^\n,.]{1,60} attacks?\b(?: you)?/i.exec(oracle);
  if (!trigger || /opponent|attacks? you/i.test(trigger[0])) return [];
  const support: SynergyQuery[] = [];
  function add(query: string, pattern: RegExp, reason: string) {
    support.push({
      query: base + query, layer: 'semantic', reason,
      matchesPartner: card => pattern.test(cardOracleText(card)),
    });
  }
  add('(o:"additional combat phase" OR o:"extra combat phase")', additionalCombat, 'Extra combat phases can trigger attack abilities again.');
  add('(o:"have haste" OR o:"gain haste" OR o:"gains haste")',
    /\b(?:creatures? you control|target creature)[^.\n]{0,60}\b(?:have|gains?) haste/i,
    'Grants haste so newly played creatures can attack immediately.');
  if (/creature you control attacks/i.test(trigger[0])) {
    add('o:create o:"creature token"', /\bcreate [^.\n]{1,120}creature tokens?\b/i,
      'Creates more potential attackers. Tokens entering attacking must attack in a later combat to trigger this ability.');
    add('o:"creatures you control get +"', /creatures you control get \+/i,
      'Strengthens a wide board of attackers.');
  }
  return support;
}

function getArchetypeSynergies(focusCard: ScryfallCard, baseQuery: string): string[] {
  const queries: string[] = [];
  const oracleText = cardOracleText(focusCard).toLowerCase();
  const types = cardTypeLine(focusCard).toLowerCase();
  const colors = focusCard.color_identity || [];

  if (types.includes('instant') || types.includes('sorcery')) {
    if (oracleText.includes('damage')) {
      queries.push(
        `${baseQuery}(o:"damage" OR o:"burn" OR o:"direct damage")`,
        `${baseQuery}(o:"prowess" OR o:"magecraft" OR o:"whenever you cast")`,
      );
    }
    if (oracleText.includes('counter')) {
      queries.push(`${baseQuery}(o:"counter" OR o:"counterspell")`);
    }
    if (oracleText.includes('draw')) {
      queries.push(`${baseQuery}(o:"draw" OR o:"card advantage")`);
    }
  }

  if (types.includes('enchantment')) {
    queries.push(`${baseQuery}(t:enchantment OR o:"enchantment")`);
    if (types.includes('aura')) {
      queries.push(`${baseQuery}(o:"attach" OR o:"equipped" OR o:"enchant")`);
    }
  }

  if (types.includes('artifact')) {
    queries.push(`${baseQuery}(t:artifact OR o:"artifact" OR o:"metalcraft")`);
  }

  if (colors.length === 1) {
    const color = colors[0];
    queries.push(`${baseQuery}(c:${color.toLowerCase()} OR o:"${getColorName(color)}")`);
  }

  return queries;
}

function buildOracleBaseQuery(card: ScryfallCard, baseQuery: string): string {
  const trimmedBaseQuery = baseQuery.trim();

  return trimmedBaseQuery;
}

function buildOracleDerivedQueries(card: ScryfallCard, baseQuery: string): string[] {
  const oracle = cardOracleText(card).toLowerCase();
  const typeLine = cardTypeLine(card).toLowerCase();
  const queryBase = buildOracleBaseQuery(card, baseQuery);
  const prefix = queryBase ? `${queryBase} ` : '';
  const queries: string[] = [];

  if (oracle.includes('instant or sorcery')) {
    queries.push(
      `${prefix}o:"instant or sorcery"`,
      `${prefix}(t:instant or t:sorcery)`,
    );
  }

  if (oracle.includes('treasure')) {
    queries.push(`${prefix}o:Treasure`);
  }

  if (typeLine.includes('goblin')) {
    queries.push(`${prefix}t:goblin`);
  }

  if (typeLine.includes('wizard') || typeLine.includes('sorcerer')) {
    queries.push(
      `${prefix}t:wizard`,
      `${prefix}(t:wizard or t:sorcerer or t:warlock or t:shaman)`,
    );
  }

  return queries;
}

export function buildBaseQuery(params: Omit<SynergyParams, 'limit'>): string {
  const queryParts: string[] = [];

  if (params.format) {
    queryParts.push(`legal:${params.format}`);
  }

  if (params.exclude_colors) {
    for (const color of params.exclude_colors.toLowerCase()) {
      if ('wubrg'.includes(color)) {
        queryParts.push(`-c:${color}`);
      }
    }
  }

  if (params.max_cmc !== undefined) {
    queryParts.push(`cmc<=${params.max_cmc}`);
  }

  if (!params.include_lands) {
    queryParts.push('-t:land');
  }

  if (params.arena_only) {
    queryParts.push('game:arena');
  }

  const colorIdentity = normalizeColorIdentity(params.color_identity);
  if (colorIdentity) {
    queryParts.push(colorIdentity === 'c' ? 'ci:c' : `ci<=${colorIdentity}`);
  }

  return queryParts.length > 0 ? `${queryParts.join(' ')} ` : '';
}

export function buildSynergyQueries(
  focusCard: ScryfallCard | null,
  params: Omit<SynergyParams, 'limit'>
): string[] {
  return buildSynergyCandidates(focusCard, params).map(candidate => candidate.query);
}

const enablers: Partial<Record<Mechanic, string>> = {
  'life gain sources': '(o:lifelink OR (o:gain o:life))',
  'draw effects': 'o:"draw "',
  'token makers': 'o:create o:"creature token"',
  'sacrifice outlets': 'o:sacrifice o:"creature:"',
  'instants and sorceries': '(t:instant OR t:sorcery)',
  artifacts: 't:artifact',
  'self-mill': 'o:mill',
};

function enablerQueries(focus: ScryfallCard, base: string) {
  const queries: string[] = [];
  for (const need of synergyProfile(focus).needs) {
    const clause = enablers[need];
    if (clause) queries.push(base + clause);
  }
  return queries;
}

export function buildSynergyCandidates(
  focusCard: ScryfallCard | null,
  params: Omit<SynergyParams, 'limit'>
): SynergyQuery[] {
  const candidates: SynergyQuery[] = [];
  const add = (layer: SynergyLayer, queries: string[]) => {
    for (const query of queries) candidates.push({ query, layer });
  };
  const effectiveParams = {
    ...params,
    color_identity: resolveColorIdentityConstraint(params, focusCard),
  };
  const baseQuery = buildBaseQuery(effectiveParams);

  const synergyType = params.synergy_type;
  if (synergyType === 'combo') return focusCard ? comboQueries(focusCard, baseQuery) : [];
  if (!focusCard || (synergyType === 'theme' && params.focus_card.toLowerCase() !== focusCard.name.toLowerCase())) {
    add('thematic', getThemeBasedSynergies(params.focus_card, baseQuery, synergyType));
    // A fuzzy card match may suggest useful queries if the theme has no hits.
    // Its mechanical layer would otherwise outrank even a direct theme hit.
    if (focusCard) {
      for (const query of buildOracleDerivedQueries(focusCard, baseQuery)) {
        candidates.push({ query, layer: 'exact', fallback: true });
      }
    }
    return candidates;
  }

  if (!synergyType || synergyType === 'archetype' || synergyType === 'mechanic') {
    const support = attackSupport(cardOracleText(focusCard), baseQuery);
    if (support.length) return support;
    add('semantic', enablerQueries(focusCard, baseQuery));
  }
  add('semantic', getSemanticSynergies(focusCard, baseQuery));
  add('exact', getMechanicalSynergies(focusCard, baseQuery, synergyType));
  add('exact', buildOracleDerivedQueries(focusCard, baseQuery));
  if (!synergyType || synergyType === 'archetype') {
    add('thematic', getArchetypeSynergies(focusCard, baseQuery));
  }
  if (synergyType === 'theme') {
    add('thematic', getThemeBasedSynergies(params.focus_card, baseQuery, synergyType));
  }

  return candidates;
}

function getMechanicalSynergies(
  focusCard: ScryfallCard,
  baseQuery: string,
  synergyType?: string
): string[] {
  const queries: string[] = [];

  const types = cardTypeLine(focusCard).toLowerCase();
  const oracleText = cardOracleText(focusCard).toLowerCase();
  const keywords = extractKeywords(oracleText);

  if (!synergyType || synergyType === 'tribal') {
    const creatureTypes = extractCreatureTypes(types);
    for (const type of creatureTypes) {
      queries.push(`${baseQuery}(o:"${type}" OR t:"${type}")`);
    }
  }

  if (!synergyType || synergyType === 'keyword') {
    for (const keyword of keywords) {
      queries.push(`${baseQuery}o:"${keyword}"`);
    }
  }

  if (!synergyType || synergyType === 'mechanic') {
    const mechanics = extractMechanics(oracleText);
    for (const mechanic of mechanics) {
      queries.push(`${baseQuery}o:"${mechanic}"`);
    }
  }

  return queries;
}

export function getFallbackQueries(theme: string, baseQuery: string): string[] {
  const queries: string[] = [];
  const normalizedTheme = theme.toLowerCase();

  const words = normalizedTheme.split(/\s+/);
  for (const word of words) {
    if (word.length >= 3) {
      queries.push(
        `${baseQuery}t:${word}`,
        `${baseQuery}o:${word}`,
      );
    }
  }

  if (normalizedTheme.includes('artifact')) {
    queries.push(
      `${baseQuery}t:artifact`,
      `${baseQuery}o:"artifact"`,
      `${baseQuery}(o:"metalcraft" OR o:"affinity" OR o:"improvise")`,
      `${baseQuery}t:equipment`,
    );
  }

  if (normalizedTheme.includes('enchantment')) {
    queries.push(
      `${baseQuery}t:enchantment`,
      `${baseQuery}o:enchantment`,
    );
  }

  if (normalizedTheme.includes('token')) {
    queries.push(
      `${baseQuery}o:token`,
      `${baseQuery}o:create`,
    );
  }

  return queries;
}
