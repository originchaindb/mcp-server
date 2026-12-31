#!/usr/bin/env node
/** Stdio MCP tools and a schema resource for the OriginChainDB database at OC_URL, over HTTPS with OC_TOKEN. */

import { createReporter } from "./reporter.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

import { readConfig } from './config.js';
import {
  DOCS_MODALITIES,
  OFFICIAL_LLM_CORPORA,
  type DocsModalityFilter,
  readOriginChainDbDoc,
  searchOriginChainDbDocs,
} from './docs.js';
import { type Effect, HttpStatusError, createHttpClient, isReadOnlySql } from './http.js';
import { mayBeRounded } from './json.js';

const config = (() => {
  try { return readConfig(process.env); }
  catch (error) {
    process.stderr.write(`[originchain-mcp] FATAL: ${error instanceof Error ? error.message : 'invalid configuration'}\n`);
    process.exit(1);
  }
})();
const dbClient = config.url !== undefined ? createHttpClient(config) : undefined;
const DB_CREDENTIALS_REQUIRED =
  "OC_URL and OC_TOKEN are required for database tools; set OC_URL to your database's address from Connect and OC_TOKEN to an access token from Access tokens (documentation tools oc_docs_search and oc_docs_read work without credentials)";
function ocFetch(
  method: 'GET' | 'POST', path: string, effect: Effect, body?: unknown, signal?: AbortSignal, startedAt?: number,
): Promise<unknown> {
  if (!dbClient) throw new Error(DB_CREDENTIALS_REQUIRED);
  return dbClient(method, path, effect, body, signal, startedAt);
}

type JsonObject = Record<string, unknown>;
const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// The text block is what every host reads: the response as formatted JSON, or unchanged
// text when it is not JSON. A whole number beyond 2^53 - 1, or another number JavaScript
// cannot hold exactly, is a string of its digits here and in structuredContent (see
// json.ts); 0.4.0 and earlier rounded it.
// structuredContent is the same response in the shape the tool's outputSchema
// declares, for hosts that read it.
function asResult(payload: unknown, structuredContent: JsonObject) {
  return {
    content: [
      {
        type: "text" as const,
        text:
          typeof payload === "string"
            ? payload
            : JSON.stringify(payload, null, 2),
      },
    ],
    structuredContent,
  };
}

// oc_sql and oc_cypher: the database's response object itself. Anything else (an
// array, or text that is not JSON) is wrapped, so structuredContent is always an object.
const responseObject = (payload: unknown): JsonObject => (isObject(payload) ? payload : { value: payload });
// A list under its own key, when the response is a list; otherwise wrapped the same way.
const listUnder = (key: string) => (payload: unknown): JsonObject =>
  Array.isArray(payload) ? { [key]: payload } : { value: payload };

const failures = createReporter(process.env.OC_DIAGNOSTIC_GRANT, 'tools');

function asErrorResult(err: unknown) {
  const msg = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: "text" as const, text: msg }],
  };
}

// ---------------------------------------------------------------------------
// Tool definitions
// ---------------------------------------------------------------------------

// Hints for the host, per the MCP tool annotations. A database is a closed domain,
// so no tool is open-world.
const READS = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const WRITES = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false } as const;
const titled = (title: string, hints: typeof READS | typeof WRITES) => ({ title, annotations: { title, ...hints } });

const VALUE = {
  description: "The response, unchanged, when it is not a JSON object (for example text that is not JSON); then it is the only key.",
};
const ROWS = {
  type: "array",
  items: { type: "object" },
  description: "One object per row, keyed by column name. A NULL cell is either null or an absent key; `columns` names every column. Numeric, date and time values are strings, and so is a whole number beyond 9007199254740991 in size, or any other number that JavaScript cannot hold exactly.",
};

// How to send an integer that a JSON number cannot carry exactly. The conversion matters: a string is
// not an integer to the database. SQL refuses the comparison; a graph query finds nothing, without an error.
const LARGE_INTEGER = {
  sql: "pass its digits as a string and convert it in `sql`, for example WHERE id = CAST($1 AS BIGINT)",
  cypher:
    "write its digits in `cypher` without quotes, or pass them as a string and convert it, for example WHERE n.id = toInteger($id). A string alone does not match an integer: the query would find nothing, without an error",
};
const largeIntegerNote = (statement: keyof typeof LARGE_INTEGER) =>
  `A number beyond 9007199254740991 in size is refused here, because it may already have been rounded. For such an integer, including one this tool returned as a string, ${LARGE_INTEGER[statement]}.`;

