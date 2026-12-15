// DEV e PROD dietro un solo server (src/environments.ts): argomento `environment` su ogni tool, PROD sempre in
// sola lettura, DEV scrivibile solo con BW_DEV_READ_ONLY=0, compatibilita' con BW_URL/BW_USER/BW_PASSWORD come PROD,
// nessun ripiego su un altro ambiente. Nessun sistema SAP: due finti BW HTTP su 127.0.0.1 che registrano le richieste
// e rispondono 404, oppure 127.0.0.1:9 dove non risponde nessuno.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  anyWritable,
  environmentParameter,
  httpEnvironment,
  resolveEnvironments,
  selectEnvironment,
} from '../dist/environments.js';
import { probe } from './helpers/stdio-probe.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const DEV = { BW_DEV_URL: 'http://dev.invalid:1', BW_DEV_USER: 'udev', BW_DEV_PASSWORD: 'segreto-dev' };
const PROD = { BW_PROD_URL: 'http://prod.invalid:1', BW_PROD_USER: 'uprod', BW_PROD_PASSWORD: 'segreto-prod' };
const LEGACY = { BW_URL: 'http://legacy.invalid:1', BW_USER: 'ulegacy', BW_PASSWORD: 'segreto-legacy' };

const sel = (env, requested) => selectEnvironment(resolveEnvironments(env), requested);

// ── Unita': configurazione ────────────────────────────────────────────────────

test('compatibilita\': le sole variabili vecchie valgono come PROD, in sola lettura, con un avviso', () => {
  const cfg = resolveEnvironments({ ...LEGACY, BW_CLIENT: '100', BW_MCP_SYSTEM_LABEL: 'BW PROD', BW_OUTPUT_ROOT: 'C:/out' });
  assert.equal(cfg.legacy, true);
  assert.deepEqual(cfg.allowed, ['prod']);
  assert.equal(cfg.defaultEnv, 'prod');
  assert.equal(cfg.states.prod.readOnly, true);
  assert.equal(cfg.states.prod.system.url, LEGACY.BW_URL);
  assert.equal(cfg.states.prod.system.client, '100');
  assert.equal(cfg.states.prod.system.label, 'BW PROD');
  assert.equal(cfg.states.prod.system.outputRoot, 'C:/out');
  assert.equal(cfg.states.dev.system, undefined);
  assert.ok(cfg.warnings.some((w) => /taken as PROD, read-only/.test(w)), cfg.warnings.join('\n'));
  assert.equal(anyWritable(cfg), false);
  // BW_ENVIRONMENT del lanciatore di oggi (prod) e' coerente; un valore diverso si ignora, con un avviso
  assert.ok(!resolveEnvironments({ ...LEGACY, BW_ENVIRONMENT: 'prod' }).warnings.some((w) => /BW_ENVIRONMENT/.test(w)));
  assert.ok(resolveEnvironments({ ...LEGACY, BW_ENVIRONMENT: 'dev' }).warnings.some((w) => /BW_ENVIRONMENT=dev is ignored/.test(w)));
  assert.ok(resolveEnvironments({ ...DEV, BW_ENVIRONMENT: 'dev' }).warnings.some((w) => /BW_ENVIRONMENT=dev is ignored/.test(w)));
});

test('PROD resta in sola lettura con ogni combinazione di variabili', () => {
  for (const extra of [{ BW_READ_ONLY: '0' }, { BW_PROD_READ_ONLY: '0' }, { BW_READ_ONLY: 'false', BW_PROD_READ_ONLY: 'false', BW_DEV_READ_ONLY: '0' }]) {
    for (const base of [LEGACY, { ...PROD, BW_ALLOWED_ENVS: 'prod' }]) {
      const cfg = resolveEnvironments({ ...base, ...extra });
      assert.equal(cfg.states.prod.readOnly, true, JSON.stringify(extra));
      assert.equal(anyWritable(cfg), false);
    }
  }
  const warn = resolveEnvironments({ ...LEGACY, BW_READ_ONLY: '0', BW_PROD_READ_ONLY: '0' }).warnings.join('\n');
  assert.match(warn, /BW_READ_ONLY=0 is ignored/);
  assert.match(warn, /BW_PROD_READ_ONLY=0 is ignored/);
});

