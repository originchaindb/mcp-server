import { setTimeout as sleep } from 'node:timers/promises';
import type { DatabaseConfig } from './config.js';
import { parseJsonExact } from './json.js';

/**
 * What a request can do to the database. Only a `read` is ever resent: the
 * database can answer a write with a 503 and `Retry-After` after the write was
 * applied (a cross-shard transaction whose outcome is pending, or a write that
 * was applied but not acknowledged by enough replicas in time), so resending a
 * write could apply it twice.
 */
export type Effect = 'read' | 'may-write';

/**
 * An HTTP error status from the database. The message is the one tools show; the
 * status and parsed body let a tool recognise a specific refusal.
 */
export class HttpStatusError extends Error {
  constructor(message: string, readonly status: number, readonly body: unknown) {
    super(message);
    this.name = 'HttpStatusError';
  }
}

/**
 * `Retry-After` as a whole number of seconds, in milliseconds; anything else
 * (absent, an HTTP date, a fraction) is not a retry instruction here.
 */
function retryAfterMs(value: string | null): number | undefined {
  if (value === null || !/^\d{1,9}$/.test(value.trim())) return undefined;
  return Number(value.trim()) * 1000;
}

/** True when a response body states that the request was carried out anyway. */
function saysApplied(text: string): boolean {
  try {
    const body: unknown = JSON.parse(text);
    return typeof body === 'object' && body !== null && (body as Record<string, unknown>).applied_locally === true;
  } catch {
    return false;
  }
}

// Names that may stand directly before "(" in a statement that is resent: SQL
// keywords that take a parenthesised operand, type names with a modifier, and
// built-in functions that only read. Any other name before "(" may be a
// function that writes, so that statement is never resent.
const READ_ONLY_CALLS = new Set([
  'select', 'from', 'where', 'and', 'or', 'not', 'in', 'exists', 'any', 'all', 'some', 'as', 'on', 'using',
  'join', 'lateral', 'over', 'filter', 'within', 'case', 'when', 'then', 'else', 'by', 'having', 'between',
  'like', 'ilike', 'is', 'distinct', 'values', 'union', 'intersect', 'except', 'limit', 'offset', 'array',
  'row', 'cast', 'extract', 'position', 'substring', 'trim',
  'numeric', 'decimal', 'varchar', 'char', 'timestamp', 'time',
  'count', 'sum', 'avg', 'min', 'max', 'bool_and', 'bool_or', 'array_agg', 'string_agg', 'json_agg', 'jsonb_agg',
  'coalesce', 'nullif', 'greatest', 'least', 'lower', 'upper', 'length', 'char_length', 'abs', 'round', 'floor',
  'ceil', 'trunc', 'mod', 'concat', 'substr', 'replace', 'left', 'right', 'date_trunc', 'to_char', 'now',
  'row_number', 'rank', 'dense_rank', 'lag', 'lead', 'json_build_object', 'jsonb_build_object',
]);

/**
 * Conservative test for an `oc_sql` statement that only reads, so it may be
 * resent once. This is not a SQL parser: it answers true only for one plain
 * `SELECT`, and false whenever it cannot tell. All of these must hold:
 * - the statement starts with `SELECT` and is the only one (one trailing `;` at most);
 * - it has no comment, quoted identifier or dollar quote (`$1`, `$2`, ... parameters are fine);
 * - it has no control character but tab and newline: the database reads some of them, such as
 *   U+0085, as a space, and JavaScript's `\s` does not;
 * - the words `INTO` (creates a table), `FOR` (row locks), `WITH`, `INSERT`,
 *   `UPDATE`, `DELETE` and `MERGE` appear nowhere in it;
 * - `nextval`, `currval` and `setval` appear nowhere in it, even inside a longer name: the database
 *   also reads `s.NEXTVAL`, with no "(", as a call that advances the sequence `s`;
 * - it has no `(+)`, the Oracle outer join: the database reads such a statement by other comment rules;
 * - it has no `@@`: the database turns `@@spid` into a function call before it reads the statement;
 * - it is not `SELECT * FROM name(...)`, the one shape in which the database runs a stored
 *   PL/pgSQL table function: such a function can advance a sequence, and can have the name of a built-in one;
 * - every name directly before "(" is in READ_ONLY_CALLS, is not schema-qualified and does not touch a
 *   "?" (the database drops the character after it), and no other non-ASCII character stands there.
 *   A name is read as far as the database reads it, accents and a `$1` inside it included.
 * Words are compared the way the database folds them, so a letter that becomes an ASCII one in upper
 * case (dotless i, long s) does not hide a word. Names are compared with only A-Z folded, so such a
 * letter never makes another function's name a listed one.
 * Words are matched anywhere in the text, string literals included, so a literal
 * can only make a statement count as a possible write, never as a read. The text
 * cannot show a write hidden behind a view, an operator or a cast; a 503 whose
 * body says the request was applied is therefore not resent either.
 */
