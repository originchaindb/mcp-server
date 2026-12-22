# Contributing

Use Node.js 20 or newer and npm. From the repository root:

```sh
npm ci
npm test
npm pack --dry-run
```

`npm test` compiles `src/` and runs Node's test runner over `test/*.test.mjs`. The tests launch the actual MCP server over stdio and use local HTTP fixtures. `test/examples.test.mjs` runs the documented [protocol client example](examples/README.md), checks tool discovery, all four read operations, authentication and response values. No AI provider or live database is involved.

The source test workflow repeats tests on Node 20, 22 and 24 and against the installed npm archive. The package allowlist contains `dist/`, README and license; tests, examples and contributor instructions belong to the source checkout. Existing `scripts/` utilities cover promotion validation and packaging, the MCP Registry entry check (`npm run check:server-json`) and the README install links (`npm run install-links`). Running the commands above builds local artifacts; it does not publish them. [Publishing](PUBLISHING.md) lists the release steps, including the MCP Registry.

Keep configuration validation in `src/config.ts`, request handling in `src/http.ts`, and MCP tools/resources in `src/index.ts`. Add protocol regressions for observable behaviour changes. Current tools cover SQL, read-only graph queries, vector search, full-text search, schema discovery and table columns. Every tool declares a title, all four annotation hints and an `outputSchema`, and returns `structuredContent` beside its unchanged text block; a new tool must too, and its hints must match what the server enforces. Database privileges govern access: the `OC_MCP_READONLY=true` check and the graph tool's write-keyword check read text, and are not SQL or Cypher parsers or a security boundary.

The connection is exactly two values, `OC_URL` (used as given; tools append their paths) and `OC_TOKEN` (sent as `Authorization: Bearer`). Retired connection names may appear only in `src/config.ts`, which refuses them at startup, and in `test/retired-names.test.mjs`, which proves that behaviour. `test/access-terms.test.mjs` enforces this per file (each may carry only the names it needs), keeps database-client terms out of this repository (MCP is an application path), and keeps the address's path and database ids out of everything except the tests (`src/config.ts` names the retired database-id setting only to refuse it). Only reads are ever resent after a `503` with `Retry-After`: a new request path must declare whether it reads, and `oc_sql` statements go through the conservative check in `src/http.ts`.
