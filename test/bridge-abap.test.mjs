// Server di sola lettura per l'ABAP del BW Bridge (dist/bridge-abap.js). Nessun contatto con SAP: un server HTTP finto
// su 127.0.0.1 registra ogni richiesta. Valori finti ovunque. Si controlla che arrivino solo GET, mai verso
// /sap/bw/modeling, una alla volta, e che ne' il cookie ne' l'indirizzo escano mai.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  AdtReader,
  assertReadablePath,
  BridgeError,
  classify,
  configFromEnv,
  getObjectSource,
  getRevisions,
  parseCookieFile,
  searchObject,
} from '../dist/bridge-abap-core.js';
import { TOOLS, callTool } from '../dist/bridge-abap.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const entry = path.join(root, 'dist', 'bridge-abap.js');
const COOKIE_VALUE = 'VALORE-SEGRETO-DI-PROVA-12345';
const SOURCE = 'CLASS zcl_prova DEFINITION.\n  PUBLIC SECTION.\nENDCLASS.\n';
const FEED = `<?xml version="1.0" encoding="utf-8"?>
<atom:feed xmlns:atom="http://www.w3.org/2005/Atom">
  <atom:entry>
    <atom:author><atom:name>UTENTE1</atom:name></atom:author>
    <atom:content src="/sap/bc/adt/oo/classes/zcl_prova/source/main/versions/20261029101500/00002/content"/>
    <atom:id>20261029101500</atom:id>
    <atom:title>Attiva</atom:title>
    <atom:updated>2026-10-29T10:15:00Z</atom:updated>
  </atom:entry>
  <atom:entry>
    <atom:author><atom:name>UTENTE2</atom:name></atom:author>
    <atom:content src="versions/20261001090000/00001/content"/>
    <atom:id>20261001090000</atom:id>
    <atom:title>Inattiva</atom:title>
    <atom:updated>2026-10-01T09:00:00Z</atom:updated>
  </atom:entry>
</atom:feed>`;
const SEARCH = `<?xml version="1.0" encoding="utf-8"?>
<adtcore:objectReferences xmlns:adtcore="http://www.sap.com/adt/core">
  <adtcore:objectReference adtcore:uri="/sap/bc/adt/oo/classes/zcl_prova" adtcore:type="CLAS/OC" adtcore:name="ZCL_PROVA" adtcore:packageName="ZPKG" adtcore:description="Classe di prova"/>
</adtcore:objectReferences>`;

