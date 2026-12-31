// Deterministic offline unit and stdio tests for oc_docs_search and oc_docs_read:
// - Ranking by title, endpoint (POST /v1/...), terms/synonyms, and URL path tokens
// - Modality filtering, limit bounds, in-memory TTL caching, docs-search.json enrichment, and offline fallback
// - Strict HTTPS origin pinning to https://originchaindb.com, SSRF/redirect/path-traversal rejection, and zero credential leakage
// - Raw /docs/<slug>/index.md fetching, all 9 official llms*.txt corpora, graceful HTML-to-text fallback on 404,
//   section_query heading extraction, and max_chars truncation
// - Zero-credential MCP stdio startup (OC_URL and OC_TOKEN omitted)
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import Ajv from 'ajv';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const docsModuleUrl = process.env.MCP_SERVER_PACKAGE
  ? pathToFileURL(resolve('node_modules/@originchain-db/mcp-server/dist/docs.js'))
  : new URL('../dist/docs.js', import.meta.url);

const {
  DOCS_MODALITIES,
  DOCS_ORIGIN,
  OFFICIAL_LLM_CORPORA,
  assertPinnedDocsUrl,
  clearDocsCache,
  htmlToMarkdownText,
  readOriginChainDbDoc,
  resolveDocTarget,
  searchOriginChainDbDocs,
} = await import(docsModuleUrl);

const DIRECTORY_FIXTURE = [
  {
    url: '/docs/vector/hnsw',
    id: 'en_vec_hnsw',
    title: 'HNSW vector index',
    terms: ['hnsw', 'ef_search', 'high_recall', 'nearest neighbor'],
  },
  {
    url: '/docs/vector/ivf-pq',
    id: 'en_vec_ivfpq',
    title: 'IVF-PQ vector index',
    terms: ['product quantization', 'compression'],
  },
  {
    url: '/docs/api/control-plane/create-embeddings',
    id: 'en_api_embed',
    title: 'Create embeddings',
    endpoint: 'POST /v1/embeddings',
    terms: ['embeddings api'],
  },
  {
    url: '/docs/blueprints/realtime-fraud-detection',
    id: 'en_bp_fraud',
    title: 'Real-time fraud detection',
    terms: ['fraud ring', 'velocity checks', 'graph traversal'],
  },
  {
    url: '/docs/elasticsearch/features/queries/match',
    id: 'en_es_match',
    title: 'Match query',
    terms: ['query dsl', 'full text match', 'analyzer'],
  },
  {
    url: '/docs/sql/constraints',
    id: 'en_sql_constraints',
    title: 'Foreign key and CHECK constraints',
    terms: ['foreign key', 'check constraint', 'referential integrity'],
  },
  {
    url: '/docs/graph/quickstart',
    id: 'en_graph_qs',
    title: 'Run your first graph traversal',
    terms: ['opencypher', 'match', 'relationships'],
  },
  {
    url: '/docs/coming-from/pinecone-qdrant-pgvector',
    id: 'en_mig_vec',
    title: 'Coming from Pinecone, Qdrant, or pgvector',
    terms: ['pgvector migration', 'qdrant', 'pinecone'],
  },
  {
    url: '/docs/sdk/typescript',
    id: 'en_sdk_ts',
    title: 'TypeScript and JavaScript SDK',
    terms: ['npm', 'nodejs', 'typescript sdk'],
  },
  // Non-docs marketing page in directory.json must be ignored by docs search.
  {
    url: '/careers',
    id: 'en_careers',
    title: 'Careers at OriginChainDB',
    terms: ['jobs'],
  },
];

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function textResponse(body, status = 200, contentType = 'text/markdown; charset=utf-8') {
  return new Response(body, {
    status,
    headers: { 'content-type': contentType },
  });
}

