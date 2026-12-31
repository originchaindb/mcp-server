/**
 * Zero-credential OriginChainDB documentation search and Markdown / llms-*.txt reader.
 *
 * Security invariants:
 * - Strict HTTPS origin pinning to `https://originchaindb.com` only (no redirects,
 *   no credentials, no user-controlled hosts, ports, userinfo, query strings or fragments).
 * - Strict path validation (`^[a-z0-9/_.-]+$`, rejecting `..`, `.`, `//`, `\`, percent-encoding).
 * - Database credentials (`OC_TOKEN`, `OC_URL`) are never read or forwarded here.
 */

export const DOCS_ORIGIN = "https://originchaindb.com";
export const DOCS_CACHE_TTL_MS = 15 * 60 * 1000;
export const DOCS_FETCH_TIMEOUT_MS = 15_000;

export const DOCS_MODALITIES = [
  "all",
  "sql",
  "vector",
  "elasticsearch",
  "fts",
  "graph",
  "api",
  "blueprints",
  "migration",
  "sdk-cli",
] as const;

export type DocsModalityFilter = (typeof DOCS_MODALITIES)[number];
export type DocEntryModality = Exclude<DocsModalityFilter, "all"> | "general";

export const OFFICIAL_LLM_CORPORA = [
  "llms.txt",
  "llms-core.txt",
  "llms-comparisons.txt",
  "llms-docs-quickstart.txt",
  "llms-sql.txt",
  "llms-vector.txt",
  "llms-graph.txt",
  "llms-search.txt",
  "llms-api-sdk-cli.txt",
] as const;

export type OfficialLlmCorpus = (typeof OFFICIAL_LLM_CORPORA)[number];

export interface DirectoryIndexEntry {
  slug: string;
  title: string;
  url: string;
  markdown_url: string;
  endpoint?: string;
  terms: string[];
  description?: string;
  content?: string;
  modality: DocEntryModality;
}

export interface DocsSearchHit {
  slug: string;
  title: string;
  url: string;
  markdown_url: string;
  endpoint?: string;
  modality: DocEntryModality;
}

export interface DocsSearchResult {
  [key: string]: unknown;
  query: string;
  modality: DocsModalityFilter;
  source: "live" | "fallback";
  hits: DocsSearchHit[];
}

export interface DocsReadResult {
  [key: string]: unknown;
  path_or_corpus: string;
  title: string;
  url: string;
  markdown_url: string;
  fetched_url: string;
  format: "markdown" | "html_fallback" | "llms_txt";
  truncated: boolean;
  total_chars: number;
  headings: string[];
  content: string;
}

/** Verify that an outgoing URL is strictly pinned to https://originchaindb.com with a clean path. */
export function assertPinnedDocsUrl(urlString: string): URL {
  if (!urlString.startsWith(`${DOCS_ORIGIN}/`)) {
    throw new Error("OriginChainDB docs requests are pinned to https://originchaindb.com");
  }
  let parsed: URL;
  try {
    parsed = new URL(urlString);
  } catch {
    throw new Error("Invalid OriginChainDB documentation URL");
  }
  if (
    parsed.origin !== DOCS_ORIGIN ||
    parsed.protocol !== "https:" ||
    parsed.hostname !== "originchaindb.com" ||
    parsed.port !== "" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    parsed.pathname.includes("..") ||
    parsed.pathname.includes("//") ||
    parsed.pathname.includes("\\") ||
    parsed.href !== urlString
  ) {
    throw new Error("OriginChainDB docs requests are pinned to https://originchaindb.com without redirects or query parameters");
  }
  return parsed;
}

interface RawFetchResponse {
  status: number;
  ok: boolean;
  contentType: string;
  text: string;
}

async function pinnedGet(urlString: string, signal?: AbortSignal, timeoutMs = DOCS_FETCH_TIMEOUT_MS): Promise<RawFetchResponse> {
  const parsed = assertPinnedDocsUrl(urlString);
  const controller = new AbortController();
  let abortedBy: "caller" | "timeout" | undefined;
  const abort = (cause: "caller" | "timeout") => {
    if (!controller.signal.aborted) {
      abortedBy = cause;
      controller.abort();
    }
  };
  const onCancel = () => abort("caller");
  signal?.addEventListener("abort", onCancel, { once: true });
  if (signal?.aborted) onCancel();
  const timer = setTimeout(() => abort("timeout"), timeoutMs);
  timer.unref();
  const operation = `OriginChainDB docs GET ${parsed.pathname}`;
  try {
    controller.signal.throwIfAborted();
    const res = await fetch(urlString, {
      method: "GET",
      redirect: "manual",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      headers: {
        Accept: "text/markdown, text/plain, application/json, text/html;q=0.8",
      },
      signal: controller.signal,
    });
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel();
      throw new Error(`${operation}: HTTP redirect (${res.status}) refused`);
    }
    const text = await res.text();
    return {
      status: res.status,
      ok: res.ok,
      contentType: res.headers.get("content-type") ?? "",
      text,
    };
  } catch (error) {
    if (abortedBy === "timeout") {
      throw new Error(`${operation} timed out after ${timeoutMs} ms`);
    }
    if (abortedBy === "caller") {
      throw new Error(`${operation} cancelled`);
    }
    if (error instanceof Error && error.message.startsWith(operation)) {
      throw error;
    }
    throw new Error(`${operation}: HTTP request failed`);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onCancel);
  }
}

