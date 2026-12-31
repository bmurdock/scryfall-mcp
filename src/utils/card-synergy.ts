import type { ScryfallCard } from '../types/scryfall-api.js';
import { cardOracleText, cardTypeLine } from './card-faces.js';
import { anyPattern, cardRoles, effectText } from './card-roles.js';

const triggers = {
  'life gain sources': /^you gain life$/,
  'draw effects': /^you draw (?:a card|your second card each turn)$/,
  'token makers': /^(?:another |a |one or more )?creatures? enters?(?: the battlefield)?(?: under your control)?$/,
  'sacrifice outlets': anyPattern(
    /^(?:[^,]{1,70} or )?(?:another |a |one or more )?creatures?(?: you control)? dies?$/,
    /^you sacrifice (?:a creature|a permanent)$/,
  ),
  'instants and sorceries': /^you cast (?:an instant or sorcery|a noncreature) spell$/,
  artifacts: /^(?:another |an )?artifact enters(?: the battlefield)?(?: under your control)?$/,
  'extra combats': /^(?!.*opponent)[^,]{1,80} attacks?$/,
  'haste grants': /^(?!.*opponent)[^,]{1,80} attacks?$/,
  'additional upkeeps': /^your upkeep$/,
} as const;

export type Mechanic = keyof typeof triggers | 'self-mill';
const mechanics = Object.keys(triggers) as (keyof typeof triggers)[];

function benefitsController(effect: string) {
  const result = effectText(effect);
  return /\b(?:draw |gain (?:\d+|x|that much) life|create |scry |surveil |add \{)/.test(result)
    || /\b(?:put [^.]{0,60}counter|return |destroy target|exile target)/.test(result)
    || /\bdeals? [^.]{1,50}damage to (?:any target|each opponent|target opponent)/.test(result)
    || /\b(?:each|target) opponent loses? /.test(result);
}

function cautions(text: string) {
  const notes: string[] = [];
  if (/sacrifice (?:a|another) creature:/.test(text)) notes.push('creature sacrifice cost');
  if (/pay (?:\d+|x) life/.test(text)) notes.push('life payment');
  if (/you lose (?:\d+ |x )?life/.test(text)) notes.push('life loss');
  if (/discard (?:a|two|three) cards?:/.test(text)) notes.push('discard cost');
  return notes;
}

function payoffs(text: string) {
  const needs = new Set<Mechanic>();
  for (const match of text.matchAll(/(?:whenever |at the beginning of )([^,.\n]{1,120}), ([^.\n]+)/g)) {
    const [, condition, effect] = match;
    if (!benefitsController(effect)) continue;
    for (const mechanic of mechanics) {
      if (triggers[mechanic].test(condition)) needs.add(mechanic);
    }
    if (condition === 'a creature you control attacks') needs.add('token makers');
  }
  if (/\bprowess\b|\bmagecraft\b/.test(text)) needs.add('instants and sorceries');
  if (/(?:creature )?tokens you control (?:get \+|have |gain )/.test(text)) needs.add('token makers');
  if (/artifacts you control (?:get \+|have |gain )/.test(text)) needs.add('artifacts');
  if (text.split('\n').some(line => /sacrifice (?:another|a) creature:/.test(line) && benefitsController(line))) {
    needs.add('token makers');
  }
  return needs;
}

export function synergyProfile(card: ScryfallCard) {
  const text = cardOracleText(card).toLowerCase();
  const type = cardTypeLine(card).toLowerCase();
  const roles = cardRoles(card);
  const provides = new Set<Mechanic>();
  if (roles.includes('life gain')) provides.add('life gain sources');
  if (roles.includes('card draw')) provides.add('draw effects');
  if (roles.includes('sacrifice outlet')) provides.add('sacrifice outlets');
  if (/\bcreate [^.\n]{1,120}creature tokens?\b/.test(effectText(text))) provides.add('token makers');
  if (/\b(?:instant|sorcery)\b/.test(type)) provides.add('instants and sorceries');
  if (/\bartifact\b/.test(type)) provides.add('artifacts');
  if (/(?:creatures? you control|target creature) (?:have|gains?) haste/.test(text)) provides.add('haste grants');
  if (/(?:extra|additional) combat phase/.test(text)) provides.add('extra combats');
  if (/(?:extra|additional) upkeep step/.test(text)) provides.add('additional upkeeps');
  const needs = payoffs(text);
  if (roles.includes('recursion')) needs.add('self-mill');
  if (/(?:^|[,:.] |you )mill (?:a|two|three|four|five|x|\d+) cards?\b/m.test(effectText(text))) provides.add('self-mill');
  return { name: card.name, type, roles, provides, needs, cautions: cautions(text) };
}

export type SynergyProfile = ReturnType<typeof synergyProfile>;

export function supportFor(payoff: SynergyProfile, source: SynergyProfile) {
  return [...payoff.needs].filter(need => source.provides.has(need));
}

export function connections(profile: SynergyProfile, deck: SynergyProfile[]) {
  const partners: string[] = [];
  const counts = new Map<string, number>();
  for (const other of deck) {
    if (other === profile) continue;
    const receives = supportFor(profile, other);
    const enables = supportFor(other, profile);
    if (!receives.length && !enables.length) continue;
    partners.push(other.name);
    for (const label of [...receives, ...enables.map(effect => 'enables payoffs for ' + effect)]) {
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
  }
  const reasons = Array.from(counts, ([label, count]) => label + ' (' + count + ' distinct)');
  return { name: profile.name, score: partners.length, partners: partners.slice(0, 5), reasons, cautions: profile.cautions };
}
