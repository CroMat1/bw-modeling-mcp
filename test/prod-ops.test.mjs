// Esecuzioni PROD (src/prod-ops.ts): solo gli alias bw_prod_* e solo con BW_PROD_OPS. Nessun contatto con SAP:
// PROD su 127.0.0.1:9, dove non risponde nessuno. Ogni altra scrittura su PROD resta rifiutata.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import {
  ConfirmTokens, PROD_ALIASES, allRequestsRefusal, isRedRequest, isRollbackStorage, objectAllowed, prodAliasDefinitions,
  prodOpOf, prodOpsFromEnv, singleRequestArgs, withServerErrorHint,
} from '../dist/prod-ops.js';
import { DEV_ALIASES, devAliasDefinitions } from '../dist/dev-ops.js';

const PROD = { BW_PROD_URL: 'http://127.0.0.1:9', BW_PROD_USER: 'u', BW_PROD_PASSWORD: 'p', BW_ALLOWED_ENVS: 'prod' };
const ALL_OPS = { BW_PROD_OPS: 'start_chain,restart_step,run_dtp,delete_request' };
const DEV_RW = { BW_DEV_URL: 'http://127.0.0.1:9', BW_DEV_USER: 'u', BW_DEV_PASSWORD: 'p', BW_DEV_READ_ONLY: '0', BW_ALLOWED_ENVS: 'dev' };
const TSN = '20261214091300000001000';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const entry = path.join(root, 'dist', 'stdio.js');

function cleanEnv(extra) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^BW_/i.test(k) || /^(HTTPS?|NO)_PROXY$/i.test(k)) continue;
    env[k] = v;
  }
  return { ...env, BW_PLATFORM: 'bw4', ...extra };
}

function probe(extraEnv, calls = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entry], { env: cleanEnv(extraEnv), stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '';
    let stderr = '';
    let tools;
    let instructions;
    const results = [];
    const timer = setTimeout(() => { child.kill(); reject(new Error('timeout')); }, 30000);
    const send = (msg) => child.stdin.write(JSON.stringify(msg) + '\n');
    const done = () => { clearTimeout(timer); child.stdin.end(); child.kill(); resolve({ tools, results, instructions, stderr }); };
    const nextCall = () => {
      const i = results.length;
      if (i >= calls.length) return done();
      // una chiamata puo' dipendere dalle risposte di prima (il confirm_token della prova)
      const call = typeof calls[i] === 'function' ? calls[i](results) : calls[i];
      send({ jsonrpc: '2.0', id: 100 + i, method: 'tools/call', params: { name: call.name, arguments: call.arguments ?? {} } });
    };
    child.stderr.on('data', (c) => { stderr += c; });
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id === 1) {
          instructions = msg.result?.instructions;
          send({ jsonrpc: '2.0', method: 'notifications/initialized' });
          send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
        } else if (msg.id === 2) {
          tools = msg.result.tools;
          nextCall();
        } else if (msg.id >= 100) {
          results.push(msg);
          nextCall();
        }
      }
    });
    child.on('error', reject);
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'prod-ops-test', version: '0' } } });
  });
}

function textOf(msg) {
  return msg.error ? msg.error.message : (msg.result?.content ?? []).map((c) => c.text).join('\n');
}
function failed(msg) {
  return Boolean(msg.error) || msg.result?.isError === true;
}

// ── unità ─────────────────────────────────────────────────────────────────────

test('BW_PROD_OPS: vuota = niente, valori noti, sconosciuto = errore', () => {
  assert.equal(prodOpsFromEnv({}).ops.size, 0);
  const cfg = prodOpsFromEnv({ BW_PROD_OPS: ' Restart_Step , run_dtp ' });
  assert.deepEqual([...cfg.ops].sort(), ['restart_step', 'run_dtp']);
  assert.equal(cfg.objects, null);
  const bad = prodOpsFromEnv({ BW_PROD_OPS: 'restart_step,activate' });
  assert.match(bad.error, /activate/);
  assert.equal(bad.ops.size, 0);
  assert.match(prodOpsFromEnv({ BW_PROD_OPS: 'run_dtp', BW_PROD_OPS_OBJECTS: 'A B' }).error, /BW_PROD_OPS_OBJECTS/);
});