const SQL_RESULT = {
  type: "object",
  properties: {
    kind: { type: "string", description: "What the statement was: \"select\" for a query; other statements report their own kind and counts." },
    columns: { type: "array", items: { type: "string" }, description: "A select's column names, in order." },
    rows: ROWS,
    value: VALUE,
  },
};
const GRAPH_RESULT = {
  type: "object",
  properties: {
    kind: { type: "string", description: "\"select\" for a graph query's rows." },
    rows: { ...ROWS, description: "One object per returned row, keyed by the RETURN item names." },
    value: VALUE,
  },
};
// One bound value: a scalar, or a one-dimensional array of scalars, which the database binds as an ARRAY.
// It refuses an object, and an array inside an array. Every array here declares `items`: some hosts,
// GitHub Copilot among them, reject a tool whose schema has an array without it.
const SCALAR = ["string", "number", "boolean", "null"];
const SQL_PARAM = { type: [...SCALAR, "array"], items: { type: SCALAR } };

const listResult = (key: string, items: JsonObject, description: string) => ({
  type: "object",
  properties: { [key]: { type: "array", items, description }, value: VALUE },
  additionalProperties: false,
});

const SQL_READ_ONLY_REFUSAL =
  "OC_MCP_READONLY=true: oc_sql is read-only and forwards only a single plain SELECT that this server can tell only reads. " +
  "It refuses a second statement, a comment, a quoted identifier or dollar quote, the words INTO, FOR, WITH, INSERT, UPDATE, " +
  "DELETE, MERGE, NEXTVAL, CURRVAL or SETVAL anywhere in the text (string literals included: put values in `params` and refer to them as $1, $2, ...), " +
  "any function outside a short list of built-in read-only functions, SELECT * FROM a function, `@@`, `(+)`, " +
  "a control character, and a non-ASCII symbol or accented word directly before a bracket.";

function sqlTool(readOnly: boolean) {
  return {
    name: "oc_sql",
    ...(readOnly ? titled("Run read-only SQL", READS) : titled("Run SQL", WRITES)),
    description: readOnly
      ? "Run a read-only SQL query against the OriginChainDB database (POST $OC_URL/sql). OC_MCP_READONLY=true is set, so this tool is read-only: it forwards only a single plain SELECT that this server can tell only reads, and refuses anything else before sending it (a second statement, a comment, a quoted identifier, the words INTO, FOR, WITH, INSERT, UPDATE, DELETE, MERGE, NEXTVAL, CURRVAL or SETVAL anywhere in the text, a function outside a short list of built-in read-only functions, SELECT * FROM a function, `@@`, `(+)`, a control character, or a non-ASCII symbol or accented word directly before a bracket). Put values in `params` and refer to them as $1, $2, ... in `sql`. The access token's database permissions still decide what may be read. Returns {\"kind\":\"select\",\"columns\":[...],\"rows\":[...]}. A query is resent once after a 503 with Retry-After."
      : "Run a SQL statement against the OriginChainDB database (POST $OC_URL/sql). This tool forwards statements, including writes; the access token's database permissions govern what is allowed. Put values in `params` and refer to them as $1, $2, ... in `sql`. Returns the database response as JSON; a SELECT returns {\"kind\":\"select\",\"columns\":[...],\"rows\":[...]}. Only a single plain SELECT is resent, once, after a 503 with Retry-After; any other statement is never resent. With OC_MCP_READONLY=true this tool is read-only.",
    inputSchema: {
      type: "object",
      properties: {
        sql: {
          type: "string",
          description: readOnly
            ? "One plain SELECT statement. Values go in `params`, not in the text."
            : "SQL statement.",
        },
        params: {
          type: "array",
          items: SQL_PARAM,
          description: `Values the database binds to $1, $2, ... in \`sql\`, in order (the first value is $1). Pass values here; never splice them into the SQL text. ${largeIntegerNote("sql")} Pass a decimal with more than 15 digits as a string too: as a number it may be rounded, without an error.`,
        },
      },
      required: ["sql"],
      additionalProperties: false,
    },
    outputSchema: SQL_RESULT,
  };
}

