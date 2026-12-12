// Sola lettura. Nessun contatto con SAP: il server parte senza credenziali, oppure con un URL
// su 127.0.0.1:9 dove non risponde nessuno, e con BW_PLATFORM=bw4.
//
// Dal ramo feat/rifondazione-due-ambienti la sola lettura e' per ambiente (src/environments.ts):
// PROD sempre, DEV salvo BW_DEV_READ_ONLY=0. BW_READ_ONLY=0 non apre piu' niente. I test che
// prima spegnevano la sola lettura con BW_READ_ONLY=0 ora configurano un DEV scrivibile (DEV_WRITABLE),
// e quelli che chiamano scritture configurano un PROD con le variabili vecchie (LEGACY_PROD).
// Nota: la cartella `tests/` e' nel .gitignore del progetto upstream, per questo si usa `test/`.
//
// Dalla v2.0.0 la superficie di default e' "focused" (BW_TOOL_MODE non impostata): una ventina
// di tool che smistano su quelli "full" con un discriminatore. La sola lettura deve reggere su
// tutte e due le superfici, e anche sulla chiamata per nome di un tool full omonimo.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import {
  applyFocusedServerMode,
  applyServerMode,
  focusedToolAnnotations,
  isReadOnlyTool,
  readOnlyRefusal,
  toolAnnotations,
} from '../dist/scopes.js';
import { FOCUSED_TOOLS } from '../dist/surface/focused.js';
import { environmentReadOnly } from '../dist/environments.js';

/** Un DEV scrivibile su un indirizzo dove non risponde nessuno: i tool di scrittura tornano nell'elenco. */
const DEV_WRITABLE = { BW_DEV_URL: 'http://127.0.0.1:9', BW_DEV_USER: 'u', BW_DEV_PASSWORD: 'p', BW_DEV_READ_ONLY: '0' };
/** Le variabili vecchie: valgono come PROD, in sola lettura. */
const LEGACY_PROD = { BW_URL: 'http://127.0.0.1:9', BW_USER: 'u', BW_PASSWORD: 'p' };

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const entry = path.join(root, 'dist', 'stdio.js');

/** Ambiente pulito: nessuna variabile BW_* / proxy ereditata dalla shell. */
function cleanEnv(extra) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^BW_/i.test(k) || /^(HTTPS?|NO)_PROXY$/i.test(k)) continue;
    env[k] = v;
  }
  return { ...env, BW_PLATFORM: 'bw4', ...extra };
}

/**
 * initialize + tools/list via stdio, poi le chiamate in `calls` (tools/call) una alla volta.
 * Restituisce { init, tools, results } con la risposta JSON-RPC intera di ogni chiamata.
 */
function probe(extraEnv, calls = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entry], { env: cleanEnv(extraEnv), stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '';
    let init;
    let tools;
    const results = [];
    const timer = setTimeout(() => { child.kill(); reject(new Error('timeout')); }, 20000);
    const send = (msg) => child.stdin.write(JSON.stringify(msg) + '\n');
    const done = () => {
      clearTimeout(timer);
      child.stdin.end();
      child.kill();
      resolve({ init, tools, results });
    };
    const nextCall = () => {
      const i = results.length;
      if (i >= calls.length) return done();
      send({ jsonrpc: '2.0', id: 100 + i, method: 'tools/call', params: { name: calls[i].name, arguments: calls[i].arguments ?? {} } });
    };
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id === 1) {
          init = msg.result;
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
    send({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'read-only-test', version: '0' } },
    });
  });
}

/** Tool nuovi della v2.0.0 che scrivono o eseguono (bw_check incluso: nel dubbio, scrittura). */
const NEW_WRITES = ['bw_check', 'bw_create_open_hub', 'bw_update_open_hub', 'bw_restart_process_chain_step'];

/** Tool focused che possono comparire in sola lettura: hanno almeno un membro di lettura. */
const FOCUSED_READ_NAMES = new Set(['bw_read', 'bw_find', 'bw_monitor', 'bw_query_data', 'bw_data', 'bw_manage', 'bw_simulate_dtp', 'bw_describe']);

const WRITE_PATTERN = /^bw_(create|update|delete|activate|run|start|push|set|change|move|unlock|save|remove|add|append|swap|restart|check|generate|validate|copy|edit|new|approve|reject|reopen|suspend|resume|reset|finalize|archive|complete)_|^bw_(delete|activate|unlock|check|run)$|^bw_write_/;

