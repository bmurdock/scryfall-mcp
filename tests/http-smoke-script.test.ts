import { describe, expect, it } from 'vitest';

describe('HTTP smoke SSE parser', () => {
  it('parses the expected Streamable HTTP SSE message frame', async () => {
    const { parseSseMessage } = await import('../scripts/http-mcp-smoke-lib.mjs');

    expect(parseSseMessage('event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"ok":true}}\n\n')).toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: { ok: true },
    });
  });

  it('rejects malformed SSE frames without a message event', async () => {
    const { parseSseMessage } = await import('../scripts/http-mcp-smoke-lib.mjs');

    expect(() => parseSseMessage('data: {"jsonrpc":"2.0"}\n\n')).toThrow(
      'Expected SSE event "message", got none'
    );
  });
});

describe('HTTP smoke session lifecycle', () => {
  it('deletes the initialized session after a successful smoke run', async () => {
    const { runSmoke } = await import('../scripts/smoke-http-mcp.mjs');
    const requests: Array<{ method: string; headers: Headers }> = [];
    const fetchImpl = async (_url: string, init: RequestInit = {}) => {
      requests.push({ method: init.method ?? 'GET', headers: new Headers(init.headers) });
      if (init.method === 'DELETE') return new Response(null, { status: 204 });
      if (!init.method) return Response.json({ status: 'healthy' });

      const body = JSON.parse(String(init.body));
      const result = body.method === 'initialize'
        ? { serverInfo: { name: 'test-server' } }
        : body.method === 'tools/list'
          ? { tools: [{ name: 'test-tool' }] }
          : { isError: false };
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }), {
        status: 200,
        headers: { 'content-type': 'application/json', ...(body.method === 'initialize' ? { 'mcp-session-id': 'session-1' } : {}) },
      });
    };

    await runSmoke({ endpoint: 'http://127.0.0.1:3000/mcp', fetchImpl });

    expect(requests.at(-1)?.method).toBe('DELETE');
    expect(requests.at(-1)?.headers.get('mcp-session-id')).toBe('session-1');
  });

  it('preserves the primary smoke error when session cleanup also fails', async () => {
    const { runSmoke } = await import('../scripts/smoke-http-mcp.mjs');
    const methods: string[] = [];
    const fetchImpl = async (_url: string, init: RequestInit = {}) => {
      methods.push(init.method ?? 'GET');
      if (init.method === 'DELETE') return new Response('cleanup failed', { status: 500 });
      if (!init.method) return Response.json({ status: 'healthy' });

      const body = JSON.parse(String(init.body));
      if (body.method === 'initialize') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { serverInfo: {} } }), {
          headers: { 'content-type': 'application/json', 'mcp-session-id': 'session-2' },
        });
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { message: 'tools unavailable' } }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      });
    };

    await expect(runSmoke({ fetchImpl })).rejects.toThrow(
      'MCP request failed: 503 {"message":"tools unavailable"}'
    );
    expect(methods.at(-1)).toBe('DELETE');
  });
});