/** Classify a `/docs/...` path into a canonical documentation modality. */
export function classifyDocModality(docPath: string, endpoint?: string): DocEntryModality {
  const clean = docPath.replace(/^\/+/, "").replace(/^docs\/?/, "").replace(/\/+$/, "");
  const first = clean.split("/")[0] ?? "";
  switch (first) {
    case "sql":
    case "transactions":
    case "schemas":
    case "insert":
    case "query":
    case "postgresql-compatibility":
    case "compatibility":
    case "connect-sql-client":
    case "connect-wire-protocols":
      return "sql";
    case "vector":
    case "embeddings":
    case "rag":
      return "vector";
    case "elasticsearch":
    case "connect-elasticsearch":
    case "geo":
      return "elasticsearch";
    case "fts":
      return "fts";
    case "graph":
      return "graph";
    case "blueprints":
    case "examples":
      return "blueprints";
    case "migrate":
    case "coming-from":
      return "migration";
    case "sdk":
    case "cli":
    case "integrations":
      return "sdk-cli";
    case "api":
    case "auth":
    case "http-recipes":
    case "bulk-pagination":
    case "postman-and-collections":
    case "rate-limits":
    case "errors":
    case "webhooks":
    case "ask":
    case "nql":
      return "api";
    default:
      return endpoint ? "api" : "general";
  }
}