test('BW_PROD_OPS_OBJECTS: nomi esatti e prefissi con *', () => {
  const cfg = prodOpsFromEnv({ BW_PROD_OPS: 'start_chain', BW_PROD_OPS_OBJECTS: 'chain_a_*,DTP_X' });
  assert.ok(objectAllowed(cfg, 'CHAIN_A_L0'));
  assert.ok(objectAllowed(cfg, 'dtp_x'));
  assert.ok(!objectAllowed(cfg, 'DTP_XY'));
  assert.ok(!objectAllowed(cfg, 'CHAIN_B'));
  assert.ok(objectAllowed(prodOpsFromEnv({ BW_PROD_OPS: 'start_chain' }), 'ANY'));
});

test('alias: nomi bw_prod_*, schema del base piu\' dry_run e confirm_token, distruttivi', () => {
  assert.deepEqual([...PROD_ALIASES].sort(), ['bw_prod_delete_request', 'bw_prod_restart_process_chain_step', 'bw_prod_run_dtp', 'bw_prod_start_process_chain']);
  assert.equal(prodOpOf('bw_prod_run_dtp'), 'run_dtp');
  assert.equal(prodOpOf('bw_run_dtp'), undefined);
  const base = [{ name: 'bw_run_dtp', description: 'Run.', inputSchema: { type: 'object', properties: { dtp_name: { type: 'string' } }, required: ['dtp_name'] } }];
  const defs = prodAliasDefinitions(base, prodOpsFromEnv({ BW_PROD_OPS: 'run_dtp,start_chain' }));
  assert.equal(defs.length, 1, 'senza il tool base (piattaforma) l\'alias non c\'e\'');
  assert.equal(defs[0].name, 'bw_prod_run_dtp');
  assert.deepEqual(Object.keys(defs[0].inputSchema.properties).sort(), ['confirm_token', 'dry_run', 'dtp_name']);
  assert.deepEqual(defs[0].inputSchema.required, ['dtp_name']);
  assert.equal(defs[0].annotations.destructiveHint, true);
  assert.equal(defs[0].annotations.readOnlyHint, false);
});

test('confirm_token: una volta sola, stessi argomenti, stesso stato, 10 minuti', () => {
  let now = 1_000_000;
  const tokens = new ConfirmTokens(() => now);
  const args = { chain_id: 'chain_a', log_id: 'L1' };
  assert.match(tokens.consume('restart_step', args, 's1', undefined), /missing/);
  const t1 = tokens.issue('restart_step', args, 's1');
  assert.equal(tokens.consume('restart_step', { chain_id: 'CHAIN_A ', log_id: 'l1', dry_run: true }, 's1', t1), undefined, 'maiuscole e spazi non contano');
  assert.match(tokens.consume('restart_step', args, 's1', t1), /already used/);
  const t2 = tokens.issue('restart_step', args, 's1');
  assert.match(tokens.consume('restart_step', args, 's2', t2), /changed/, 'stato cambiato');
  const t3 = tokens.issue('restart_step', args, 's1');
  assert.match(tokens.consume('restart_step', { ...args, process_id: '8-1' }, 's1', t3), /changed/, 'argomenti cambiati');
  const t4 = tokens.issue('restart_step', args, 's1');
  assert.match(tokens.consume('run_dtp', args, 's1', t4), /changed/, 'altra operazione');
  const t5 = tokens.issue('restart_step', args, 's1');
  now += 10 * 60 * 1000 + 1;
  assert.match(tokens.consume('restart_step', args, 's1', t5), /expired/);
});

// ── server ────────────────────────────────────────────────────────────────────

for (const mode of ['focused', 'full']) {
  test(`${mode}: con BW_PROD_OPS gli alias compaiono senza environment, nessun'altra scrittura`, async () => {
    const env = { ...PROD, ...ALL_OPS, ...(mode === 'full' ? { BW_TOOL_MODE: 'full' } : {}) };
    const { tools, instructions, stderr } = await probe(env);
    const names = tools.map((t) => t.name);
    for (const a of PROD_ALIASES) assert.ok(names.includes(a), `${a} elencato`);
    for (const t of tools) {
      if (PROD_ALIASES.includes(t.name)) {
        assert.equal(t.inputSchema.properties.environment, undefined, `${t.name} senza environment`);
        assert.ok(t.inputSchema.properties.dry_run && t.inputSchema.properties.confirm_token);
      } else {
        assert.equal(t.annotations?.readOnlyHint, true, `${t.name} e' una lettura`);
      }
    }
    assert.match(instructions, /Exception on PROD, runs only/);
    assert.match(stderr, /PROD runs enabled/);
  });
}