const TOOLS = [
  sqlTool(config.sqlReadOnly),
  {
    name: "oc_cypher",
    ...titled("Read-only graph query", READS),
    description:
      "Run a read-only openCypher graph query against the OriginChainDB database (POST $OC_URL/cypher, sent with \"read_only\": true). It reads with MATCH, OPTIONAL MATCH, WITH, UNWIND and RETURN (with WHERE, ORDER BY, SKIP and LIMIT) and CALL { ... } subqueries of those. Graph queries are read-only here; use oc_sql for writes. A query containing CREATE, MERGE, SET, DELETE, DETACH, REMOVE, FOREACH, DROP or LOAD anywhere in its text, string literals included, is refused before it is sent, and the database refuses any other write. Refer to values as $name in `cypher` and pass them in `params`. Returns {\"kind\":\"select\",\"rows\":[...]}. A query is resent once after a 503 with Retry-After.",
    inputSchema: {
      type: "object",
      properties: {
        cypher: {
          type: "string",
          description: "A read-only openCypher query, for example MATCH (a:users)-[:follows]->(b) WHERE a.id = $id RETURN b.email LIMIT 10.",
        },
        params: {
          type: "object",
          additionalProperties: { type: SCALAR },
          description: `Values for $name references in \`cypher\`, by name; each is a string, number, boolean or null. The database binds them; never splice text values into the query. ${largeIntegerNote("cypher")}`,
        },
        default_schema: {
          type: "string",
          description: "Schema, as <namespace>.<table>, for node patterns without a :Label. Without it, every node pattern needs a :Label.",
        },
      },
      required: ["cypher"],
      additionalProperties: false,
    },
    outputSchema: GRAPH_RESULT,
  },
  {
    name: "oc_vector_topk",
    ...titled("Vector similarity search", READS),
    description:
      "Vector similarity search in the OriginChainDB database. Returns the top-k nearest rows in `table` to the supplied query vector.",
    inputSchema: {
      type: "object",
      properties: {
        table: { type: "string", description: "Table containing the vector column." },
        vector: {
          type: "array",
          items: { type: "number" },
          description: "Query embedding.",
        },
        k: {
          type: "integer",
          minimum: 1,
          description: "Number of neighbours to return. Default 10.",
        },
        mode: {
          type: "string",
          enum: ["fast", "high_recall"],
          description:
            "Search mode. `high_recall` is the default; `fast` trades recall for latency.",
        },
      },
      required: ["table", "vector"],
      additionalProperties: false,
    },
    outputSchema: listResult("hits", {
      type: "object",
      properties: { id: { type: "string" }, score: { type: "number" } },
    }, "Nearest rows first: each row's id and similarity score."),
  },
  {
    name: "oc_fts_search",
    ...titled("Full-text search", READS),
    description:
      "Full-text search over an indexed string field in `table` in the OriginChainDB database, using the default search mode, which does not rank: it returns the first `limit` matches in document-id order. If exactly `limit` matches come back, more may exist: raise `limit` before treating the answer as complete. Response shape depends on that mode.",
    inputSchema: {
      type: "object",
      properties: {
        table: { type: "string", description: "Table name." },
        field: { type: "string", description: "Indexed text field." },
        query: { type: "string", description: "Search terms." },
        limit: {
          type: "integer",
          minimum: 1,
          description: "Most matches to return. Default 20. If exactly this many come back, more may match; call again with a larger `limit`.",
        },
      },
      required: ["table", "field", "query"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        result: { description: "The search response; its shape depends on the default search mode." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "oc_list_schemas",
    ...titled("List schemas", READS),
    description:
      "List all schema IDs registered in the OriginChainDB database. Use this for discovery before issuing typed queries.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    outputSchema: listResult("schemas", { type: "string" }, "Schema IDs, as <namespace>.<table>."),
  },
  {
    name: "oc_describe_schema",
    ...titled("Describe a table", READS),
    description:
      "List one table's columns in the OriginChainDB database, in order: name, data type and whether it may be null (GET $OC_URL/schemas, then POST $OC_URL/sql with a fixed query on information_schema.columns). Use it before writing SQL for a table. An ID `sales.orders` from oc_list_schemas is schema `sales`, table `orders`. `default` and `public` are the same schema; the answer says `public`. A table that oc_list_schemas does not list, which includes every view, is an error, never an empty list.",
    inputSchema: {
      type: "object",
      properties: {
        schema: { type: "string", description: "The table's schema: the part of its oc_list_schemas ID before the first dot, often `default`." },
        table: { type: "string", description: "The table's name: the part of its oc_list_schemas ID after the first dot. Letter case matters." },
      },
      required: ["schema", "table"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        schema: { type: "string", description: "The table's schema, as the database reports it." },
        table: { type: "string", description: "The table's name." },
        columns: {
          type: "array",
          description: "The columns, in table order.",
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              data_type: { type: "string", description: "The SQL type name, for example \"integer\"; \"ARRAY\" for an array." },
              udt_name: { type: "string", description: "The underlying type name, for example \"int4\", or \"_int4\" for an array of it. Absent when the database reports none." },
              nullable: { type: "boolean" },
            },
            required: ["name", "data_type", "nullable"],
            additionalProperties: false,
          },
        },
      },
      required: ["schema", "table", "columns"],
      additionalProperties: false,
    },
  },
  {
    name: "oc_docs_search",
    ...titled("Search OriginChainDB docs", READS),
    description:
      "Search official OriginChainDB documentation pages and AI-readable LLM corpora on https://originchaindb.com without database credentials. Ranks matching guides, references, architecture blueprints, migration pages and HTTP endpoints by title, endpoint, terms and URL path tokens, returning each hit's `slug` (pass directly to `oc_docs_read`), `title`, `url`, `markdown_url`, optional `endpoint` and `modality`. Works offline via a built-in curated handbook fallback when live index fetching is unavailable.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Search query: feature keywords, SQL/openCypher/Elasticsearch syntax, topic or HTTP endpoint (for example \"hnsw recall\", \"hybrid graphrag\" or \"POST /v1/embeddings\").",
        },
        modality: {
          type: "string",
          enum: [...DOCS_MODALITIES],
          description: "Optional documentation modality filter. Default \"all\".",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 25,
          description: "Maximum number of ranked documentation hits to return (1 to 25). Default 8.",
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Normalized search query." },
        modality: { type: "string", description: "Applied modality filter." },
        source: {
          type: "string",
          enum: ["live", "fallback"],
          description: "Whether results came from the cached live https://originchaindb.com index or the built-in offline fallback.",
        },
        hits: {
          type: "array",
          description: "Ranked documentation hits, best match first.",
          items: {
            type: "object",
            properties: {
              slug: { type: "string", description: "Exact documentation slug or corpus name to pass as `path_or_corpus` to `oc_docs_read`." },
              title: { type: "string", description: "Documentation page or corpus title." },
              url: { type: "string", description: "Canonical https://originchaindb.com URL." },
              markdown_url: { type: "string", description: "Direct Markdown or plain-text URL on https://originchaindb.com." },
              endpoint: { type: "string", description: "HTTP method and route when the page documents an API endpoint." },
              modality: { type: "string", description: "Classified documentation modality." },
            },
            required: ["slug", "title", "url", "markdown_url", "modality"],
            additionalProperties: false,
          },
        },
      },
      required: ["query", "modality", "source", "hits"],
      additionalProperties: false,
    },
  },
  {
    name: "oc_docs_read",
    ...titled("Read OriginChainDB doc", READS),
    description:
      `Read an official OriginChainDB documentation page as Markdown (with automatic HTML-to-text fallback when a raw .md file returns 404) or read one of the 9 official LLM corpora (${OFFICIAL_LLM_CORPORA.join(", ")}) from https://originchaindb.com without database credentials. Requests are strictly pinned to https://originchaindb.com without redirects or credential headers.`,
    inputSchema: {
      type: "object",
      properties: {
        path_or_corpus: {
          type: "string",
          description:
            `Documentation slug or path from oc_docs_search (for example "blueprints/realtime-fraud-detection", "/docs/vector/hnsw" or "elasticsearch/features/queries/match"), or one of the 9 official LLM corpus names (${OFFICIAL_LLM_CORPORA.join(", ")}).`,
        },
        max_chars: {
          type: "integer",
          minimum: 1000,
          maximum: 120000,
          description: "Maximum characters of documentation content to return (1000 to 120000). Default 40000.",
        },
        section_query: {
          type: "string",
          description: "Optional heading or section filter to extract matching sections before applying `max_chars`.",
        },
      },
      required: ["path_or_corpus"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        path_or_corpus: { type: "string", description: "Normalized documentation slug or official corpus filename." },
        title: { type: "string", description: "Document or corpus title." },
        url: { type: "string", description: "Canonical https://originchaindb.com URL." },
        markdown_url: { type: "string", description: "Target Markdown or .txt URL on https://originchaindb.com." },
        fetched_url: { type: "string", description: "Pinned https://originchaindb.com URL that served the content." },
        format: {
          type: "string",
          enum: ["markdown", "html_fallback", "llms_txt"],
          description: "Source format served: raw Markdown, HTML converted to Markdown text, or an llms*.txt corpus.",
        },
        truncated: { type: "boolean", description: "True when content exceeded `max_chars` and was truncated." },
        total_chars: { type: "integer", description: "Character length after optional `section_query` filtering, before truncation." },
        headings: {
          type: "array",
          items: { type: "string" },
          description: "Markdown headings discovered in the document.",
        },
        content: { type: "string", description: "Documentation text (at most `max_chars` characters)." },
      },
      required: [
        "path_or_corpus",
        "title",
        "url",
        "markdown_url",
        "fetched_url",
        "format",
        "truncated",
        "total_chars",
        "headings",
        "content",
      ],
      additionalProperties: false,
    },
  },
];