function makeDocEntry(
  docPath: string,
  title: string,
  terms: string[] = [],
  endpoint?: string,
  modalityOverride?: DocEntryModality,
): DirectoryIndexEntry {
  const normalizedPath = docPath.replace(/\/+$/, "") || "/docs";
  const slug = normalizedPath === "/docs" ? "docs" : normalizedPath.replace(/^\/docs\//, "");
  const url = `${DOCS_ORIGIN}${normalizedPath}`;
  const markdownUrl = normalizedPath === "/docs"
    ? `${DOCS_ORIGIN}/docs/index.md`
    : `${DOCS_ORIGIN}/docs/${slug}/index.md`;
  return {
    slug,
    title,
    url,
    markdown_url: markdownUrl,
    ...(endpoint ? { endpoint } : {}),
    terms,
    modality: modalityOverride ?? classifyDocModality(normalizedPath, endpoint),
  };
}

function makeCorpusEntry(
  corpus: OfficialLlmCorpus,
  title: string,
  modality: DocEntryModality,
  terms: string[],
): DirectoryIndexEntry {
  const url = `${DOCS_ORIGIN}/${corpus}`;
  return {
    slug: corpus,
    title,
    url,
    markdown_url: url,
    terms,
    modality,
  };
}

/** Curated built-in handbook and LLM corpus map used when live index endpoints are unreachable. */
export const FALLBACK_DOCS_DIRECTORY: readonly DirectoryIndexEntry[] = [
  makeDocEntry("/docs", "OriginChainDB documentation", ["documentation", "overview", "handbook"]),
  makeDocEntry("/docs/quickstart", "Run your first query", ["quickstart", "getting started", "first query"]),
  makeDocEntry("/docs/sql", "SQL reference", ["sql", "select", "joins", "aggregates", "ddl", "dml"]),
  makeDocEntry("/docs/sql/quickstart", "Run your first SQL query", ["sql quickstart", "parameterized query", "select"]),
  makeDocEntry("/docs/sql/constraints", "Foreign key and CHECK constraints", ["constraints", "foreign key", "check"]),
  makeDocEntry("/docs/sql/materialized-views", "Materialized views", ["materialized views", "refresh", "views"]),
  makeDocEntry("/docs/transactions", "Transactions and isolation", ["transactions", "acid", "commit", "rollback"]),
  makeDocEntry("/docs/postgresql-compatibility", "PostgreSQL compatibility", ["postgresql", "sql dialect", "catalog"]),
  makeDocEntry("/docs/compatibility/mysql-wire", "MySQL wire compatibility", ["mysql", "wire compatibility", "sql"]),
  makeDocEntry("/docs/compatibility/sqlserver-tds", "SQL Server TDS compatibility", ["tds", "sql server", "wire"]),
  makeDocEntry("/docs/compatibility/oracle-dialect", "Oracle SQL dialect compatibility", ["oracle", "dialect", "plsql"]),
  makeDocEntry("/docs/vector", "Vector search", ["vector", "similarity search", "topk", "hnsw", "ivf", "ann", "knn"]),
  makeDocEntry("/docs/vector/hnsw", "HNSW vector index", ["hnsw", "ef_search", "ef_construction", "high_recall", "recall"]),
  makeDocEntry("/docs/vector/ivf", "IVF vector index", ["ivf", "nlist", "nprobe", "inverted file"]),
  makeDocEntry("/docs/vector/ivf-pq", "IVF-PQ vector index", ["ivf-pq", "product quantization", "compression"]),
  makeDocEntry("/docs/vector/quantization", "Vector quantization", ["quantization", "int8", "fp16", "binary"]),
  makeDocEntry("/docs/embeddings", "Embeddings and auto-embedding", ["embeddings", "clip", "text embeddings"]),
  makeDocEntry("/docs/rag", "Retrieval-augmented generation (RAG)", ["rag", "hybrid retrieval", "chunking", "reranking"]),
  makeDocEntry("/docs/elasticsearch", "Elasticsearch-compatible API", ["elasticsearch", "es", "_search", "query dsl"]),
  makeDocEntry("/docs/elasticsearch/features/queries/match", "Match query (Elasticsearch DSL)", ["match", "match_phrase", "query dsl", "bm25"]),
  makeDocEntry("/docs/elasticsearch/aggregations", "Elasticsearch aggregations", ["aggregations", "aggs", "terms", "histogram"]),
  makeDocEntry("/docs/elasticsearch/bulk", "Bulk ingest and safe concurrent writes", ["_bulk", "ndjson", "ingest"]),
  makeDocEntry("/docs/fts", "Full-text search", ["fts", "full-text search", "bm25", "phrase search", "lexical"]),
  makeDocEntry("/docs/graph", "Graph queries and openCypher", ["graph", "cypher", "opencypher", "match", "traversal", "relationships"]),
  makeDocEntry("/docs/graph/quickstart", "Run your first graph traversal", ["graph quickstart", "cypher match", "nodes", "edges"]),
  makeDocEntry("/docs/graph/embeddings", "Graph embeddings", ["graph embeddings", "node2vec", "link prediction"]),
  makeDocEntry("/docs/api", "HTTP API reference", ["api", "rest api", "http endpoints"]),
  makeDocEntry("/docs/api/authentication", "API authentication", ["authentication", "bearer token", "access token", "connect"]),
  makeDocEntry("/docs/api/control-plane/create-embeddings", "Create embeddings", ["embeddings", "api"], "POST /v1/embeddings"),
  makeDocEntry("/docs/api/control-plane/create-vector-index", "Create vector index", ["vector index", "create index"], "POST /v1/projects/{project_id}/vector-indexes"),
  makeDocEntry("/docs/api/control-plane/configure-vector-index", "Configure vector index", ["configure vector index"], "PATCH /v1/projects/{project_id}/vector-indexes/{index_name}"),
  makeDocEntry("/docs/blueprints", "Architecture blueprints", ["blueprints", "reference architectures", "multimodal"]),
  makeDocEntry("/docs/blueprints/realtime-fraud-detection", "Real-time fraud detection blueprint", ["fraud detection", "graph", "vector", "sql", "realtime"]),
  makeDocEntry("/docs/blueprints/hybrid-graphrag", "Hybrid GraphRAG blueprint", ["graphrag", "rag", "cypher", "vector", "fts"]),
  makeDocEntry("/docs/blueprints/multimodal-ecommerce-search", "Multimodal e-commerce search blueprint", ["ecommerce", "image search", "clip", "facets"]),
  makeDocEntry("/docs/migrate", "Migration and schema enhancements", ["migrate", "migration", "import", "cdc"]),
  makeDocEntry("/docs/migrate/database", "Move an existing database", ["database migration", "cutover", "replication"]),
  makeDocEntry("/docs/coming-from", "Coming from another database", ["coming from", "migration guides", "comparison"]),
  makeDocEntry("/docs/coming-from/postgresql-rds-supabase", "Coming from PostgreSQL or Supabase", ["postgresql", "supabase", "sql migration"]),
  makeDocEntry("/docs/coming-from/pinecone-qdrant-pgvector", "Coming from Pinecone, Qdrant, or pgvector", ["pinecone", "qdrant", "pgvector", "vector migration"]),
  makeDocEntry("/docs/coming-from/elasticsearch-opensearch", "Coming from Elasticsearch or OpenSearch", ["elasticsearch", "opensearch", "search migration"]),
  makeDocEntry("/docs/coming-from/neo4j", "Coming from Neo4j", ["neo4j", "cypher", "bolt", "graph migration"]),
  makeDocEntry("/docs/sdk", "Official SDKs", ["sdk", "client libraries"]),
  makeDocEntry("/docs/sdk/typescript", "TypeScript and JavaScript SDK", ["typescript", "javascript", "node", "npm"]),
  makeDocEntry("/docs/sdk/python", "Python SDK", ["python", "pip", "async"]),
  makeDocEntry("/docs/sdk/go", "Go SDK", ["golang", "go"]),
  makeDocEntry("/docs/cli", "CLI quickstart and reference", ["cli", "command line", "terminal"]),
  makeDocEntry("/docs/integrations/mcp", "Connect your AI client to OriginChainDB (MCP)", ["mcp", "model context protocol", "cursor", "claude", "vscode"]),
  makeCorpusEntry("llms.txt", "OriginChainDB LLM index (llms.txt)", "general", ["llms.txt", "ai index", "overview"]),
  makeCorpusEntry("llms-core.txt", "Core product and architecture corpus (llms-core.txt)", "general", ["llms-core.txt", "architecture", "pricing"]),
  makeCorpusEntry("llms-comparisons.txt", "Database comparisons corpus (llms-comparisons.txt)", "migration", ["llms-comparisons.txt", "compare", "alternatives"]),
  makeCorpusEntry("llms-docs-quickstart.txt", "Developer quickstart and overview corpus (llms-docs-quickstart.txt)", "sdk-cli", ["llms-docs-quickstart.txt", "quickstart", "mcp", "sdk"]),
  makeCorpusEntry("llms-sql.txt", "SQL and wire compatibility corpus (llms-sql.txt)", "sql", ["llms-sql.txt", "sql corpus", "transactions"]),
  makeCorpusEntry("llms-vector.txt", "Vector search and embeddings corpus (llms-vector.txt)", "vector", ["llms-vector.txt", "vector corpus", "hnsw", "ivf-pq"]),
  makeCorpusEntry("llms-graph.txt", "Graph and openCypher corpus (llms-graph.txt)", "graph", ["llms-graph.txt", "graph corpus", "cypher"]),
  makeCorpusEntry("llms-search.txt", "Full-text and Elasticsearch-compatible search corpus (llms-search.txt)", "elasticsearch", ["llms-search.txt", "fts", "bm25", "elasticsearch"]),
  makeCorpusEntry("llms-api-sdk-cli.txt", "HTTP API, SDKs, CLI, and MCP corpus (llms-api-sdk-cli.txt)", "api", ["llms-api-sdk-cli.txt", "api", "sdk", "cli", "mcp"]),
];

interface CachedIndex {
  entries: DirectoryIndexEntry[];
  source: "live" | "fallback";
  expiresAt: number;
  enrichedWithDocsSearch: boolean;
}

let cachedIndex: CachedIndex | undefined;

/** Clear the in-memory documentation directory cache (used by deterministic tests). */
export function clearDocsCache(): void {
  cachedIndex = undefined;
}

function isCleanDocUrlPath(urlPath: string): boolean {
  if (urlPath !== "/docs" && !urlPath.startsWith("/docs/")) return false;
  if (urlPath.includes("..") || urlPath.includes("//")) return false;
  return /^[a-z0-9/_.-]+$/.test(urlPath);
}

function parseDirectoryJson(raw: string): DirectoryIndexEntry[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;
  const byUrl = new Map<string, DirectoryIndexEntry>();
  for (const item of parsed) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    if (typeof record.url !== "string" || typeof record.title !== "string") continue;
    const cleanPath = record.url.replace(/\/+$/, "") || "/";
    if (!isCleanDocUrlPath(cleanPath)) continue;
    const terms = Array.isArray(record.terms)
      ? record.terms.filter((t): t is string => typeof t === "string")
      : [];
    const endpoint = typeof record.endpoint === "string" && record.endpoint.trim() !== ""
      ? record.endpoint.trim()
      : undefined;
    const entry = makeDocEntry(cleanPath, record.title.trim(), terms, endpoint);
    byUrl.set(entry.url, entry);
  }
  if (byUrl.size === 0) return undefined;
  // Also include the 9 official LLM corpora so agents searching for "llms.txt" or "llms-vector" discover them.
  for (const fallback of FALLBACK_DOCS_DIRECTORY) {
    if (fallback.slug.endsWith(".txt") && !byUrl.has(fallback.url)) {
      byUrl.set(fallback.url, fallback);
    }
  }
  return [...byUrl.values()];
}