// Letture col nome di una scrittura, verificate nel sorgente (merge upstream v2.3 del 12/12/2026): GET su
// /sap/bw/modeling/comp/checkrepair, solo il controllo, nessuna riparazione.
const READS_WITH_WRITE_NAME = new Set(['bw_check_query_component']);

// Letture nuove di upstream v2.2-v2.3 (scopes.ts) e scritture nuove che la sola lettura deve tenere fuori.
const UPSTREAM_23_READS = ['bw_check_query_component', 'bw_get_key_figure_folders', 'bw_get_bpf_instance', 'bw_get_bpf_monitor',
  'bw_get_bpf_report_variables', 'bw_get_bpf_template', 'bw_list_bpf_instances', 'bw_list_bpf_reopen_activities',
  'bw_list_bpf_template_versions', 'bw_list_bpf_templates', 'bw_list_bpf_todo', 'bw_list_bpf_web_applications'];
const UPSTREAM_23_WRITES = ['bw_validate_bpf_template', 'bw_start_bpf_instance', 'bw_delete_bpf_instance', 'bw_generate_query',
  'bw_update_query_conditions', 'bw_update_key_figure_folders', 'bw_copy_query_component', 'bw_update_transformation_settings',
  'bw_add_process_chain_decision', 'bw_complete_bpf_activity'];

// ── Unita' ────────────────────────────────────────────────────────────────────

test('sola lettura per ambiente: DEV attiva per default e spenta solo da BW_DEV_READ_ONLY 0/false; PROD sempre', () => {
  assert.equal(environmentReadOnly('dev', {}), true);
  assert.equal(environmentReadOnly('dev', { BW_DEV_READ_ONLY: '' }), true);
  assert.equal(environmentReadOnly('dev', { BW_DEV_READ_ONLY: '1' }), true);
  assert.equal(environmentReadOnly('dev', { BW_DEV_READ_ONLY: 'no' }), true);
  assert.equal(environmentReadOnly('dev', { BW_DEV_READ_ONLY: '0' }), false);
  assert.equal(environmentReadOnly('dev', { BW_DEV_READ_ONLY: 'false' }), false);
  assert.equal(environmentReadOnly('dev', { BW_DEV_READ_ONLY: ' FALSE ' }), false);
  // BW_READ_ONLY: un valore vero chiude anche DEV; 0 non apre niente
  assert.equal(environmentReadOnly('dev', { BW_DEV_READ_ONLY: '0', BW_READ_ONLY: '1' }), true);
  assert.equal(environmentReadOnly('dev', { BW_READ_ONLY: '0' }), true);
  // PROD: nessuna variabile la apre
  for (const env of [{}, { BW_READ_ONLY: '0' }, { BW_PROD_READ_ONLY: '0' }, { BW_DEV_READ_ONLY: '0' }, { BW_READ_ONLY: 'false', BW_PROD_READ_ONLY: 'false' }]) {
    assert.equal(environmentReadOnly('prod', env), true, JSON.stringify(env));
  }
});

test('un tool sconosciuto e\' una scrittura', () => {
  assert.equal(isReadOnlyTool('bw_nuovo_tool_mai_visto'), false);
  assert.deepEqual(applyServerMode([{ name: 'bw_nuovo_tool_mai_visto' }], true), []);
});

test('tool nuovi della v2.0.0: tutti scritture in sola lettura', () => {
  for (const t of NEW_WRITES) {
    assert.equal(isReadOnlyTool(t), false, t);
    assert.equal(toolAnnotations(t).readOnlyHint, false, t);
    assert.deepEqual(applyServerMode([{ name: t }], true), [], t);
  }
  assert.equal(toolAnnotations('bw_restart_process_chain_step').destructiveHint, true);
});

test('annotazioni: letture readOnly, cancellazioni destructive', () => {
  assert.deepEqual(toolAnnotations('bw_get_adso'), { readOnlyHint: true, destructiveHint: false, openWorldHint: true });
  assert.equal(toolAnnotations('bw_delete').destructiveHint, true);
  assert.equal(toolAnnotations('bw_run_dtp').destructiveHint, true);
  assert.equal(toolAnnotations('bw_create_adso').readOnlyHint, false);
  assert.equal(toolAnnotations('bw_create_adso').destructiveHint, false);
});

