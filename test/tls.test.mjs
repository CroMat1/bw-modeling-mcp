// TLS verso il BW (prova dal vivo 10/12/2026, difetto 3): il certificato si verifica sempre. Fino a quel giorno gli
// agent https avevano `rejectUnauthorized: false` e un certificato falso passava.
// - default: CA di Node, NODE_EXTRA_CA_CERTS compresa (cosi' il lanciatore passa il bundle aziendale);
// - BW_<ENV>_CA_FILE, altrimenti BW_CA_FILE: un CA in piu', senza perdere quelle di Node;
// - BW_DEV_TLS_VERIFY=0: verifica spenta solo per DEV, con un avviso all'avvio;
// - BW_PROD_TLS_VERIFY=0: NESSUN effetto (decisione D3 del 10/12/2026), avviso all'avvio; vale anche col PROD
//   delle variabili vecchie (BW_URL).
// Nessun sistema SAP: un finto BW https su 127.0.0.1 con un certificato autofirmato di sola prova
// (test/fixtures/tls/localhost-solo-test.*, CN e SAN 127.0.0.1/localhost, nessun uso fuori dai test).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { httpsAgentFor } from '../dist/bw-client.js';
import { resolveEnvironments, tlsFromEnv } from '../dist/environments.js';
import { probe } from './helpers/stdio-probe.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CERT = path.join(root, 'test', 'fixtures', 'tls', 'localhost-solo-test.crt');
const KEY = path.join(root, 'test', 'fixtures', 'tls', 'localhost-solo-test.key');

/** Un finto BW https: concede il token CSRF e risponde 404 al resto; registra le richieste arrivate. */
function fakeBwHttps() {
  const seen = [];
  const server = https.createServer({ cert: fs.readFileSync(CERT), key: fs.readFileSync(KEY) }, (req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url });
      if (String(req.headers['x-csrf-token'] ?? '').toLowerCase() === 'fetch') {
        res.writeHead(200, { 'Content-Type': 'text/plain', 'x-csrf-token': 'tok' });
        res.end('');
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not here');
    });
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve({ server, seen, url: `https://127.0.0.1:${server.address().port}` })),
  );
}

function get(url, agent) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { agent }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
  });
}

function tmpFile(name, content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-tls-'));
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  return file;
}

// ── Configurazione ─────────────────────────────────────────────────────────────

test('TLS: verifica per default; BW_<ENV>_CA_FILE prevale su BW_CA_FILE; spegnimento solo esplicito e solo su DEV', () => {
  assert.deepEqual(tlsFromEnv({}, 'prod'), { verify: true });
  assert.deepEqual(tlsFromEnv({ BW_CA_FILE: 'C:/ca/common.pem' }, 'dev'), {
    verify: true, caFile: { path: 'C:/ca/common.pem', variable: 'BW_CA_FILE' },
  });
  assert.deepEqual(tlsFromEnv({ BW_CA_FILE: 'C:/ca/common.pem', BW_PROD_CA_FILE: 'C:/ca/prod.pem' }, 'prod'), {
    verify: true, caFile: { path: 'C:/ca/prod.pem', variable: 'BW_PROD_CA_FILE' },
  });
  // vuoto vale non impostato; solo 0/false spengono, e solo l'ambiente che li porta
  assert.deepEqual(tlsFromEnv({ BW_PROD_CA_FILE: '  ', BW_PROD_TLS_VERIFY: 'no' }, 'prod'), { verify: true });
  assert.equal(tlsFromEnv({ BW_DEV_TLS_VERIFY: '0' }, 'dev').verify, false);
  assert.equal(tlsFromEnv({ BW_DEV_TLS_VERIFY: '0' }, 'prod').verify, true);
  // D3: su PROD la verifica non si spegne, con nessun valore
  for (const v of ['0', 'false', 'FALSE', ' 0 ']) {
    assert.equal(tlsFromEnv({ BW_PROD_TLS_VERIFY: v }, 'prod').verify, true, `BW_PROD_TLS_VERIFY=${v}`);
  }
  assert.deepEqual(tlsFromEnv({ BW_PROD_TLS_VERIFY: '0', BW_PROD_CA_FILE: 'C:/ca/prod.pem' }, 'prod'), {
    verify: true, caFile: { path: 'C:/ca/prod.pem', variable: 'BW_PROD_CA_FILE' },
  });
  assert.equal(tlsFromEnv({ BW_DEV_TLS_VERIFY: 'false', BW_PROD_TLS_VERIFY: '0' }, 'dev').verify, false);
  // non esiste un interruttore globale
  assert.equal(tlsFromEnv({ BW_TLS_VERIFY: '0' }, 'prod').verify, true);
});

