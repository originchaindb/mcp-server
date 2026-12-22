// oc_describe_schema: one table's columns and types, from the schema list and one fixed query.
// It answers only for one listed table whose rows are plainly its own; every other answer is an error.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const timeout = 60000;
const column = (name, data_type, udt_name, is_nullable, more = {}) =>
  ({ table_schema: 'sales', table_name: 'orders', column_name: name, data_type, udt_name, is_nullable, ...more });
// Position 2 is missing, as after a dropped column.
const ROWS = [column('id', 'bigint', 'int8', 'NO', { ordinal_position: 1 }), column('tags', 'ARRAY', '_text', 'YES', { ordinal_position: 3 })];
const LISTED = ['default.docs', 'sales.orders'];
const COLUMNS = [
  { name: 'id', data_type: 'bigint', udt_name: 'int8', nullable: false },
  { name: 'tags', data_type: 'ARRAY', udt_name: '_text', nullable: true },
];

async function connect(t, answer, overrides = {}, schemas = { body: LISTED }) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    requests.push({ method: req.method, url: req.url, body: raw ? JSON.parse(raw) : undefined });
    const reply = req.url.endsWith('/schemas') ? schemas : answer;
    if (reply.delay) await sleep(reply.delay);
    if (reply.stall) return;
    res.writeHead(reply.status ?? 200, { 'content-type': 'application/json' }).end(JSON.stringify(reply.body));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const client = new Client({ name: 'describe-schema-fixture', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.env.MCP_SERVER_PACKAGE ? 'npx' : process.execPath,
    args: process.env.MCP_SERVER_PACKAGE
      ? ['--yes', '--package', resolve(process.env.MCP_SERVER_PACKAGE), 'originchain-mcp']
      : [resolve('dist/index.js')],
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('OC_'))),
      OC_URL: `http://127.0.0.1:${server.address().port}/db/describe-fixture`, OC_TOKEN: 'fixture-token', ...overrides },
    stderr: 'pipe',
  });
  t.after(async () => {
    await client.close();
    server.closeAllConnections();
    await new Promise(r => server.close(r));
  });
  await client.connect(transport);
  await client.listTools(); // the SDK client then checks results against outputSchema
  return { requests, describe: (args = { schema: 'sales', table: 'orders' }) =>
    client.callTool({ name: 'oc_describe_schema', arguments: args }) };
}
const select = rows => ({ body: { kind: 'select', rows } });

for (const readOnly of [undefined, 'true']) {
  test(`returns names and types; OC_MCP_READONLY=${readOnly}`, { timeout }, async t => {
    const { requests, describe } = await connect(t, select(ROWS), readOnly ? { OC_MCP_READONLY: readOnly } : {});
    const result = await describe();
    assert.notEqual(result.isError, true, result.content[0].text);
    const expected = { schema: 'sales', table: 'orders', columns: COLUMNS };
    assert.deepEqual(result.structuredContent, expected);
    assert.deepEqual(JSON.parse(result.content[0].text), expected);
    assert.deepEqual(requests.map(r => `${r.method} ${r.url}`), ['GET /db/describe-fixture/schemas', 'POST /db/describe-fixture/sql']);
    assert.deepEqual(requests[1].body.params, ['sales', 'orders']);
  });
}

test('names never enter the SQL text, whatever they contain', { timeout }, async t => {
  const hostile = "x'; DROP TABLE orders; --";
  const { requests, describe } = await connect(t, select(ROWS), { OC_MCP_READONLY: 'true' }, { body: [...LISTED, `${hostile}.${hostile}`] });
  await describe();
  const result = await describe({ schema: hostile, table: hostile });
  assert.equal(result.isError, true); // the fixture's rows are another table's
  const [first, second] = requests.filter(r => r.body);
  assert.equal(second.body.sql, first.body.sql);
  assert.deepEqual(second.body.params, [hostile, hostile]);
});

// oc_list_schemas gives `default.docs`. The catalog calls that schema `public`, and has no rows for `default`.
for (const schema of ['default', 'public']) {
  test(`schema ${schema} is asked for as public, the catalog's name for it`, { timeout }, async t => {
    const row = column('id', 'integer', 'int4', 'NO', { table_schema: 'public', table_name: 'docs', ordinal_position: 1 });
    const { requests, describe } = await connect(t, select([row]));
    const result = await describe({ schema, table: 'docs' });
    assert.notEqual(result.isError, true, result.content[0].text);
    assert.equal(result.structuredContent.schema, 'public');
    assert.deepEqual(requests.at(-1).body.params, ['public', 'docs']);
  });
}

