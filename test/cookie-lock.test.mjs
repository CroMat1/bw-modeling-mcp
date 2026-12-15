// Modo cookie (BW Bridge dietro l'approuter): lock, scrittura e unlock nello stesso contesto stateful.
// Dal vivo il 15/12/2026, Bridge DEV: il lock andava stateful_enqueue, la POST di creazione stateless nello stesso
// contesto, il backend lo chiudeva e rifiutava l'handle (HTTP 423, ExceptionResourceInvalidLockHandle). Con la POST
// stateful il 423 restava: sotto stateful_enqueue il Bridge da' l'handle ma non tiene il contesto. Con il lock
// stateful la POST e' passata (fino al rifiuto di $TMP, che sul Bridge non e' ammesso).
// Nessun sistema SAP: un finto BW su 127.0.0.1 che applica la regola del Bridge, approuter compreso:
//  - una richiesta stateful senza contesto valido ne apre uno nuovo; l'approuter lo ricorda e, come dal vivo, non lo
//    rimanda al client (forwardContext: true per il caso in cui lo rimanda, Set-Cookie sap-contextid);
//  - un lock stateful_enqueue da' l'handle ma non tiene il contesto (enqueueKeepsNoContext, come dal vivo);
//  - una richiesta stateless che nomina un contesto (o che non lo nomina: l'approuter mette il suo) lo chiude;
//    `sap-contextid=` vuoto non nomina nessun contesto;
//  - un handle vale solo in una richiesta stateful nel contesto vivo del lock, altrimenti 423.
// BW_DIST sceglie la build da provare (per vedere i test fallire su main: BW_DIST=<main>/dist).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const dist = process.env.BW_DIST ?? path.join(root, 'dist');
const { BwClient, cookieSequenceForTest } = await import(pathToFileURL(path.join(dist, 'bw-client.js')).href);

function contextIdOf(cookie) {
  const m = /(?:^|;\s*)sap-contextid=([^;]*)/.exec(cookie ?? '');
  return m ? m[1] : undefined;
}

async function fakeBridge({ failCreate = false, forwardContext = false, enqueueKeepsNoContext = true } = {}) {
  const contexts = new Map(); // id -> { alive, handles: Set }
  let slot; // l'ultimo contesto stateful che l'approuter ricorda
  let n = 0;
  const seen = [];
  const server = http.createServer(async (req, res) => {
    for await (const _ of req);
    const url = new URL(req.url, 'http://fake');
    const st = req.headers['x-sap-adt-sessiontype'];
    const stateful = /^stateful/i.test(st ?? '');
    const sent = contextIdOf(req.headers.cookie);
    let ctx = sent === undefined ? slot : sent || undefined;
    if (!stateful) {
      if (ctx && contexts.get(ctx)) contexts.get(ctx).alive = false;
      ctx = undefined;
    } else if (!ctx || !contexts.get(ctx)?.alive) {
      ctx = `c${++n}`;
      contexts.set(ctx, { alive: true, handles: new Set() });
      slot = ctx;
      if (forwardContext) res.setHeader('set-cookie', [`sap-contextid=${ctx}; path=/`]);
    }
    const action = url.searchParams.get('action');
    const handle = url.searchParams.get('lockHandle');
    seen.push({ method: req.method, path: url.pathname, action, handle, st, stateful, sent, ctx });
    if (url.pathname.endsWith('/repo/is/systeminfo')) {
      res.setHeader('x-csrf-token', 'tok');
      res.end('<systeminfo/>');
      return;
    }
    if (action === 'lock') {
      const h = ctx ? `H-${ctx}` : 'H-none';
      if (ctx) contexts.get(ctx).handles.add(h);
      if (ctx && enqueueKeepsNoContext && /^stateful_enqueue$/i.test(st ?? '')) contexts.get(ctx).alive = false;
      res.end(`<asx:abap><asx:values><DATA><LOCK_HANDLE>${h}</LOCK_HANDLE></DATA></asx:values></asx:abap>`);
      return;
    }
    if (action === 'unlock') {
      if (ctx) contexts.get(ctx).handles.clear();
      res.end('');
      return;
    }
    if (handle) {
      const valid = stateful && ctx && contexts.get(ctx)?.alive && contexts.get(ctx).handles.has(handle);
      if (!valid) {
        res.statusCode = 423;
        res.end('Lock handle for object could not be created [ExceptionResourceInvalidLockHandle]');
        return;
      }
      if (failCreate && req.method === 'POST') {
        res.statusCode = 500;
        res.end('create failed');
        return;
      }
      res.end('<ok/>');
      return;
    }
    res.end('<ok/>');
  });
  server.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, seen, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}