/** Server finto: risponde per percorso, registra metodo, URL e Cookie, e misura la concorrenza. */
async function fakeServer(handler) {
  const log = [];
  let live = 0;
  let maxLive = 0;
  const server = http.createServer(async (req, res) => {
    live++;
    maxLive = Math.max(maxLive, live);
    log.push({ method: req.method, url: req.url, cookie: req.headers.cookie });
    try {
      await handler(req, res);
    } finally {
      live--;
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  return { origin: `http://127.0.0.1:${port}`, log, maxLive: () => maxLive, close: () => new Promise((r) => server.close(r)) };
}

function standard(req, res) {
  const u = req.url ?? '';
  if (u.startsWith('/sap/bc/adt/oo/classes/zcl_prova/source/main/versions')) {
    res.writeHead(200, { 'content-type': 'application/atom+xml;type=feed' }).end(FEED);
  } else if (u.startsWith('/sap/bc/adt/oo/classes/zcl_prova/source/main')) {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end(SOURCE);
  } else if (u.startsWith('/sap/bc/adt/repository/informationsystem/search')) {
    res.writeHead(200, { 'content-type': 'application/xml' }).end(SEARCH);
  } else if (u.startsWith('/sap/bc/adt/core/discovery')) {
    res.writeHead(200, { 'content-type': 'application/atomsvc+xml' }).end('<service/>');
  } else {
    res.writeHead(404, { 'content-type': 'application/xml' }).end('<exc:exception><message>Oggetto non trovato</message></exc:exception>');
  }
}

const cookies = () => [{ name: 'MYSAPSSO2', value: COOKIE_VALUE }];

// ── Cookie ──────────────────────────────────────────────────────────────────────────────────────

test('cookie: Netscape con righe #HttpOnly_, commenti, name=value e coppie separate da ;', () => {
  const raw = [
    '# Netscape HTTP Cookie File',
    '#HttpOnly_host.example\tFALSE\t/\tTRUE\t0\tSAP_SESSIONID_X_001\tv1',
    'host.example\tFALSE\t/\tTRUE\t0\tJSESSIONID\tv2',
    '# commento',
    'altro=v3',
    'a=1; b=2',
    'altro.host\tFALSE\t/x\tTRUE\t0\tJSESSIONID\tv2bis',
    'altro.host\tFALSE\t/x\tTRUE\t0\tJSESSIONID\tv2bis',
    '',
  ].join('\r\n');
  const c = parseCookieFile(raw);
  const get = (n) => c.filter((x) => x.name === n).map((x) => x.value);
  assert.deepEqual(get('SAP_SESSIONID_X_001'), ['v1'], 'la riga #HttpOnly_ e\' un cookie vero');
  assert.deepEqual(get('JSESSIONID'), ['v2', 'v2bis'], 'stesso nome su domini diversi: si mandano tutti, i doppioni identici no');
  assert.deepEqual(get('altro'), ['v3']);
  assert.deepEqual(get('a'), ['1']);
  assert.deepEqual(get('b'), ['2']);
  assert.equal(c.length, 6);
});

test('config: origine da BW_URL (percorso ignorato), https obbligatorio, errori senza percorsi ne\' indirizzi', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bba-'));
  const file = path.join(dir, 'c.txt');
  fs.writeFileSync(file, `MYSAPSSO2=${COOKIE_VALUE}\n`);
  const ok = configFromEnv({ BW_URL: 'https://bridge.example.test/sap/bw/modeling/?x=1', BW_COOKIE_FILE: file });
  assert.equal(ok.origin, 'https://bridge.example.test');
  assert.deepEqual(ok.cookies, [{ name: 'MYSAPSSO2', value: COOKIE_VALUE }]);
  for (const env of [
    { BW_URL: 'http://bridge.example.test/', BW_COOKIE_FILE: file },
    { BW_URL: 'https://bridge.example.test/', BW_COOKIE_FILE: path.join(dir, 'manca.txt') },
    { BW_URL: 'non un url', BW_COOKIE_FILE: file },
    { BW_COOKIE_FILE: file },
  ]) {
    assert.throws(() => configFromEnv(env), (e) => {
      assert.ok(e instanceof BridgeError);
      for (const segreto of ['bridge.example.test', dir, 'manca.txt', COOKIE_VALUE]) assert.ok(!e.message.includes(segreto), e.message);
      return true;
    });
  }
  fs.writeFileSync(file, '# solo commenti\n');
  assert.throws(() => configFromEnv({ BW_URL: 'https://bridge.example.test/', BW_COOKIE_FILE: file }), /nessun|non contiene/i);
});

// ── Percorsi ammessi ─────────────────────────────────────────────────────────────────────────────

test('percorsi: ammessi solo oggetti ADT della lista, ricerca e discovery; il resto e\' rifiutato', () => {
  const buoni = [
    '/sap/bc/adt/oo/classes/zclopihmg6k1ipq2g7thipm_m/source/main',
    '/sap/bc/adt/oo/classes/zclopihmg6k1ipq2g7thipm_m/source/main?version=workingArea',
    '/sap/bc/adt/oo/classes/zcl_x/includes/implementations?version=active',
    '/sap/bc/adt/oo/classes/%2fns%2fcl_x/source/main',
    '/sap/bc/adt/oo/classes/zcl_x/source/main/versions',
    '/sap/bc/adt/oo/classes/zcl_x/source/main/versions/20261029101500/00002/content',
    '/sap/bc/adt/programs/programs/gp5kus3nwgmarqwdzp5cgaww5ro/source/main',
    '/sap/bc/adt/programs/includes/zinc/source/main',
    '/sap/bc/adt/oo/interfaces/zif_x/source/main',
    '/sap/bc/adt/functions/groups/zfg/fmodules/zfm/source/main',
    '/sap/bc/adt/repository/informationsystem/search?operation=quickSearch&query=ZCL*&maxResults=10',
    '/sap/bc/adt/core/discovery',
  ];
  for (const p of buoni) assert.equal(assertReadablePath(p), p, p);
  const cattivi = [
    '/sap/bw/modeling/repo/is/systeminfo',
    '/sap/bc/adt/datapreview/freestyle',
    '/sap/bc/adt/oo/classes/zcl_x?_action=LOCK&accessMode=MODIFY',
    '/sap/bc/adt/oo/classes/zcl_x/source/main?lockHandle=abc',
    '/sap/bc/adt/oo/classes/zcl_x/source/main?version=altro',
    '/sap/bc/adt/oo/classes/../../../bw/modeling',
    '/sap/bc/adt/oo/classes/%2e%2e/x',
    '/sap/bc/adt/oo/classes/zcl_x/%2E%2E/%2E%2E/y',
    '/sap/bc/adt/oo/classes/x\\y/source/main',
    '/sap/bc/adt/oo/classes//source/main',
    '/sap/bc/adt/activation',
    '/sap/bc/adt/repository/informationsystem/search?operation=usageReferences&query=X',
    '/sap/bc/adt/repository/informationsystem/search?operation=quickSearch&query=X&altro=1',
    '/sap/bc/adt/core/discovery?x=1',
    'https://altro.example.test/sap/bc/adt/oo/classes/x/source/main',
    '//altro.example.test/sap/bc/adt/oo/classes/x',
    '/sap/bc/adt/oo/classes/x y/source/main',
    '',
  ];
  for (const p of cattivi) assert.throws(() => assertReadablePath(p), BridgeError, p);
});

// ── Esito delle risposte ─────────────────────────────────────────────────────────────────────────

test('esito: 401, redirect e HTML con 200 = cookie scaduto; 403 e 404 no; il testo del logon resta fuori', () => {
  const scaduto = (r) => classify(r)?.code === 'COOKIE_EXPIRED';
  assert.ok(scaduto({ status: 401, contentType: '', body: '' }));
  assert.ok(scaduto({ status: 302, contentType: '', body: '' }));
  assert.ok(scaduto({ status: 200, contentType: 'text/html;charset=utf-8', body: '<html>login</html>' }));
  assert.ok(scaduto({ status: 200, contentType: 'text/plain', body: 'document.cookie="fragmentAfterLogin=x"' }));
  assert.equal(classify({ status: 403, contentType: 'application/xml', body: '<message>S_DEVELOP</message>' })?.code, 'FORBIDDEN');
  assert.equal(classify({ status: 404, contentType: 'application/xml', body: '<message>no</message>' })?.code, 'NOT_FOUND');
  assert.equal(classify({ status: 200, contentType: 'text/plain', body: 'ok' }), null);
  assert.match(classify({ status: 401, contentType: '', body: '' }).message, /cookie scaduto.*\/mcp reconnect/);
  const e = classify({ status: 500, contentType: 'application/xml', body: '<m>errore su https://bridge.example.test/x e bridge.example.test</m>' }, 'https://bridge.example.test');
  assert.ok(!e.message.includes('bridge.example.test'), e.message);
});

// ── Lettore contro il server finto ───────────────────────────────────────────────────────────────

test('lettore: sorgente con byte e sha256, cookie inviato, solo GET, mai /sap/bw/', async () => {
  const s = await fakeServer(standard);
  try {
    const reader = new AdtReader(s.origin, cookies());
    const r = await getObjectSource(reader, '/sap/bc/adt/oo/classes/zcl_prova/source/main', 'workingArea');
    assert.equal(r.source, SOURCE);
    assert.equal(r.sha256, createHash('sha256').update(SOURCE).digest('hex'));
    assert.equal(r.bytes, Buffer.byteLength(SOURCE));
    assert.equal(r.nextOffset, null);
    assert.deepEqual(s.log.map((l) => l.method), ['GET']);
    assert.equal(s.log[0].url, '/sap/bc/adt/oo/classes/zcl_prova/source/main?version=workingArea');
    assert.equal(s.log[0].cookie, `MYSAPSSO2=${COOKIE_VALUE}`);
    // nessun token CSRF da prendere: nessuna richiesta oltre la lettura
    assert.equal(s.log.length, 1);
    assert.ok(s.log.every((l) => !l.url.startsWith('/sap/bw/')));
  } finally {
    await s.close();
  }
});

test('lettore: fetta con offset e maxChars, hash dell\'intero', async () => {
  const s = await fakeServer(standard);
  try {
    const reader = new AdtReader(s.origin, cookies());
    const r = await getObjectSource(reader, '/sap/bc/adt/oo/classes/zcl_prova/source/main', undefined, 6, 5);
    assert.equal(r.source, SOURCE.slice(6, 11));
    assert.equal(r.nextOffset, 11);
    assert.equal(r.totalChars, SOURCE.length);
    assert.equal(r.sha256, createHash('sha256').update(SOURCE).digest('hex'));
  } finally {
    await s.close();
  }
});

test('lettore: una richiesta alla volta anche con chiamate in parallelo', async () => {
  const s = await fakeServer(async (req, res) => {
    await new Promise((r) => setTimeout(r, 60));
    standard(req, res);
  });
  try {
    const reader = new AdtReader(s.origin, cookies());
    const out = await Promise.all([1, 2, 3, 4].map(() => reader.get('/sap/bc/adt/oo/classes/zcl_prova/source/main', 'text/plain')));
    assert.equal(out.length, 4);
    assert.equal(s.maxLive(), 1);
    assert.equal(s.log.length, 4);
  } finally {
    await s.close();
  }
});

test('lettore: un Set-Cookie sostituisce i cookie con quel nome e Max-Age=0 li toglie', async () => {
  let n = 0;
  const s = await fakeServer((req, res) => {
    n++;
    const h = { 'content-type': 'text/plain' };
    if (n === 1) h['set-cookie'] = ['MYSAPSSO2=nuovo; Path=/; HttpOnly', 'SESSIONE=s1; Path=/'];
    if (n === 2) h['set-cookie'] = ['SESSIONE=; Max-Age=0; Path=/'];
    res.writeHead(200, h).end('ok');
  });
  try {
    const reader = new AdtReader(s.origin, [...cookies(), { name: 'MYSAPSSO2', value: 'altro-dominio' }]);
    for (let i = 0; i < 3; i++) await reader.get('/sap/bc/adt/oo/classes/zcl_prova/source/main', 'text/plain');
    assert.equal(s.log[0].cookie, `MYSAPSSO2=${COOKIE_VALUE}; MYSAPSSO2=altro-dominio`);
    assert.equal(s.log[1].cookie, 'MYSAPSSO2=nuovo; SESSIONE=s1');
    assert.equal(s.log[2].cookie, 'MYSAPSSO2=nuovo');
  } finally {
    await s.close();
  }
});

test('lettore: pagina di logon (200 HTML) e 401 = errore chiaro, senza nuovo tentativo', async () => {
  for (const risposta of [
    (res) => res.writeHead(200, { 'content-type': 'text/html' }).end('<html>logon https://x</html>'),
    (res) => res.writeHead(401).end(),
    (res) => res.writeHead(302, { location: '/login' }).end(),
  ]) {
    const s = await fakeServer((req, res) => risposta(res));
    try {
      const reader = new AdtReader(s.origin, cookies());
      await assert.rejects(reader.get('/sap/bc/adt/oo/classes/zcl_prova/source/main', 'text/plain'), (e) => e.code === 'COOKIE_EXPIRED' && /\/mcp reconnect/.test(e.message));
      assert.equal(s.log.length, 1, 'nessun nuovo tentativo, nessun redirect seguito');
    } finally {
      await s.close();
    }
  }
});

test('lettore: un percorso fuori dalla lista non arriva alla rete', async () => {
  const s = await fakeServer(standard);
  try {
    const reader = new AdtReader(s.origin, cookies());
    await assert.rejects(reader.get('/sap/bw/modeling/repo/is/systeminfo', 'text/plain'), (e) => e.code === 'PATH_REFUSED');
    await assert.rejects(getObjectSource(reader, '/sap/bc/adt/oo/classes/zcl_prova?_action=LOCK'), (e) => e.code === 'PATH_REFUSED');
    assert.equal(s.log.length, 0);
  } finally {
    await s.close();
  }
});

// D3 (10/12/2026): il bridge e' solo PROD, la verifica TLS non si spegne. In un processo figlio, perche'
// NODE_TLS_REJECT_UNAUTHORIZED e NODE_EXTRA_CA_CERTS si leggono all'avvio di Node.
const TLS_CERT = path.join(root, 'test', 'fixtures', 'tls', 'localhost-solo-test.crt');
const TLS_KEY = path.join(root, 'test', 'fixtures', 'tls', 'localhost-solo-test.key');

function childRead(extraEnv, origin) {
  const core = pathToFileURL(path.join(root, 'dist', 'bridge-abap-core.js')).href;
  const code =
    `const { AdtReader } = await import(${JSON.stringify(core)});` +
    `const r = new AdtReader(${JSON.stringify(origin)}, [{ name: 'MYSAPSSO2', value: 'x' }], { timeoutMs: 5000 });` +
    `try { const x = await r.get('/sap/bc/adt/oo/classes/zcl_prova/source/main', 'text/plain'); console.log('OK ' + x.status); }` +
    `catch (e) { console.log('ERR ' + e.code + ' ' + e.message); }`;
  const env = { ...process.env, ...extraEnv };
  if (!('NODE_EXTRA_CA_CERTS' in extraEnv)) delete env.NODE_EXTRA_CA_CERTS;
  if (!('NODE_TLS_REJECT_UNAUTHORIZED' in extraEnv)) delete env.NODE_TLS_REJECT_UNAUTHORIZED;
  return new Promise((resolve) => {
    const p = spawn(process.execPath, ['--input-type=module', '-e', code], { env, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.on('close', () => resolve(out.trim()));
  });
}

test('TLS: il certificato del Bridge si verifica anche con NODE_TLS_REJECT_UNAUTHORIZED=0; NODE_EXTRA_CA_CERTS vale', async () => {
  const seen = [];
  const server = https.createServer({ cert: fs.readFileSync(TLS_CERT), key: fs.readFileSync(TLS_KEY) }, (req, res) => {
    seen.push(req.url);
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(SOURCE);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = `https://127.0.0.1:${server.address().port}`;
  try {
    assert.match(await childRead({ NODE_TLS_REJECT_UNAUTHORIZED: '0' }, origin), /^ERR TRANSPORT /, 'la variabile di Node non spegne la verifica');
    assert.match(await childRead({}, origin), /^ERR TRANSPORT /, 'senza CA il certificato autofirmato si rifiuta');
    assert.equal(seen.length, 0, 'nessuna richiesta HTTP oltre la stretta di mano fallita');
    assert.equal(await childRead({ NODE_EXTRA_CA_CERTS: TLS_CERT }, origin), 'OK 200', 'il bundle del lanciatore vale');
    assert.equal(await childRead({ NODE_EXTRA_CA_CERTS: TLS_CERT, NODE_TLS_REJECT_UNAUTHORIZED: '0' }, origin), 'OK 200');
  } finally {
    server.close();
  }
});

test('stdio TLS: con NODE_TLS_REJECT_UNAUTHORIZED=0 il server parte e dice che la ignora', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-tls-')), 'cookies.txt');
  fs.writeFileSync(file, `MYSAPSSO2=${COOKIE_VALUE}\n`);
  const env = { ...process.env, BW_READ_ONLY: '1', BW_URL: 'https://bridge.example.test/', BW_COOKIE_FILE: file, NODE_TLS_REJECT_UNAUTHORIZED: '0' };
  const stderr = await new Promise((resolve) => {
    const p = spawn(process.execPath, [entry], { env, stdio: ['pipe', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => (err += d));
    setTimeout(() => p.stdin.end(), 1500);
    p.on('close', () => resolve(err));
  });
  assert.match(stderr, /NODE_TLS_REJECT_UNAUTHORIZED=0 ignorata: il certificato del Bridge si verifica sempre/);
  assert.ok(!stderr.includes(COOKIE_VALUE) && !stderr.includes('bridge.example.test'));
});

test('errori di rete: il messaggio non contiene ne\' cookie ne\' indirizzo', async () => {
  // porta chiusa su loopback e host che non si risolve
  for (const origin of ['http://127.0.0.1:1', 'https://host-inesistente-di-prova.invalid']) {
    const reader = new AdtReader(origin, cookies(), { timeoutMs: 3000 });
    await assert.rejects(reader.get('/sap/bc/adt/oo/classes/zcl_prova/source/main', 'text/plain'), (e) => {
      // la porta chiusa da' TRANSPORT; un DNS che non risponde (rete di lavoro) puo' dare TIMEOUT: stessa regola
      assert.ok(['TRANSPORT', 'TIMEOUT'].includes(e.code), e.code);
      if (origin.includes('127.0.0.1')) assert.equal(e.code, 'TRANSPORT');
      const host = new URL(origin).host;
      for (const segreto of [COOKIE_VALUE, 'MYSAPSSO2', host, 'host-inesistente', '127.0.0.1', 'Cookie']) {
        assert.ok(!e.message.includes(segreto) && !String(e.stack).includes(COOKIE_VALUE), `${segreto} in: ${e.message}`);
      }
      return true;
    });
  }
});

test('revisions: feed letto, contentUrl assoluti e ammessi, relativi risolti', async () => {
  const s = await fakeServer(standard);
  try {
    const reader = new AdtReader(s.origin, cookies());
    const r = await getRevisions(reader, '/sap/bc/adt/oo/classes/zcl_prova');
    assert.equal(r.versionsPath, '/sap/bc/adt/oo/classes/zcl_prova/source/main/versions');
    assert.equal(r.count, 2);
    assert.deepEqual(r.revisions[0], {
      id: '20261029101500', title: 'Attiva', updated: '2026-10-29T10:15:00Z', author: 'UTENTE1',
      contentUrl: '/sap/bc/adt/oo/classes/zcl_prova/source/main/versions/20261029101500/00002/content',
    });
    assert.equal(r.revisions[1].contentUrl, '/sap/bc/adt/oo/classes/zcl_prova/source/main/versions/20261001090000/00001/content');
    assert.equal(r.rawExcerpt, undefined);
  } finally {
    await s.close();
  }
});

test('revisions: con un include usa includes/<nome>/versions; feed illeggibile = estratto grezzo', async () => {
  const s = await fakeServer((req, res) => res.writeHead(200, { 'content-type': 'application/xml' }).end('<altro>forma inattesa</altro>'));
  try {
    const reader = new AdtReader(s.origin, cookies());
    const r = await getRevisions(reader, '/sap/bc/adt/oo/classes/zcl_prova', 'implementations');
    assert.equal(s.log[0].url, '/sap/bc/adt/oo/classes/zcl_prova/includes/implementations/versions');
    assert.equal(r.count, 0);
    assert.match(r.rawExcerpt, /forma inattesa/);
  } finally {
    await s.close();
  }
});

test('searchObject: oggetti letti dall\'XML, parametri validati', async () => {
  const s = await fakeServer(standard);
  try {
    const reader = new AdtReader(s.origin, cookies());
    const r = await searchObject(reader, 'ZCL_PROVA*', 'CLAS/OC', 5);
    assert.deepEqual(r.objects, [{ name: 'ZCL_PROVA', type: 'CLAS/OC', uri: '/sap/bc/adt/oo/classes/zcl_prova', packageName: 'ZPKG', description: 'Classe di prova' }]);
    assert.match(s.log[0].url, /operation=quickSearch&query=ZCL_PROVA\*&maxResults=5&objectType=CLAS%2FOC$/);
    await assert.rejects(searchObject(reader, 'a b; DROP'), (e) => e.code === 'PATH_REFUSED');
    await assert.rejects(searchObject(reader, 'ZCL*', 'clas'), (e) => e.code === 'PATH_REFUSED');
    assert.equal(s.log.length, 1);
  } finally {
    await s.close();
  }
});

test('callTool: tool inesistente o di scrittura rifiutato, errori senza dettagli interni', async () => {
  const reader = new AdtReader('http://127.0.0.1:1', cookies(), { timeoutMs: 3000 });
  for (const nome of ['lock', 'setObjectSource', 'activate', 'bw_activate']) {
    const r = await callTool(reader, nome, {});
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /non esiste su questo server/);
  }
  const r = await callTool(reader, 'getObjectSource', { objectSourceUrl: '/sap/bc/adt/oo/classes/x/source/main' });
  assert.equal(r.isError, true);
  assert.ok(!r.content[0].text.includes('127.0.0.1') && !r.content[0].text.includes(COOKIE_VALUE));
  assert.deepEqual(TOOLS.map((t) => t.name), ['getObjectSource', 'revisions', 'searchObject', 'healthcheck']);
  assert.ok(TOOLS.every((t) => t.annotations.readOnlyHint === true && t.annotations.destructiveHint === false));
});

// ── Processo vero, via stdio ─────────────────────────────────────────────────────────────────────

function cleanEnv(extra) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(BW_|SAP_)/i.test(k) || /^(HTTPS?|NO)_PROXY$/i.test(k)) continue;
    env[k] = v;
  }
  return { ...env, ...extra };
}

function stdioSession(env, calls) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entry], { env: cleanEnv(env), stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const msgs = [];
    const timer = setTimeout(() => { child.kill(); reject(new Error('timeout')); }, 20000);
    const send = (m) => child.stdin.write(JSON.stringify(m) + '\n');
    child.stderr.on('data', (d) => { err += d; });
    child.stdout.on('data', (d) => {
      out += d;
      let i;
      while ((i = out.indexOf('\n')) >= 0) {
        const line = out.slice(0, i);
        out = out.slice(i + 1);
        if (!line.trim()) continue;
        const m = JSON.parse(line);
        msgs.push(m);
        if (m.id === 1) {
          send({ jsonrpc: '2.0', method: 'notifications/initialized' });
          send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
        } else if (m.id === 2) {
          calls.forEach((c, k) => send({ jsonrpc: '2.0', id: 10 + k, method: 'tools/call', params: c }));
          if (!calls.length) finish();
        } else if (m.id >= 10 && msgs.filter((x) => x.id >= 10).length === calls.length) {
          finish();
        }
      }
    });
    const finish = () => { clearTimeout(timer); child.stdin.end(); child.kill(); resolve({ msgs, err }); };
    child.on('error', reject);
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '0' } } });
  });
}

