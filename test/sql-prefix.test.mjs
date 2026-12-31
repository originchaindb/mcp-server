import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

// Exercise the compiled stdio server and its outgoing HTTP requests. The fixture
// never connects to a database, and its bearer token is deliberately synthetic.
// OC_URL is opaque, so this file uses an arbitrary path prefix rather than today's shape.
const ADDRESS_PATH = '/db/sql-prefix-fixture';
const version = JSON.parse(await readFile(new URL('../package.json', import.meta.url))).version;
async function connect(t, readOnly) {
  const requests = [];
  const fixture = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    requests.push({ method: req.method, path: req.url, body: JSON.parse(raw) });
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ rows: [{ value: 42 }] }));
  });
  await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('OC_'))),
    OC_URL: `http://127.0.0.1:${fixture.address().port}${ADDRESS_PATH}`,
    OC_TOKEN: 'fixture-token',
  };
  if (readOnly) env.OC_MCP_READONLY = 'true';
  else delete env.OC_MCP_READONLY;
  const client = new Client({ name: 'sql-prefix-regression', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.env.MCP_SERVER_PACKAGE ? 'npx' : process.execPath,
    args: process.env.MCP_SERVER_PACKAGE
      ? ['--yes', '--package', resolve(process.env.MCP_SERVER_PACKAGE), 'originchain-mcp']
      : [resolve('dist/index.js')],
    env,
    stderr: 'pipe',
  });
  t.after(async () => {
    await client.close();
    await new Promise(resolve => fixture.close(resolve));
  });
  let diagnostics = '';
  transport.stderr?.on('data', chunk => { diagnostics += chunk; });
  try {
    await client.connect(transport);
  } catch (error) {
    throw new Error(`MCP startup failed: ${diagnostics}`, { cause: error });
  }
  assert.equal(client.getServerVersion().version, version);
  return { client, requests };
}

for (const sql of ['SELECT 42 AS value', ' \n\tselect 42 AS value', 'SeLeCt 42 AS value;']) {
  test(`read-only mode forwards ${JSON.stringify(sql)}`, { timeout: 60000 }, async t => {
    const { client, requests } = await connect(t, true);
    const result = await client.callTool({ name: 'oc_sql', arguments: { sql } });
    assert.notEqual(result.isError, true);
    assert.deepEqual(requests, [{ method: 'POST', path: `${ADDRESS_PATH}/sql`, body: { sql } }]);
    assert.deepEqual(JSON.parse(result.content[0].text), { rows: [{ value: 42 }] });
  });
}

for (const sql of ['DELETE FROM fixture_only', 'SELECTED 42', '', 'WITH c AS (SELECT 1) SELECT * FROM c']) {
  test(`read-only mode rejects ${JSON.stringify(sql)} before HTTP`, { timeout: 60000 }, async t => {
    const { client, requests } = await connect(t, true);
    const result = await client.callTool({ name: 'oc_sql', arguments: { sql } });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /SELECT/);
    assert.deepEqual(requests, []);
  });
}

test('unset filter preserves SQL forwarding to database authorization', { timeout: 60000 }, async t => {
  const { client, requests } = await connect(t, false);
  const sql = 'DELETE FROM fixture_only';
  const result = await client.callTool({ name: 'oc_sql', arguments: { sql } });
  assert.notEqual(result.isError, true);
  assert.deepEqual(requests, [{ method: 'POST', path: `${ADDRESS_PATH}/sql`, body: { sql } }]);
});

test('advertised tool set excludes the removed service and rejects it before HTTP', { timeout: 60000 }, async t => {
  const { client, requests } = await connect(t, true);
  const tools = await client.listTools();
  assert.deepEqual(tools.tools.map(tool => tool.name).sort(), [
    'oc_cypher', 'oc_describe_schema', 'oc_docs_read', 'oc_docs_search',
    'oc_fts_search', 'oc_list_schemas', 'oc_sql', 'oc_vector_topk',
  ]);
  const result = await client.callTool({ name: 'oc_ask', arguments: { nl: 'fixture query' } });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Unknown tool/);
  assert.deepEqual(requests, []);
});