test('variabili nuove: BW_ALLOWED_ENVS di default e\' dev, come nel DSP; prod va ammesso esplicitamente', () => {
  const cfg = resolveEnvironments({ ...DEV, ...PROD });
  assert.equal(cfg.legacy, false);
  assert.deepEqual(cfg.allowed, ['dev']);
  assert.equal(cfg.defaultEnv, 'dev');
  const r = selectEnvironment(cfg, 'prod');
  assert.equal(r.ok, false);
  // 10/12 (prova dal vivo, difetto 2): BW_ALLOWED_ENVS non e' impostata, quindi il messaggio non la cita con un
  // valore («BW_ALLOWED_ENVS=dev»), ma dice che vale il default.
  assert.match(r.message, /not allowed on this server \(BW_ALLOWED_ENVS is not set, and its default is dev\)/);
  assert.equal(cfg.allowedSource, 'default');
  const explicit = selectEnvironment(resolveEnvironments({ ...DEV, ...PROD, BW_ALLOWED_ENVS: 'dev' }), 'prod');
  assert.match(explicit.message, /not allowed on this server \(BW_ALLOWED_ENVS=dev\)/);
  const legacy = selectEnvironment(resolveEnvironments(LEGACY), 'dev');
  assert.match(legacy.message, /old variables BW_URL\/BW_USER\/BW_PASSWORD, which stand for prod only/);
  assert.doesNotMatch(legacy.message, /BW_ALLOWED_ENVS=/);
  assert.ok(cfg.warnings.some((w) => /BW_PROD_URL is set but prod is not in BW_ALLOWED_ENVS/.test(w)));
});

test('DEV scrive solo con BW_DEV_READ_ONLY=0, e BW_READ_ONLY vero la richiude', () => {
  const both = { ...DEV, ...PROD, BW_ALLOWED_ENVS: 'dev,prod' };
  assert.equal(resolveEnvironments(both).states.dev.readOnly, true);
  assert.equal(resolveEnvironments({ ...both, BW_READ_ONLY: '0' }).states.dev.readOnly, true);
  const open = resolveEnvironments({ ...both, BW_DEV_READ_ONLY: '0' });
  assert.equal(open.states.dev.readOnly, false);
  assert.equal(open.states.prod.readOnly, true);
  assert.equal(anyWritable(open), true);
  assert.equal(resolveEnvironments({ ...both, BW_DEV_READ_ONLY: '0', BW_READ_ONLY: '1' }).states.dev.readOnly, true);
});

test('default di environment: dev se ammesso e configurato, altrimenti l\'unico configurato, altrimenti nessuno', () => {
  assert.equal(resolveEnvironments({ ...DEV, ...PROD, BW_ALLOWED_ENVS: 'dev,prod' }).defaultEnv, 'dev');
  assert.equal(resolveEnvironments({ ...PROD, BW_ALLOWED_ENVS: 'dev,prod' }).defaultEnv, 'prod');
  assert.equal(resolveEnvironments({ ...DEV, ...PROD, BW_ALLOWED_ENVS: 'prod' }).defaultEnv, 'prod');
  assert.equal(resolveEnvironments({ ...DEV }).defaultEnv, 'dev');
  assert.equal(resolveEnvironments({}).defaultEnv, undefined);
  const none = sel({}, undefined);
  assert.equal(none.ok, false);
  assert.match(none.message, /No BW environment is configured/);
  assert.match(none.message, /BW_DEV_URL/);
});