// ---------------------------------------------------------------------------
// Tool implementations (one short comment each)
// ---------------------------------------------------------------------------

// POST /sql {sql, params?}; params is sent only when the caller gave it. Only a
// statement that isReadOnlySql accepts may be resent; anything else may write.
async function callSql(args: { sql: string; params?: unknown[] }, signal: AbortSignal, startedAt?: number) {
  const body = args.params === undefined ? { sql: args.sql } : { sql: args.sql, params: args.params };
  return ocFetch("POST", `/sql`, isReadOnlySql(args.sql) ? "read" : "may-write", body, signal, startedAt);
}

// Words that begin a write clause, or a statement this read-only tool never sends.
// A database that predates read-only graph requests may ignore `read_only`, so these
// are refused before any request. They are matched as whole words anywhere in the
// text, string literals and property names included, so a value that contains one
// can only make a query count as a write; such values belong in `params`, which
// are never scanned.
// IMPORT too, as the control plane's Cypher classifier lists it. CALL is not here: a CALL can write only through
// a write clause inside it, which these words already refuse, and read-only CALL { ... } subqueries must work.
const CYPHER_WRITE_WORDS = /\b(create|merge|set|delete|detach|remove|foreach|drop|load|import)\b/i;
const GRAPH_READ_ONLY = "graph queries are read-only here; use oc_sql for writes";

