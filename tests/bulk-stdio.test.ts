import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { expect, it } from 'vitest';

it('reads a snapshot above the default stdio message limit end to end and keeps the session usable', async () => {
  const source = [
    "import { createConfiguredServer } from './src/server.ts';",
    "import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';",
    "const { sdkServer, appServer } = await createConfiguredServer();",
    "appServer.scryfallClient.getBulkDataInfo = async () => [{ type: 'oracle_cards', updated_at: '2026-04-19T00:00:00Z', jsonl_download_uri: 'https://data.scryfall.io/test.jsonl.gz' }];",
    "appServer.scryfallClient.streamBulkData = async function* () {",
    "  for (let i = 0; i < 600; ++i) yield { object: 'card', name: 'Card ' + i, id: String(i), oracle_text: 'x'.repeat(19000) };",
    "};",
    "process.stdin.once('end', async () => { await sdkServer.close(); await appServer.destroy(); });",
    "await sdkServer.connect(new StdioServerTransport());",
  ].join('\n');
  const client = new Client({ name: 'bulk-stdio-test', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath, args: ['--import', 'tsx', '--input-type=module', '--eval', source],
    env: { NODE_ENV: 'test', LOG_LEVEL: 'fatal', CACHE_MAX_MEMORY_MB: '10' }, stderr: 'pipe',
  });
  try {
    await client.connect(transport);
    let uri = 'card-database://bulk';
    const ids: string[] = [];
    let totalBytes = 0;
    let pages = 0;
    do {
      const result = await client.readResource({ uri });
      const content = result.contents[0];
      expect(content.uri).toBe(uri);
      if (!('text' in content)) throw new Error(`Expected a text resource for ${uri}`);
      const page = JSON.parse(content.text);
      const bytes = Buffer.byteLength(JSON.stringify(result));
      totalBytes += bytes;
      expect(bytes).toBeLessThan(1_100_000);
      expect(page.page).toBe(++pages);
      expect(page.total_cards).toBe(600);
      ids.push(...page.data.map((card: { id: string }) => card.id));
      uri = page.next_page;
    } while (uri && pages <= 600);
    expect(totalBytes).toBeGreaterThan(10 * 1024 * 1024);
    expect(ids).toEqual(Array.from({ length: 600 }, (_, i) => String(i)));
    expect((await client.listResourceTemplates()).resourceTemplates).toContainEqual(
      expect.objectContaining({ uriTemplate: 'card-database://bulk/{snapshot}/{page}' }));
    await expect(client.readResource({ uri: 'card-database://bulk/invalid/2' })).rejects.toThrow(/page/i);
    expect((await client.listTools()).tools.some(tool => tool.name === 'query_rules')).toBe(true);
  } finally {
    await client.close();
  }
}, 30_000);