test('searchOriginChainDbDocs ranks by title, endpoint, terms/synonyms, and path tokens with 15-minute cache', async t => {
  clearDocsCache();
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url) === 'https://originchaindb.com/pagefind/directory.json') {
      return jsonResponse(DIRECTORY_FIXTURE);
    }
    return textResponse('not found', 404, 'text/plain');
  });

  // 1. Endpoint ranking
  const byEndpoint = await searchOriginChainDbDocs({ query: 'POST /v1/embeddings' });
  assert.equal(byEndpoint.source, 'live');
  assert.equal(byEndpoint.hits[0].slug, 'api/control-plane/create-embeddings');
  assert.equal(byEndpoint.hits[0].endpoint, 'POST /v1/embeddings');
  assert.equal(byEndpoint.hits[0].url, 'https://originchaindb.com/docs/api/control-plane/create-embeddings');
  assert.equal(byEndpoint.hits[0].markdown_url, 'https://originchaindb.com/docs/api/control-plane/create-embeddings/index.md');
  assert.equal(byEndpoint.hits[0].modality, 'api');

  // 2. Path token ranking (cached: should NOT trigger another fetch of directory.json)
  const byPath = await searchOriginChainDbDocs({ query: 'elasticsearch features queries match' });
  assert.equal(byPath.hits[0].slug, 'elasticsearch/features/queries/match');
  assert.equal(byPath.hits[0].modality, 'elasticsearch');
  assert.equal(calls.length, 1, 'directory.json must be served from the in-memory cache');

  // 3. Terms & synonym ranking
  const byTerms = await searchOriginChainDbDocs({ query: 'ef_search high_recall' });
  assert.equal(byTerms.hits[0].slug, 'vector/hnsw');
  assert.equal(byTerms.hits[0].modality, 'vector');

  // 4. Non-docs marketing pages are excluded
  const marketing = await searchOriginChainDbDocs({ query: 'careers jobs' });
  assert.ok(marketing.hits.every(hit => !hit.url.endsWith('/careers')));

  // 5. Outgoing fetch never includes credentials or follows redirects
  assert.equal(calls[0].init.credentials, 'omit');
  assert.equal(calls[0].init.redirect, 'manual');
  assert.equal(calls[0].init.headers?.Authorization, undefined);
});

test('searchOriginChainDbDocs enforces modality filtering and limit bounds', async t => {
  clearDocsCache();
  t.mock.method(globalThis, 'fetch', async () => jsonResponse(DIRECTORY_FIXTURE));

  const vectorOnly = await searchOriginChainDbDocs({ query: 'index', modality: 'vector', limit: 1 });
  assert.equal(vectorOnly.modality, 'vector');
  assert.equal(vectorOnly.hits.length, 1);
  assert.equal(vectorOnly.hits[0].modality, 'vector');

  const migrationOnly = await searchOriginChainDbDocs({ query: 'pgvector', modality: 'migration' });
  assert.equal(migrationOnly.hits.length, 1);
  assert.equal(migrationOnly.hits[0].slug, 'coming-from/pinecone-qdrant-pgvector');
  assert.equal(migrationOnly.hits[0].modality, 'migration');

  await assert.rejects(() => searchOriginChainDbDocs({ query: '   ' }), /`query` must be a non-empty string/);
  await assert.rejects(() => searchOriginChainDbDocs({ query: 'sql', limit: 0 }), /`limit` must be an integer from 1 to 25/);
  await assert.rejects(() => searchOriginChainDbDocs({ query: 'sql', limit: 26 }), /`limit` must be an integer from 1 to 25/);
  await assert.rejects(() => searchOriginChainDbDocs({ query: 'sql', limit: 2.5 }), /`limit` must be an integer from 1 to 25/);
  await assert.rejects(
    () => searchOriginChainDbDocs({ query: 'sql', modality: 'unknown' }),
    /`modality` must be one of/,
  );
  assert.equal(DOCS_MODALITIES.length, 10);
});