function mergeDocsSearchJson(existing: DirectoryIndexEntry[], raw: string): DirectoryIndexEntry[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const root = parsed as Record<string, unknown>;
  const docsContainer = typeof root.docs === "object" && root.docs !== null
    ? (root.docs as Record<string, unknown>).docs
    : undefined;
  const records: unknown[] = Array.isArray(parsed)
    ? parsed
    : typeof docsContainer === "object" && docsContainer !== null
      ? Object.values(docsContainer as Record<string, unknown>)
      : [];
  if (records.length === 0) return undefined;

  const byUrl = new Map<string, DirectoryIndexEntry>(existing.map((e) => [e.url, { ...e }]));
  let addedOrUpdated = 0;
  for (const item of records) {
    if (typeof item !== "object" || item === null) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.url !== "string" || typeof rec.title !== "string") continue;
    const cleanPath = rec.url.replace(/\/+$/, "") || "/";
    if (!isCleanDocUrlPath(cleanPath)) continue;
    const description = typeof rec.description === "string" ? rec.description : undefined;
    const content = typeof rec.content === "string" ? rec.content.slice(0, 1200) : undefined;
    const keywords = typeof rec.keywords === "string"
      ? rec.keywords.split(/\s+/).filter(Boolean)
      : [];
    const base = makeDocEntry(cleanPath, rec.title.trim(), keywords);
    const prev = byUrl.get(base.url);
    if (prev) {
      prev.description = description ?? prev.description;
      prev.content = content ?? prev.content;
      if (keywords.length) {
        prev.terms = [...new Set([...prev.terms, ...keywords])];
      }
    } else {
      byUrl.set(base.url, { ...base, description, content });
    }
    addedOrUpdated += 1;
  }
  return addedOrUpdated > 0 ? [...byUrl.values()] : undefined;
}

async function loadDocsDirectory(signal?: AbortSignal): Promise<{ entries: DirectoryIndexEntry[]; source: "live" | "fallback" }> {
  const now = Date.now();
  if (cachedIndex && cachedIndex.expiresAt > now) {
    return { entries: cachedIndex.entries, source: cachedIndex.source };
  }
  try {
    const res = await pinnedGet(`${DOCS_ORIGIN}/pagefind/directory.json`, signal);
    if (res.ok) {
      const entries = parseDirectoryJson(res.text);
      if (entries && entries.length > 0) {
        cachedIndex = {
          entries,
          source: "live",
          expiresAt: now + DOCS_CACHE_TTL_MS,
          enrichedWithDocsSearch: false,
        };
        return { entries, source: "live" };
      }
    }
  } catch (err) {
    if (signal?.aborted) throw err;
  }

  // Secondary live fallback: try docs-search.json before falling back to the built-in map.
  try {
    const res = await pinnedGet(`${DOCS_ORIGIN}/docs-search.json`, signal);
    if (res.ok) {
      const entries = mergeDocsSearchJson([...FALLBACK_DOCS_DIRECTORY], res.text);
      if (entries && entries.length > 0) {
        cachedIndex = {
          entries,
          source: "live",
          expiresAt: now + DOCS_CACHE_TTL_MS,
          enrichedWithDocsSearch: true,
        };
        return { entries, source: "live" };
      }
    }
  } catch (err) {
    if (signal?.aborted) throw err;
  }

  // Offline / unreachable fallback (short 60s TTL so recovery is automatic once online).
  const fallbackEntries = [...FALLBACK_DOCS_DIRECTORY];
  cachedIndex = {
    entries: fallbackEntries,
    source: "fallback",
    expiresAt: now + 60_000,
    enrichedWithDocsSearch: false,
  };
  return { entries: fallbackEntries, source: "fallback" };
}

const SYNONYMS: Readonly<Record<string, readonly string[]>> = {
  knn: ["vector", "topk", "hnsw", "similarity"],
  ann: ["vector", "hnsw", "ivf", "topk"],
  embedding: ["embeddings", "vector"],
  embeddings: ["embedding", "vector"],
  pgvector: ["pinecone", "qdrant", "vector", "coming-from"],
  cypher: ["graph", "opencypher"],
  opencypher: ["graph", "cypher"],
  neo4j: ["graph", "bolt", "coming-from"],
  bm25: ["fts", "full-text", "elasticsearch", "match"],
  lexical: ["fts", "full-text", "bm25"],
  es: ["elasticsearch"],
  opensearch: ["elasticsearch", "coming-from"],
  mcp: ["integrations", "claude", "cursor"],
  fraud: ["realtime-fraud-detection", "blueprints"],
  graphrag: ["hybrid-graphrag", "blueprints", "rag", "graph"],
  cdc: ["migrate", "replication"],
};

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((tok) => tok.length > 0);
}

