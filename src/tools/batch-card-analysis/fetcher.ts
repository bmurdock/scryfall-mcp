import { ScryfallClient, type CardLookupParams } from '../../services/scryfall-client.js';
import { RateLimitError, ScryfallAPIError, ValidationError } from '../../types/mcp-types.js';
import { ScryfallCard } from '../../types/scryfall-api.js';
import { currentRequestSignal, withRequestSignal } from '../../services/request-context.js';

// This bounds helper-level scheduling for injected clients. The production
// ScryfallClient still serializes upstream Scryfall request completion through
// its global RateLimiter.
const DEFAULT_CONCURRENCY = 4;

interface FetchCardsMapOptions {
  concurrency?: number;
  skipNotFound?: boolean;
  match?: 'fuzzy' | 'exact';
  fallbackToFuzzy?: boolean;
}

export interface FuzzyCardResolution {
  requestedName: string;
  resolvedName: string;
}

export interface FetchCardsMapResult {
  cards: Map<string, ScryfallCard>;
  notFound: string[];
  fuzzyResolutions: FuzzyCardResolution[];
  rateLimitError?: RateLimitError;
  fatalError?: unknown;
  attempted: number;
}

export function uniqueInOrder(values: string[]): string[] {
  return Array.from(new Set(values));
}

export async function fetchCardMapWithDiagnostics(
  scryfallClient: ScryfallClient,
  cardList: string[],
  options: FetchCardsMapOptions = {}
): Promise<FetchCardsMapResult> {
  const cards = new Map<string, ScryfallCard>();
  const notFound: string[] = [];
  const fuzzyResolutions: FuzzyCardResolution[] = [];
  let nextIndex = 0;
  let attempted = 0;
  const caller = currentRequestSignal();
  const batch = new AbortController();
  const signal = caller ? AbortSignal.any([caller, batch.signal]) : batch.signal;
  // Release just this batch's consumers. Other callers can still need a queued lookup.
  const lookup = (params: CardLookupParams) =>
    withRequestSignal(signal, () => scryfallClient.getCard(params));
  let rateLimitError: RateLimitError | undefined;
  let fatalError: unknown;
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
  const match = options.match ?? 'fuzzy';

  const resolveCard = async (identifier: string) => {
    if (match !== 'exact') return lookup({ identifier });
    try {
      return await lookup({ identifier, match });
    } catch (error) {
      if (!options.fallbackToFuzzy || !(error instanceof ScryfallAPIError && error.status === 404)) {
        throw error;
      }
      const card = await lookup({ identifier });
      fuzzyResolutions.push({ requestedName: identifier, resolvedName: card.name });
      return card;
    }
  };

  const workerCount = Math.min(Math.max(1, concurrency), cardList.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (!batch.signal.aborted && nextIndex < cardList.length) {
      caller?.throwIfAborted();
      const currentIndex = nextIndex;
      nextIndex += 1;
      attempted += 1;
      const cardName = cardList[currentIndex];

      try {
        const card = await resolveCard(cardName);
        cards.set(cardName, card);
      } catch (error) {
        caller?.throwIfAborted();
        if (batch.signal.aborted) break;
        if (error instanceof ScryfallAPIError && error.status === 404) {
          notFound.push(cardName);
          continue;
        }

        if (error instanceof RateLimitError) {
          rateLimitError = error;
        } else {
          fatalError = error;
        }
        batch.abort();
        break;
      }
    }
  });

  await Promise.all(workers);
  caller?.throwIfAborted();

  return {
    cards,
    notFound,
    fuzzyResolutions,
    rateLimitError,
    fatalError,
    attempted,
  };
}

export async function fetchCardMapWithConcurrency(
  scryfallClient: ScryfallClient,
  cardList: string[],
  options: FetchCardsMapOptions = {}
): Promise<Map<string, ScryfallCard>> {
  const result = await fetchCardMapWithDiagnostics(scryfallClient, cardList, options);

  if (result.rateLimitError) {
    throw result.rateLimitError;
  }

  if (result.fatalError) {
    throw result.fatalError;
  }

  const { cards, notFound } = result;

  if (notFound.length > 0 && !options.skipNotFound) {
    throw new ValidationError(`Cards not found: ${notFound.join(', ')}`);
  }

  return cards;
}

export async function fetchCardsWithConcurrency(
  scryfallClient: ScryfallClient,
  cardList: string[],
  concurrency = DEFAULT_CONCURRENCY
): Promise<ScryfallCard[]> {
  const uniqueCardList = uniqueInOrder(cardList);
  const cardMap = await fetchCardMapWithConcurrency(scryfallClient, uniqueCardList, { concurrency });

  return cardList.flatMap(cardName => {
    const card = cardMap.get(cardName);
    return card ? [card] : [];
  });
}