test('stdio: tools/list solo letture; getObjectSource, revisions e rifiuti; niente cookie o indirizzo in uscita', async () => {
  const s = await fakeServer(standard);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bba-'));
  const file = path.join(dir, 'c.txt');
  fs.writeFileSync(file, `#HttpOnly_127.0.0.1\tFALSE\t/\tTRUE\t0\tMYSAPSSO2\t${COOKIE_VALUE}\n`);
  try {
    const { msgs, err } = await stdioSession(
      { BW_URL: s.origin + '/qualche/percorso/', BW_COOKIE_FILE: file, BW_READ_ONLY: '1' },
      [
        { name: 'getObjectSource', arguments: { objectSourceUrl: '/sap/bc/adt/oo/classes/zcl_prova/source/main', options: { version: 'active' } } },
        { name: 'revisions', arguments: { objectUrl: '/sap/bc/adt/oo/classes/zcl_prova' } },
        { name: 'getObjectSource', arguments: { objectSourceUrl: '/sap/bw/modeling/repo/is/systeminfo' } },
        { name: 'lock', arguments: {} },
      ],
    );
    const tools = msgs.find((m) => m.id === 2).result.tools.map((t) => t.name);
    assert.deepEqual(tools, ['getObjectSource', 'revisions', 'searchObject', 'healthcheck']);
    const byId = (id) => msgs.find((m) => m.id === id).result;
    const src = byId(10);
    assert.ok(!src.isError);
    assert.equal(src.content[1].text, SOURCE);
    assert.equal(JSON.parse(src.content[0].text).sha256, createHash('sha256').update(SOURCE).digest('hex'));
    assert.equal(JSON.parse(byId(11).content[0].text).count, 2);
    assert.equal(byId(12).isError, true);
    assert.equal(byId(13).isError, true);
    // verso il finto sistema: solo GET, mai /sap/bw/, il cookie #HttpOnly_ e' arrivato
    assert.deepEqual([...new Set(s.log.map((l) => l.method))], ['GET']);
    assert.ok(s.log.every((l) => l.url.startsWith('/sap/bc/adt/')));
    assert.ok(s.log.every((l) => l.cookie === `MYSAPSSO2=${COOKIE_VALUE}`));
    const tutto = JSON.stringify(msgs) + err;
    for (const segreto of [COOKIE_VALUE, '127.0.0.1', 'qualche/percorso', file]) {
      const lecito = segreto === 'MYSAPSSO2';
      assert.ok(lecito || !tutto.includes(segreto), `${segreto} esce in output`);
    }
  } finally {
    await s.close();
  }
});