function scoreEntry(
  entry: DirectoryIndexEntry,
  qLower: string,
  qSlugForm: string,
  qTokens: string[],
  synonymTokens: string[],
): number {
  let score = 0;
  const titleLower = entry.title.toLowerCase();
  const titleTokens = new Set(tokenize(titleLower));
  const slugLower = entry.slug.toLowerCase();
  const slugSegments = slugLower.split("/");
  const slugTokens = new Set(tokenize(slugLower));
  const endpointLower = entry.endpoint?.toLowerCase() ?? "";
  const endpointTokens = new Set(tokenize(endpointLower));
  const termsLower = entry.terms.map((t) => t.toLowerCase());
  const termTokens = new Set(termsLower.flatMap(tokenize));
  const bodyLower = `${entry.description ?? ""} ${entry.content ?? ""}`.toLowerCase();
  const bodyTokens = bodyLower ? new Set(tokenize(bodyLower)) : new Set<string>();

  // 1. Endpoint matching (e.g. "POST /v1/embeddings" or "/v1/projects")
  if (endpointLower) {
    if (endpointLower === qLower) {
      score += 160;
    } else {
      const endpointPathOnly = endpointLower.replace(/^(get|post|put|patch|delete|head)\s+/, "");
      const queryPathOnly = qLower.replace(/^(get|post|put|patch|delete|head)\s+/, "");
      if (queryPathOnly.startsWith("/") && endpointPathOnly === queryPathOnly) {
        score += 130;
      } else if (queryPathOnly.length >= 4 && endpointLower.includes(queryPathOnly)) {
        score += 85;
      }
    }
  }

  // 2. Exact / phrase slug & URL path matching
  if (slugLower === qLower || slugLower === qSlugForm || `/docs/${slugLower}` === qLower) {
    score += 150;
  } else if (slugSegments.at(-1) === qSlugForm && qSlugForm.length >= 2) {
    score += 75;
  } else if (qSlugForm.length >= 3 && slugLower.includes(qSlugForm)) {
    score += 50;
  }

  // 3. Title exact / prefix / phrase matching
  if (titleLower === qLower) {
    score += 140;
  } else if (titleLower.startsWith(qLower) && qLower.length >= 3) {
    score += 80;
  } else if (qLower.length >= 3 && titleLower.includes(qLower)) {
    score += 55;
  }

  // 4. Terms / synonyms exact or phrase match
  if (termsLower.some((t) => t === qLower)) {
    score += 65;
  } else if (qLower.length >= 3 && termsLower.some((t) => t.includes(qLower))) {
    score += 35;
  }

  // 5. Per-token scoring across endpoint, title, slug, terms, and optional description/body
  let matchedQueryTokens = 0;
  for (const tok of qTokens) {
    let tokMatched = false;
    if (endpointTokens.has(tok)) {
      score += ["get", "post", "put", "patch", "delete", "v1"].includes(tok) ? 10 : 30;
      tokMatched = true;
    }
    if (titleTokens.has(tok)) {
      score += 26;
      tokMatched = true;
    } else if (tok.length >= 3 && [...titleTokens].some((w) => w.startsWith(tok))) {
      score += 14;
      tokMatched = true;
    }
    if (slugTokens.has(tok)) {
      score += slugSegments.at(-1)?.includes(tok) ? 24 : 18;
      tokMatched = true;
    } else if (tok.length >= 3 && [...slugTokens].some((w) => w.startsWith(tok))) {
      score += 10;
      tokMatched = true;
    }
    if (termTokens.has(tok)) {
      score += 16;
      tokMatched = true;
    } else if (tok.length >= 3 && [...termTokens].some((w) => w.startsWith(tok))) {
      score += 8;
      tokMatched = true;
    }
    if (!tokMatched && bodyTokens.has(tok)) {
      score += 7;
      tokMatched = true;
    }
    if (tokMatched) matchedQueryTokens += 1;
  }

  // 6. Expanded domain synonyms
  for (const syn of synonymTokens) {
    if (titleTokens.has(syn) || slugTokens.has(syn) || termTokens.has(syn)) {
      score += 9;
    } else if (bodyTokens.has(syn)) {
      score += 3;
    }
  }

  // 7. Full token-coverage bonus for multi-token queries
  if (qTokens.length > 1 && matchedQueryTokens === qTokens.length) {
    score += 35;
  }

  return score;
}

function rankEntries(
  entries: readonly DirectoryIndexEntry[],
  query: string,
  modality: DocsModalityFilter,
  limit: number,
): DocsSearchHit[] {
  const qLower = query.trim().toLowerCase();
  const qTokens = [...new Set(tokenize(qLower))];
  const qSlugForm = qTokens.join("-");
  const synonymSet = new Set<string>();
  for (const tok of qTokens) {
    for (const syn of SYNONYMS[tok] ?? []) {
      for (const sub of tokenize(syn)) {
        if (!qTokens.includes(sub)) synonymSet.add(sub);
      }
    }
  }
  const synonymTokens = [...synonymSet];

  const candidates = modality === "all"
    ? entries
    : entries.filter((entry) => entry.modality === modality);

  const scored: Array<{ entry: DirectoryIndexEntry; score: number; depth: number }> = [];
  for (const entry of candidates) {
    const score = scoreEntry(entry, qLower, qSlugForm, qTokens, synonymTokens);
    if (score > 0) {
      scored.push({
        entry,
        score,
        depth: entry.slug.split("/").length,
      });
    }
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.depth !== b.depth) return a.depth - b.depth;
    return a.entry.url.localeCompare(b.entry.url);
  });

  return scored.slice(0, limit).map(({ entry }) => ({
    slug: entry.slug,
    title: entry.title,
    url: entry.url,
    markdown_url: entry.markdown_url,
    ...(entry.endpoint ? { endpoint: entry.endpoint } : {}),
    modality: entry.modality,
  }));
}

