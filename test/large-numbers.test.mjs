// A number JavaScript cannot hold exactly is never returned, or sent, rounded.
// Response bodies are raw text: JSON.stringify in the fixture would round them first.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const timeout = 60000;

async function connect(t, body, status = 200) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    requests.push(raw);
    res.writeHead(status, { 'content-type': 'application/json' }).end(body);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('OC_'))),
    OC_URL: `http://127.0.0.1:${server.address().port}/db/large-numbers-fixture`, OC_TOKEN: 'fixture-token',
  };
  const client = new Client({ name: 'large-numbers-fixture', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.env.MCP_SERVER_PACKAGE ? 'npx' : process.execPath,
    args: process.env.MCP_SERVER_PACKAGE
      ? ['--yes', '--package', resolve(process.env.MCP_SERVER_PACKAGE), 'originchain-mcp']
      : [resolve('dist/index.js')],
    env, stderr: 'pipe',
  });
  t.after(async () => {
    await client.close();
    server.closeAllConnections();
    await new Promise(r => server.close(r));
  });
  await client.connect(transport);
  await client.listTools();
  return { client, requests, env };
}

const select = cell => `{"kind":"select","columns":["n"],"rows":[{"n":${cell}}]}`;

for (const [cell, expected] of [
  // Not exact in JavaScript: the original digits, as a string.
  ['9007199254740993', '9007199254740993'],
  ['-9007199254740993', '-9007199254740993'],
  ['9223372036854775807', '9223372036854775807'],
  ['-9223372036854775808', '-9223372036854775808'],
  ['1152921504606846976', '1152921504606846976'], // 2^60 is a double, but JavaScript prints other digits
  ['0.12345678901234567890123', '0.12345678901234567890123'],
  // Exact in JavaScript, but whole numbers beyond the safe range: strings, like their neighbours.
  ['9007199254740992', '9007199254740992'],
  ['-9007199254740992', '-9007199254740992'],
  ['1234567890123456800', '1234567890123456800'],
  ['1e400', '1e400'], // JSON.stringify would write null
  ['[1,{"deep":9007199254740993}]', [1, { deep: '9007199254740993' }]],
  // Controls: exact, so still what JSON.parse returns.
  ['9007199254740991', 9007199254740991],
  ['-9007199254740991', -9007199254740991],
  ['9007199254740992.0', 9007199254740992],
  ['0', 0],
  ['2.50', 2.5],
  ['0.1', 0.1],
  ['1e21', 1e21],
  ['1.7976931348623157e308', Number.MAX_VALUE],
  ['5e-324', Number.MIN_VALUE],
  ['true', true],
  // Digits inside a string are not a number, also after an escaped quote or backslash.
  ['"9007199254740993"', '9007199254740993'],
  [String.raw`"a\" 9007199254740993, \\"`, 'a" 9007199254740993, \\'],
]) {
  for (const [name, args] of [['oc_sql', { sql: 'SELECT n FROM t' }], ['oc_cypher', { cypher: 'MATCH (t:t) RETURN t.n AS n' }]]) {
    test(`${name} returns ${cell} exactly`, { timeout }, async t => {
      const { client } = await connect(t, select(cell));
      const result = await client.callTool({ name, arguments: args });
      assert.notEqual(result.isError, true, result.content?.[0]?.text);
      const want = { kind: 'select', columns: ['n'], rows: [{ n: expected }] };
      assert.deepEqual(result.structuredContent, want);
      assert.equal(result.content[0].text, JSON.stringify(want, null, 2));
    });
  }
}

// Every whole number around the limit, in one column: the type changes at the limit and nowhere else.
test('a column of whole numbers changes from numbers to strings only at 2^53 - 1', { timeout }, async t => {
  const limit = 2n ** 53n - 1n;
  const values = Array.from({ length: 81 }, (_, i) => limit - 40n + BigInt(i)).flatMap(n => [n, -n]);
  const { client } = await connect(t, `{"kind":"select","columns":["n"],"rows":[${values.map(n => `{"n":${n}}`)}]}`);
  const { structuredContent } = await client.callTool({ name: 'oc_sql', arguments: { sql: 'SELECT n FROM t' } });
  assert.deepEqual(structuredContent.rows.map(row => row.n),
    values.map(n => (n > limit || n < -limit ? String(n) : Number(n))));
});

test('a full-text result and an error body keep large integers', { timeout }, async t => {
  const fts = await connect(t, '[{"id":9007199254740993}]');
  const result = await fts.client.callTool({ name: 'oc_fts_search', arguments: { table: 'docs', field: 'body', query: 'tea' } });
  assert.deepEqual(result.structuredContent, { result: [{ id: '9007199254740993' }] });
  const failing = await connect(t, '{"error":"duplicate key","key":9007199254740993}', 409);
  const error = await failing.client.callTool({ name: 'oc_sql', arguments: { sql: 'SELECT 1' } });
  assert.equal(error.isError, true);
  assert.match(error.content[0].text, /9007199254740993/);
});

const calls = value => [
  ['oc_sql', { sql: 'DELETE FROM t WHERE id = $1', params: [value] }],
  ['oc_sql', { sql: 'SELECT $1', params: [{ nested: [value] }] }],
  ['oc_cypher', { cypher: 'MATCH (t:t) WHERE t.id = $id RETURN t', params: { id: value } }],
];