test('stdio: senza BW_READ_ONLY=1 il server non parte; configurazione mancante = exit 5 senza dettagli', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bba-'));
  const file = path.join(dir, 'c.txt');
  fs.writeFileSync(file, `MYSAPSSO2=${COOKIE_VALUE}\n`);
  const lancia = (env) => new Promise((resolve) => {
    const c = spawn(process.execPath, [entry], { env: cleanEnv(env), stdio: ['pipe', 'pipe', 'pipe'] });
    let err = '';
    c.stderr.on('data', (d) => { err += d; });
    c.on('close', (code) => resolve({ code, err }));
    setTimeout(() => c.kill(), 8000);
  });
  for (const ro of [undefined, '0', 'false']) {
    const r = await lancia({ BW_URL: 'https://bridge.example.test/', BW_COOKIE_FILE: file, ...(ro === undefined ? {} : { BW_READ_ONLY: ro }) });
    assert.equal(r.code, 3, String(ro));
    assert.match(r.err, /BW_READ_ONLY/);
  }
  const r = await lancia({ BW_URL: 'https://bridge.example.test/', BW_COOKIE_FILE: path.join(dir, 'manca.txt'), BW_READ_ONLY: '1' });
  assert.equal(r.code, 5);
  for (const segreto of ['bridge.example.test', dir, COOKIE_VALUE]) assert.ok(!r.err.includes(segreto), r.err);
});