test('TLS: le variabili TLS non cambiano il modo; con le vecchie valgono per PROD; avvisi su spegnimento e NODE_TLS_REJECT_UNAUTHORIZED', () => {
  const legacy = resolveEnvironments({
    BW_URL: 'https://bw.invalid', BW_USER: 'u', BW_PASSWORD: 'p', BW_PROD_CA_FILE: 'C:/ca/prod.pem', BW_PROD_TLS_VERIFY: '1',
  });
  assert.equal(legacy.legacy, true, 'BW_PROD_CA_FILE non fa uscire dal modo compatibile');
  assert.deepEqual(legacy.states.prod.system.tls, { verify: true, caFile: { path: 'C:/ca/prod.pem', variable: 'BW_PROD_CA_FILE' } });
  assert.ok(!legacy.warnings.some((w) => /TLS/.test(w)));

  const off = resolveEnvironments({
    BW_PROD_URL: 'https://bw.invalid', BW_PROD_USER: 'u', BW_PROD_PASSWORD: 'p', BW_ALLOWED_ENVS: 'prod',
    BW_PROD_TLS_VERIFY: '0', NODE_TLS_REJECT_UNAUTHORIZED: '0',
  });
  assert.equal(off.states.prod.system.tls.verify, true, 'D3: su PROD la verifica resta accesa');
  assert.ok(off.warnings.some((w) => /BW_PROD_TLS_VERIFY=0 is ignored: TLS verification cannot be switched off for prod/.test(w)), off.warnings.join('\n'));
  assert.ok(!off.warnings.some((w) => /is OFF for prod/.test(w)), off.warnings.join('\n'));
  assert.ok(off.warnings.some((w) => /NODE_TLS_REJECT_UNAUTHORIZED=0 does not switch off/.test(w)), off.warnings.join('\n'));
  assert.ok(!off.warnings.some((w) => /BW_<ENV>_TLS_VERIFY=0/.test(w)), 'il messaggio non suggerisce piu\' di spegnere PROD');
  assert.ok(!off.warnings.join('\n').includes('bw.invalid'));

  // D3 anche col PROD delle variabili vecchie (il bridge di oggi gira cosi')
  const legacyOff = resolveEnvironments({ BW_URL: 'https://bw.invalid', BW_COOKIE_FILE: 'C:/c.txt', BW_PROD_TLS_VERIFY: 'false' });
  assert.equal(legacyOff.legacy, true);
  assert.equal(legacyOff.states.prod.system.tls.verify, true);
  assert.ok(legacyOff.warnings.some((w) => /BW_PROD_TLS_VERIFY=0 is ignored/.test(w)), legacyOff.warnings.join('\n'));

  // DEV: lo spegnimento esplicito resta possibile, con l'avviso di oggi
  const devOff = resolveEnvironments({
    BW_DEV_URL: 'https://bw.invalid', BW_DEV_USER: 'u', BW_DEV_PASSWORD: 'p', BW_DEV_TLS_VERIFY: '0',
  });
  assert.equal(devOff.states.dev.system.tls.verify, false);
  assert.ok(devOff.warnings.some((w) => /BW_DEV_TLS_VERIFY=0: TLS verification is OFF for dev/.test(w)), devOff.warnings.join('\n'));

  // HTTP: le variabili TLS li' non valgono, ma lo spegnimento di PROD si segnala lo stesso
  const http = resolveEnvironments({ BW_PROD_TLS_VERIFY: '0' }, 'prod');
  assert.ok(http.warnings.some((w) => /BW_PROD_TLS_VERIFY=0 is ignored/.test(w)), http.warnings.join('\n'));
});

// ── Agent https contro un finto BW con certificato autofirmato ──────────────────

test('TLS: l\'agent di default rifiuta un certificato non fidato; con BW_<ENV>_CA_FILE passa; con la verifica spenta passa', async () => {
  const bw = await fakeBwHttps();
  try {
    await assert.rejects(get(bw.url, httpsAgentFor()), /self[- ]signed|certificate/i);
    assert.equal(bw.seen.length, 0, 'nessuna richiesta HTTP oltre la stretta di mano fallita');
    assert.equal(await get(bw.url, httpsAgentFor({ verify: true, caFile: { path: CERT, variable: 'BW_PROD_CA_FILE' } })), 404);
    assert.equal(await get(bw.url, httpsAgentFor({ verify: false })), 404);
    // anche l'agent del Cloud Connector verifica
    await assert.rejects(get(bw.url, httpsAgentFor({ verify: true }, true)), /self[- ]signed|certificate/i);
  } finally {
    bw.server.close();
  }
});