/** Search OriginChainDB documentation pages and LLM corpora. */
export async function searchOriginChainDbDocs(
  args: { query: string; modality?: DocsModalityFilter; limit?: number },
  signal?: AbortSignal,
): Promise<DocsSearchResult> {
  const query = args.query.trim();
  if (!query) {
    throw new Error("`query` must be a non-empty string");
  }
  const modality: DocsModalityFilter = args.modality ?? "all";
  if (!(DOCS_MODALITIES as readonly string[]).includes(modality)) {
    throw new Error(`\`modality\` must be one of: ${DOCS_MODALITIES.join(", ")}`);
  }
  const limit = args.limit ?? 8;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 25) {
    throw new Error("`limit` must be an integer from 1 to 25");
  }

  let { entries, source } = await loadDocsDirectory(signal);
  let hits = rankEntries(entries, query, modality, limit);

  // Optional enrichment from docs-search.json when live directory.json had no body match yet.
  if (hits.length === 0 && source === "live" && cachedIndex && !cachedIndex.enrichedWithDocsSearch) {
    cachedIndex.enrichedWithDocsSearch = true;
    try {
      const res = await pinnedGet(`${DOCS_ORIGIN}/docs-search.json`, signal);
      if (res.ok) {
        const merged = mergeDocsSearchJson(entries, res.text);
        if (merged) {
          cachedIndex.entries = merged;
          entries = merged;
          hits = rankEntries(entries, query, modality, limit);
        }
      }
    } catch (err) {
      if (signal?.aborted) throw err;
    }
  }

  return {
    query,
    modality,
    source,
    hits,
  };
}

export type ResolvedDocTarget =
  | {
      kind: "corpus";
      normalizedId: OfficialLlmCorpus;
      canonicalUrl: string;
      markdownUrl: string;
    }
  | {
      kind: "doc";
      normalizedId: string;
      canonicalUrl: string;
      markdownUrl: string;
    };

const DISALLOWED_DOC_EXTENSIONS = /\.(json|xml|js|mjs|cjs|ts|css|map|png|jpg|jpeg|gif|webp|svg|ico|pdf|zip|gz|tgz|wasm|bin)$/;

/**
 * Strictly validate and normalize `path_or_corpus`.
 * Accepts a docs slug/path (such as `blueprints/realtime-fraud-detection`, `/docs/vector/hnsw`,
 * `elasticsearch/features/queries/match`, or a pinned `https://originchaindb.com/docs/...` URL)
 * or one of the 9 official `llms*.txt` corpus names.
 */
export function resolveDocTarget(rawInput: string): ResolvedDocTarget {
  if (typeof rawInput !== "string" || rawInput.length === 0) {
    throw new Error("`path_or_corpus` must be a non-empty string");
  }
  if (rawInput.startsWith("//")) {
    throw new Error("`path_or_corpus` must not start with '//' or reference an external host");
  }

  let relPath = rawInput;
  if (rawInput.includes(":") || rawInput.includes("@")) {
    if (!rawInput.startsWith(`${DOCS_ORIGIN}/`)) {
      throw new Error("`path_or_corpus` must be a relative docs path/corpus or a pinned https://originchaindb.com/ URL");
    }
    assertPinnedDocsUrl(rawInput);
    relPath = rawInput.slice(`${DOCS_ORIGIN}/`.length);
  }

  if (relPath.length === 0) {
    throw new Error("`path_or_corpus` must name a documentation path or official llms*.txt corpus");
  }
  if (relPath.includes("//")) {
    throw new Error("`path_or_corpus` must not contain '//'");
  }
  if (relPath.includes("..")) {
    throw new Error("`path_or_corpus` must not contain '..'");
  }
  if (!/^[a-z0-9/_.-]+$/.test(relPath)) {
    throw new Error("`path_or_corpus` must match ^[a-z0-9/_.-]+$ (lowercase ASCII letters, digits, '/', '_', '.', '-')");
  }

  const trimmed = relPath.replace(/^\/|\/$/g, "");
  if (trimmed.length === 0) {
    throw new Error("`path_or_corpus` must not be '/'");
  }
  const segments = trimmed.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
    throw new Error("`path_or_corpus` contains an invalid '.' or '..' segment");
  }

  if ((OFFICIAL_LLM_CORPORA as readonly string[]).includes(trimmed)) {
    const corpus = trimmed as OfficialLlmCorpus;
    const url = `${DOCS_ORIGIN}/${corpus}`;
    assertPinnedDocsUrl(url);
    return {
      kind: "corpus",
      normalizedId: corpus,
      canonicalUrl: url,
      markdownUrl: url,
    };
  }

  if (trimmed.endsWith(".txt")) {
    throw new Error(
      `Unsupported .txt corpus \`${trimmed}\`; allowed corpora are: ${OFFICIAL_LLM_CORPORA.join(", ")}`,
    );
  }

  let slug = trimmed;
  if (slug === "docs" || slug === "docs/index.md" || slug === "index.md" || slug === "docs/index.html" || slug === "index.html") {
    slug = "";
  } else {
    if (slug.startsWith("docs/")) slug = slug.slice("docs/".length);
    if (slug.endsWith("/index.md")) slug = slug.slice(0, -"/index.md".length);
    else if (slug.endsWith(".md")) slug = slug.slice(0, -".md".length);
    else if (slug.endsWith("/index.html")) slug = slug.slice(0, -"/index.html".length);
    else if (slug.endsWith(".html")) slug = slug.slice(0, -".html".length);
  }

  if (slug !== "") {
    if (DISALLOWED_DOC_EXTENSIONS.test(slug)) {
      throw new Error("`path_or_corpus` must name a documentation page or official llms*.txt corpus");
    }
    const slugSegments = slug.split("/");
    if (slugSegments.some((seg) => seg === "" || seg === "." || seg === "..")) {
      throw new Error("`path_or_corpus` contains an invalid documentation slug segment");
    }
  }

  const canonicalUrl = slug === "" ? `${DOCS_ORIGIN}/docs` : `${DOCS_ORIGIN}/docs/${slug}`;
  const markdownUrl = slug === "" ? `${DOCS_ORIGIN}/docs/index.md` : `${DOCS_ORIGIN}/docs/${slug}/index.md`;
  assertPinnedDocsUrl(canonicalUrl);
  assertPinnedDocsUrl(markdownUrl);

  return {
    kind: "doc",
    normalizedId: slug === "" ? "docs" : slug,
    canonicalUrl,
    markdownUrl,
  };
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : "";
    });
}

function stripInlineTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, "")).replace(/[ \t]+/g, " ").trim();
}

/** Convert an OriginChainDB HTML documentation page into clean Markdown-structured text. */
export function htmlToMarkdownText(html: string): { title: string; markdown: string } {
  const pageTitleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const rawPageTitle = pageTitleMatch ? stripInlineTags(pageTitleMatch[1]) : "";

  const articleMatch = /<article\b[^>]*>([\s\S]*?)<\/article>/i.exec(html);
  const mainMatch = !articleMatch ? /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(html) : null;
  const bodyMatch = !articleMatch && !mainMatch ? /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(html) : null;
  let body = articleMatch?.[1] ?? mainMatch?.[1] ?? bodyMatch?.[1] ?? html;

  body = body
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|svg|noscript|nav|header|footer|aside)\b[^>]*>[\s\S]*?<\/\1>/gi, "");

  // Preserve <pre>...</pre> fenced code blocks verbatim using placeholders.
  const codeBlocks: string[] = [];
  body = body.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_m, inner: string) => {
    const langMatch = /language-([a-z0-9_+-]+)/i.exec(inner);
    const lang = langMatch?.[1] ?? "";
    const withNewlines = inner.replace(/<br\s*\/?>/gi, "\n").replace(/<\/div>|<\/span>\s*\n/gi, "\n");
    const code = decodeHtmlEntities(withNewlines.replace(/<[^>]+>/g, "")).replace(/\r\n/g, "\n").trimEnd();
    const index = codeBlocks.push(`\n\`\`\`${lang}\n${code}\n\`\`\`\n`) - 1;
    return `\u0000CODEBLOCK_${index}\u0000`;
  });

  // Convert headings, inline code, links, tables, lists, and block elements.
  body = body.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, levelStr: string, inner: string) => {
    const level = Number(levelStr);
    const text = stripInlineTags(inner);
    return text ? `\n\n${"#".repeat(level)} ${text}\n\n` : "\n";
  });

  body = body.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_m, inner: string) => {
    const text = decodeHtmlEntities(inner.replace(/<[^>]+>/g, "")).trim();
    return text ? `\`${text}\`` : "";
  });

  body = body.replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, inner: string) => {
    const label = stripInlineTags(inner);
    if (!label) return "";
    if (href.startsWith("#")) return label;
    const resolved = href.startsWith("/") ? `${DOCS_ORIGIN}${href}` : href;
    return resolved.startsWith(DOCS_ORIGIN) ? `[${label}](${resolved})` : label;
  });

  body = body
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<\/li>/gi, "")
    .replace(/<tr\b[^>]*>/gi, "\n| ")
    .replace(/<\/(th|td)>/gi, " | ")
    .replace(/<(th|td)\b[^>]*>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/?(p|div|section|ul|ol|table|thead|tbody|blockquote|hr)\b[^>]*>/gi, "\n");

  body = decodeHtmlEntities(body.replace(/<[^>]+>/g, ""));
  body = body.replace(/\u0000CODEBLOCK_(\d+)\u0000/g, (_m, idx: string) => codeBlocks[Number(idx)] ?? "");

  const cleaned = body
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/g, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  const h1Match = /^#\s+(.+)$/m.exec(cleaned);
  const title = h1Match?.[1]?.trim() || rawPageTitle.replace(/\s*\|\s*OriginChainDB.*$/i, "").trim();
  return { title, markdown: cleaned };
}

interface MarkdownSection {
  level: number;
  heading: string;
  rawHeadingLine: string;
  lines: string[];
}

function parseMarkdownSections(markdown: string): { preamble: string[]; sections: MarkdownSection[]; headings: string[] } {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const preamble: string[] = [];
  const sections: MarkdownSection[] = [];
  const headings: string[] = [];
  let inFence = false;
  let current: MarkdownSection | undefined;

  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
    }
    const headingMatch = !inFence ? /^(#{1,6})\s+(.+?)\s*$/.exec(line) : null;
    if (headingMatch) {
      const level = headingMatch[1].length;
      const heading = headingMatch[2].trim();
      headings.push(heading);
      current = { level, heading, rawHeadingLine: line, lines: [line] };
      sections.push(current);
    } else if (current) {
      current.lines.push(line);
    } else {
      preamble.push(line);
    }
  }
  return { preamble, sections, headings };
}

function filterMarkdownBySection(
  markdown: string,
  sectionQuery: string | undefined,
): { text: string; headings: string[] } {
  const { sections, headings } = parseMarkdownSections(markdown);
  const trimmedQuery = sectionQuery?.trim() ?? "";
  if (!trimmedQuery || sections.length === 0) {
    return { text: markdown, headings };
  }

  const qLower = trimmedQuery.toLowerCase();
  const qTokens = tokenize(qLower);

  const matchedIndices = new Set<number>();
  for (let i = 0; i < sections.length; i++) {
    const hLower = sections[i].heading.toLowerCase();
    const hTokens = new Set(tokenize(hLower));
    const matchesHeading =
      hLower.includes(qLower) ||
      (qTokens.length > 0 && qTokens.every((tok) => hTokens.has(tok) || [...hTokens].some((w) => w.includes(tok))));
    if (matchesHeading) {
      matchedIndices.add(i);
      const baseLevel = sections[i].level;
      for (let j = i + 1; j < sections.length && sections[j].level > baseLevel; j++) {
        matchedIndices.add(j);
      }
    }
  }

  if (matchedIndices.size > 0) {
    const selected = sections
      .filter((_, idx) => matchedIndices.has(idx))
      .map((sec) => sec.lines.join("\n").trim())
      .join("\n\n");
    return { text: selected, headings };
  }

  // Fallback: match sections whose body contains all query tokens.
  const bodyMatches = sections.filter((sec) => {
    const joined = sec.lines.join("\n").toLowerCase();
    return joined.includes(qLower) || (qTokens.length > 0 && qTokens.every((tok) => joined.includes(tok)));
  });
  if (bodyMatches.length > 0) {
    return {
      text: bodyMatches.map((sec) => sec.lines.join("\n").trim()).join("\n\n"),
      headings,
    };
  }

  const listing = headings.map((h) => `- ${h}`).join("\n");
  return {
    text: `No section matching "${trimmedQuery}" was found.\n\nAvailable headings:\n${listing}`,
    headings,
  };
}