test('senza BW_PROD_OPS: nessun alias, e chiamarlo e\' un rifiuto', async () => {
  const { tools, results } = await probe(PROD, [{ name: 'bw_prod_restart_process_chain_step', arguments: { chain_id: 'C', log_id: 'L', dry_run: true } }]);
  assert.ok(!tools.some((t) => PROD_ALIASES.includes(t.name)));
  assert.ok(failed(results[0]));
  assert.match(textOf(results[0]), /not enabled/);
});

test('con BW_PROD_OPS i tool base restano rifiutati su PROD, anche quelli accesi', async () => {
  const calls = [
    { name: 'bw_restart_process_chain_step', arguments: { environment: 'prod', chain_id: 'C', log_id: 'L' } },
    { name: 'bw_start_process_chain', arguments: { environment: 'prod', name: 'C' } },
    { name: 'bw_run_dtp', arguments: { environment: 'prod', dtp_name: 'D' } },
    { name: 'bw_delete_request', arguments: { environment: 'prod', request_tsn: TSN, storage: 'AQ', target: 'T' } },
    { name: 'bw_activate', arguments: { environment: 'prod', object_type: 'ADSO', object_name: 'X' } },
  ];
  for (const env of [{ ...PROD, ...ALL_OPS }, { ...PROD, ...ALL_OPS, BW_TOOL_MODE: 'full' }]) {
    const { results } = await probe(env, calls);
    results.forEach((r, i) => {
      assert.ok(failed(r), `${calls[i].name} rifiutato`);
      assert.match(textOf(r), /read-only/, `${calls[i].name}: rifiuto di sola lettura, non un errore di rete`);
    });
  }
});

test('alias: environment diverso da prod, oggetto non ammesso, gate prima di contattare SAP', async () => {
  const env = { ...PROD, ...ALL_OPS, BW_PROD_OPS_OBJECTS: 'CHAIN_OK*' };
  const { results } = await probe(env, [
    { name: 'bw_prod_start_process_chain', arguments: { name: 'CHAIN_OK_1', environment: 'dev', dry_run: true } },
    { name: 'bw_prod_start_process_chain', arguments: { name: 'CHAIN_ALTRA', dry_run: true } },
    { name: 'bw_prod_run_dtp', arguments: { dtp_name: 'DTP_X', dry_run: true } },
    // ammesso: arriva alla lettura dello stato, che fallisce sulla rete (nessun SAP): mai un'esecuzione
    { name: 'bw_prod_start_process_chain', arguments: { name: 'CHAIN_OK_1', dry_run: true } },
  ]);
  assert.match(textOf(results[0]), /PROD only/);
  assert.match(textOf(results[1]), /not among the objects admitted/);
  assert.match(textOf(results[2]), /not among the objects admitted/);
  assert.ok(failed(results[3]));
  assert.doesNotMatch(textOf(results[3]), /confirm_token:/);
  assert.match(textOf(results[3]), /environment: prod/);
});

test('BW_PROD_OPS con un valore sconosciuto: il server non parte', async () => {
  const code = await new Promise((resolve) => {
    const child = spawn(process.execPath, [entry], { env: cleanEnv({ ...PROD, BW_PROD_OPS: 'restart_step,delete' }), stdio: ['pipe', 'pipe', 'pipe'] });
    const timer = setTimeout(() => { child.kill(); resolve('timeout'); }, 15000);
    child.on('exit', (c) => { clearTimeout(timer); resolve(c); });
  });
  assert.notEqual(code, 0);
  assert.notEqual(code, 'timeout');
});