// The database would answer for these; the list says that this token has no such table.
for (const [name, args] of [
  ['another table', { schema: 'sales', table: 'payroll' }],
  ['another schema', { schema: 'hr', table: 'orders' }],
  ['the default schema for a table of another one', { schema: 'default', table: 'orders' }],
  ['other letter case', { schema: 'sales', table: 'Orders' }],
]) {
  test(`a table that is not listed is refused before the column query: ${name}`, { timeout }, async t => {
    const { requests, describe } = await connect(t, select(ROWS));
    const result = await describe(args);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /oc_list_schemas does not list table .* this access token cannot see it/);
    assert.deepEqual(requests.map(r => r.url), ['/db/describe-fixture/schemas']);
  });
}

test('two listed tables that the catalog reports under one name are refused before the column query', { timeout }, async t => {
  const { requests, describe } = await connect(t, select(ROWS), {}, { body: ['default.docs', 'public.docs'] });
  for (const schema of ['default', 'public']) {
    const result = await describe({ schema, table: 'docs' });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /`public\.docs` and `default\.docs` are two tables/);
  }
  assert.ok(requests.every(r => r.url.endsWith('/schemas')));
});

test('a refused or unusable schema list is an error, and no column query is sent', { timeout }, async t => {
  for (const [schemas, message] of [[{ status: 403, body: { error: 'denied' } }, /403/], [{ body: { ok: true } }, /not a list/]]) {
    const { requests, describe } = await connect(t, select(ROWS), {}, schemas);
    const result = await describe();
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, message);
    assert.equal(requests.length, 1);
  }
});

test('both requests share one deadline', { timeout }, async t => {
  const { requests, describe } = await connect(t, { stall: true }, { OC_MCP_TIMEOUT_MS: '3000' }, { body: LISTED, delay: 2000 });
  const started = Date.now();
  const result = await describe();
  const elapsed = Date.now() - started;
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /POST .*\/sql timed out after 3000 ms/);
  assert.equal(requests.length, 2);
  assert.ok(elapsed < 4500, `ended after ${elapsed} ms; a deadline for each request would end after 5000`);
});

for (const [name, answer, message] of [
  ['no rows', select([]), /returned no columns/],
  ['another table among the rows', select([...ROWS, column('x', 'text', 'text', 'YES', { table_name: 'secrets', ordinal_position: 4 })]), /not one table's columns/],
  ['another schema', select(ROWS.map(row => ({ ...row, table_schema: 'hr' }))), /not one table's columns/],
  ['two schemas mixed', select([ROWS[0], { ...ROWS[1], table_schema: 'hr' }]), /not one table's columns/],
  ['a repeated column', select([ROWS[0], { ...ROWS[0], ordinal_position: 2 }]), /not one table's columns/],
  // Two tables merged into one answer need not share a column name; they do share positions.
  ['a repeated position under different names', select([...ROWS, column('ssn', 'text', 'text', 'YES', { ordinal_position: 1 })]), /not one table's columns/],
  ['a column without a position', select([ROWS[0], { ...ROWS[1], ordinal_position: undefined }]), /not one table's columns/],
  ['a column without a type', select([ROWS[0], { ...ROWS[1], data_type: undefined }]), /not one table's columns/],
  ['an answer without rows', { body: { kind: 'insert', rows_inserted: 1 } }, /has no rows/],
  ['a refusal by the database', { status: 403, body: { error: 'denied' } }, /403/],
]) {
  test(`is an error, not a list: ${name}`, { timeout }, async t => {
    const { describe } = await connect(t, answer);
    const result = await describe();
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent, undefined);
    assert.match(result.content[0].text, message);
  });
}

test('missing or empty names are refused before any request', { timeout }, async t => {
  const { requests, describe } = await connect(t, select(ROWS));
  for (const args of [{}, { schema: 'sales' }, { schema: '', table: 'orders' }, { schema: 'sales', table: 7 }]) {
    const result = await describe(args);
    assert.equal(result.isError, true, JSON.stringify(args));
    assert.match(result.content[0].text, /`(schema|table)` must be a non-empty string/); // not "Unknown tool"
  }
  assert.equal(requests.length, 0);
});