test('focused: i tool di sole scritture spariscono, quelli misti restano con le sole letture', () => {
  const reads = FOCUSED_TOOLS.flatMap((t) => t.members).filter((m) => isReadOnlyTool(m.tool)).map((m) => ({ name: m.tool }));
  const offered = new Set(reads.map((t) => t.name));
  const visible = applyFocusedServerMode([...FOCUSED_TOOLS.map((t) => ({ name: t.name })), { name: 'bw_describe' }], reads, true)
    .map((t) => t.name);
  for (const spec of FOCUSED_TOOLS) {
    assert.equal(visible.includes(spec.name), spec.members.some((m) => isReadOnlyTool(m.tool)), spec.name);
  }
  assert.ok(visible.includes('bw_describe'));
  assert.equal(visible.includes('bw_activate'), false, 'bw_activate (operazione check compresa) non deve esserci');
  assert.equal(visible.includes('bw_write_open_hub'), false);
  assert.equal(focusedToolAnnotations('bw_describe', offered).readOnlyHint, true);
  // Con tutte le operazioni offerte un tool misto non e' di sola lettura.
  const all = new Set(FOCUSED_TOOLS.flatMap((t) => t.members.map((m) => m.tool)));
  assert.equal(focusedToolAnnotations('bw_data', all).readOnlyHint, false);
  assert.equal(focusedToolAnnotations('bw_data', all).destructiveHint, true);
  assert.equal(focusedToolAnnotations('bw_data', offered).readOnlyHint, true);
  // Difesa: un tool focused non di sola lettura non passa in read-only nemmeno se lo si costruisce.
  assert.deepEqual(applyFocusedServerMode([{ name: 'bw_activate' }], [...all].map((name) => ({ name })), true), []);
});

test('readOnlyRefusal: chiamate per nome, focused e full', () => {
  const ro = (name, args, mode) => readOnlyRefusal(name, args, mode, true);
  // focused: letture ammesse
  assert.equal(ro('bw_read', { type: 'adso', name: 'X' }, 'focused'), undefined);
  assert.equal(ro('bw_find', { operation: 'metadata_tables' }, 'focused'), undefined);
  assert.equal(ro('bw_data', { operation: 'filter_values' }, 'focused'), undefined);
  assert.equal(ro('bw_manage', { operation: 'changeable_transports' }, 'focused'), undefined);
  assert.equal(ro('bw_query_data', {}, 'focused'), undefined);
  assert.equal(ro('bw_describe', {}, 'focused'), undefined);
  assert.equal(ro('bw_get_adso', { adso_name: 'X' }, 'focused'), undefined);
  // discriminatore sconosciuto su un tool con letture: passa, la risoluzione dira' i valori ammessi
  assert.equal(ro('bw_read', { type: 'nope' }, 'focused'), undefined);
  // focused: scritture rifiutate, anche dentro i tool misti
  for (const [name, args] of [
    ['bw_activate', { operation: 'check' }],
    ['bw_activate', { operation: 'activate' }],
    ['bw_data', { operation: 'push' }],
    ['bw_data', { operation: 'delete_selective' }],
    ['bw_manage', { operation: 'create_transport_task' }],
    ['bw_write_open_hub', { operation: 'create' }],
    ['bw_run', { operation: 'restart_chain_step' }],
    ['bw_write_adso', { operation: 'nope' }],
  ]) {
    assert.match(ro(name, args, 'focused') ?? '', /read-only mode/, `${name} ${JSON.stringify(args)}`);
  }
  // focused: tool full omonimo chiamato senza discriminatore (70bb86a)
  assert.match(ro('bw_activate', { object_type: 'adso', object_name: 'X', lock_handle: '' }, 'focused'), /'bw_activate'/);
  assert.match(ro('bw_delete', { object_type: 'adso', object_name: 'X' }, 'focused'), /'bw_delete'/);
  // focused: un tool full di scrittura chiamato per nome
  for (const t of [...NEW_WRITES, 'bw_delete', 'bw_run_dtp', 'bw_create_adso']) {
    assert.match(ro(t, {}, 'focused') ?? '', /read-only mode/, t);
  }
  // full
  for (const t of [...NEW_WRITES, 'bw_delete', 'bw_activate', 'bw_read', 'bw_tool_mai_visto']) {
    assert.match(ro(t, {}, 'full') ?? '', /read-only mode/, t);
  }
  assert.equal(ro('bw_get_transformation', {}, 'full'), undefined);
  // sola lettura spenta
  assert.equal(readOnlyRefusal('bw_delete', {}, 'full', false), undefined);
  assert.equal(readOnlyRefusal('bw_activate', { operation: 'check' }, 'focused', false), undefined);
});

// ── stdio, superficie full ────────────────────────────────────────────────────

