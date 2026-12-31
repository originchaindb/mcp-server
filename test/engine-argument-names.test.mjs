// Every argument must reach the engine under the name the engine reads. The engine
// ignores an unknown name by default, so a wrong one changes the answer without an error.
// This fixture refuses unknown names instead, and applies `k` as the engine does.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const timeout = 60000;
const BASE = '/db/argument-names-fixture';
const MATCHES = Array.from({ length: 25 }, (_, i) => `doc-${String(i + 1).padStart(2, '0')}`);
// The names the engine declares: SqlReq, CypherReq, VecTopkReq (those this server may send) and FtsSearchQ.
const READS = {
  sql: ['sql', 'params'],
  cypher: ['cypher', 'params', 'default_schema', 'read_only'],
  topk: ['query', 'dim', 'k', 'mode'],
  fts: ['q', 'mode', 'k', 'fuzzy', 'highlight', 'facets', 'filter_expr', 'explain'],
  schemas: [],
};

async function connect(t) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, 'http://fixture');
    const door = url.pathname.startsWith(`${BASE}/fts/`) ? 'fts' : url.pathname.split('/').at(-1);
    const sent = { ...Object.fromEntries(url.searchParams), ...(raw ? JSON.parse(raw) : {}) };
    requests.push({ door, sent });
    res.setHeader('content-type', 'application/json');
    const unknown = Object.keys(sent).filter(name => !READS[door]?.includes(name));
    if (unknown.length) {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: `unknown fields: ${unknown}` }));
      return;
    }
    const answers = {
      sql: { kind: 'select', columns: [], rows: [] },
      cypher: { kind: 'select', rows: [] },
      topk: [],
      fts: MATCHES.slice(0, sent.k === undefined ? undefined : Number(sent.k)),
      schemas: ['default.docs'],
    };
    if (sent.sql?.includes('information_schema.columns')) {
      answers.sql.rows = [{ table_schema: 'public', table_name: 'docs', column_name: 'id', data_type: 'integer', is_nullable: 'NO', ordinal_position: 1 }];
    }
    res.end(JSON.stringify(answers[door]));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const client = new Client({ name: 'argument-names-fixture', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.env.MCP_SERVER_PACKAGE ? 'npx' : process.execPath,
    args: process.env.MCP_SERVER_PACKAGE
      ? ['--yes', '--package', resolve(process.env.MCP_SERVER_PACKAGE), 'originchain-mcp']
      : [resolve('dist/index.js')],
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('OC_'))),
      OC_URL: `http://127.0.0.1:${server.address().port}${BASE}`, OC_TOKEN: 'fixture-token',
    },
    stderr: 'pipe',
  });
  t.after(async () => {
    await client.close();
    server.closeAllConnections();
    await new Promise(r => server.close(r));
  });
  await client.connect(transport);
  return { client, requests };
}

const FTS = { table: 'docs', field: 'body', query: 'tea' };
const VECTOR = { table: 'docs', vector: [1, 0] };

for (const [label, extra, rows] of [['1', { limit: 1 }, 1], ['7', { limit: 7 }, 7], ['more than match', { limit: 100 }, 25], ['omitted', {}, 20], ['null, which counts as omitted', { limit: null }, 20], ['the text "3"', { limit: '3' }, 3]]) {
  test(`oc_fts_search returns ${rows} of 25 matches when limit is ${label}`, { timeout }, async t => {
    const { client } = await connect(t);
    const result = await client.callTool({ name: 'oc_fts_search', arguments: { ...FTS, ...extra } });
    assert.notEqual(result.isError, true, JSON.stringify(result.content));
    assert.deepEqual(result.structuredContent, { result: MATCHES.slice(0, rows) });
  });
}

test('oc_fts_search says that a full page may not be every match', { timeout }, async t => {
  const { client } = await connect(t);
  const fts = (await client.listTools()).tools.find(tool => tool.name === 'oc_fts_search');
  assert.match(fts.description, /If exactly `limit` matches come back, more may exist: raise `limit`/);
  assert.match(fts.inputSchema.properties.limit.description, /If exactly this many come back, more may match/);
});

test('every argument of every tool reaches the engine under a name it reads', { timeout }, async t => {
  const { client, requests } = await connect(t);
  const calls = {
    oc_sql: { sql: 'SELECT $1', params: [1] },
    oc_cypher: { cypher: 'MATCH (d) WHERE d.id = $id RETURN d.id', params: { id: 1 }, default_schema: 'default.docs' },
    oc_vector_topk: { ...VECTOR, k: 3, mode: 'fast' },
    oc_fts_search: { ...FTS, limit: 3 },
    oc_list_schemas: {},
    oc_describe_schema: { schema: 'default', table: 'docs' },
  };
  const docsSchemaProps = {
    oc_docs_search: ['limit', 'modality', 'query'],
    oc_docs_read: ['max_chars', 'path_or_corpus', 'section_query'],
  };
  // A new database engine tool or argument must be added to `calls`, so it cannot skip this check.
  for (const tool of (await client.listTools()).tools) {
    if (tool.name in docsSchemaProps) {
      assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), docsSchemaProps[tool.name], tool.name);
      continue;
    }
    assert.deepEqual(Object.keys(calls[tool.name] ?? {}).sort(), Object.keys(tool.inputSchema.properties).sort(), tool.name);
    const result = await client.callTool({ name: tool.name, arguments: calls[tool.name] });
    assert.notEqual(result.isError, true, `${tool.name}: ${JSON.stringify(result.content)}`);
  }
  // The last two requests are oc_describe_schema's: the list, then one fixed statement with both names as values.
  const [list, columns] = requests.splice(-2);
  assert.deepEqual([list, columns.door], [{ door: 'schemas', sent: {} }, 'sql']);
  assert.deepEqual(columns.sent.params, ['public', 'docs']);
  const sent = Object.fromEntries(requests.map(r => [r.door, r.sent]));
  assert.deepEqual(sent, {
    sql: calls.oc_sql,
    cypher: { ...calls.oc_cypher, read_only: true },
    topk: { query: [1, 0], dim: 2, k: 3, mode: 'fast' },
    fts: { q: 'tea', k: '3' },
    schemas: {},
  });
});

const refused = [
  ...[0, -1, 1.5, 'many', '', true, [2]].flatMap(value => [
    ['oc_fts_search', { ...FTS, limit: value }, /`limit` must be a positive integer/],
    ['oc_vector_topk', { ...VECTOR, k: value }, /`k` must be a positive integer/],
  ]),
  ['oc_vector_topk', { ...VECTOR, mode: 'exact' }, /`mode` must be "fast" or "high_recall"/],
];
test('a row count or mode that cannot be honoured is refused before HTTP', { timeout }, async t => {
  const { client, requests } = await connect(t);
  for (const [name, args, message] of refused) {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, true, JSON.stringify(args));
    assert.match(result.content[0].text, message);
  }
  assert.deepEqual(requests, []);
});
