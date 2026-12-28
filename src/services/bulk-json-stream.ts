import { Readable } from 'node:stream';
import { DecompressionStream, ReadableStream as NodeReadableStream, TextDecoderStream } from 'node:stream/web';
import type { BulkDataInfo, ScryfallCard } from '../types/scryfall-api.js';
import { parser } from 'stream-json';
import { streamArray } from 'stream-json/streamers/stream-array.js';
import chain from 'stream-chain';

const MAX_CARD_CHARS = 1024 * 1024;

export type OracleArchive = {
  updated_at: string;
  downloadUri: string;
  format: 'jsonl.gz' | 'json';
};

export function oracleArchive(entries: BulkDataInfo[]): OracleArchive | undefined {
  const entry = entries.find(item => item.type === 'oracle_cards');
  if (!entry || !entry.updated_at || entry.updated_at.length > 128) return undefined;
  const jsonl = 'jsonl_download_uri' in entry;
  const downloadUri = jsonl ? entry.jsonl_download_uri : entry.download_uri;
  if (!downloadUri || !URL.canParse(downloadUri)) return undefined;
  return { updated_at: entry.updated_at, downloadUri, format: jsonl ? 'jsonl.gz' : 'json' };
}

function parseCard(line: string): ScryfallCard {
  if (line.length > MAX_CARD_CHARS) throw new Error('Oversized bulk card record');
  const card = JSON.parse(line);
  if (card?.object !== 'card' || typeof card.id !== 'string' || typeof card.name !== 'string') {
    throw new Error('Expected a Scryfall card in the Oracle archive');
  }
  return card;
}

/** Scryfall serves a gzip file, independent of HTTP transport compression. */
export async function* iterateCardLines(body: ReadableStream<Uint8Array>): AsyncGenerator<ScryfallCard> {
  const text = (body as NodeReadableStream<Uint8Array>)
    .pipeThrough(new DecompressionStream('gzip'))
    .pipeThrough(new TextDecoderStream('utf-8', { fatal: true }));
  let pending = '';
  let found = false;
  for await (const chunk of text) {
    const lines = (pending + chunk).split('\n');
    pending = lines.pop()!;
    // Bound an unterminated record even if the archive contains no newlines.
    if (pending.length > MAX_CARD_CHARS) throw new Error('Oversized bulk card record');
    for (const line of lines) {
      if (!line.trim()) continue;
      yield parseCard(line);
      found = true;
    }
  }
  if (pending.trim()) yield parseCard(pending);
  else if (!found) throw new Error('Empty Oracle card archive');
}

export async function* iterateArrayStream<T>(
  body: ReadableStream<Uint8Array>
): AsyncGenerator<T> {
  const pipeline = chain([Readable.fromWeb(body as NodeReadableStream), parser(), streamArray()]);

  for await (const chunk of pipeline as AsyncIterable<{ value: T }>) {
    yield chunk.value;
  }
}