const cookieClient = (url) =>
  new BwClient({ url, auth: { kind: 'cookies', cookies: { JSESSIONID: 'j', __VCAP_ID__: 'v' } } });

test('cookie: lock, create e unlock nello stesso contesto; dopo, letture stateless senza contesto', async () => {
  const f = await fakeBridge();
  try {
    const c = cookieClient(f.url);
    const h = await c.lock('area', 'ZSPHTEST', { activity_context: 'CREA' }, 'stateful_enqueue');
    assert.equal(h, 'H-c1');
    await c.create('area', 'ZSPHTEST', h, '<x/>', { 'Development-Class': '$TMP' });
    await c.unlock('area', 'ZSPHTEST');
    assert.equal(cookieSequenceForTest(`cookies@${f.url}/`), undefined, 'sequenza chiusa dopo l\'unlock');
    await c.get('/sap/bw/modeling/area/zsphtest', 'application/xml');

    const lock = f.seen.find((r) => r.action === 'lock');
    assert.equal(lock.sent, '', 'il lock che apre la sequenza manda sap-contextid vuoto');
    assert.equal(lock.st, 'stateful', 'il lock chiesto stateful_enqueue parte stateful');
    const create = f.seen.find((r) => r.method === 'POST' && r.handle);
    assert.ok(create.stateful && create.ctx === 'c1', JSON.stringify(create));
    const unlock = f.seen.find((r) => r.action === 'unlock');
    assert.ok(unlock.stateful && unlock.ctx === 'c1', JSON.stringify(unlock));
    const after = f.seen.at(-1);
    assert.ok(!after.stateful && after.sent === '', JSON.stringify(after));
  } finally {
    await f.close();
  }
});

test('cookie: approuter che rimanda sap-contextid: la sequenza lo cita, e la lettura dopo l\'unlock no', async () => {
  const f = await fakeBridge({ forwardContext: true });
  try {
    const c = cookieClient(f.url);
    const h = await c.lock('area', 'ZSPHFWD', { activity_context: 'CREA' }, 'stateful_enqueue');
    await c.create('area', 'ZSPHFWD', h, '<x/>');
    await c.unlock('area', 'ZSPHFWD');
    await c.get('/sap/bw/modeling/area/zsphfwd', 'application/xml');
    const create = f.seen.find((r) => r.method === 'POST' && r.handle);
    assert.ok(create.stateful && create.sent === 'c1' && create.ctx === 'c1', JSON.stringify(create));
    const unlock = f.seen.find((r) => r.action === 'unlock');
    assert.ok(unlock.stateful && unlock.sent === 'c1', JSON.stringify(unlock));
    assert.equal(f.seen.at(-1).sent, '');
  } finally {
    await f.close();
  }
});

test('cookie: sequenza su due chiamate (client diversi, stessa identita\'): la PUT del secondo client vale', async () => {
  const f = await fakeBridge();
  try {
    const a = cookieClient(f.url);
    const h = await a.lock('area', 'ZSPHTWO', {}, 'stateful_enqueue');
    const b = cookieClient(f.url); // una chiamata MCP successiva costruisce il suo client
    await b.get('/sap/bw/modeling/area/zsphtwo/m', 'application/xml'); // una lettura in mezzo non chiude il lock
    await b.put('area', 'ZSPHTWO', h, '<x/>');
    await b.unlock('area', 'ZSPHTWO'); // passa dal client del lock (lockSessions)
    const put = f.seen.find((r) => r.method === 'PUT');
    assert.ok(put.stateful && put.ctx === 'c1', JSON.stringify(put));
    assert.equal(cookieSequenceForTest(`cookies@${f.url}/`), undefined);
  } finally {
    await f.close();
  }
});