// POST /cypher {cypher, params, read_only: true, default_schema?}. With read_only
// the database refuses any write (403 read_only_query), and the text has no write
// word, so it is a read and may be resent.
async function callCypher(args: { cypher: string; params: JsonObject; default_schema?: string }, signal: AbortSignal) {
  const word = CYPHER_WRITE_WORDS.exec(args.cypher)?.[1];
  if (word) {
    throw new Error(
      `${GRAPH_READ_ONLY}. \`${word.toUpperCase()}\` is a write keyword, and this server refuses it anywhere in the query text before sending it; pass a value that contains it in \`params\`.`,
    );
  }
  const body: JsonObject = { cypher: args.cypher, params: args.params, read_only: true };
  if (args.default_schema !== undefined) body.default_schema = args.default_schema;
  try {
    return await ocFetch("POST", `/cypher`, "read", body, signal);
  } catch (err) {
    if (isReadOnlyRefusal(err)) throw new Error(`${GRAPH_READ_ONLY}. ${err.message}`);
    throw err;
  }
}

// The database's refusal of a write in a read_only request: 403 with
// {"error":"read_only_query"} (or {"error":{"code":"read_only_query"}}).
function isReadOnlyRefusal(err: unknown): err is HttpStatusError {
  if (!(err instanceof HttpStatusError) || err.status !== 403 || !isObject(err.body)) return false;
  const error = err.body.error;
  return error === "read_only_query" || (isObject(error) && error.code === "read_only_query");
}

// A path value of "", "." or ".." would make the URL parser drop or climb a path
// segment, so the request would leave OC_URL's path. Everything else is encoded.
function requirePathNames(...values: string[]) {
  if (values.some((v) => v === "" || v === "." || v === "..")) {
    throw new Error("`table` and `field` must not be empty, `.` or `..`");
  }
}

// A row count: a positive integer, or undefined when omitted. Anything else is refused:
// the engine answers 0 with an empty list, which reads as "nothing matched".
function rowCount(name: string, value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  const count = typeof value === "string" ? Number(value) : value;
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 1) {
    throw new Error(`\`${name}\` must be a positive integer`);
  }
  return count;
}

