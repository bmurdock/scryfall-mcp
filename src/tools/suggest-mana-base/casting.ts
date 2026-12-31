export interface ManaLand {
  colors: string;
  tapped: boolean;
}

export interface SpellCost {
  cost: string;
  turn: number;
  pips: string[];
}

function combinations(n: number, k: number) {
  if (k > n) return 0;
  let result = 1;
  for (let i = 1; i <= k; i++) result *= (n - i + 1) / i;
  return result;
}

// Hypergeometric tail for seeing enough sources, independent of other land drops.
export function sourceTarget(size: number, turn: number, pips: number): number {
  const draws = 7 + turn;
  const hands = combinations(size, draws);
  for (let sources = pips; sources <= size; sources++) {
    let misses = 0;
    for (let i = 0; i < pips; i++) {
      misses += combinations(sources, i) * combinations(size - sources, draws - i);
    }
    if (misses <= hands * 0.1) return sources;
  }
  return size;
}

// Each group of symbols must have at least as many distinct eligible lands
// as symbols (Hall's marriage theorem). A dual cannot pay two costs at once.
export function requirements(pips: string[]) {
  const groups = new Map<string, number>();
  for (const pip of pips) {
    const previous = [...groups, ['', 0] as const];
    for (const [colors, count] of previous) {
      const union = [...new Set(colors + pip)].sort((a, b) => a.localeCompare(b)).join('');
      groups.set(union, Math.max(groups.get(union) ?? 0, count + 1));
    }
  }
  return [...groups].map(([colors, count]) => ({ colors, count }));
}

export function supplies(land: ManaLand, colors: string) {
  return [...land.colors].some(color => colors.includes(color));
}

export const SAMPLE_COUNT = 4096;
export const LAST_TURN = 7;

// Reproducible sampling for estimates only. Park–Miller's minimal standard
// drives a partial Fisher–Yates shuffle of the library for each trial.
function sampleDraws(size: number, lands: ManaLand[], draws: number) {
  let state = 1;
  const library = Array.from({ length: size }, (_, index) => lands[index]);
  return Array.from({ length: SAMPLE_COUNT }, () => {
    for (let i = 0; i < draws; i++) {
      state = state * 16807 % 2147483647;
      const pick = i + Math.floor(state / 2147483647 * (size - i));
      [library[i], library[pick]] = [library[pick], library[i]];
    }
    return library.slice(0, draws);
  });
}

export function castingChances(size: number, lands: ManaLand[], costs: SpellCost[]) {
  if (!costs.length) return [];
  const hands = sampleDraws(size, lands, 7 + LAST_TURN);
  return costs.map(({ cost, turn, pips }) => {
    const groups = requirements(pips);
    let hits = 0;
    for (const hand of hands) {
      if (canPay(hand, turn, groups)) hits++;
    }
    return { cost, turn, probability: Number((hits / SAMPLE_COUNT).toFixed(3)) };
  });
}

function canPay(hand: (ManaLand | undefined)[], turn: number, groups: ReturnType<typeof requirements>) {
  // A tapped land drawn this turn is unavailable. One of the chosen lands
  // must enter untapped for the final land drop, even with perfect sequencing.
  const available = hand.slice(0, 7 + turn).filter((land, i): land is ManaLand =>
    !!land && (i < 6 + turn || !land.tapped));
  if (available.length < turn || !available.some(land => !land.tapped)) return false;
  return groups.every(({ colors, count }) => {
    const matches = available.filter(land => supplies(land, colors));
    return matches.length >= count && (count < turn || matches.some(land => !land.tapped));
  });
}