test('cookie: create fallita, l\'unlock di ripiego resta nel contesto del lock', async () => {
  const f = await fakeBridge({ failCreate: true });
  try {
    const c = cookieClient(f.url);
    const h = await c.lock('area', 'ZSPHFAIL', {}, 'stateful_enqueue');
    await assert.rejects(c.create('area', 'ZSPHFAIL', h, '<x/>'), /500/);
    await c.unlock('area', 'ZSPHFAIL');
    const unlock = f.seen.find((r) => r.action === 'unlock');
    assert.ok(unlock.stateful && unlock.ctx === 'c1', JSON.stringify(unlock));
    assert.equal(cookieSequenceForTest(`cookies@${f.url}/`), undefined);
  } finally {
    await f.close();
  }
});

test('cookie: lock dalle strade raw (rawPost senza tipo di sessione) diventa stateful, e anche la scrittura', async () => {
  const f = await fakeBridge();
  try {
    const c = cookieClient(f.url);
    const csrf = await c.getCsrfToken();
    const res = await c.rawPost('/sap/bw/modeling/rsds/ZDS/LSYS?action=lock', '', { Accept: 'application/xml', 'x-csrf-token': csrf });
    const h = /<LOCK_HANDLE>([^<]+)</.exec(res.body)[1];
    assert.equal(h, 'H-c1');
    await c.rawPut(`/sap/bw/modeling/rsds/ZDS/LSYS/m?lockHandle=${h}`, '<x/>', { 'Content-Type': 'application/xml', 'x-csrf-token': csrf });
    await c.rawPost('/sap/bw/modeling/rsds/ZDS/LSYS?action=unlock', '', { 'x-csrf-token': csrf });
    const put = f.seen.find((r) => r.method === 'PUT');
    assert.ok(put.stateful && put.ctx === 'c1', JSON.stringify(put));
    assert.equal(cookieSequenceForTest(`cookies@${f.url}/`), undefined);
  } finally {
    await f.close();
  }
});

test('cookie: un tipo di sessione esplicito resta quello del chiamante', async () => {
  const f = await fakeBridge();
  try {
    const c = cookieClient(f.url);
    await c.lock('area', 'ZSPHEXP', {}, 'stateful_enqueue');
    await c.postWithCsrf('/sap/bw/modeling/x', '<x/>', 'application/xml', {}, true); // stripInstanceHeaders
    const strip = f.seen.find((r) => r.path === '/sap/bw/modeling/x');
    assert.equal(strip.stateful, false, 'X-sap-adt-sessiontype tolto di proposito resta tolto');
    await c.unlock('area', 'ZSPHEXP');
  } finally {
    await f.close();
  }
});

test('modo basic invariato: stateful su ogni richiesta, nessun sap-contextid aggiunto', async () => {
  const f = await fakeBridge({ enqueueKeepsNoContext: false }); // BW/4HANA classico: l'handle sotto stateful_enqueue vale
  try {
    const c = new BwClient({ url: f.url, auth: { kind: 'basic', user: 'u', password: 'p' } });
    const h = await c.lock('area', 'ZSPHBASIC', {}, 'stateful_enqueue');
    await c.create('area', 'ZSPHBASIC', h, '<x/>');
    await c.unlock('area', 'ZSPHBASIC');
    await c.get('/sap/bw/modeling/area/zsphbasic', 'application/xml');
    // lock, create e unlock stateful come prima (default dell'istanza); la chiusura di sessione dopo l'unlock
    // (logoff, stateless) e' quella di sempre. Nessun sap-contextid vuoto: quello e' solo del modo cookie.
    for (const r of f.seen.filter((x) => x.action || x.handle)) assert.ok(r.stateful, JSON.stringify(r));
    assert.ok(f.seen.every((r) => r.sent !== ''), JSON.stringify(f.seen));
    assert.equal(f.seen[0].sent, undefined, 'la prima richiesta non manda sap-contextid');
    assert.equal(cookieSequenceForTest?.(`basic:u@${f.url}/`), undefined);
  } finally {
    await f.close();
  }
});