test('stdio, full, read-only: tools/list senza scritture', async () => {
  const { init, tools } = await probe({ BW_TOOL_MODE: 'full' });
  const names = tools.map((t) => t.name);
  assert.ok(names.length > 0);
  for (const t of tools) {
    assert.ok(isReadOnlyTool(t.name), `scrittura esposta in read-only: ${t.name}`);
    if (!READS_WITH_WRITE_NAME.has(t.name)) assert.ok(!WRITE_PATTERN.test(t.name), `nome da scrittura esposto in read-only: ${t.name}`);
    assert.equal(t.annotations?.readOnlyHint, true, `${t.name} senza readOnlyHint`);
    assert.equal(t.annotations?.destructiveHint, false);
  }
  for (const w of ['bw_delete', 'bw_run_dtp', 'bw_start_process_chain', 'bw_push_data', 'bw_create_transport_task', 'bw_activate', ...NEW_WRITES]) {
    assert.ok(!names.includes(w), `${w} non deve esserci`);
  }
  assert.ok(names.includes('bw_get_adso') && names.includes('bw_read_metadata_tables'));
  assert.match(init.instructions, /READ-ONLY MODE/);
  assert.doesNotMatch(init.instructions, /Focused tool surface/);
});

test('stdio, full, DEV scrivibile: tools/list con le scritture e annotate', async () => {
  const ro = await probe({ BW_TOOL_MODE: 'full', BW_READ_ONLY: '1' });
  const full = await probe({ BW_TOOL_MODE: 'full', ...DEV_WRITABLE });
  const names = full.tools.map((t) => t.name);
  assert.ok(full.tools.length > ro.tools.length);
  for (const w of ['bw_delete', 'bw_run_dtp', 'bw_start_process_chain', 'bw_push_data', 'bw_create_transport_task', 'bw_create_adso', ...NEW_WRITES]) {
    assert.ok(names.includes(w), `${w} deve esserci`);
  }
  for (const t of full.tools) {
    assert.equal(typeof t.annotations?.readOnlyHint, 'boolean', `${t.name} senza annotazioni`);
  }
  assert.equal(full.tools.find((t) => t.name === 'bw_delete').annotations.destructiveHint, true);
  assert.doesNotMatch(full.init.instructions, /READ-ONLY MODE/);
});

// ── stdio, superficie focused (default dalla v2.0.0) ─────────────────────────

test('stdio, focused (default), read-only: tools/list solo letture, enum senza scritture', async () => {
  const { init, tools } = await probe({});
  const names = tools.map((t) => t.name);
  assert.ok(names.includes('bw_read') && names.includes('bw_describe'), names.join(','));
  for (const t of tools) {
    assert.ok(FOCUSED_READ_NAMES.has(t.name), `tool focused con scritture esposto: ${t.name}`);
    assert.equal(t.annotations?.readOnlyHint, true, `${t.name} senza readOnlyHint`);
    assert.equal(t.annotations?.destructiveHint, false);
  }
  for (const w of ['bw_activate', 'bw_delete', 'bw_run', 'bw_write_open_hub', 'bw_write_adso', 'bw_write_process_chain']) {
    assert.ok(!names.includes(w), `${w} non deve esserci`);
  }
  // Nessun valore del discriminatore porta a una scrittura.
  for (const t of tools) {
    const spec = FOCUSED_TOOLS.find((s) => s.name === t.name);
    if (!spec) continue;
    for (const value of t.inputSchema.properties[spec.discriminator].enum) {
      const member = spec.members.find((m) => m.value === value);
      assert.ok(isReadOnlyTool(member.tool), `${t.name} ${spec.discriminator}="${value}" porta a ${member.tool}`);
    }
  }
  const data = tools.find((t) => t.name === 'bw_data');
  assert.deepEqual([...data.inputSchema.properties.operation.enum].sort(), ['filter_values', 'preview_datasource']);
  const manage = tools.find((t) => t.name === 'bw_manage');
  assert.deepEqual(manage.inputSchema.properties.operation.enum, ['changeable_transports']);
  assert.match(init.instructions, /READ-ONLY MODE/);
  assert.match(init.instructions, /Focused tool surface/);
});