test('searchOriginChainDbDocs enriches from docs-search.json when body terms only exist there, and falls back offline', async t => {
  clearDocsCache();
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (String(url) === 'https://originchaindb.com/pagefind/directory.json') {
      return jsonResponse(DIRECTORY_FIXTURE);
    }
    if (String(url) === 'https://originchaindb.com/docs-search.json') {
      return jsonResponse({
        docs: {
          docs: {
            1: {
              url: '/docs/vector/hnsw',
              title: 'HNSW vector index',
              description: 'Tune M and ef_construction parameters for recall.',
              content: 'Sublinear approximate graph navigation with configurable ef_construction.',
              keywords: 'vector hnsw',
            },
          },
        },
      });
    }
    return textResponse('not found', 404);
  });

  const enriched = await searchOriginChainDbDocs({ query: 'ef_construction' });
  assert.equal(enriched.source, 'live');
  assert.equal(enriched.hits[0].slug, 'vector/hnsw');

  // Offline graceful fallback when fetch throws
  clearDocsCache();
  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('ECONNREFUSED offline');
  });

  const offline = await searchOriginChainDbDocs({ query: 'realtime fraud detection', modality: 'blueprints' });
  assert.equal(offline.source, 'fallback');
  assert.ok(offline.hits.length >= 1);
  assert.equal(offline.hits[0].slug, 'blueprints/realtime-fraud-detection');
  assert.equal(offline.hits[0].markdown_url, 'https://originchaindb.com/docs/blueprints/realtime-fraud-detection/index.md');
});

test('resolveDocTarget and readOriginChainDbDoc reject SSRF, redirects, path traversal, and invalid characters before fetch', async t => {
  let fetchCount = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    fetchCount += 1;
    return textResponse('# Unexpected');
  });

  const hostileInputs = [
    '',
    '/',
    '.',
    '..',
    '../etc/passwd',
    'vector/../secret',
    '/docs/vector/../../etc/passwd',
    'vector/./hnsw',
    'vector//hnsw',
    '//evil.example.com/docs/sql',
    'http://originchaindb.com/docs/sql',
    'https://evil.example.com/docs/sql',
    'https://originchaindb.com.evil.example.com/docs/sql',
    'https://originchaindb.com@evil.example.com/docs/sql',
    'https://originchaindb.com:8443/docs/sql',
    'https://originchaindb.com/docs/sql?token=secret',
    'https://originchaindb.com/docs/sql#frag',
    'https://169.254.169.254/latest/meta-data',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'vector\\hnsw',
    '%2e%2e/secret',
    'docs/%2e%2e/secret',
    'Vector/HNSW',
    'vector/hnsw with space',
    'robots.txt',
    'llms-private.txt',
    'pagefind/directory.json',
  ];

  for (const input of hostileInputs) {
    assert.throws(() => resolveDocTarget(input), `resolveDocTarget must reject ${JSON.stringify(input)}`);
    await assert.rejects(
      () => readOriginChainDbDoc({ path_or_corpus: input }),
      `readOriginChainDbDoc must reject ${JSON.stringify(input)}`,
    );
  }
  assert.equal(fetchCount, 0, 'no network request may fire for rejected paths or origins');

  assert.throws(() => assertPinnedDocsUrl('http://originchaindb.com/docs/sql'));
  assert.throws(() => assertPinnedDocsUrl('https://evil.example.com/docs/sql'));
  assert.throws(() => assertPinnedDocsUrl('https://originchaindb.com/docs/../secret'));

  // Redirect responses from originchaindb.com are also refused rather than followed.
  t.mock.method(globalThis, 'fetch', async () => new Response(null, {
    status: 302,
    headers: { location: 'https://evil.example.com/leak' },
  }));
  await assert.rejects(
    () => readOriginChainDbDoc({ path_or_corpus: 'vector/hnsw' }),
    /HTTP redirect \(302\) refused/,
  );
});

