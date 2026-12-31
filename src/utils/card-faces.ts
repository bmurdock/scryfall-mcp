import type { ScryfallCard } from '../types/scryfall-api.js';

/** Reversible art variants repeat the same card and put its characteristics on the faces. */
export function cardTypeLine(card: ScryfallCard): string {
  return card.type_line ?? card.card_faces?.[0]?.type_line ?? '';
}

/** Spell curves use the front face, even when the back is a playable land. */
export function isFrontFaceLand(card: ScryfallCard): boolean {
  const front = card.card_faces?.[0]?.type_line || cardTypeLine(card).split(' // ')[0];
  return front.split(/—| - /, 1)[0].toLowerCase().split(/\s+/).includes('land');
}

export function cardManaValue(card: ScryfallCard): number {
  return card.cmc ?? card.card_faces?.[0]?.cmc ?? 0;
}

/** Scryfall puts rules text on the individual faces of multi-part cards. */
export function cardOracleText(card: ScryfallCard): string {
  if (card.layout === 'reversible_card') return card.card_faces?.[0]?.oracle_text ?? card.oracle_text ?? '';
  return card.card_faces?.map(face => face.oracle_text).filter(Boolean).join('\n') || card.oracle_text || '';
}

/** Preserve separate printed costs, without counting a combined split cost twice. */
export function cardManaCost(card: ScryfallCard): string {
  if (card.mana_cost) return card.mana_cost;
  const faces = card.card_faces ?? [];
  if (['transform', 'flip', 'reversible_card'].includes(card.layout)) return faces[0]?.mana_cost ?? '';
  return faces.map(face => face.mana_cost).filter(Boolean).join(' // ');
}

// Only a modal back face can be chosen as a land drop (rule 712.9).
export function hasModalLandBack(card: ScryfallCard): boolean {
  if (card.layout !== 'modal_dfc') return false;
  const back = card.card_faces?.[1]?.type_line || cardTypeLine(card).split(' // ')[1];
  return back?.split(/—| - /, 1)[0].toLowerCase().split(/\s+/).includes('land') ?? false;
}

export const extractPrimaryCardType = (typeLine: string): string | null => {
  const normalized = typeLine.toLowerCase().split('—')[0];
  const typePriority = ['creature', 'instant', 'sorcery', 'artifact', 'enchantment', 'planeswalker', 'land', 'battle'];
  return typePriority.find(type => normalized.includes(type)) ?? null;
};