/** Chiamate di scrittura: il server le deve rifiutare prima di contattare SAP. */
const FOCUSED_WRITE_CALLS = [
  { name: 'bw_activate', arguments: { operation: 'check', object_type: 'adso', object_name: 'X' } },
  { name: 'bw_activate', arguments: { object_type: 'adso', object_name: 'X', lock_handle: '' } }, // omonimo full
  { name: 'bw_delete', arguments: { object_type: 'adso', object_name: 'X' } }, // omonimo full
  { name: 'bw_data', arguments: { operation: 'push', adso_name: 'X' } },
  { name: 'bw_write_open_hub', arguments: { operation: 'create', name: 'X' } },
  { name: 'bw_run', arguments: { operation: 'restart_chain_step' } },
  { name: 'bw_check', arguments: { object_type: 'adso', object_name: 'X' } }, // full per nome in focused
  { name: 'bw_create_open_hub', arguments: { name: 'X' } },
];
const FULL_WRITE_CALLS = [
  { name: 'bw_check', arguments: { object_type: 'adso', object_name: 'X' } },
  { name: 'bw_create_open_hub', arguments: { name: 'X' } },
  { name: 'bw_update_open_hub', arguments: { name: 'X' } },
  { name: 'bw_restart_process_chain_step', arguments: {} },
  { name: 'bw_delete', arguments: { object_type: 'adso', object_name: 'X' } },
  { name: 'bw_activate', arguments: { object_type: 'adso', object_name: 'X', lock_handle: '' } },
];

function assertRefused(results, calls) {
  assert.equal(results.length, calls.length);
  results.forEach((r, i) => {
    const what = `${calls[i].name} ${JSON.stringify(calls[i].arguments)}`;
    assert.ok(r.error, `${what}: attesa una risposta d'errore, arrivato ${JSON.stringify(r.result)?.slice(0, 200)}`);
    assert.match(r.error.message, /read-only mode \(PROD is always read-only\)/, what);
  });
}

test('stdio, focused, read-only: le scritture chiamate per nome sono rifiutate', async () => {
  const { results } = await probe(LEGACY_PROD, FOCUSED_WRITE_CALLS);
  assertRefused(results, FOCUSED_WRITE_CALLS);
});

test('stdio, full, read-only: le scritture chiamate per nome sono rifiutate', async () => {
  const { results } = await probe({ BW_TOOL_MODE: 'full', ...LEGACY_PROD }, FULL_WRITE_CALLS);
  assertRefused(results, FULL_WRITE_CALLS);
});

test('stdio, focused, read-only: bw_describe risponde senza SAP e non elenca scritture', async () => {
  const { results } = await probe({}, [{ name: 'bw_describe', arguments: {} }]);
  const text = results[0].result.content[0].text;
  assert.match(text, /bw_read/);
  for (const w of ['bw_write_open_hub', 'bw_activate', 'bw_run ', '  push:', '  check:', '  delete_selective:']) {
    assert.ok(!text.includes(w), `${w} nel catalogo di bw_describe`);
  }
});

test('stdio, focused, DEV scrivibile: tornano i tool di scrittura, annotati', async () => {
  const { tools } = await probe(DEV_WRITABLE);
  const names = tools.map((t) => t.name);
  for (const w of ['bw_activate', 'bw_delete', 'bw_run', 'bw_write_open_hub', 'bw_write_adso']) {
    assert.ok(names.includes(w), `${w} deve esserci`);
  }
  const activate = tools.find((t) => t.name === 'bw_activate');
  assert.ok(activate.inputSchema.properties.operation.enum.includes('check'));
  assert.equal(activate.annotations.readOnlyHint, false);
  assert.equal(activate.annotations.destructiveHint, true);
  assert.equal(tools.find((t) => t.name === 'bw_read').annotations.readOnlyHint, true);
});

test('upstream v2.3: letture nuove in sola lettura, scritture nuove rifiutate e annotate', async () => {
  for (const t of UPSTREAM_23_READS) assert.equal(isReadOnlyTool(t), true, t);
  for (const t of UPSTREAM_23_WRITES) {
    assert.equal(isReadOnlyTool(t), false, t);
    assert.match(readOnlyRefusal(t, {}, 'full') ?? '', /read-only mode/, t);
  }
  assert.equal(toolAnnotations('bw_delete_bpf_instance').destructiveHint, true);
  assert.equal(toolAnnotations('bw_start_bpf_instance').destructiveHint, true);
  assert.equal(toolAnnotations('bw_create_bpf_template').destructiveHint, false);
  const { tools } = await probe({ BW_TOOL_MODE: 'full' });
  const names = new Set(tools.map((t) => t.name));
  for (const t of UPSTREAM_23_READS) assert.ok(names.has(t), `lettura nuova assente in read-only: ${t}`);
  for (const t of UPSTREAM_23_WRITES) assert.ok(!names.has(t), `scrittura nuova esposta in read-only: ${t}`);
});