test('nessun ripiego: dev chiesto con il solo prod configurato e\' un errore, non prod; i valori non compaiono', () => {
  for (const env of [{ ...PROD, BW_ALLOWED_ENVS: 'dev,prod' }, LEGACY, { ...LEGACY, BW_ALLOWED_ENVS: 'dev,prod' }]) {
    const r = sel(env, 'dev');
    assert.equal(r.ok, false, JSON.stringify(env));
    assert.match(r.message, /environment "dev" is (not configured: missing BW_DEV_URL, BW_DEV_USER, BW_DEV_PASSWORD|not allowed)/);
    assert.match(r.message, /no other environment is tried/);
    for (const secret of ['segreto-prod', 'segreto-legacy', 'uprod', 'ulegacy']) assert.ok(!r.message.includes(secret), secret);
  }
  // credenziali incomplete: si nominano le variabili mancanti
  const half = sel({ BW_DEV_URL: 'http://x.invalid', BW_DEV_USER: 'u' }, 'dev');
  assert.match(half.message, /missing BW_DEV_PASSWORD/);
  assert.ok(!half.message.includes('x.invalid'));
});

test('valori di environment: dev/prod (maiuscole e spazi tollerati), il resto rifiutato', () => {
  const env = { ...DEV, ...PROD, BW_ALLOWED_ENVS: 'dev,prod' };
  assert.equal(sel(env, ' PROD ').state.name, 'prod');
  assert.equal(sel(env, 'dev').state.name, 'dev');
  assert.equal(sel(env, undefined).state.name, 'dev');
  for (const bad of ['staging', 'qa', 1, true, {}]) {
    const r = sel(env, bad);
    assert.equal(r.ok, false, String(bad));
    assert.match(r.message, /is not valid: expected "dev" or "prod"/);
  }
});

test('le variabili vecchie non si mescolano alle nuove; vuoto vale non impostato', () => {
  const mixed = resolveEnvironments({ ...LEGACY, ...DEV });
  assert.equal(mixed.legacy, false);
  assert.equal(mixed.states.prod.system, undefined, 'BW_URL non deve diventare PROD accanto a BW_DEV_*');
  assert.ok(mixed.warnings.some((w) => /BW_URL, BW_USER, BW_PASSWORD ignored/.test(w)), mixed.warnings.join('\n'));
  // `${X:-}` in un .mcp.json produce la stringa vuota: deve spegnere la variabile (server bwbridge)
  const blank = resolveEnvironments({ BW_URL: '', BW_USER: ' ', BW_PASSWORD: '', BW_DEV_URL: '', BW_PROD_URL: '  ' });
  assert.equal(blank.legacy, false);
  assert.equal(blank.defaultEnv, undefined);
  assert.equal(blank.states.prod.source, 'none');
});

test('BW_ALLOWED_ENVS: un valore ignoto o vuoto e\' un errore di configurazione, non un default', () => {
  for (const v of ['qa', 'dev,qa', ',', ' , ']) {
    const cfg = resolveEnvironments({ ...DEV, BW_ALLOWED_ENVS: v });
    assert.ok(cfg.error, v);
    const r = selectEnvironment(cfg, 'dev');
    assert.equal(r.ok, false);
    assert.match(r.message, /Configuration error: BW_ALLOWED_ENVS/);
  }
  assert.equal(resolveEnvironments({ ...DEV, BW_ALLOWED_ENVS: ' DEV , prod ' }).error, undefined);
});

test('cookie file per ambiente, mandante e radice di output_path per ambiente', () => {
  const cfg = resolveEnvironments({
    BW_PROD_URL: 'http://bridge.invalid', BW_PROD_COOKIE_FILE: 'C:/c.txt', BW_ALLOWED_ENVS: 'prod',
    BW_DEV_URL: 'http://dev.invalid', BW_DEV_USER: 'u', BW_DEV_PASSWORD: 'p', BW_DEV_CLIENT: '200',
    BW_DEV_OUTPUT_ROOT: 'C:/dev-out', BW_OUTPUT_ROOT: 'C:/shared-out',
  });
  assert.deepEqual(cfg.states.prod.system.auth, { kind: 'cookie-file', path: 'C:/c.txt', variable: 'BW_PROD_COOKIE_FILE' });
  assert.equal(cfg.states.prod.system.client, '001');
  assert.equal(cfg.states.prod.system.outputRoot, 'C:/shared-out');
  assert.equal(cfg.states.dev.system.client, '200');
  assert.equal(cfg.states.dev.system.outputRoot, 'C:/dev-out');
});

