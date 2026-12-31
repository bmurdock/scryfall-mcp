import type { ScryfallCard } from '../../types/scryfall-api.js';
import { cardManaValue, hasModalLandBack, isFrontFaceLand } from '../../utils/card-faces.js';
import { roles } from '../../utils/card-roles.js';

export function commanderLandEstimate(average: number, cheap: number, modalCredit = 0) {
  const raw = 31.42 + 3.13 * average - 0.28 * cheap;
  const target = Number((raw - modalCredit).toFixed(10));
  const landCount = Math.min(50, Math.max(30, Math.round(target)));
  return {
    method: 'karsten',
    average_cmc: average,
    cheap_draw_ramp_count: cheap,
    modal_land_credit: modalCredit,
    land_count: landCount,
    explanation: 'Karsten estimate for the 99, excluding the commander. '
      + `31.42 + 3.13 × ${Number(average.toFixed(3))} average spell mana value − 0.28 × ${cheap} cheap draw/ramp copies`
      + ` = ${raw.toFixed(3)} effective lands. Count each qualifying nonland once (mana value ≤2 or one-mana cycling). `
      + `Subtract ${modalCredit} for spell-front modal lands, round and limit to 30–50 for ${landCount} dedicated lands.`,
  };
}

// Approximate Karsten's cheap spells on the front face so a land back never supplies ramp.
function isCheapDrawOrRamp(card: ScryfallCard): boolean {
  const front = card.card_faces?.[0] ?? card;
  const text = (front.oracle_text ?? '').toLowerCase();
  if (/\bcycling \{[1wubrgc]\}(?!\{)/.test(text)) return true;
  if (cardManaValue(card) > 2) return false;

  const creature = /\bcreature\b/i.test(front.type_line ?? '');
  const draw = roles['card draw'].pattern.test(text)
    && !/\{4\}|blood token|investigate|would draw|whenever you draw/.test(text)
    && (!creature || /when .*enters/.test(text));
  const selection = !creature && /look .*library.*your hand/.test(text) && !/\bpays?\b/.test(text);
  const mana = roles['mana production'].pattern.test(text) && !(creature && text.includes('dies'));
  const search = /search your library for .*\b(?:basic|land)\b/.test(text) && !text.includes('sacrifice');
  return draw || selection || mana || search || /enchanted land is tapped.*adds an additional|put a creature card with .*from your hand onto the battlefield/.test(text);
}

function modalCreditHundredths(card: ScryfallCard): number {
  if (!hasModalLandBack(card)) return 0;
  return card.rarity === 'mythic' ? 74 : 38;
}

export function estimateFromDeck(entries: { card: ScryfallCard; quantity: number; commander?: boolean }[]) {
  let spells = 0;
  let total = 0;
  let cheap = 0;
  let modalHundredths = 0;
  let lands = 0;
  let commanders = 0;
  for (const { card, quantity, commander } of entries) {
    if (commander) {
      commanders += quantity;
      continue;
    }
    if (isFrontFaceLand(card)) {
      lands += quantity;
      continue;
    }

    if (!Number.isFinite(card.cmc ?? card.card_faces?.[0]?.cmc)) return;
    spells += quantity;
    total += cardManaValue(card) * quantity;
    if (isCheapDrawOrRamp(card)) cheap += quantity;
    modalHundredths += quantity * modalCreditHundredths(card);
  }
  if (commanders !== 1 || spells + lands !== 99 || !spells) return;
  const estimate = commanderLandEstimate(total / spells, cheap, modalHundredths / 100);
  return {
    ...estimate,
    dedicated_lands: lands,
    explanation: estimate.explanation + ` Found ${lands} dedicated lands. Cheap spells are inferred from Oracle text.`,
  };
}