test('un errore 5xx dopo la chiamata vera dice di rileggere lo stato prima di riprovare', () => {
  const e500 = { content: [{ type: 'text', text: 'Error: Repeat step 6-1 of CHAIN_A/LOG1: POST /x -> HTTP 500\n<error>MESSAGE_TYPE_UNKNOWN</error>' }], isError: true };
  const out = withServerErrorHint('restart_step', e500);
  assert.equal(out.content.length, 2);
  assert.match(out.content[1].text, /Do NOT retry/);
  assert.match(out.content[1].text, /process chain log/);
  assert.match(withServerErrorHint('run_dtp', e500).content[1].text, /DTP requests/);
  const e403 = { content: [{ type: 'text', text: 'Error: HTTP 403 forbidden' }], isError: true };
  assert.equal(withServerErrorHint('start_chain', e403), e403);
  const ok = { content: [{ type: 'text', text: 'Repair triggered [success] HTTP 500 nel testo ma non errore' }] };
  assert.equal(withServerErrorHint('restart_step', ok), ok);
});

// ── una request sola: bw_prod_delete_request e bw_dev_delete_request ──────────

const DELETE_BASE = [{
  name: 'bw_delete_request', description: 'Delete load requests.',
  inputSchema: { type: 'object', properties: { request_tsn: {}, storage: {}, target: {}, target_type: {}, all_requests: {} }, required: [] },
}];

test('delete_request: alias PROD e DEV senza all_requests, request, storage e target obbligatori', () => {
  const [prod] = prodAliasDefinitions(DELETE_BASE, prodOpsFromEnv({ BW_PROD_OPS: 'delete_request' }));
  assert.equal(prod.name, 'bw_prod_delete_request');
  assert.equal(prodOpOf('bw_prod_delete_request'), 'delete_request');
  assert.deepEqual(Object.keys(prod.inputSchema.properties).sort(), ['confirm_token', 'dry_run', 'request_tsn', 'storage', 'target', 'target_type']);
  assert.deepEqual(prod.inputSchema.required, ['request_tsn', 'storage', 'target']);
  assert.match(prod.description, /only a red/);
  assert.equal(prod.annotations.destructiveHint, true);
  const [dev] = devAliasDefinitions(DELETE_BASE);
  assert.deepEqual(DEV_ALIASES, ['bw_dev_delete_request']);
  assert.equal(dev.name, 'bw_dev_delete_request');
  assert.deepEqual(Object.keys(dev.inputSchema.properties).sort(), ['request_tsn', 'storage', 'target', 'target_type']);
  assert.deepEqual(dev.inputSchema.required, ['request_tsn', 'storage', 'target']);
  assert.deepEqual(devAliasDefinitions([]), [], 'senza il tool base (piattaforma) niente alias DEV');
});

test('delete_request: all_requests rifiutato, argomenti controllati, rossa, rollback', () => {
  assert.match(allRequestsRefusal('bw_dev_delete_request', { all_requests: false }), /one request only/);
  assert.equal(allRequestsRefusal('bw_dev_delete_request', { request_tsn: TSN }), undefined);
  assert.deepEqual(singleRequestArgs({ request_tsn: ` ${TSN} `, storage: 'atat', target: 'iobj_x', target_type: 'iobj' }),
    { requestTsn: TSN, storage: 'ATAT', target: 'IOBJ_X', targetType: 'IOBJ' });
  assert.equal(singleRequestArgs({ request_tsn: TSN, storage: 'AQ', target: 'A' }).targetType, 'ADSO');
  assert.throws(() => singleRequestArgs({ request_tsn: '123', storage: 'AQ', target: 'A' }), /23-digit/);
  assert.throws(() => singleRequestArgs({ request_tsn: TSN, target: 'A' }), /storage is required/);
  assert.throws(() => singleRequestArgs({ request_tsn: TSN, storage: 'AQ' }), /target is required/);
  assert.ok(isRedRequest('RR', 'G'));
  assert.ok(isRedRequest('Y', 'R'));
  assert.ok(!isRedRequest('GG', 'G'));
  assert.ok(!isRedRequest(undefined, undefined));
  assert.ok(isRollbackStorage('ATAT') && isRollbackStorage('AX') && isRollbackStorage('AT'));
  assert.ok(!isRollbackStorage('AQ'));
  const e500 = { content: [{ type: 'text', text: 'Error: HTTP 500' }], isError: true };
  assert.match(withServerErrorHint('delete_request', e500).content[1].text, /requests of the target.*no longer red/s);
});