// OC_MCP_READONLY=true makes oc_sql read-only, as its annotations say: a statement that
// starts with SELECT but may still write is refused, not forwarded. Until 0.4.0 the
// setting checked only the SELECT prefix and forwarded every one of these.
for (const sql of [
  'SELECT 1; DELETE FROM fixture_only', 'SELECT * INTO fixture_copy FROM fixture_only', 'SELECT nextval($1)',
  'SELECT v FROM fixture_only FOR UPDATE', 'SELECT writes_rows()', 'SELECT other.count(v) FROM fixture_only',
  '/* note */ SELECT 1', 'SELECT 1 -- note', 'SELECT "f"(1)', 'SELECT $$x$$', "SELECT v FROM a WHERE note = 'delete'",
  'SeLeCt(42) AS value',
  // Characters the database reads as a space, and JavaScript's \s does not, between a name and "(".
  "SELECT nextval\u0085('s') AS n", "SELECT setval\u0085 ('s', 1) AS n", "SELECT nextval \u0085('s') AS n",
  "SELECT nextval\u200b('s') AS n", 'SELECT 1\u0000', 'SELECT\u0085 1',
  // Letters that become ASCII ones in upper case, and the backtick some dialects quote names with.
  'SELECT * \u0131nto fixture_copy FROM fixture_only', 'SELECT \u0131n\u017fert FROM fixture_only', 'SELECT `nextval`(1)',
  // The Oracle spelling of a sequence call has no "(": each of these advances the sequence.
  'SELECT s.nextval', 'SELECT s.NEXTVAL AS id', 'SELECT s . NextVal', 'SELECT app.s.nextval', 'SELECT v, s.nextval FROM fixture_only',
  // Names the database reads as one longer name, which could be a stored function's.
  'SELECT f$1count(v) FROM fixture_only', 'SELECT f\u0301count(v) FROM fixture_only', 'SELECT v ?sum(1) FROM fixture_only',
  // Names of other functions that only look like the listed sum, min, rank and coalesce once folded.
  'SELECT * FROM \u017fum(1)', 'SELECT * FROM m\u0131n(1)', 'SELECT * FROM ran\u212a(1)', 'SELECT coale\u017fce(v) FROM fixture_only',
  // With "(+)" the database takes "//" and "#" for comments, so a name can stand on the line before its "(".
  'SELECT f//\n(b.v) FROM a, b WHERE a.id = b.id//\n(+)', 'SELECT f#\n(b.v) FROM a, b WHERE a.id = b.id#\n(+)',
  // The database makes a function call of `@@`, and runs a stored table function, which may bear a listed name, in this one shape.
  'SELECT * FROM @@spid', 'SELECT upper@@version', 'SELECT * FROM date_trunc(1)', 'SELECT ALL *\nFROM\tround ($1)',
  'SELECT 1INTO fixture_copy FROM fixture_only', 'SELECT v FROM fixture_only LIMIT 1FOR SHARE',
]) {
  test(`read-only mode refuses ${JSON.stringify(sql)}, which may write, before HTTP`, { timeout: 60000 }, async t => {
    const { client, requests } = await connect(t, true);
    const result = await client.callTool({ name: 'oc_sql', arguments: { sql, params: [1] } });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /OC_MCP_READONLY=true: oc_sql is read-only and forwards only a single plain SELECT/);
    assert.match(result.content[0].text, /put values in `params`/);
    assert.deepEqual(requests, []);
  });
}

test('read-only mode still forwards names and values written in other scripts', { timeout: 60000 }, async t => {
  // Control for the refusals above: non-ASCII text alone is not a reason to refuse.
  const { client, requests } = await connect(t, true);
  const args = { sql: "SELECT pr\u00e9nom,\r\n\tcount(*) FROM clients WHERE ville IN ('Z\u00fcrich', '\u6771\u4eac') GROUP BY pr\u00e9nom" };
  const result = await client.callTool({ name: 'oc_sql', arguments: args });
  assert.notEqual(result.isError, true, result.content[0].text);
  assert.deepEqual(requests, [{ method: 'POST', path: `${ADDRESS_PATH}/sql`, body: args }]);
});

