import { afterEach, expect, it, vi } from 'vitest';
import { ScryfallClient } from '../src/services/scryfall-client.js';
import { RateLimiter } from '../src/services/rate-limiter.js';
import { withRequestSignal } from '../src/services/request-context.js';
import { GetCardTool } from '../src/tools/get-card.js';
import { expectLog } from './helpers/expected-logs.js';

const id = '12345678-1234-4234-9234-123456789012';
const url = 'https://api.scryfall.com/cards/' + id + '/rulings';
const card = { id, name: 'Example', lang: 'en', set: 'abc', collector_number: '1', prices: {}, legalities: {},
  type_line: 'Artifact', rarity: 'common', set_name: 'Example', rulings_uri: 'https://example.invalid/ignored' };
const official = { object: 'ruling', oracle_id: id, source: 'wotc', published_at: '2025-01-01', comment: 'First decision.' };
const list = (data: unknown[], has_more = false) => Response.json({ object: 'list', data, has_more });
const request = { identifier: card.name, include_rulings: true };

function fixture() {
  const limiter = new RateLimiter(0);
  const client = new ScryfallClient(limiter);
  vi.spyOn(client, 'getCard').mockResolvedValue(card as never);
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const tool = new GetCardTool(client);
  return { limiter, client, tool, fetch };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('does no extra work by default, on invalid inputs or when the requested face is missing', async () => {
  const { tool, client, fetch } = fixture();
  try {
    expect((await tool.execute({ ...request, include_rulings: 'true' })).isError).toBe(true);
    expect(client.getCard).not.toHaveBeenCalled();
    for (const args of [{ identifier: card.name }, { ...request, include_rulings: false }]) {
      expect((await tool.execute(args)).structuredContent).not.toHaveProperty('rulings');
    }
    expect((await tool.execute({ ...request, face: 'back' })).isError).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  } finally { client.destroy(); }
});

it('shares one validated, cached request and only reports Wizards rulings with their dates', async () => {
  const { tool, client, fetch, limiter } = fixture();
  const dispatch = vi.spyOn(limiter, 'execute');
  fetch.mockResolvedValueOnce(list([official, { ...official, source: 'scryfall', comment: 'Editorial note.' }]));
  try {
    const [a, b] = await Promise.all([tool.execute(request), tool.execute(request)]);
    expect(a.structuredContent?.rulings).toMatchObject({
      status: 'complete', url, entries: [{ source: 'wotc', published_at: official.published_at, comment: official.comment }],
    });
    expect(a.content[0].text).toContain(official.published_at);
    expect(JSON.stringify(a)).not.toContain('Editorial note');
    expect(b.structuredContent).toEqual(a.structuredContent);
    limiter.handleRateLimitResponse('90');
    expect((await tool.execute(request)).structuredContent).toEqual(a.structuredContent);
    expect((await tool.execute({ identifier: card.name })).structuredContent).not.toHaveProperty('rulings');
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(url, expect.objectContaining({ headers: expect.any(Object) }));
  } finally { client.destroy(); }
});

it('distinguishes unavailable, partial and empty lists and does not cache malformed data', async () => {
  const { tool, client, fetch } = fixture();
  fetch.mockResolvedValueOnce(list([{ ...official, published_at: 'invalid' }]))
    .mockResolvedValueOnce(list([official], true)).mockResolvedValueOnce(list([]));
  try {
    const unavailable = await tool.execute(request);
    expect(unavailable.isError).toBeUndefined();
    expect(unavailable.structuredContent).toMatchObject({ name: card.name, rulings: { status: 'unavailable' } });
    expect((await tool.execute(request)).structuredContent?.rulings?.status).toBe('partial');
    client.clearCache();
    const empty = await tool.execute(request);
    expect(empty.structuredContent?.rulings).toMatchObject({ status: 'complete', entries: [] });
    expect(empty.content[0].text).toContain('No official rulings');
    await tool.execute(request);
    expect(fetch).toHaveBeenCalledTimes(3);
  } finally { client.destroy(); }
});

it('retains the card on 429 and skips new optional requests during shared cooldown', async () => {
  const { tool, client, fetch } = fixture();
  expectLog('warn', 'Rate limit exceeded');
  fetch.mockResolvedValueOnce(new Response('Busy', { status: 429, headers: { 'Retry-After': '90' } }));
  try {
    for (const result of [await tool.execute(request), await tool.execute(request)]) {
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toMatchObject({ name: card.name, rulings: { status: 'rate_limited' } });
      expect(result.content[0].text).toContain('Retry after');
    }
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally { client.destroy(); }
});

it('honors cancellation and rejects invalid printing IDs before fetching', async () => {
  const { tool, client, fetch } = fixture();
  const controller = new AbortController();
  try {
    await expect(client.getRulings('not-a-uuid')).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
    fetch.mockImplementation(async () => {
      controller.abort();
      controller.signal.throwIfAborted();
    });
    await expect(withRequestSignal(controller.signal, () => tool.execute(request))).rejects.toMatchObject({ name: 'AbortError' });
  } finally { client.destroy(); }
});

it('drops queued optional work after a 429 and preserves regular requests until clearance', async () => {
  vi.useFakeTimers();
  const { client, limiter, fetch } = fixture();
  const regular = vi.fn(async () => 'done');
  try {
    fetch.mockResolvedValueOnce(new Response('Busy', { status: 429 }));
    expectLog('warn', 'Rate limit exceeded');
    const first = client.getRulings(id).catch(error => error);
    const queued = client.getRulings('22345678-1234-4234-9234-123456789012').catch(error => error);
    await Promise.resolve();
    const required = limiter.execute(regular);
    await vi.advanceTimersByTimeAsync(1);
    expect(await first).toMatchObject({ retryAfter: 30 });
    expect(await queued).toMatchObject({ retryAfter: 30 });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(regular).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await required).toBe('done');
  } finally { limiter.reset(); client.destroy(); }
});

it('refreshes the rulings cache after 24 hours and retains the base card on upstream errors', async () => {
  vi.useFakeTimers();
  const { client, tool, fetch } = fixture();
  fetch.mockResolvedValueOnce(list([])).mockResolvedValueOnce(Response.json({ details: 'failure' }, { status: 503 }));
  try {
    await tool.execute(request);
    vi.setSystemTime(Date.now() + 86_400_001);
    expectLog('error', 'Scryfall API error', { status: 503 });
    const result = await tool.execute(request);
    expect(result.structuredContent).toMatchObject({ name: card.name, rulings: { status: 'unavailable' } });
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally { client.destroy(); }
});

it('does not treat Scryfall editorial entries as official rulings', async () => {
  const { client, tool, fetch } = fixture();
  fetch.mockResolvedValueOnce(list([{ ...official, source: 'scryfall' }]));
  try {
    const result = await tool.execute(request);
    expect(result.structuredContent?.rulings).toMatchObject({ status: 'complete', entries: [] });
    expect(result.content[0].text).not.toContain(official.comment);
  } finally { client.destroy(); }
});