test('HTTP: un solo ambiente, quello della destination (BW_BTP_ENVIRONMENT, default prod); l\'altro e\' rifiutato', () => {
  assert.equal(httpEnvironment({}), 'prod');
  assert.equal(httpEnvironment({ BW_BTP_ENVIRONMENT: 'DEV' }), 'dev');
  assert.throws(() => httpEnvironment({ BW_BTP_ENVIRONMENT: 'qa' }), /BW_BTP_ENVIRONMENT/);
  const cfg = resolveEnvironments({ ...DEV, BW_DEV_READ_ONLY: '0' }, 'prod');
  assert.deepEqual(cfg.allowed, ['prod']);
  assert.equal(cfg.defaultEnv, 'prod');
  assert.equal(anyWritable(cfg), false);
  const r = selectEnvironment(cfg, 'dev');
  assert.equal(r.ok, false);
  assert.match(r.message, /not served by this HTTP instance/);
  const dev = resolveEnvironments({ BW_DEV_READ_ONLY: '0' }, 'dev');
  assert.equal(anyWritable(dev), true);
  assert.deepEqual(environmentParameter(dev).enum, ['dev']);
});

test('schema del parametro environment: enum, stato degli ambienti, default', () => {
  const p = environmentParameter(resolveEnvironments({ ...DEV, ...PROD, BW_ALLOWED_ENVS: 'dev,prod', BW_DEV_READ_ONLY: '0', BW_PROD_LABEL: 'BWP' }));
  assert.deepEqual(p.enum, ['dev', 'prod']);
  assert.match(p.description, /dev writable, prod \(BWP\) read-only/);
  assert.match(p.description, /Default when omitted: "dev"/);
  assert.match(p.description, /prod is always read-only/);
});

// ── stdio: due finti BW locali ────────────────────────────────────────────────

/**
 * Un finto BW su 127.0.0.1 che registra ogni richiesta: concede il token CSRF (ogni richiesta del client parte da
 * li') e risponde 404 a tutto il resto, cosi' una chiamata arriva fino all'URL dell'oggetto e poi fallisce.
 */
function fakeBw() {
  const seen = [];
  const server = http.createServer((req, res) => {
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
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, seen, url: `http://127.0.0.1:${server.address().port}` })));
}

/** Le richieste che un tool ha mandato per l'oggetto ZENVTEST (la rilevazione all'avvio non lo nomina). */
const touching = (seen) => seen.filter((r) => /zenvtest/i.test(r.url) || r.method !== 'GET');

test('stdio: DEV scrivibile e PROD: la scrittura su prod e\' rifiutata prima di BW, quella su dev passa il gate', async () => {
  const dev = await fakeBw();
  const prod = await fakeBw();
  try {
    const env = {
      BW_ALLOWED_ENVS: 'dev,prod', BW_SESSION_CLOSE: 'off',
      BW_DEV_URL: dev.url, BW_DEV_USER: 'u', BW_DEV_PASSWORD: 'p', BW_DEV_READ_ONLY: '0',
      BW_PROD_URL: prod.url, BW_PROD_USER: 'u', BW_PROD_PASSWORD: 'p',
      // non devono aprire PROD
      BW_READ_ONLY: '0', BW_PROD_READ_ONLY: '0',
    };
    const del = (environment) => ({ method: 'tools/call', params: { name: 'bw_delete', arguments: { object_type: 'adso', object_name: 'ZENVTEST', ...(environment ? { environment } : {}) } } });
    const { init, tools, results, stderr } = await probe(env, [
      del('prod'),
      del('PROD'),
      { method: 'tools/call', params: { name: 'bw_write_adso', arguments: { operation: 'create', environment: 'prod', adso_name: 'ZENVTEST' } } },
      del('dev'),
    ]);
    // elenco: scritture visibili (DEV scrive), ogni tool porta environment
    const names = tools.map((t) => t.name);
    for (const w of ['bw_activate', 'bw_delete', 'bw_write_adso']) assert.ok(names.includes(w), w);
    assert.ok(names.includes('bw_dev_delete_request'), 'alias DEV: c\'e\' con DEV scrivibile');
    for (const t of tools) {
      // l'alias DEV (dev-ops.ts) ha l'ambiente fisso, come gli alias PROD: niente parametro environment
      if (t.name === 'bw_dev_delete_request') { assert.equal(t.inputSchema.properties.environment, undefined); continue; }
      assert.deepEqual(t.inputSchema.properties.environment?.enum, ['dev', 'prod'], t.name);
      assert.ok(!(t.inputSchema.required ?? []).includes('environment'), t.name);
    }
    assert.match(init.instructions, /Two BW systems behind this server/);
    assert.match(init.instructions, /- dev: writable\./);
    assert.match(init.instructions, /- prod: read-only, always\./);
    assert.match(init.instructions, /PROD is read-only: the write tools are listed for dev/);
    assert.doesNotMatch(init.instructions, /no system selector/);
    assert.match(stderr, /BW_READ_ONLY=0 is ignored/);
    assert.match(stderr, /Environments: dev \(writable\), prod \(read-only\); default dev/);

    for (const r of results.slice(0, 3)) {
      assert.match(r.error?.message ?? '', /environment 'prod' runs in read-only mode \(PROD is always read-only\)/, JSON.stringify(r));
    }
    assert.deepEqual(touching(prod.seen), [], 'al PROD non deve arrivare nessuna richiesta per l\'oggetto');

    // dev: nessun rifiuto di ambiente o di sola lettura, la chiamata arriva al BW di DEV
    const devCall = JSON.stringify(results[3]);
    assert.doesNotMatch(devCall, /read-only|not allowed|not configured/);
    assert.ok(touching(dev.seen).length > 0, JSON.stringify(dev.seen));
  } finally {
    dev.server.close();
    prod.server.close();
  }
});