test('bw_prod_delete_request: all_requests e argomenti sbagliati rifiutati prima di BW, la prova legge lo stato', async () => {
  const { tools, results } = await probe({ ...PROD, ...ALL_OPS, BW_PROD_OPS_OBJECTS: 'ADSO_OK*' }, [
    { name: 'bw_prod_delete_request', arguments: { request_tsn: TSN, storage: 'AQ', target: 'ADSO_OK1', all_requests: true, dry_run: true } },
    { name: 'bw_prod_delete_request', arguments: { request_tsn: TSN, storage: 'AQ', target: 'ALTRO', dry_run: true } },
    { name: 'bw_prod_delete_request', arguments: { request_tsn: 'x', storage: 'AQ', target: 'ADSO_OK1', dry_run: true } },
    // ammessa: arriva alla lettura della request, che fallisce sulla rete (nessun SAP): mai un token, mai una cancellazione
    { name: 'bw_prod_delete_request', arguments: { request_tsn: TSN, storage: 'AQ', target: 'ADSO_OK1', dry_run: true } },
    { name: 'bw_prod_delete_request', arguments: { request_tsn: TSN, storage: 'AQ', target: 'ADSO_OK1', confirm_token: 'abc' } },
  ]);
  const alias = tools.find((t) => t.name === 'bw_prod_delete_request');
  assert.ok(alias && !alias.inputSchema.properties.all_requests && !alias.inputSchema.properties.environment);
  assert.match(textOf(results[0]), /one request only/);
  assert.match(textOf(results[1]), /not among the objects admitted/);
  assert.ok(failed(results[2]));
  assert.match(textOf(results[2]), /23-digit/);
  for (const r of results.slice(3)) {
    assert.ok(failed(r));
    assert.doesNotMatch(textOf(r), /confirm_token:/);
    assert.match(textOf(r), /environment: prod/);
  }
});

test('DEV scrivibile: bw_dev_delete_request elencato senza environment, mai all_requests, mai PROD', async () => {
  const { tools, instructions, results } = await probe(DEV_RW, [
    { name: 'bw_dev_delete_request', arguments: { request_tsn: TSN, storage: 'AQ', target: 'A', all_requests: true } },
    { name: 'bw_dev_delete_request', arguments: { request_tsn: TSN, storage: 'AQ', target: 'A', environment: 'prod' } },
    { name: 'bw_dev_delete_request', arguments: { request_tsn: TSN, target: 'A' } },
    // completa: arriva al tool base, che fallisce sulla rete (nessun SAP)
    { name: 'bw_dev_delete_request', arguments: { request_tsn: TSN, storage: 'AQ', target: 'A' } },
  ]);
  const alias = tools.find((t) => t.name === 'bw_dev_delete_request');
  assert.ok(alias, 'alias DEV elencato');
  assert.equal(alias.inputSchema.properties.environment, undefined);
  assert.equal(alias.inputSchema.properties.all_requests, undefined);
  assert.match(instructions, /bw_dev_delete_request/);
  assert.match(textOf(results[0]), /one request only/);
  assert.match(textOf(results[1]), /DEV only/);
  assert.match(textOf(results[2]), /storage is required/);
  assert.ok(failed(results[3]));
  assert.doesNotMatch(textOf(results[3]), /read-only|one request only|required/);
  assert.match(textOf(results[3]), /environment: dev/);
});

test('DEV in sola lettura: nessun alias DEV, e chiamarlo e\' un rifiuto', async () => {
  for (const env of [{ ...DEV_RW, BW_DEV_READ_ONLY: '' }, { ...DEV_RW, BW_READ_ONLY: '1' }]) {
    const { tools, results } = await probe(env, [
      { name: 'bw_dev_delete_request', arguments: { request_tsn: TSN, storage: 'AQ', target: 'A' } },
    ]);
    assert.ok(!tools.some((t) => t.name === 'bw_dev_delete_request'));
    assert.ok(failed(results[0]));
    assert.match(textOf(results[0]), /read-only/);
  }
});

