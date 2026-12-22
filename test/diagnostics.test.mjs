import test from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

// The packed workflow runs from a clean consumer, without a source build.
const moduleUrl=process.env.MCP_SERVER_PACKAGE
  ? pathToFileURL(resolve('node_modules/@originchain-db/mcp-server/dist/reporter.js'))
  : new URL('../dist/reporter.js',import.meta.url);
const {createReporter} = await import(moduleUrl);

const grant='ocdiag1_'+'a'.repeat(64);
test('reports only an opted-in failure and reuses its ID on transport retry',async t=>{
  const calls=[];
  t.mock.method(globalThis,'fetch',async (url, init)=>{
    calls.push({url, init});
    if(calls.length===1)throw new Error('offline');
    return new Response('{"recorded":true}');
  });
  createReporter('invalid','tools').report(403,'tool',1);
  const sender=createReporter(grant,'tools');
  sender.report(403,'tool',5.6);
  await sender.flush();
  assert.deepEqual(sender.stats,{accepted:1,dropped:0});
  assert.equal(calls.length,2);
  const {url,init}=calls[0];
  assert.equal(url,'https://telemetry.originchain.ai/api/v1/telemetry/ingest');
  assert.equal(init.body,calls[1].init.body);
  assert.equal(init.credentials,'omit');
  assert.equal(init.redirect,'error');
  assert.deepEqual(init.headers,{'Content-Type':'text/plain'});
  const body=JSON.parse(init.body);
  assert.deepEqual(Object.keys(body).sort(),['at','duration_ms','grant','id','reason','status','surface']);
  assert.equal(body.reason,'http');
  assert.equal(body.duration_ms,6);
  assert.equal(body.status,403);
});

test('suspends sends after a rate limit and keeps tool calls independent',async t=>{
  const send=t.mock.method(globalThis,'fetch',async()=>new Response(null,{status:429}));
  const sender=createReporter(grant,'tools');
  sender.report(undefined,'tool',0);
  await sender.flush();
  sender.report(undefined,'tool',0);
  await sender.flush();
  assert.equal(send.mock.callCount(),1);
  assert.equal(sender.stats.dropped,2);
});