test('TLS: un CA file illeggibile o senza certificati e\' un errore che nomina la variabile, mai il percorso', () => {
  const missing = path.join(os.tmpdir(), 'percorso-che-non-esiste-bw', 'ca.pem');
  assert.throws(
    () => httpsAgentFor({ verify: true, caFile: { path: missing, variable: 'BW_PROD_CA_FILE' } }),
    (err) => /CA file named by BW_PROD_CA_FILE/.test(err.message) && !err.message.includes('percorso-che-non-esiste-bw'),
  );
  const notPem = tmpFile('non-pem.txt', 'niente certificati qui');
  assert.throws(
    () => httpsAgentFor({ verify: true, caFile: { path: notPem, variable: 'BW_CA_FILE' } }),
    (err) => /BW_CA_FILE contains no PEM certificate/.test(err.message) && !err.message.includes(notPem),
  );
});

/** Un processo Node a parte, per le variabili che Node legge solo all'avvio (NODE_EXTRA_CA_CERTS). */
function child(env, url, caFile) {
  const script = `
    import https from 'node:https';
    const { httpsAgentFor } = await import(${JSON.stringify(pathToFileURL(path.join(root, 'dist', 'bw-client.js')).href)});
    const [url, caFile] = process.argv.slice(1);
    const agent = httpsAgentFor(caFile ? { verify: true, caFile: { path: caFile, variable: 'BW_PROD_CA_FILE' } } : undefined);
    https.get(url, { agent }, (res) => { res.resume(); console.log('STATUS ' + res.statusCode); process.exit(0); })
      .on('error', (e) => { console.log('ERROR ' + (e.code || e.message)); process.exit(0); });
  `;
  const clean = { ...process.env };
  delete clean.NODE_EXTRA_CA_CERTS;
  delete clean.NODE_TLS_REJECT_UNAUTHORIZED;
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['--input-type=module', '-e', script, url, ...(caFile ? [caFile] : [])], {
      env: { ...clean, ...env }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    p.stdout.on('data', (c) => { out += c; });
    p.on('error', reject);
    p.on('close', () => resolve(out.trim()));
  });
}

test('TLS: NODE_EXTRA_CA_CERTS resta valida, anche insieme a BW_<ENV>_CA_FILE; NODE_TLS_REJECT_UNAUTHORIZED=0 non spegne niente', async () => {
  const bw = await fakeBwHttps();
  // Un CA che non c'entra col finto BW: se `ca` sostituisse le CA di Node senza rimetterle, il bundle di
  // NODE_EXTRA_CA_CERTS andrebbe perso e la connessione fallirebbe.
  const unrelated = tmpFile('unrelated.pem', tls.rootCertificates[0]);
  try {
    assert.equal(await child({ NODE_EXTRA_CA_CERTS: CERT }, bw.url), 'STATUS 404', 'come il lanciatore di oggi');
    assert.equal(await child({ NODE_EXTRA_CA_CERTS: CERT }, bw.url, unrelated), 'STATUS 404', 'il CA file si aggiunge, non sostituisce');
    assert.match(await child({}, bw.url, unrelated), /^ERROR /, 'senza il CA giusto si rifiuta');
    assert.match(await child({ NODE_TLS_REJECT_UNAUTHORIZED: '0' }, bw.url), /^ERROR /, 'la variabile di Node non spegne la verifica');
  } finally {
    bw.server.close();
  }
});

// ── stdio, dal client dell'ambiente fino al finto BW ───────────────────────────