test('alias DEV senza DEV configurato: rifiuto, nessun ripiego su PROD', async () => {
  const { tools, results } = await probe({ ...PROD, ...ALL_OPS }, [
    { name: 'bw_dev_delete_request', arguments: { request_tsn: TSN, storage: 'AQ', target: 'A' } },
  ]);
  assert.ok(!tools.some((t) => t.name === 'bw_dev_delete_request'));
  assert.ok(failed(results[0]));
  assert.doesNotMatch(textOf(results[0]), /environment: prod/);
});

// ── contro un BW finto in locale: prova, token, cancellazione ────────────────

/** Un BW finto: token CSRF, elenco delle request del provider, cancellazione. Registra ogni POST. */
function fakeBw(rows) {
  const posts = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (String(req.headers['x-csrf-token'] ?? '').toLowerCase() === 'fetch') {
        res.writeHead(200, { 'x-csrf-token': 'TOKEN1', 'content-type': 'application/json' });
        return res.end('{}');
      }
      if (req.method === 'GET' && req.url.startsWith('/sap/bc/http/sap/bw4/v1/manage/requests?')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify(rows));
      }
      if (req.method === 'POST') {
        posts.push({ url: req.url, body });
        if (req.url === '/sap/bc/http/sap/bw4/v1/manage/requests/delete') {
          const asked = JSON.parse(body).requests;
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ status: 'OK', successfulRequests: asked, failedRequests: [] }));
        }
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{}');
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, posts, url: `http://127.0.0.1:${server.address().port}` })));
}

const tokenOf = (msg) => (textOf(msg).match(/confirm_token: ([0-9a-f]+)/) ?? [])[1];

test('bw_prod_delete_request su un BW finto: rossa = prova, token, una sola cancellazione; verde = rifiuto', async () => {
  const red = { requestTsn: TSN, requestTsnExternal: 'DTPR_X', storage: 'AQ', requestStatus: 'RR', lastProcessStatus: 'R', records: 0 };
  const green = { requestTsn: '20261214091300000002000', storage: 'AQ', requestStatus: 'GG', lastProcessStatus: 'G', records: 10 };
  const fake = await fakeBw([red, green]);
  try {
    const args = { request_tsn: TSN, storage: 'AQ', target: 'ADSO_A' };
    const { results } = await probe({ ...PROD, BW_PROD_URL: fake.url, BW_PROD_OPS: 'delete_request' }, [
      { name: 'bw_prod_delete_request', arguments: { ...args, request_tsn: green.requestTsn, dry_run: true } },
      { name: 'bw_prod_delete_request', arguments: { ...args, dry_run: true } },
      { name: 'bw_prod_delete_request', arguments: args },
      (r) => ({ name: 'bw_prod_delete_request', arguments: { ...args, confirm_token: tokenOf(r[1]) } }),
      (r) => ({ name: 'bw_prod_delete_request', arguments: { ...args, confirm_token: tokenOf(r[1]) } }),
    ]);
    assert.ok(failed(results[0]));
    assert.match(textOf(results[0]), /is not red/);
    assert.ok(!failed(results[1]), textOf(results[1]));
    assert.match(textOf(results[1]), /DRY RUN: nothing was run/);
    assert.match(textOf(results[1]), /Would DELETE load request/);
    assert.ok(tokenOf(results[1]));
    assert.match(textOf(results[2]), /confirm_token is missing/);
    assert.ok(!failed(results[3]), textOf(results[3]));
    assert.match(textOf(results[3]), /Deletion started/);
    assert.match(textOf(results[4]), /already used/, 'il token vale una volta sola');
    assert.equal(fake.posts.length, 1, 'una sola POST: la cancellazione confermata');
    assert.deepEqual(JSON.parse(fake.posts[0].body).requests, [{ request: TSN, storage: 'AQ' }]);
  } finally {
    fake.server.close();
  }
});

test('bw_prod_delete_request su storage di InfoObject: la prova dice rollback', async () => {
  const red = { requestTsn: TSN, storage: 'ATAT', requestStatus: 'RR', lastProcessStatus: 'R' };
  const fake = await fakeBw([red]);
  try {
    const { results } = await probe({ ...PROD, BW_PROD_URL: fake.url, BW_PROD_OPS: 'delete_request' }, [
      { name: 'bw_prod_delete_request', arguments: { request_tsn: TSN, storage: 'ATAT', target: 'IOBJ_A', target_type: 'IOBJ', dry_run: true } },
      { name: 'bw_prod_delete_request', arguments: { request_tsn: TSN, storage: 'ATTE', target: 'IOBJ_A', target_type: 'IOBJ', dry_run: true } },
    ]);
    assert.match(textOf(results[0]), /ROLL BACK/);
    assert.match(textOf(results[1]), /not found among the latest/, 'storage diverso: non e\' la stessa request');
    assert.equal(fake.posts.length, 0);
  } finally {
    fake.server.close();
  }
});