test('readOriginChainDbDoc fetches raw /docs/<slug>/index.md and all 9 official llms*.txt corpora', async t => {
  const requestedUrls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    requestedUrls.push(String(url));
    if (String(url).endsWith('/index.md')) {
      return textResponse([
        '# Real-time Fraud Detection Blueprint',
        '',
        'Overview paragraph.',
        '',
        '## Graph Velocity Ring Check',
        '',
        'Run a bounded 2-hop openCypher traversal.',
        '',
        '### Parameters',
        '',
        'Bind `$account_id` safely.',
        '',
        '## Vector Device Fingerprint',
        '',
        'Compare embeddings with `oc_vector_topk`.',
      ].join('\n'));
    }
    return textResponse(`# Corpus ${String(url).split('/').at(-1)}\n\n## Overview\n\nOfficial OriginChainDB reference text.`, 200, 'text/plain');
  });

  // 1. Slug without /docs prefix
  const doc = await readOriginChainDbDoc({ path_or_corpus: 'blueprints/realtime-fraud-detection' });
  assert.equal(doc.format, 'markdown');
  assert.equal(doc.path_or_corpus, 'blueprints/realtime-fraud-detection');
  assert.equal(doc.title, 'Real-time Fraud Detection Blueprint');
  assert.equal(doc.url, 'https://originchaindb.com/docs/blueprints/realtime-fraud-detection');
  assert.equal(doc.markdown_url, 'https://originchaindb.com/docs/blueprints/realtime-fraud-detection/index.md');
  assert.equal(doc.fetched_url, 'https://originchaindb.com/docs/blueprints/realtime-fraud-detection/index.md');
  assert.equal(doc.truncated, false);
  assert.deepEqual(doc.headings, [
    'Real-time Fraud Detection Blueprint',
    'Graph Velocity Ring Check',
    'Parameters',
    'Vector Device Fingerprint',
  ]);

  // 2. Leading /docs/ prefix and section_query filter (includes nested ### Parameters under ## Graph Velocity Ring Check)
  const filtered = await readOriginChainDbDoc({
    path_or_corpus: '/docs/blueprints/realtime-fraud-detection',
    section_query: 'velocity ring',
  });
  assert.match(filtered.content, /## Graph Velocity Ring Check/);
  assert.match(filtered.content, /### Parameters/);
  assert.doesNotMatch(filtered.content, /Vector Device Fingerprint/);

  // 3. All 9 official llms*.txt corpora
  assert.equal(OFFICIAL_LLM_CORPORA.length, 9);
  for (const corpus of OFFICIAL_LLM_CORPORA) {
    const res = await readOriginChainDbDoc({ path_or_corpus: corpus });
    assert.equal(res.format, 'llms_txt', corpus);
    assert.equal(res.url, `${DOCS_ORIGIN}/${corpus}`);
    assert.equal(res.fetched_url, `${DOCS_ORIGIN}/${corpus}`);
    assert.match(res.content, /Official OriginChainDB reference text/);
  }
  assert.ok(requestedUrls.every(u => u.startsWith('https://originchaindb.com/')));
});