// POST /vector/{table}/topk {query, dim, k, mode}
// NOTE: the engine's VecTopkReq requires `query` (the embedding) and `dim`
// (its length) — not `vector`. The tool's public arg stays `vector` for
// intuitiveness; we map it here. Missing/renamed fields → 422.
async function callVectorTopk(args: {
  table: string;
  vector: number[];
  k?: number;
  mode?: "fast" | "high_recall";
}, signal: AbortSignal) {
  const body = {
    query: args.vector,
    dim: args.vector.length,
    k: args.k ?? 10,
    mode: args.mode ?? "high_recall",
  };
  // A nearest-neighbour search only reads.
  return ocFetch(
    "POST",
    `/vector/${encodeURIComponent(args.table)}/topk`,
    "read",
    body,
    signal,
  );
}

// GET /fts/{table}/{field}?q=…&k=…
// NOTE: the engine names the hit cap `k` and ignores a parameter it does not know
// (it only logs it), so a `limit` parameter would return every match.
async function callFtsSearch(args: {
  table: string;
  field: string;
  query: string;
  limit?: number;
}, signal: AbortSignal) {
  const limit = args.limit ?? 20;
  const qs = `?q=${encodeURIComponent(args.query)}&k=${limit}`;
  return ocFetch(
    "GET",
    `/fts/${encodeURIComponent(args.table)}/${encodeURIComponent(args.field)}${qs}`,
    "read",
    undefined,
    signal,
  );
}

// GET /schemas — discovery, also backs the originchain://schemas resource.
async function callListSchemas(signal: AbortSignal, startedAt?: number) {
  return ocFetch("GET", `/schemas`, "read", undefined, signal, startedAt);
}

// The one statement oc_describe_schema sends. It is a constant: the caller's names travel only as
// $1 and $2. It is itself a plain SELECT that isReadOnlySql accepts, so OC_MCP_READONLY needs no exception for it.
const DESCRIBE_SQL =
  "SELECT table_schema, table_name, column_name, data_type, udt_name, is_nullable, ordinal_position " +
  "FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position";

// `public` and `default` are two names for one schema. oc_list_schemas gives the stored one, usually `default`;
// information_schema calls it `public` and answers a request for `default` with no rows.
const isSchemaAlias = (name: unknown) => name === "public" || name === "default";

// GET /schemas, then POST /sql with DESCRIBE_SQL, under one deadline. The list comes first because it holds only the
// tables this token may see. The answer is used only when every row is a complete column of the one table asked for;
// anything else is an error, so another table's columns are never shown as this table's.
async function callDescribeSchema(args: { schema: string; table: string }, signal: AbortSignal) {
  const startedAt = Date.now();
  const listed = await callListSchemas(signal, startedAt);
  if (!Array.isArray(listed)) throw new Error("the database's answer to the schema list is not a list; no columns are shown");
  const alias = isSchemaAlias(args.schema);
  const ids = (alias ? ["public", "default"] : [args.schema]).map((schema) => `${schema}.${args.table}`);
  const found = ids.filter((id) => listed.includes(id));
  if (found.length === 0) {
    throw new Error(`oc_list_schemas does not list table \`${args.table}\` in schema \`${args.schema}\`: it does not exist, it is a view, or this access token cannot see it. For a view, run SELECT * FROM it with LIMIT 1 and read \`columns\``);
  }
  if (found.length > 1) {
    throw new Error(`\`${found.join("` and `")}\` are two tables that the database reports under one name, so their columns cannot be told apart; no columns are shown`);
  }
  const payload = await callSql({ sql: DESCRIBE_SQL, params: [alias ? "public" : args.schema, args.table] }, signal, startedAt);
  const rows = isObject(payload) ? payload.rows : undefined;
  if (!Array.isArray(rows)) throw new Error("the database's answer to the column query has no rows; no columns are shown");
  if (rows.length === 0) throw new Error(`the database returned no columns for table \`${args.table}\` in schema \`${args.schema}\``);
  const schema = isObject(rows[0]) ? rows[0].table_schema : undefined;
  const asked = schema === args.schema || (isSchemaAlias(schema) && alias);
  // Positions may have gaps, where a column was dropped, but one table never repeats one.
  const names = new Set<string>();
  const positions = new Set<number>();
  const columns = rows.map((row: unknown) => {
    if (!isObject(row) || !asked || row.table_schema !== schema || row.table_name !== args.table ||
        typeof row.column_name !== "string" || names.has(row.column_name) || typeof row.data_type !== "string" ||
        typeof row.ordinal_position !== "number" || positions.has(row.ordinal_position) ||
        (row.is_nullable !== "YES" && row.is_nullable !== "NO")) {
      throw new Error("the database's answer to the column query is not one table's columns; no columns are shown");
    }
    names.add(row.column_name);
    positions.add(row.ordinal_position);
    return {
      name: row.column_name,
      data_type: row.data_type,
      ...(typeof row.udt_name === "string" ? { udt_name: row.udt_name } : {}),
      nullable: row.is_nullable === "YES",
    };
  });
  return { schema: schema as string, table: args.table, columns };
}