test('a parameter that may already be rounded is refused before HTTP', { timeout }, async t => {
  const { client, requests } = await connect(t, select('1'));
  // 2 ** 53 is what this server receives when the caller wrote 9007199254740993.
  for (const value of [2 ** 53, -(2 ** 53), 2 ** 63]) {
    for (const [name, args] of calls(value)) {
      const result = await client.callTool({ name, arguments: args });
      assert.equal(result.isError, true, `${name} ${value}`);
      assert.match(result.content[0].text, /may already have been rounded; nothing was sent/);
    }
  }
  assert.equal(requests.length, 0);
});

// The test above starts from a number that this file has already rounded. Here the request line
// itself carries the digits, as a host that keeps them would send it.
test('digits written in the request line are refused, not sent rounded', { timeout }, async t => {
  const { requests, env } = await connect(t, select('1'));
  const child = process.env.MCP_SERVER_PACKAGE
    ? spawn('npx', ['--yes', '--package', resolve(process.env.MCP_SERVER_PACKAGE), 'originchain-mcp'], { env, stdio: ['pipe', 'pipe', 'ignore'] })
    : spawn(process.execPath, [resolve('dist/index.js')], { env, stdio: ['pipe', 'pipe', 'ignore'] });
  t.after(() => child.kill());
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const send = line => child.stdin.write(`${line}\n`);
  const reply = async () => JSON.parse((await lines.next()).value);
  send('{"jsonrpc":"2.0","id":0,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"raw","version":"1"}}}');
  assert.equal((await reply()).id, 0);
  send('{"jsonrpc":"2.0","method":"notifications/initialized"}');
  let id = 0;
  const call = async (name, args) => {
    id += 1;
    send(`{"jsonrpc":"2.0","id":${id},"method":"tools/call","params":{"name":"${name}","arguments":${args}}}`);
    const answer = await reply();
    assert.equal(answer.id, id);
    return answer.result;
  };
  for (const digits of ['9007199254740993', '-9007199254740993', '1e400']) {
    for (const [name, args] of [
      ['oc_sql', `{"sql":"DELETE FROM t WHERE id = $1","params":[${digits}]}`],
      ['oc_cypher', `{"cypher":"MATCH (t:t) WHERE t.id = $id RETURN t","params":{"id":${digits}}}`],
    ]) {
      const result = await call(name, args);
      assert.equal(result.isError, true, `${name} ${digits}`);
      assert.match(result.content[0].text, /may already have been rounded; nothing was sent/);
    }
  }
  assert.equal(requests.length, 0);
  // Control: the same path does send a value it can hold.
  assert.notEqual((await call('oc_sql', '{"sql":"DELETE FROM t WHERE id = $1","params":[9007199254740991]}')).isError, true);
  assert.deepEqual(JSON.parse(requests[0]).params, [9007199254740991]);
});

// A large id comes back as a string. Sent back alone it does not match an integer, and a graph query then
// finds nothing without an error, so every place that explains the refusal must say how to convert it.
test('the refusal, the descriptions and the README say how to send a large integer', { timeout }, async t => {
  const { client } = await connect(t, select('1'));
  const tools = Object.fromEntries((await client.listTools()).tools.map(tool => [tool.name, tool]));
  const refusal = async (name, args) => (await client.callTool({ name, arguments: args })).content[0].text;
  const [sql, , graph] = calls(2 ** 53);
  for (const text of [tools.oc_sql.inputSchema.properties.params.description, await refusal(...sql)]) {
    assert.match(text, /pass its digits as a string and convert it in `sql`, for example WHERE id = CAST\(\$1 AS BIGINT\)/);
  }
  for (const text of [tools.oc_cypher.inputSchema.properties.params.description, await refusal(...graph)]) {
    assert.match(text, /write its digits in `cypher` without quotes, or pass them as a string and convert it, for example WHERE n\.id = toInteger\(\$id\)/);
    assert.match(text, /A string alone does not match an integer: the query would find nothing, without an error/);
  }
  // A rounded decimal looks like any other, so it cannot be refused; the text has to say it.
  assert.match(tools.oc_sql.inputSchema.properties.params.description, /Pass a decimal with more than 15 digits as a string too: as a number it may be rounded, without an error\./);
  const readme = (await readFile(new URL('../README.md', import.meta.url), 'utf8')).replace(/\s+/g, ' ');
  assert.match(readme, /WHERE id = CAST\(\$1 AS BIGINT\)/);
  assert.match(readme, /write the digits in the query without quotes.*toInteger\(\$id\)`\. \*\*A string alone does not match an integer/);
  assert.match(readme, /A decimal with more than 15 digits may still be rounded in `params`, without an error.* pass it as a string/);
});

test('control: safe numbers and digits in a string or in the statement are sent unchanged', { timeout }, async t => {
  const { client, requests } = await connect(t, select('1'));
  for (const value of [Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, 1.5, '9007199254740993']) {
    for (const [name, args] of calls(value)) {
      const result = await client.callTool({ name, arguments: args });
      assert.notEqual(result.isError, true, result.content?.[0]?.text);
      assert.deepEqual(JSON.parse(requests.at(-1)).params, args.params);
    }
  }
  await client.callTool({ name: 'oc_sql', arguments: { sql: 'SELECT n FROM t WHERE id = 9007199254740993' } });
  assert.match(requests.at(-1), /id = 9007199254740993"/);
  assert.equal(requests.length, 13);
});