test('readOriginChainDbDoc falls back cleanly from 404 index.md to HTML-to-text conversion and enforces max_chars', async t => {
  const sampleHtml = `<!DOCTYPE html>
<html>
  <head>
    <title>HNSW Vector Index | OriginChainDB Docs</title>
    <style>body { color: black; }</style>
    <script>window.__ANALYTICS__ = "ignored";</script>
  </head>
  <body>
    <nav><a href="/docs">Sidebar navigation</a></nav>
    <main>
      <article id="nd-page">
        <h1>HNSW Vector Index</h1>
        <p>Approximate nearest-neighbor search using <code>high_recall</code> or <code>fast</code> mode.</p>
        <h2 id="tuning">Tuning Recall</h2>
        <ul>
          <li>Increase <code>ef_search</code> for higher recall.</li>
          <li>Use parameterized metadata filters.</li>
        </ul>
        <pre><code class="language-json">{"mode": "high_recall", "k": 10}</code></pre>
        <p>${'Detailed vector index benchmark guidance. '.repeat(60)}</p>
      </article>
    </main>
    <footer>Footer boilerplate</footer>
  </body>
</html>`;

  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    calls.push(String(url));
    if (String(url) === 'https://originchaindb.com/docs/vector/hnsw/index.md') {
      return textResponse('Not Found', 404, 'text/plain');
    }
    if (String(url) === 'https://originchaindb.com/docs/vector/hnsw') {
      return textResponse(sampleHtml, 200, 'text/html; charset=utf-8');
    }
    return textResponse('Not Found', 404, 'text/plain');
  });

  const result = await readOriginChainDbDoc({
    path_or_corpus: '/docs/vector/hnsw',
    max_chars: 1200,
  });
  assert.deepEqual(calls, [
    'https://originchaindb.com/docs/vector/hnsw/index.md',
    'https://originchaindb.com/docs/vector/hnsw',
  ]);
  assert.equal(result.format, 'html_fallback');
  assert.equal(result.title, 'HNSW Vector Index');
  assert.equal(result.fetched_url, 'https://originchaindb.com/docs/vector/hnsw');
  assert.equal(result.truncated, true);
  assert.ok(result.content.length <= 1200, `expected <= 1200 chars, got ${result.content.length}`);
  assert.ok(result.total_chars > 1200);
  assert.match(result.content, /# HNSW Vector Index/);
  assert.match(result.content, /## Tuning Recall/);
  assert.match(result.content, /`high_recall`/);
  assert.match(result.content, /```json\n\{"mode": "high_recall", "k": 10\}\n```/);
  assert.doesNotMatch(result.content, /__ANALYTICS__|Sidebar navigation|Footer boilerplate/);

  // Validate max_chars bounds
  await assert.rejects(() => readOriginChainDbDoc({ path_or_corpus: 'vector/hnsw', max_chars: 999 }), /`max_chars` must be an integer from 1000 to 120000/);
  await assert.rejects(() => readOriginChainDbDoc({ path_or_corpus: 'vector/hnsw', max_chars: 120001 }), /`max_chars` must be an integer from 1000 to 120000/);

  // Direct HTML parser check
  const converted = htmlToMarkdownText(sampleHtml);
  assert.equal(converted.title, 'HNSW Vector Index');
  assert.doesNotMatch(converted.markdown, /<script|<nav|<footer/);
});

test('zero-credential MCP stdio mode starts without OC_URL or OC_TOKEN, runs docs tools, and guards database tools', { timeout: 60000 }, async t => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('OC_')));
  const client = new Client({ name: 'docs-zero-cred-fixture', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.env.MCP_SERVER_PACKAGE ? 'npx' : process.execPath,
    args: process.env.MCP_SERVER_PACKAGE
      ? ['--yes', '--package', resolve(process.env.MCP_SERVER_PACKAGE), 'originchain-mcp']
      : [resolve(ROOT, 'dist/index.js')],
    env,
    stderr: 'pipe',
  });
  let stderr = '';
  transport.stderr?.on('data', chunk => { stderr += chunk; });
  t.after(() => client.close());
  await client.connect(transport);

  const { tools } = await client.listTools();
  assert.equal(tools.length, 8);
  assert.match(stderr, /docs-only mode/);

  // Invalid docs arguments are rejected cleanly with isError: true over stdio without network access
  const badPath = await client.callTool({
    name: 'oc_docs_read',
    arguments: { path_or_corpus: 'https://evil.example.com/ssrf' },
  });
  assert.equal(badPath.isError, true);
  assert.match(badPath.content[0].text, /originchaindb\.com/);

  // Database tools report clearly that OC_URL and OC_TOKEN are required while docs tools remain available
  const sqlAttempt = await client.callTool({
    name: 'oc_sql',
    arguments: { sql: 'SELECT 1' },
  });
  assert.equal(sqlAttempt.isError, true);
  assert.match(sqlAttempt.content[0].text, /OC_URL and OC_TOKEN are required for database tools/);

  // Compile and verify outputSchemas for both new tools
  const ajv = new Ajv({ allErrors: true, allowUnionTypes: true });
  for (const toolName of ['oc_docs_search', 'oc_docs_read']) {
    const tool = tools.find(entry => entry.name === toolName);
    assert.ok(tool, `${toolName} advertised`);
    const validate = ajv.compile(tool.outputSchema);
    assert.equal(typeof validate, 'function');
  }
});
