import { open, readFile } from 'node:fs/promises';
import { ValidationError } from '../types/mcp-types.js';

export const BULK_URI = 'card-database://bulk';
// Compact JSON has no unescaped control characters. Even if every byte
// needs escaping inside MCP's text field, this leaves ample framing space.
const PAGE_BYTES = 512 * 1024;
const PAGE_CARDS = 250;

type PageRange = {
  startByte: number;
  endByte: number;
  startChar: number;
  endChar: number;
  count: number;
};

export type BulkIndex = {
  snapshotId: string;
  updatedAt: string;
  totalCards: number;
  pages: PageRange[];
};

export type BulkSnapshot = BulkIndex & ({ payload: string } | { path: string });

/** Index whole cards during the original write. Retain only one range per page. */
export function indexCard(index: BulkIndex, startByte: number, startChar: number, serialized: string) {
  const endByte = startByte + Buffer.byteLength(serialized);
  const endChar = startChar + serialized.length;
  const page = index.pages.at(-1);
  if (!page || page.count === PAGE_CARDS || endByte - page.startByte > PAGE_BYTES) {
    index.pages.push({ startByte, endByte, startChar, endChar, count: 1 });
  } else {
    page.endByte = endByte;
    page.endChar = endChar;
    page.count++;
  }
  index.totalCards++;
}

export function parseBulkPage(uri: string) {
  if (uri === BULK_URI) return { page: 1 };
  const match = /^card-database:\/\/bulk\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/([1-9]\d{0,8})$/.exec(uri);
  if (!match) throw new ValidationError('Invalid bulk page URI. Follow next_page from ' + BULK_URI + '.');
  return { snapshotId: match[1], page: Number(match[2]) };
}

export function expiredPage(): ValidationError {
  return new ValidationError('Bulk snapshot changed or expired. Restart at ' + BULK_URI + '.');
}

export async function readFullSnapshot(snapshot: BulkSnapshot, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  return 'payload' in snapshot ? snapshot.payload : readFile(snapshot.path, { encoding: 'utf8', signal });
}

async function readRange(snapshot: BulkSnapshot, range: PageRange, signal: AbortSignal): Promise<string> {
  if ('payload' in snapshot) return snapshot.payload.slice(range.startChar, range.endChar);
  const file = await open(snapshot.path, 'r');
  try {
    const data = Buffer.alloc(range.endByte - range.startByte);
    let offset = 0;
    while (offset < data.length) {
      signal.throwIfAborted();
      const { bytesRead } = await file.read(data, offset, data.length - offset, range.startByte + offset);
      if (!bytesRead) throw expiredPage();
      offset += bytesRead;
    }
    signal.throwIfAborted();
    return data.toString('utf8');
  } finally {
    await file.close();
  }
}

export async function readBulkPage(snapshot: BulkSnapshot, request: ReturnType<typeof parseBulkPage>, signal: AbortSignal) {
  signal.throwIfAborted();
  const { snapshotId, pages, updatedAt, totalCards } = snapshot;
  if (request.snapshotId && request.snapshotId !== snapshotId) throw expiredPage();
  if (request.page > Math.max(1, pages.length)) throw new ValidationError('Bulk page is out of range.');
  const range = pages[request.page - 1];
  if (range && range.endByte - range.startByte > PAGE_BYTES) {
    throw new ValidationError('A single card exceeds the MCP page size limit.');
  }
  if (pages.length <= 1) return readFullSnapshot(snapshot, signal);

  const data = await readRange(snapshot, range, signal);
  const hasMore = request.page < pages.length;
  const header = JSON.stringify({
    object: 'bulk_data', type: 'oracle_cards', updated_at: updatedAt, total_cards: totalCards,
    snapshot_id: snapshotId, page: request.page, page_count: pages.length, has_more: hasMore,
    next_page: hasMore ? BULK_URI + '/' + snapshotId + '/' + (request.page + 1) : undefined,
  });
  return header.slice(0, -1) + ',"data":[' + data + ']}';
}