test('bw_dev_delete_request su un BW finto: una cancellazione, senza prova', async () => {
  const fake = await fakeBw([]);
  try {
    const { results } = await probe({ ...DEV_RW, BW_DEV_URL: fake.url }, [
      { name: 'bw_dev_delete_request', arguments: { request_tsn: TSN, storage: 'aq', target: 'adso_a' } },
    ]);
    assert.ok(!failed(results[0]), textOf(results[0]));
    assert.match(textOf(results[0]), /environment: dev/);
    assert.equal(fake.posts.length, 1);
    assert.deepEqual(JSON.parse(fake.posts[0].body).requests, [{ request: TSN, storage: 'AQ' }]);
  } finally {
    fake.server.close();
  }
});

test('bw_prod_delete_request, rollback: una successiva non rossa = rifiuto; successive rosse = elencate', async () => {
  const later = (n, st, ps) => ({ requestTsn: `2026121409130000000${n}000`, storage: 'ATAT', requestStatus: st, lastProcessStatus: ps });
  const target = { requestTsn: TSN, storage: 'ATAT', requestStatus: 'RR', lastProcessStatus: 'R' };
  const args = { request_tsn: TSN, storage: 'ATAT', target: 'IOBJ_A', target_type: 'IOBJ', dry_run: true };
  const verde = await fakeBw([target, later(2, 'GG', 'G'), { ...later(3, 'GG', 'G'), storage: 'ATTE' }]);
  try {
    const { results } = await probe({ ...PROD, BW_PROD_URL: verde.url, BW_PROD_OPS: 'delete_request' }, [
      { name: 'bw_prod_delete_request', arguments: args },
    ]);
    assert.ok(failed(results[0]));
    assert.match(textOf(results[0]), /these are not red: 20261214091300000002000/);
    assert.doesNotMatch(textOf(results[0]), /0003000/, 'un altro storage non conta');
    assert.equal(verde.posts.length, 0);
  } finally {
    verde.server.close();
  }
  const rosse = await fakeBw([later(4, 'RR', 'R'), target, { ...later(9, 'GG', 'G'), requestTsn: '20261214080000000001000' }]);
  try {
    const { results } = await probe({ ...PROD, BW_PROD_URL: rosse.url, BW_PROD_OPS: 'delete_request' }, [
      { name: 'bw_prod_delete_request', arguments: args },
    ]);
    assert.ok(!failed(results[0]), textOf(results[0]));
    assert.match(textOf(results[0]), /that go with it \(all red\): 20261214091300000004000/);
    assert.doesNotMatch(textOf(results[0]), /20261214080000000001000/, 'una request precedente non va con il rollback');
    assert.equal(rosse.posts.length, 0);
  } finally {
    rosse.server.close();
  }
});

test('bw_prod_delete_request: al tool base arrivano gli argomenti normalizzati', async () => {
  const red = { requestTsn: TSN, storage: 'AQ', requestStatus: 'RR', lastProcessStatus: 'R' };
  const fake = await fakeBw([red]);
  try {
    const args = { request_tsn: ` ${TSN} `, storage: 'aq', target: 'adso_a' };
    const { results } = await probe({ ...PROD, BW_PROD_URL: fake.url, BW_PROD_OPS: 'delete_request' }, [
      { name: 'bw_prod_delete_request', arguments: { ...args, dry_run: true } },
      (r) => ({ name: 'bw_prod_delete_request', arguments: { ...args, confirm_token: tokenOf(r[0]) } }),
    ]);
    assert.ok(!failed(results[1]), textOf(results[1]));
    assert.deepEqual(JSON.parse(fake.posts[0].body).requests, [{ request: TSN, storage: 'AQ' }]);
  } finally {
    fake.server.close();
  }
});