export function isReadOnlySql(sql: string): boolean {
  if (/[^\P{Cc}\t\n\r]/u.test(sql)) return false;
  // A `$1` that continues a name (`f$1count`) is not a parameter: it stays, and the "$" is refused below.
  const text = sql.replace(/;\s*$/, '').replace(/(?<![\p{Alphabetic}\p{M}\p{N}_$])\$\d+/gu, ' ');
  const words = text.toUpperCase().toLowerCase();
  if (!/^\s*select\s/.test(words)) return false;
  if (/[;"`$]|--|\/\*|\(\s*\+\s*\)|@@|\*\s*from\s+[^\s(),;]+\s*\(/.test(words)) return false;
  if (/(?<![a-z_])(into|for|with|insert|update|delete|merge)\b/.test(words)) return false;
  if (/nextval|currval|setval/.test(words)) return false;
  // The patterns below take linear time on a long run of letters or spaces; keep it so.
  if (/[^\x00-\x7f\p{L}\p{N}][\t\n\r ]*\(/u.test(text)) return false;
  for (const call of text.matchAll(/(\.\s*|\?)?(?<![\p{Alphabetic}\p{M}\p{N}_])([\p{Alphabetic}\p{M}\p{N}_]+)\s*\(/gu)) {
    if (call[1] || !READ_ONLY_CALLS.has(call[2].replace(/[A-Z]/g, letter => letter.toLowerCase()))) return false;
  }
  return true;
}

/**
 * At most two HTTP attempts per request. The only retry is one resend of a
 * `read` after a 503 whose `Retry-After` is a whole number of seconds (the
 * database is waking up or briefly busy) and whose body does not say the
 * request was applied. A `may-write` request, a 503 without that header, every
 * other status, a timeout and a cancellation are never retried. The deadline
 * covers the whole call: both attempts, the wait between them, and reading the
 * response body; a wait that would not fit inside it is not started. A call that
 * needs two requests passes the time it began as `startedAt` to both, so they share it.
 * Every request goes to OC_URL exactly as configured, with the door path appended.
 */
export function createHttpClient(config: DatabaseConfig) {
  const base = config.url;
  return async function ocFetch(
    method: 'GET' | 'POST', path: string, effect: Effect, body?: unknown, signal?: AbortSignal,
    startedAt = Date.now(),
  ): Promise<unknown> {
    const controller = new AbortController();
    let abortedBy: 'caller' | 'timeout' | undefined;
    const abort = (cause: 'caller' | 'timeout') => {
      if (!controller.signal.aborted) {
        abortedBy = cause;
        controller.abort();
      }
    };
    const onCancel = () => abort('caller');
    signal?.addEventListener('abort', onCancel, { once: true });
    if (signal?.aborted) onCancel();
    const timer = setTimeout(() => abort('timeout'), Math.max(0, startedAt + config.timeoutMs - Date.now()));
    timer.unref();
    const operation = `OriginChain ${method} ${path}`;
    try {
      controller.signal.throwIfAborted();
      const headers: Record<string, string> = {
        Authorization: `Bearer ${config.token}`, Accept: 'application/json',
      };
      const init: RequestInit = { method, headers, signal: controller.signal, redirect: 'manual' };
      if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(body);
      }
      let res = await fetch(`${base}${path}`, init);
      let text: string | undefined;
      if (res.status === 503 && effect === 'read') {
        const waitMs = retryAfterMs(res.headers.get('retry-after'));
        if (waitMs !== undefined && Date.now() - startedAt + waitMs < config.timeoutMs) {
          text = await res.text();
          if (!saysApplied(text)) {
            text = undefined;
            await sleep(waitMs, undefined, { signal: controller.signal });
            res = await fetch(`${base}${path}`, init);
          }
        }
      }
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel();
        throw new Error(`${operation}: HTTP redirect (${res.status}) refused; use OC_URL exactly as copied from Connect`);
      }
      text ??= await res.text();
      let parsed: unknown = null;
      if (text) {
        try { parsed = parseJsonExact(text); } catch { parsed = text; }
      }
      if (!res.ok) {
        const detail = typeof parsed === 'object' && parsed !== null
          ? JSON.stringify(parsed) : String(parsed ?? res.statusText);
        throw new HttpStatusError(`${operation} → ${res.status}: ${detail}`, res.status, parsed);
      }
      return parsed;
    } catch (error) {
      if (abortedBy) {
        const detail = abortedBy === 'timeout' ? `timed out after ${config.timeoutMs} ms` : 'cancelled';
        throw new Error(`${operation} ${detail}; completion of a submitted operation is unknown`);
      }
      // Keep deliberate HTTP errors; runtime fetch errors must not reveal connection settings.
      if (error instanceof Error && error.message.startsWith(operation)) throw error;
      throw new Error(`${operation}: HTTP request failed`);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onCancel);
    }
  };
}