test('stdio: default dev quando environment manca; environment non valido rifiutato', async () => {
  const dev = await fakeBw();
  const prod = await fakeBw();
  try {
    const env = {
      BW_ALLOWED_ENVS: 'dev,prod', BW_SESSION_CLOSE: 'off', BW_DEV_READ_ONLY: '0',
      BW_DEV_URL: dev.url, BW_DEV_USER: 'u', BW_DEV_PASSWORD: 'p',
      BW_PROD_URL: prod.url, BW_PROD_USER: 'u', BW_PROD_PASSWORD: 'p',
    };
    const { results } = await probe(env, [
      { method: 'tools/call', params: { name: 'bw_read', arguments: { type: 'adso', name: 'ZENVTEST' } } },
      { method: 'tools/call', params: { name: 'bw_read', arguments: { type: 'adso', name: 'ZENVTEST', environment: 'staging' } } },
    ]);
    assert.ok(touching(dev.seen).length > 0, 'senza environment la lettura va a dev');
    assert.deepEqual(touching(prod.seen), []);
    assert.match(results[1].error?.message ?? '', /environment "staging" is not valid/);
  } finally {
    dev.server.close();
    prod.server.close();
  }
});

test('stdio, variabili vecchie: PROD in sola lettura, avviso su stderr, dev rifiutato senza ripiego', async () => {
  const prod = await fakeBw();
  try {
    const { init, tools, results, stderr } = await probe(
      { BW_URL: prod.url, BW_USER: 'u', BW_PASSWORD: 'segreto-legacy', BW_READ_ONLY: '0', BW_SESSION_CLOSE: 'off' },
      [
        { method: 'tools/call', params: { name: 'bw_read', arguments: { type: 'adso', name: 'ZENVTEST', environment: 'dev' } } },
        { method: 'tools/call', params: { name: 'bw_delete', arguments: { object_type: 'adso', object_name: 'ZENVTEST' } } },
        { method: 'tools/call', params: { name: 'bw_read', arguments: { type: 'adso', name: 'ZENVTEST' } } },
      ],
    );
    assert.match(stderr, /Old variables BW_URL\/BW_USER\/BW_PASSWORD without BW_DEV_\*\/BW_PROD_\*: they are taken as PROD, read-only/);
    assert.ok(!stderr.includes('segreto-legacy'), 'la password non deve comparire su stderr');
    assert.ok(!JSON.stringify(results).includes('segreto-legacy'), 'ne\' nelle risposte');
    assert.ok(!tools.some((t) => t.name === 'bw_delete'), 'nessun ambiente scrive: niente scritture nell\'elenco');
    assert.match(init.instructions, /READ-ONLY MODE/);
    assert.match(init.instructions, /When environment is omitted the call goes to "prod"/);
    // 10/12 (prova dal vivo, difetti 2 e 4): un solo sistema servito, e il rifiuto di dev dice il motivo vero.
    assert.match(init.instructions, /One BW system served by this server, "prod"/);
    assert.doesNotMatch(init.instructions, /Two BW systems/);
    assert.match(results[0].error?.message ?? '', /environment "dev" is not allowed/);
    assert.doesNotMatch(results[0].error?.message ?? '', /BW_ALLOWED_ENVS=prod/);
    assert.match(results[1].error?.message ?? '', /environment 'prod' runs in read-only mode/);
    // la lettura senza environment va a prod (default), e solo dopo i due rifiuti il PROD vede l'oggetto
    assert.ok(touching(prod.seen).length > 0);
    assert.ok(touching(prod.seen).every((r) => r.method === 'GET' || r.method === 'HEAD'), JSON.stringify(touching(prod.seen)));
  } finally {
    prod.server.close();
  }
});

