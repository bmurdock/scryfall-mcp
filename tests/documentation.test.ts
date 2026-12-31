import { readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv-provider.js';
import { expect, it } from 'vitest';
import { createConfiguredServer } from '../src/server.js';
import packageJson from '../package.json' with { type: 'json' };
import desktop from '../claude-desktop-config.example.json' with { type: 'json' };

const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const readme = read('README.md');
const calls = (markdown: string): { name: string; arguments: Record<string, unknown> }[] =>
  Array.from(markdown.matchAll(/^```json\n([\s\S]*?)\n```$/gm), match => JSON.parse(match[1]));

it('keeps the setup examples aligned with the package and supported environment', () => {
  expect(readme).toContain(packageJson.engines.node);
  const inspector = packageJson.scripts.inspector.match(/@modelcontextprotocol\/inspector@\d+\.\d+\.\d+/);
  if (!inspector) throw new Error('Inspector needs an exact version for restricted npx environments');
  expect(readme).toContain(inspector[0]);
  const settings = [...read('.env.example').matchAll(/^([A-Z_]+)=/gm)].map(match => match[1]);
  const documented = [...readme.matchAll(/^\| `([A-Z_]+)` \|/gm)].map(match => match[1]);
  expect(documented.sort()).toEqual(settings.sort());

  const server = desktop.mcpServers.scryfall;
  expect(server.args.at(-1)).toMatch(/\/dist\/index\.js$/);
  const overrides = 'env' in server ? server.env as Record<string, string> : {};
  for (const key of Object.keys(overrides)) expect(settings).toContain(key);
  expect(overrides.SCRYFALL_USER_AGENT).toBeUndefined();
});

it('validates the tool reference against tools/list and runs the offline quick start', async () => {
  const { sdkServer, appServer } = await createConfiguredServer();
  const client = new Client({ name: 'documentation-test', version: '1' });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  try {
    await sdkServer.connect(remote);
    await client.connect(local);
    const { tools } = await client.listTools();
    const validator = new AjvJsonSchemaValidator();
    const reference = calls(read('TOOLS.md'));
    const quickStart = calls(readme);
    expect(new Set(reference.map(call => call.name))).toEqual(new Set(tools.map(tool => tool.name)));
    for (const call of [...reference, ...quickStart]) {
      const tool = tools.find(item => item.name === call.name);
      if (!tool) throw new Error(`Unknown documented tool: ${call.name}`);
      const validate = validator.getValidator({ ...tool.inputSchema, additionalProperties: false });
      const result = validate(call.arguments);
      expect(result.valid, `${call.name}: ${result.errorMessage}`).toBe(true);
    }

    expect(quickStart[0]?.name).toBe('query_rules');
    const result = await client.callTool(quickStart[0]);
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      effective_date: expect.any(String),
      results: expect.arrayContaining([expect.objectContaining({ line: expect.stringContaining('Flying') })]),
    });
  } finally {
    await client.close();
    await sdkServer.close();
    await appServer.destroy();
  }
});