// ---------------------------------------------------------------------------
// MCP server wiring
// ---------------------------------------------------------------------------

// Version comes from package.json so the MCP handshake can never drift from
// the published artifact again (0.1.1 shipped announcing itself as 0.1.0).
import { createRequire } from "node:module";
const pkgVersion: string = createRequire(import.meta.url)("../package.json").version;

const server = new Server(
  {
    name: "originchain-mcp",
    version: pkgVersion,
  },
  {
    capabilities: {
      tools: {},
      resources: {},
    },
  },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: TOOLS.map((t) => ({
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: t.inputSchema,
    outputSchema: t.outputSchema,
    annotations: t.annotations,
  })),
}));

// A rounded parameter could read or change the wrong row, so it is refused before any request.
function refuseRounded(params: unknown, statement: keyof typeof LARGE_INTEGER) {
  if (mayBeRounded(params)) {
    throw new Error(
      `\`params\` holds a number beyond 9007199254740991 in size, which may already have been rounded; nothing was sent. For an integer, ${LARGE_INTEGER[statement]}.`,
    );
  }
}

const isScalar = (value: unknown) =>
  value === null || ["string", "number", "boolean"].includes(typeof value);

server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
  const started = performance.now();
  const { name, arguments: rawArgs } = req.params;
  const args = (rawArgs ?? {}) as Record<string, unknown>;
  try {
    switch (name) {
      case "oc_sql": {
        if (typeof args.sql !== "string") throw new Error("`sql` must be a string");
        if (args.params !== undefined && !Array.isArray(args.params))
          throw new Error("`params` must be an array of values for $1, $2, ...");
        refuseRounded(args.params, "sql");
        // OC_MCP_READONLY=true: forward only a statement the conservative read check
        // accepts, the same check that decides whether a statement may be resent.
        if (config.sqlReadOnly && !isReadOnlySql(args.sql)) {
          throw new Error(SQL_READ_ONLY_REFUSAL);
        }
        const payload = await callSql({ sql: args.sql, params: args.params as unknown[] | undefined }, extra.signal);
        return asResult(payload, responseObject(payload));
      }
      case "oc_cypher": {
        if (typeof args.cypher !== "string") throw new Error("`cypher` must be a string");
        if (args.params !== undefined && !isObject(args.params))
          throw new Error("`params` must be an object of values for $name references");
        const params = (args.params ?? {}) as JsonObject;
        if (!Object.values(params).every(isScalar))
          throw new Error("`params` values must be strings, numbers, booleans or null");
        refuseRounded(params, "cypher");
        if (args.default_schema !== undefined && typeof args.default_schema !== "string")
          throw new Error("`default_schema` must be a string");
        const payload = await callCypher({ cypher: args.cypher, params, default_schema: args.default_schema }, extra.signal);
        return asResult(payload, responseObject(payload));
      }
      case "oc_vector_topk": {
        if (typeof args.table !== "string")
          throw new Error("`table` must be a string");
        requirePathNames(args.table);
        if (!Array.isArray(args.vector) || !args.vector.every((v) => typeof v === "number"))
          throw new Error("`vector` must be an array of numbers");
        const k = rowCount("k", args.k);
        const mode = args.mode ?? undefined;
        if (mode !== undefined && mode !== "fast" && mode !== "high_recall")
          throw new Error('`mode` must be "fast" or "high_recall"');
        const payload = await callVectorTopk({
          table: args.table,
          vector: args.vector as number[],
          k,
          mode,
        }, extra.signal);
        return asResult(payload, listUnder("hits")(payload));
      }
      case "oc_fts_search": {
        if (typeof args.table !== "string") throw new Error("`table` must be a string");
        if (typeof args.field !== "string") throw new Error("`field` must be a string");
        if (typeof args.query !== "string") throw new Error("`query` must be a string");
        requirePathNames(args.table, args.field);
        const limit = rowCount("limit", args.limit);
        const payload = await callFtsSearch({
          table: args.table,
          field: args.field,
          query: args.query,
          limit,
        }, extra.signal);
        return asResult(payload, { result: payload });
      }
      case "oc_list_schemas": {
        const payload = await callListSchemas(extra.signal);
        return asResult(payload, listUnder("schemas")(payload));
      }
      case "oc_describe_schema": {
        if (typeof args.schema !== "string" || args.schema === "") throw new Error("`schema` must be a non-empty string");
        if (typeof args.table !== "string" || args.table === "") throw new Error("`table` must be a non-empty string");
        const described = await callDescribeSchema({ schema: args.schema, table: args.table }, extra.signal);
        return asResult(described, described);
      }
      case "oc_docs_search": {
        if (typeof args.query !== "string" || args.query.trim() === "")
          throw new Error("`query` must be a non-empty string");
        if (args.modality !== undefined && (typeof args.modality !== "string" || !(DOCS_MODALITIES as readonly string[]).includes(args.modality)))
          throw new Error(`\`modality\` must be one of: ${DOCS_MODALITIES.join(", ")}`);
        let limit: number | undefined;
        if (args.limit !== undefined && args.limit !== null) {
          if (typeof args.limit !== "number" || !Number.isSafeInteger(args.limit) || args.limit < 1 || args.limit > 25)
            throw new Error("`limit` must be an integer from 1 to 25");
          limit = args.limit;
        }
        const payload = await searchOriginChainDbDocs(
          { query: args.query, modality: args.modality as DocsModalityFilter | undefined, limit },
          extra.signal,
        );
        return asResult(payload, payload);
      }
      case "oc_docs_read": {
        if (typeof args.path_or_corpus !== "string" || args.path_or_corpus === "")
          throw new Error("`path_or_corpus` must be a non-empty string");
        let maxChars: number | undefined;
        if (args.max_chars !== undefined && args.max_chars !== null) {
          if (typeof args.max_chars !== "number" || !Number.isSafeInteger(args.max_chars) || args.max_chars < 1000 || args.max_chars > 120000)
            throw new Error("`max_chars` must be an integer from 1000 to 120000");
          maxChars = args.max_chars;
        }
        if (args.section_query !== undefined && typeof args.section_query !== "string")
          throw new Error("`section_query` must be a string");
        const payload = await readOriginChainDbDoc(
          { path_or_corpus: args.path_or_corpus, max_chars: maxChars, section_query: args.section_query },
          extra.signal,
        );
        return asResult(payload, payload);
      }
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  } catch (err) {
    failures.report(err instanceof HttpStatusError ? err.status : undefined, "tool", performance.now() - started);
    return asErrorResult(err);
  }
});