test('stdio, nessun ambiente: tools/list delle sole letture, chiamate rifiutate prima di BW, bw_describe risponde', async () => {
  const { tools, results } = await probe({}, [
    { method: 'tools/call', params: { name: 'bw_read', arguments: { type: 'adso', name: 'ZENVTEST' } } },
    { method: 'tools/call', params: { name: 'bw_describe', arguments: { environment: 'prod' } } },
  ]);
  assert.ok(tools.every((t) => t.annotations.readOnlyHint === true));
  assert.match(results[0].error?.message ?? '', /No BW environment is configured/);
  assert.match(results[1].result.content[0].text, /bw_read/);
});

test('tools-readonly.txt coincide con la superficie full in sola lettura', async () => {
  const { tools } = await probe({ BW_TOOL_MODE: 'full' });
  const listed = tools.map((t) => t.name).sort();
  const file = fs.readFileSync(path.join(root, 'tools-readonly.txt'), 'utf8').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).sort();
  assert.deepEqual(listed, file);
});

// ── Ambiente dichiarato nella risposta (prova dal vivo 10/12/2026, difetto 1) ──

test('stdio: ogni risposta dice su quale environment e\' andata (_meta e un ultimo blocco di testo), anche col default', async () => {
  const prod = await fakeBw();
  try {
    const { results } = await probe(
      { BW_URL: prod.url, BW_USER: 'u', BW_PASSWORD: 'p', BW_SESSION_CLOSE: 'off' },
      [
        { method: 'tools/call', params: { name: 'bw_read', arguments: { type: 'adso', name: 'ZENVTEST' } } },
        { method: 'tools/call', params: { name: 'bw_read', arguments: { type: 'adso', name: 'ZENVTEST', environment: 'prod' } } },
        { method: 'tools/call', params: { name: 'bw_describe', arguments: {} } },
        { method: 'tools/call', params: { name: 'bw_read', arguments: { type: 'adso', name: 'ZENVTEST', environment: 'dev' } } },
      ],
    );
    // senza environment: default prod, e la risposta lo dice
    const omitted = results[0].result;
    assert.ok(omitted, JSON.stringify(results[0]));
    assert.deepEqual(omitted._meta, { environment: 'prod', environmentDefaulted: true });
    const last = omitted.content.at(-1);
    assert.equal(last.type, 'text');
    assert.equal(last.text, 'environment: prod (default: the call did not pass environment)');
    // il primo blocco resta la risposta del tool: chi lo legge come prima non vede differenze
    assert.ok(omitted.content.length >= 2);
    assert.doesNotMatch(omitted.content[0].text, /^environment: /);
    // con environment esplicito
    assert.deepEqual(results[1].result._meta, { environment: 'prod', environmentDefaulted: false });
    assert.equal(results[1].result.content.at(-1).text, 'environment: prod');
    // bw_describe non contatta nessun sistema: nessun ambiente nella risposta
    assert.equal(results[2].result._meta?.environment, undefined);
    assert.ok(!results[2].result.content.some((c) => /^environment: /.test(c.text)));
    // un rifiuto resta un errore JSON-RPC, che nomina gia' l'ambiente chiesto
    assert.match(results[3].error?.message ?? '', /environment "dev" is not allowed/);
  } finally {
    prod.server.close();
  }
});

