import type { ScryfallCard } from '../types/scryfall-api.js';
import { cardManaValue, isFrontFaceLand } from '../utils/card-faces.js';
import { connections, synergyProfile, type SynergyProfile } from '../utils/card-synergy.js';
import { cardOracleId } from '../utils/card-identity.js';

interface Profile extends SynergyProfile {
  copies: number;
  commander: boolean;
  land: boolean;
  mana: number;
}

function rank(profile: Profile, links: ReturnType<typeof connections>, strategy: string) {
  const reasons = [...links.reasons];
  let score = links.score ? 4 + Math.min(links.score, 5) : 0;
  if (profile.commander) reasons.unshift('listed commander');
  if (profile.roles.includes('finisher')) {
    score += 6;
    reasons.push('win condition');
  }
  if (profile.roles.includes('repeatable engine')) score += 4;
  if (profile.roles.length) {
    score += Math.min(profile.roles.length, 3);
    reasons.push(profile.roles.join(', '));
  }
  if (strategy === 'aggro' && profile.mana <= 2 && profile.type.includes('creature')) {
    score += 2;
    reasons.push('early threat');
  }
  if (profile.copies > 1) {
    score += Math.min(profile.copies - 1, 3);
    reasons.push(profile.copies + ' copies');
  }
  return { name: profile.name, commander: profile.commander, score, reasons };
}

export function identifyKeyCards(entries: { card: ScryfallCard; quantity: number; commander?: boolean }[], strategy: string) {
  const profiles = new Map<string, Profile>();
  for (const { card, quantity, commander = false } of entries) {
    const key = cardOracleId(card) ?? card.name.toLowerCase();
    const existing = profiles.get(key);
    if (existing) {
      existing.copies += quantity;
      existing.commander ||= commander;
      continue;
    }
    profiles.set(key, {
      ...synergyProfile(card), commander, copies: quantity, land: isFrontFaceLand(card), mana: cardManaValue(card),
    });
  }
  const deck = [...profiles.values()];
  const cards = deck.map(profile => connections(profile, deck));
  const ranked = deck.flatMap((profile, i) => profile.land ? [] : [rank(profile, cards[i], strategy)])
    .filter(item => item.commander || item.score > 0);
  ranked.sort((a, b) => Number(b.commander) - Number(a.commander) || b.score - a.score || a.name.localeCompare(b.name));
  cards.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  return {
    keyCards: ranked.slice(0, 8).map(({ name, reasons }) => ({ name, reasons })),
    synergy: {
      distinct: deck.length, linked: cards.filter(card => card.score > 0).length,
      cards: cards.map(({ name, partners, reasons, cautions }) => ({ name, partners, reasons, cautions })),
    },
  };
}
