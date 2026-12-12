// Esecuzioni PROD (src/prod-ops.ts): solo gli alias bw_prod_* e solo con BW_PROD_OPS. Nessun contatto con SAP:
// PROD su 127.0.0.1:9, dove non risponde nessuno. Ogni altra scrittura su PROD resta rifiutata.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import {
  ConfirmTokens, PROD_ALIASES, objectAllowed, prodAliasDefinitions, prodOpOf, prodOpsFromEnv, withServerErrorHint,
} from '../dist/prod-ops.js';

const PROD = { BW_PROD_URL: 'http://127.0.0.1:9', BW_PROD_USER: 'u', BW_PROD_PASSWORD: 'p', BW_ALLOWED_ENVS: 'prod' };
const ALL_OPS = { BW_PROD_OPS: 'start_chain,restart_step,run_dtp' };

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
      send({ jsonrpc: '2.0', id: 100 + i, method: 'tools/call', params: { name: calls[i].name, arguments: calls[i].arguments ?? {} } });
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
  assert.deepEqual([...PROD_ALIASES].sort(), ['bw_prod_restart_process_chain_step', 'bw_prod_run_dtp', 'bw_prod_start_process_chain']);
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