// ── BW_REQUIRE_ENVIRONMENT (15/12/2026): environment obbligatorio, anche con un solo ambiente ──

test('BW_REQUIRE_ENVIRONMENT: senza environment rifiuto con l\'elenco, con uno o due ambienti; spento resta il default', () => {
  const one = resolveEnvironments({ ...DEV, BW_REQUIRE_ENVIRONMENT: '1' });
  assert.equal(one.requireEnvironment, true);
  assert.equal(one.defaultEnv, 'dev');
  for (const missing of [undefined, null, '']) {
    const r = selectEnvironment(one, missing);
    assert.equal(r.ok, false);
    assert.equal(r.message, 'Pass environment: one of "dev".');
  }
  assert.equal(selectEnvironment(one, 'dev').ok, true);

  const two = resolveEnvironments({ ...DEV, ...PROD, BW_ALLOWED_ENVS: 'dev,prod', BW_REQUIRE_ENVIRONMENT: 'true' });
  assert.equal(selectEnvironment(two, undefined).message, 'Pass environment: one of "dev", "prod".');
  assert.equal(selectEnvironment(two, 'prod').ok, true);
  // gli alias passano un ambiente fisso: non cambiano
  assert.equal(selectEnvironment(two, 'dev').state.name, 'dev');

  const legacy = resolveEnvironments({ ...LEGACY, BW_REQUIRE_ENVIRONMENT: '1' });
  assert.equal(selectEnvironment(legacy, undefined).message, 'Pass environment: one of "prod".');

  for (const off of [undefined, '0', 'false', 'FALSE']) {
    const cfg = resolveEnvironments({ ...DEV, ...(off === undefined ? {} : { BW_REQUIRE_ENVIRONMENT: off }) });
    assert.equal(cfg.requireEnvironment, false, String(off));
    assert.equal(selectEnvironment(cfg, undefined).state.name, 'dev', String(off));
  }
  assert.match(environmentParameter(one).description, /Required on every call: there is no default/);
  assert.doesNotMatch(environmentParameter(resolveEnvironments(DEV)).description, /Required on every call/);
});

test('stdio, BW_REQUIRE_ENVIRONMENT: environment fra i required (non su bw_describe), chiamata senza rifiutata prima di BW', async () => {
  const dev = await fakeBw();
  try {
    const env = {
      BW_ALLOWED_ENVS: 'dev', BW_SESSION_CLOSE: 'off', BW_DEV_READ_ONLY: '0', BW_REQUIRE_ENVIRONMENT: '1',
      BW_DEV_URL: dev.url, BW_DEV_USER: 'u', BW_DEV_PASSWORD: 'p',
    };
    const { init, tools, results, stderr } = await probe(env, [
      { method: 'tools/call', params: { name: 'bw_read', arguments: { type: 'adso', name: 'ZENVTEST' } } },
      { method: 'tools/call', params: { name: 'bw_describe', arguments: {} } },
    ]);
    for (const t of tools) {
      if (t.name === 'bw_dev_delete_request') { assert.equal(t.inputSchema.properties.environment, undefined); continue; }
      const required = (t.inputSchema.required ?? []).includes('environment');
      assert.equal(required, t.name !== 'bw_describe', t.name);
    }
    assert.match(init.instructions, /There is no default environment: pass it on every call/);
    assert.match(stderr, /Environments: dev \(writable\); environment required on every call/);
    assert.match(results[0].error?.message ?? '', /Pass environment: one of "dev"\./);
    assert.deepEqual(touching(dev.seen), [], 'senza environment a BW non arriva niente per l\'oggetto');
    assert.ok(results[1].result?.content?.[0]?.text, JSON.stringify(results[1]));
  } finally {
    dev.server.close();
  }
});