function truncateToMaxChars(text: string, maxChars: number): { content: string; truncated: boolean } {
  if (text.length <= maxChars) {
    return { content: text, truncated: false };
  }
  const suffix = "\n\n...[truncated; pass section_query or increase max_chars]";
  if (maxChars > suffix.length + 64) {
    return {
      content: text.slice(0, maxChars - suffix.length) + suffix,
      truncated: true,
    };
  }
  return {
    content: text.slice(0, maxChars),
    truncated: true,
  };
}

function looksLikeHtmlDocument(text: string, contentType: string): boolean {
  if (contentType.toLowerCase().includes("text/html")) return true;
  const start = text.trimStart().slice(0, 200).toLowerCase();
  return start.startsWith("<!doctype html") || start.startsWith("<html");
}

function extractMarkdownTitle(markdown: string, fallback: string): string {
  const h1 = /^#\s+(.+)$/m.exec(markdown);
  if (h1?.[1]) return h1[1].trim();
  const frontmatterTitle = /^---\r?\n[\s\S]*?^title:\s*["']?(.+?)["']?\s*$\r?\n[\s\S]*?^---/m.exec(markdown);
  if (frontmatterTitle?.[1]) return frontmatterTitle[1].trim();
  return fallback;
}

/** Read an OriginChainDB documentation page (`.md` with HTML fallback) or official `llms*.txt` corpus. */
export async function readOriginChainDbDoc(
  args: { path_or_corpus: string; max_chars?: number; section_query?: string },
  signal?: AbortSignal,
): Promise<DocsReadResult> {
  const target = resolveDocTarget(args.path_or_corpus);
  const maxChars = args.max_chars ?? 40_000;
  if (typeof maxChars !== "number" || !Number.isSafeInteger(maxChars) || maxChars < 1000 || maxChars > 120_000) {
    throw new Error("`max_chars` must be an integer from 1000 to 120000");
  }
  if (args.section_query !== undefined && typeof args.section_query !== "string") {
    throw new Error("`section_query` must be a string");
  }

  if (target.kind === "corpus") {
    const res = await pinnedGet(target.markdownUrl, signal);
    if (!res.ok) {
      throw new Error(`OriginChainDB docs GET /${target.normalizedId} → ${res.status}: corpus unavailable`);
    }
    const rawText = res.text.replace(/\r\n/g, "\n").trim();
    const title = extractMarkdownTitle(rawText, target.normalizedId);
    const { text: filtered, headings } = filterMarkdownBySection(rawText, args.section_query);
    const { content, truncated } = truncateToMaxChars(filtered, maxChars);
    return {
      path_or_corpus: target.normalizedId,
      title,
      url: target.canonicalUrl,
      markdown_url: target.markdownUrl,
      fetched_url: target.markdownUrl,
      format: "llms_txt",
      truncated,
      total_chars: filtered.length,
      headings,
      content,
    };
  }

  // Try raw Markdown (`/docs/<slug>/index.md`) first.
  const mdRes = await pinnedGet(target.markdownUrl, signal);
  if (mdRes.ok && !looksLikeHtmlDocument(mdRes.text, mdRes.contentType)) {
    const rawMd = mdRes.text.replace(/\r\n/g, "\n").trim();
    const title = extractMarkdownTitle(rawMd, target.normalizedId);
    const { text: filtered, headings } = filterMarkdownBySection(rawMd, args.section_query);
    const { content, truncated } = truncateToMaxChars(filtered, maxChars);
    return {
      path_or_corpus: target.normalizedId,
      title,
      url: target.canonicalUrl,
      markdown_url: target.markdownUrl,
      fetched_url: target.markdownUrl,
      format: "markdown",
      truncated,
      total_chars: filtered.length,
      headings,
      content,
    };
  }

  // Graceful HTML-to-text fallback when `.md` returns 404 (or HTML) before site deploy completes.
  if (mdRes.ok && looksLikeHtmlDocument(mdRes.text, mdRes.contentType)) {
    const parsedHtml = htmlToMarkdownText(mdRes.text);
    const { text: filtered, headings } = filterMarkdownBySection(parsedHtml.markdown, args.section_query);
    const { content, truncated } = truncateToMaxChars(filtered, maxChars);
    return {
      path_or_corpus: target.normalizedId,
      title: parsedHtml.title || target.normalizedId,
      url: target.canonicalUrl,
      markdown_url: target.markdownUrl,
      fetched_url: target.markdownUrl,
      format: "html_fallback",
      truncated,
      total_chars: filtered.length,
      headings,
      content,
    };
  }

  if (mdRes.status === 404) {
    const htmlRes = await pinnedGet(target.canonicalUrl, signal);
    if (htmlRes.ok) {
      const parsedHtml = htmlToMarkdownText(htmlRes.text);
      const { text: filtered, headings } = filterMarkdownBySection(parsedHtml.markdown, args.section_query);
      const { content, truncated } = truncateToMaxChars(filtered, maxChars);
      return {
        path_or_corpus: target.normalizedId,
        title: parsedHtml.title || target.normalizedId,
        url: target.canonicalUrl,
        markdown_url: target.markdownUrl,
        fetched_url: target.canonicalUrl,
        format: "html_fallback",
        truncated,
        total_chars: filtered.length,
        headings,
        content,
      };
    }
    throw new Error(
      `OriginChainDB docs GET ${new URL(target.canonicalUrl).pathname} → ${htmlRes.status}: documentation page not found`,
    );
  }

  throw new Error(
    `OriginChainDB docs GET ${new URL(target.markdownUrl).pathname} → ${mdRes.status}: documentation fetch failed`,
  );
}
