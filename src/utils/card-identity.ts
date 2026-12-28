const setCode = '[a-zA-Z0-9]{3,8}';
export const SET_CODE = new RegExp('^' + setCode + '$');
export const SET_NUMBER = new RegExp('^' + setCode + '/[^\\s/]+$');

type CardIdentity = {
  id?: string;
  oracle_id?: string;
  name?: string;
  card_faces?: { oracle_id?: string }[];
};

export function cardOracleId(card: CardIdentity): string | undefined {
  if (card.oracle_id) return card.oracle_id;
  const first = card.card_faces?.[0]?.oracle_id;
  return first && card.card_faces?.every(face => face.oracle_id === first) ? first : undefined;
}

export function isSameLogicalCard(left: CardIdentity, right: CardIdentity): boolean {
  if (left.id && right.id && left.id === right.id) {
    return true;
  }

  const leftOracle = cardOracleId(left);
  const rightOracle = cardOracleId(right);
  if (leftOracle && rightOracle) {
    return leftOracle === rightOracle;
  }

  return Boolean(
    left.name &&
    right.name &&
    left.name.trim().toLowerCase() === right.name.trim().toLowerCase()
  );
}

export function excludeLogicalCardFromQuery(query: string, card: CardIdentity): string {
  const oracleId = cardOracleId(card);
  if (oracleId) {
    return `${query.trim()} -oracleid:${oracleId}`.trim();
  }

  const name = card.name?.trim();
  if (!name) {
    return query.trim();
  }

  return `${query.trim()} -!${JSON.stringify(name)}`.trim();
}