// Resource: originchain://schemas — eager schema dump for context attach.
server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: [
    {
      uri: "originchain://schemas",
      name: "OriginChain schemas",
      description:
        "List of schema IDs registered in this database. Auto-discoverable for context attach.",
      mimeType: "application/json",
    },
  ],
}));

server.setRequestHandler(ReadResourceRequestSchema, async (req, extra) => {
  const started = performance.now();
  try {
    if (req.params.uri !== "originchain://schemas") {
      throw new Error(`Unknown resource: ${req.params.uri}`);
    }
    const schemas = await callListSchemas(extra.signal);
    return {
      contents: [
        {
          uri: req.params.uri,
          mimeType: "application/json",
          text: JSON.stringify(schemas, null, 2),
        },
      ],
    };
  } catch (error) {
    failures.report(error instanceof HttpStatusError ? error.status : undefined, "tool", performance.now() - started);
    throw error;
  }
});

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write(
    config.url === undefined
      ? `[originchain-mcp] ready; docs-only mode (OC_URL and OC_TOKEN unset); request timeout=${config.timeoutMs}ms\n`
      : `[originchain-mcp] ready; request timeout=${config.timeoutMs}ms; oc_sql ${config.sqlReadOnly ? 'is read-only' : 'can write'}\n`,
  );
}

main().catch((err) => {
  process.stderr.write(
    `[originchain-mcp] fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`,
  );
  process.exit(1);
});
