// The credential is a short-lived diagnostic grant. Never reuse the database
// transport, its headers, URL, request identifiers or error objects.
const destination = 'https://telemetry.originchain.ai/api/v1/telemetry/ingest';

export function createReporter(grant: string | undefined, surface: 'tools' | 'sdk') {
  const pending = new Set<Promise<void>>();
  const stats = { accepted: 0, dropped: 0 };
  let limitedUntil = 0;
  async function send(body: string) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const response = await fetch(destination, {
          method: 'POST', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
          headers: { 'Content-Type': 'text/plain' }, body, signal: AbortSignal.timeout(3000)
        });
        if (response.ok && (await response.json() as { recorded?: boolean }).recorded === true) {
          stats.accepted++;
          return;
        }
        if (response.status === 429) limitedUntil = Date.now() + 60000;
        if (response.status < 500) break;
      } catch { /* A single replay uses the original event ID. */ }
    }
    stats.dropped++;
  }
  return {
    stats,
    async flush() { await Promise.all([...pending]); },
    report(code: number | undefined, reason: 'tool'|'timeout'|'network'|'runtime', duration: number) {
      try {
        if (typeof grant !== 'string' || !/^ocdiag1_[a-f0-9]{64}$/.test(grant)) return;
        if (pending.size >= 8 || Date.now() < limitedUntil) { stats.dropped++; return; }
        const status = code && Number.isInteger(code) && code >= 400 && code <= 599 ? code : 0;
        const body = JSON.stringify({ grant, surface, id: crypto.randomUUID(), at: Date.now(),
          reason: status ? 'http' : reason, status,
          duration_ms: Number.isFinite(duration) ? Math.max(0, Math.min(3600000, Math.round(duration))) : 0 });
        const task = send(body);
        pending.add(task);
        void task.finally(() => pending.delete(task));
      } catch { stats.dropped++; }
    }
  };
}