test('the read check answers quickly on long statements', async () => {
  // Each of these took from 5 seconds to minutes when a pattern was quadratic; 2 seconds leaves room for a slow machine.
  // The packed workflow runs from a clean consumer, without a source build.
  const { isReadOnlySql } = await import(process.env.MCP_SERVER_PACKAGE
    ? pathToFileURL(resolve('node_modules/@originchain-db/mcp-server/dist/http.js')) : new URL('../dist/http.js', import.meta.url));
  for (const [run, expected] of [['\u3000'.repeat(200000), true], ['a1'.repeat(200000), true], ['\u00e9'.repeat(200000), true], [' '.repeat(400000), true], ['.'.repeat(200000), true], ['?'.repeat(200000), true], ['$1'.repeat(200000), false], ['* from x'.repeat(100000), true], ['*from'.repeat(200000), true]]) {
    const started = performance.now();
    assert.equal(isReadOnlySql(`SELECT v FROM a WHERE v = '${run}'`), expected, JSON.stringify(run.slice(0, 2)));
    assert.ok(performance.now() - started < 2000, `${JSON.stringify(run.slice(0, 2))} took ${performance.now() - started} ms`);
  }
});

test('read-only mode still forwards parameters beside operators, brackets and commas, and the ? operator', { timeout: 60000 }, async t => {
  // Control for the refusals above: `$1` is a parameter unless it continues a name.
  const { client, requests } = await connect(t, true);
  const args = { sql: "SELECT next_value, count(*) FROM a WHERE x=$1 AND y IN ($2,$3) AND data ? 'k' AND url LIKE '%?id=%' GROUP BY next_value LIMIT $4", params: [1, 2, 3, 4] };
  const result = await client.callTool({ name: 'oc_sql', arguments: args });
  assert.notEqual(result.isError, true, result.content[0].text);
  assert.deepEqual(requests, [{ method: 'POST', path: `${ADDRESS_PATH}/sql`, body: args }]);
});

test('read-only mode still forwards SELECT * from tables and subqueries, and FROM inside a function', { timeout: 60000 }, async t => {
  // Control for the refusals above: only `* FROM name(` is refused.
  const { client, requests } = await connect(t, true);
  const args = { sql: "SELECT *, 2*(v) FROM (SELECT * FROM a WHERE (v > 1)) x WHERE extract(year FROM date_trunc('month', d)) = 2026 AND v IS DISTINCT FROM coalesce(w, 1)" };
  const result = await client.callTool({ name: 'oc_sql', arguments: args });
  assert.notEqual(result.isError, true, result.content[0].text);
  assert.deepEqual(requests, [{ method: 'POST', path: `${ADDRESS_PATH}/sql`, body: args }]);
});

test('read-only mode refuses a write word in the text and forwards the same read with the value in params', { timeout: 60000 }, async t => {
  // Control for the refusals above: the value refused inside the text passes as a parameter.
  const { client, requests } = await connect(t, true);
  const refused = await client.callTool({ name: 'oc_sql', arguments: { sql: "SELECT v FROM a WHERE note = 'delete'" } });
  assert.equal(refused.isError, true);
  assert.deepEqual(requests, []);
  const args = { sql: 'SELECT v FROM a WHERE note = $1 AND id IN (SELECT id FROM b) ORDER BY lower(v) LIMIT 5', params: ['delete'] };
  const result = await client.callTool({ name: 'oc_sql', arguments: args });
  assert.notEqual(result.isError, true, result.content[0].text);
  assert.deepEqual(requests, [{ method: 'POST', path: `${ADDRESS_PATH}/sql`, body: args }]);
});