test('stdio TLS: senza CA la lettura fallisce sul certificato; con BW_PROD_CA_FILE arriva; BW_PROD_TLS_VERIFY=0 non spegne niente (D3)', async () => {
  const base = { BW_ALLOWED_ENVS: 'prod', BW_PROD_USER: 'u', BW_PROD_PASSWORD: 'p', BW_SESSION_CLOSE: 'off' };
  const read = [{ method: 'tools/call', params: { name: 'bw_read', arguments: { type: 'adso', name: 'ZENVTEST', environment: 'prod' } } }];

  const strict = await fakeBwHttps();
  try {
    const { results, stderr } = await probe({ ...base, BW_PROD_URL: strict.url }, read);
    assert.match(stderr, /TLS \(prod\): certificate verified \(Node CAs, NODE_EXTRA_CA_CERTS included\)/);
    assert.equal(strict.seen.length, 0, 'nessuna richiesta HTTP con un certificato non fidato');
    assert.match(JSON.stringify(results[0]), /self[- ]signed|certificate/i);
  } finally {
    strict.server.close();
  }

  const withCa = await fakeBwHttps();
  try {
    const { stderr } = await probe({ ...base, BW_PROD_URL: withCa.url, BW_PROD_CA_FILE: CERT }, read);
    assert.match(stderr, /TLS \(prod\): certificate verified \(Node CAs, NODE_EXTRA_CA_CERTS included, plus BW_PROD_CA_FILE\)/);
    assert.ok(!stderr.includes(CERT), 'il percorso del CA non va su stderr');
    assert.ok(withCa.seen.some((r) => /zenvtest/i.test(r.url)), JSON.stringify(withCa.seen));
  } finally {
    withCa.server.close();
  }

  // D3: BW_PROD_TLS_VERIFY=0 si ignora, con un avviso; il certificato non fidato si rifiuta come senza la variabile
  const insecure = await fakeBwHttps();
  try {
    const { results, stderr } = await probe({ ...base, BW_PROD_URL: insecure.url, BW_PROD_TLS_VERIFY: '0' }, read);
    assert.match(stderr, /Warning: BW_PROD_TLS_VERIFY=0 is ignored: TLS verification cannot be switched off for prod/);
    assert.match(stderr, /TLS \(prod\): certificate verified/);
    assert.doesNotMatch(stderr, /NOT verified/);
    assert.equal(insecure.seen.length, 0, 'nessuna richiesta HTTP con un certificato non fidato');
    assert.match(JSON.stringify(results[0]), /self[- ]signed|certificate/i);
  } finally {
    insecure.server.close();
  }

  // D3 col PROD delle variabili vecchie (BW_URL), come gira oggi il bridge
  const legacyInsecure = await fakeBwHttps();
  try {
    const { results, stderr } = await probe(
      { BW_URL: legacyInsecure.url, BW_USER: 'u', BW_PASSWORD: 'p', BW_SESSION_CLOSE: 'off', BW_PROD_TLS_VERIFY: '0' },
      read,
    );
    assert.match(stderr, /Warning: BW_PROD_TLS_VERIFY=0 is ignored/);
    assert.doesNotMatch(stderr, /NOT verified/);
    assert.equal(legacyInsecure.seen.length, 0, 'nessuna richiesta HTTP con un certificato non fidato');
    assert.match(JSON.stringify(results[0]), /self[- ]signed|certificate/i);
  } finally {
    legacyInsecure.server.close();
  }

  // DEV: BW_DEV_TLS_VERIFY=0 spegne la verifica per DEV soltanto, con l'avviso
  const devInsecure = await fakeBwHttps();
  try {
    const { stderr } = await probe(
      { BW_ALLOWED_ENVS: 'dev', BW_DEV_URL: devInsecure.url, BW_DEV_USER: 'u', BW_DEV_PASSWORD: 'p', BW_SESSION_CLOSE: 'off', BW_DEV_TLS_VERIFY: '0' },
      [{ method: 'tools/call', params: { name: 'bw_read', arguments: { type: 'adso', name: 'ZENVTEST', environment: 'dev' } } }],
    );
    assert.match(stderr, /Warning: BW_DEV_TLS_VERIFY=0: TLS verification is OFF for dev/);
    assert.match(stderr, /TLS \(dev\): certificate NOT verified/);
    assert.ok(devInsecure.seen.some((r) => /zenvtest/i.test(r.url)), JSON.stringify(devInsecure.seen));
  } finally {
    devInsecure.server.close();
  }

  // CA file dichiarato ma assente: avviso all'avvio e lettura rifiutata, mai un ripiego senza verifica
  const missingCa = await fakeBwHttps();
  try {
    const gone = path.join(os.tmpdir(), 'ca-assente-bw-test', 'ca.pem');
    const { results, stderr } = await probe({ ...base, BW_PROD_URL: missingCa.url, BW_PROD_CA_FILE: gone }, read);
    assert.match(stderr, /Warning: Failed to read the CA file named by BW_PROD_CA_FILE/);
    assert.ok(!stderr.includes('ca-assente-bw-test'));
    assert.match(JSON.stringify(results[0]), /CA file named by BW_PROD_CA_FILE/);
    assert.equal(missingCa.seen.length, 0);
  } finally {
    missingCa.server.close();
  }
});
