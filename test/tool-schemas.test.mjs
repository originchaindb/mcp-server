// Every array in a tool's schema declares `items`. JSON Schema allows an array without it, but
// GitHub Copilot in VS Code then refuses every call of that tool ("array type must have items").
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import Ajv from 'ajv';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const timeout = 60000;
const isObject = value => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Paths of every array schema without an `items` schema, at any depth and under any keyword. */
function arraysWithoutItems(schema, path = '$') {
  if (Array.isArray(schema)) return schema.flatMap((part, i) => arraysWithoutItems(part, `${path}[${i}]`));
  if (!isObject(schema)) return [];
  const isArray = [schema.type].flat().includes('array');
  return [
    ...(isArray && !isObject(schema.items) ? [path] : []),
    ...Object.entries(schema).flatMap(([key, value]) => arraysWithoutItems(value, `${path}.${key}`)),
  ];
}

async function listTools(t, overrides) {
  const client = new Client({ name: 'tool-schemas-fixture', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.env.MCP_SERVER_PACKAGE ? 'npx' : process.execPath,
    args: process.env.MCP_SERVER_PACKAGE
      ? ['--yes', '--package', resolve(process.env.MCP_SERVER_PACKAGE), 'originchain-mcp']
      : [resolve('dist/index.js')],
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('OC_'))),
      OC_URL: 'http://127.0.0.1:9/db/tool-schemas-fixture', OC_TOKEN: 'fixture-token', ...overrides },
    stderr: 'pipe',
  });
  t.after(() => client.close());
  await client.connect(transport);
  return (await client.listTools()).tools;
}

test('controls: the scan finds an array without items wherever it is', () => {
  const array = { type: 'array' };
  for (const [schema, found] of [
    [array, ['$']],
    [{ type: ['string', 'array'] }, ['$']],
    [{ type: 'object', properties: { a: array } }, ['$.properties.a']],
    [{ type: 'array', items: { anyOf: [{ type: 'string' }, array] } }, ['$.items.anyOf[1]']],
    [{ type: 'object', additionalProperties: array }, ['$.additionalProperties']],
    [{ type: 'array', items: { type: 'string' } }, []],
    [{ type: 'object', properties: { a: { type: 'string' } } }, []],
  ]) assert.deepEqual(arraysWithoutItems(schema), found, JSON.stringify(schema));
});

for (const readOnly of ['false', 'true']) {
  test(`every array in every tool schema declares items; OC_MCP_READONLY=${readOnly}`, { timeout }, async t => {
    const tools = await listTools(t, { OC_MCP_READONLY: readOnly });
    assert.ok(tools.length >= 6, 'the tools were listed');
    for (const tool of tools) {
      assert.deepEqual(arraysWithoutItems(tool.inputSchema), [], `${tool.name} inputSchema`);
      assert.deepEqual(arraysWithoutItems(tool.outputSchema), [], `${tool.name} outputSchema`);
    }
  });
}

test('oc_sql params allows exactly what the database binds: scalars and arrays of scalars', { timeout }, async t => {
  const sql = (await listTools(t)).find(tool => tool.name === 'oc_sql');
  const accepts = new Ajv({ allowUnionTypes: true }).compile(sql.inputSchema);
  for (const value of ['a', '', 7, 1.5, true, null, [1, 2], ['x', null, true], []]) {
    assert.equal(accepts({ sql: 'SELECT $1', params: [value] }), true, JSON.stringify(value));
  }
  for (const value of [{ k: 1 }, [[1]], [{ k: 1 }]]) {
    assert.equal(accepts({ sql: 'SELECT $1', params: [value] }), false, JSON.stringify(value));
  }
});
