// Simulazione DTP (servizio ICF del cliente), offline: un client finto registra ogni richiesta e
// risponde come il servizio. Nessuna rete, nessuna credenziale.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  DTP_SIM_DEFAULT_PATH,
  bwGetDtpSimulationFields,
  bwSimulateDtp,
  dtpSimPath,
  grainCheck,
  postFilterRows,
  punctualFields,
  validateRanges,
} from '../dist/tools/dtp_simulation.js';
import { QUERY_API_DEFAULT_PATH, bwQueryFlat, queryApiPath } from '../dist/tools/query_api.js';
import { isReadOnlyTool, readOnlyRefusal, scopesFor } from '../dist/scopes.js';
import { FOCUSED_TOOLS, STANDALONE_TOOLS, buildFocusedTools } from '../dist/surface/focused.js';

/**
 * Client finto. `answer(method, url, body)` restituisce { status, body }: con status >= 400
 * lancia l'errore nella forma di bwHttpError, come fa il BwClient vero.
 */
function fakeClient(answer) {
  const seen = [];
  const reply = (method, url, body) => {
    seen.push({ method, url, body: body === undefined ? undefined : JSON.parse(body) });
    const { status = 200, body: out = {} } = answer(method, url, body) ?? {};
    const text = typeof out === 'string' ? out : JSON.stringify(out);
    if (status >= 400) throw new Error(`${method} ${url} → HTTP ${status}\n${text}`);
    return { body: text, headers: {} };
  };
  return {
    seen,
    sapClient: '100',
    language: 'EN',
    async rawPost(url, body) { return reply('POST', url, body); },
    async rawGet(url) { return reply('GET', url); },
  };
}

const steps = (...rows) => ({ dtp: 'DTP_X', steps: [{ data: rows }] });
const F = [{ field: 'CALMONTH', option: 'BT', low: '202601', high: '202612' }];

async function rejects(promise, verdict) {
  await assert.rejects(promise, (err) => {
    const doc = JSON.parse(err.message);
    assert.equal(doc.VERDICT, verdict, err.message);
    return true;
  });
}

test('classificazione (decisione utente 17/11/2026): simulazione fra le letture, tool focused autonomo', () => {
  assert.equal(isReadOnlyTool('bw_simulate_dtp'), true);
  assert.deepEqual(scopesFor('bw_simulate_dtp'), ['read', 'write']);
  assert.equal(isReadOnlyTool('bw_get_dtp_simulation_fields'), true);
  assert.equal(readOnlyRefusal('bw_simulate_dtp', { dtp_name: 'DTP_X' }, 'focused', true), undefined);
  assert.equal(readOnlyRefusal('bw_simulate_dtp', { dtp_name: 'DTP_X' }, 'full', true), undefined);
  assert.equal(readOnlyRefusal('bw_read', { type: 'dtp_sim_fields', name: 'DTP_X' }, 'focused', true), undefined);
  // I permessi vanno per nome di tool: la simulazione non e' un'operazione di bw_run ne' di bw_data.
  assert.ok(STANDALONE_TOOLS.includes('bw_simulate_dtp'));
  for (const spec of FOCUSED_TOOLS) assert.ok(!spec.members.some((m) => m.tool === 'bw_simulate_dtp'), spec.name);
  assert.match(readOnlyRefusal('bw_run', { operation: 'simulate_dtp' }, 'focused', true) ?? '', /read-only mode/);
  assert.match(readOnlyRefusal('bw_run', { operation: 'dtp' }, 'focused', true) ?? '', /read-only mode/);
  assert.ok(FOCUSED_TOOLS.find((t) => t.name === 'bw_read').members.some((m) => m.tool === 'bw_get_dtp_simulation_fields'));
  const tools = buildFocusedTools([{ name: 'bw_simulate_dtp', description: 'Simulate a DTP.', inputSchema: { type: 'object', properties: { dtp_name: { type: 'string' } } } }]);
  assert.deepEqual(tools.map((t) => t.name), ['bw_simulate_dtp', 'bw_describe']);
  assert.ok(!('operation' in tools[0].inputSchema.properties));
});

test('path: default, override, off, valore non valido', () => {
  assert.equal(dtpSimPath({}), DTP_SIM_DEFAULT_PATH);
  assert.equal(dtpSimPath({ BW_DTP_SIM_PATH: '/sap/bc/zmy_sim' }), '/sap/bc/zmy_sim');
  assert.equal(dtpSimPath({ BW_DTP_SIM_PATH: 'off' }), null);
  for (const bad of ['/sap/bc/../adt', 'http://h/sap/bc/x', '/sap/bc/x?y=1', '/other/x']) {
    assert.throws(() => dtpSimPath({ BW_DTP_SIM_PATH: bad }), /BW_DTP_SIM_PATH/, bad);
  }
});

test('validazione: filtri obbligatori, opzioni, bound; nessuna richiesta se rifiutati', async () => {
  assert.throws(() => validateRanges([]), /at least one/);
  assert.throws(() => validateRanges([{ field: 'A', option: 'XX', low: '1' }]), /option/);
  assert.throws(() => validateRanges([{ field: 'A', option: 'BT', low: '1' }]), /both low and high/);
  assert.throws(() => validateRanges([{ field: 'A', option: 'EQ', low: '1', high: '2' }]), /only BT and NB/);
  assert.throws(() => validateRanges([{ field: 'A;DROP', option: 'EQ', low: '1' }]), /field/);
  assert.deepEqual(validateRanges([{ field: '/bic/zf', option: 'eq', low: 'X' }]), [{ field: '/BIC/ZF', sign: 'I', option: 'EQ', low: 'X' }]);
  const c = fakeClient(() => ({ body: steps() }));
  await assert.rejects(bwSimulateDtp(c, { dtp_name: 'NOT_A_DTP', filters: F }), /dtp_name/);
  await assert.rejects(bwSimulateDtp(c, { dtp_name: 'DTP_X', filters: [] }), /filters is required/);
  await assert.rejects(bwSimulateDtp(c, { dtp_name: 'DTP_X', filters: F, max_rows: 999999 }), /max_rows/);
  assert.equal(c.seen.length, 0);
});

test('chiamata: POST al path con sap-client, body come il vecchio engine', async () => {
  const c = fakeClient(() => ({ body: steps({ '/BIC/ZK': 'A', AMOUNT: 1 }, { '/BIC/ZK': 'B', AMOUNT: 2 }) }));
  const out = JSON.parse(await bwSimulateDtp(c, { dtp_name: 'dtp_x', filters: F }));
  assert.equal(c.seen.length, 1);
  assert.equal(c.seen[0].method, 'POST');
  assert.equal(c.seen[0].url, `${DTP_SIM_DEFAULT_PATH}?sap-client=100&sap-language=EN`);
  assert.deepEqual(c.seen[0].body, { dtp: 'DTP_X', step: -2, maxRows: 0, filters: [{ field: 'CALMONTH', sign: 'I', option: 'BT', low: '202601', high: '202612' }] });
  assert.equal(out.VERDICT, 'OK');
  assert.equal(out.n_rows, 2);
  assert.deepEqual(out.columns, ['/BIC/ZK', 'AMOUNT']);
  assert.equal(out.grain.evaluated, false);
});

test('0 righe: puntuale -> STOP_FILTER_NOT_HONOURED, largo -> STOP_EMPTY_SOURCE', async () => {
  const c = fakeClient(() => ({ body: steps() }));
  await rejects(bwSimulateDtp(c, { dtp_name: 'DTP_X', filters: [{ field: 'K', option: 'EQ', low: '1' }] }), 'STOP_FILTER_NOT_HONOURED');
  await rejects(bwSimulateDtp(c, { dtp_name: 'DTP_X', filters: [{ field: 'K', option: 'BT', low: '1', high: '1' }] }), 'STOP_FILTER_NOT_HONOURED');
  await rejects(bwSimulateDtp(c, { dtp_name: 'DTP_X', filters: F }), 'STOP_EMPTY_SOURCE');
  assert.deepEqual(punctualFields(validateRanges([{ field: 'A', option: 'EQ', low: '1' }, { field: 'B', option: 'GE', low: '1' }])), ['A']);
});

test('tetto in uscita: STOP_PERIMETER_TOO_LARGE dopo il post-filtro', async () => {
  const rows = Array.from({ length: 30 }, (_, i) => ({ '/BIC/ZK': `K${i}` }));
  const c = fakeClient(() => ({ body: steps(...rows) }));
  await rejects(bwSimulateDtp(c, { dtp_name: 'DTP_X', filters: F, max_rows: 10 }), 'STOP_PERIMETER_TOO_LARGE');
  const out = JSON.parse(await bwSimulateDtp(c, {
    dtp_name: 'DTP_X', filters: F, max_rows: 10,
    post_filter: { columns: ['ZK'], keys: [['K1'], ['K2']] },
  }));
  assert.equal(out.n_rows, 2);
  assert.deepEqual(out.post_filter.columns_applied, ['ZK']);
});

test('post-filtro chiesto ma senza colonne nell\'output: STOP_FILTER_NOT_HONOURED', async () => {
  const c = fakeClient(() => ({ body: steps({ '/BIC/ZK': 'A' }) }));
  await rejects(bwSimulateDtp(c, { dtp_name: 'DTP_X', filters: F, post_filter: { columns: ['NOPE'], keys: [['A']] } }), 'STOP_FILTER_NOT_HONOURED');
});

test('post-filtro con una parte delle colonne assente: niente filtro su una chiave parziale, STOP dedicato', async () => {
  // Filtrare sulle sole colonne presenti darebbe un superset spacciato per golden.
  const all = [{ '/BIC/A': '1', B: 'x' }, { '/BIC/A': '2', B: 'y' }];
  const out = postFilterRows(all, { columns: ['A', 'C'], keys: [['2', 'z']] });
  assert.equal(out.applied, false);
  assert.deepEqual(out.rows, all);
  assert.deepEqual(out.present, ['A']);
  assert.deepEqual(out.missing, ['C']);
  const c = fakeClient(() => ({ body: steps({ '/BIC/ZK': 'A', ZY: '1' }, { '/BIC/ZK': 'A', ZY: '2' }, { '/BIC/ZK': 'B', ZY: '1' }) }));
  await assert.rejects(
    bwSimulateDtp(c, { dtp_name: 'DTP_X', filters: F, post_filter: { columns: ['ZK', 'NOPE'], keys: [['A', 'x']] } }),
    (err) => {
      const doc = JSON.parse(err.message);
      assert.equal(doc.VERDICT, 'STOP_POST_FILTER_INCOMPLETE', err.message);
      assert.deepEqual(doc.columns_missing, ['NOPE']);
      assert.ok(!('rows' in doc));
      return true;
    },
  );
});

test('200 non JSON (pagina di logon HTML): STOP_NOT_JSON, non una risposta vuota', async () => {
  const html = '<html><head><title>Logon</title></head><body>SAP NetWeaver</body></html>';
  for (const filters of [F, [{ field: 'K', option: 'EQ', low: '1' }]]) {
    await rejects(bwSimulateDtp(fakeClient(() => ({ body: html })), { dtp_name: 'DTP_X', filters }), 'STOP_NOT_JSON');
  }
  await rejects(bwGetDtpSimulationFields(fakeClient(() => ({ body: html })), 'DTP_X'), 'STOP_NOT_JSON');
  await rejects(bwSimulateDtp(fakeClient(() => ({ body: '' })), { dtp_name: 'DTP_X', filters: F }), 'STOP_NOT_JSON');
});

test('path: solo sotto /sap/bc/, mai modeling/ADT/SOAP, simulazione e query distinte', async () => {
  for (const bad of ['/sap/bw/modeling/dtpa', '/sap/opu/odata/sap/x', '/sap/bc/adt/activation', '/SAP/BC/ADT/x', '/sap/bc/soap/rfc', '/sap/bc']) {
    assert.throws(() => dtpSimPath({ BW_DTP_SIM_PATH: bad }), /BW_DTP_SIM_PATH/, bad);
    assert.throws(() => queryApiPath({ BW_QUERY_API_PATH: bad }), /BW_QUERY_API_PATH/, bad);
  }
  // Il path della query non puo' essere quello della simulazione (ne' un suo sotto-path), anche spenta.
  for (const env of [
    { BW_QUERY_API_PATH: DTP_SIM_DEFAULT_PATH },
    { BW_QUERY_API_PATH: `${DTP_SIM_DEFAULT_PATH}/x` },
    { BW_QUERY_API_PATH: '/sap/bc/ZBW_DTP_SIM' },
    { BW_QUERY_API_PATH: DTP_SIM_DEFAULT_PATH, BW_DTP_SIM_PATH: 'off' },
    { BW_QUERY_API_PATH: '/sap/bc/zsame', BW_DTP_SIM_PATH: '/sap/bc/zsame' },
  ]) {
    assert.throws(() => queryApiPath(env), /DTP simulation/, JSON.stringify(env));
  }
  assert.throws(() => dtpSimPath({ BW_DTP_SIM_PATH: QUERY_API_DEFAULT_PATH }), /flat query/);
  assert.throws(() => dtpSimPath({ BW_DTP_SIM_PATH: '/sap/bc/zsame', BW_QUERY_API_PATH: '/sap/bc/zsame/sub' }), /flat query/);
  assert.equal(queryApiPath({ BW_QUERY_API_PATH: '/sap/bc/zq', BW_DTP_SIM_PATH: '/sap/bc/zs' }), '/sap/bc/zq');
  // Rifiuto prima della rete: la query «di lettura» non arriva mai al nodo della simulazione.
  const saved = process.env.BW_QUERY_API_PATH;
  process.env.BW_QUERY_API_PATH = DTP_SIM_DEFAULT_PATH;
  try {
    const c = fakeClient(() => ({ body: {} }));
    await assert.rejects(bwQueryFlat(c, { query: 'ZQ' }), /DTP simulation/);
    assert.equal(c.seen.length, 0);
  } finally {
    if (saved === undefined) delete process.env.BW_QUERY_API_PATH;
    else process.env.BW_QUERY_API_PATH = saved;
  }
});

test('grana: piu\' righe per chiave target e chiave sostituita', async () => {
  const multi = [{ '/BIC/ZK': 'A', V: 1 }, { '/BIC/ZK': 'A', V: 2 }];
  const g1 = grainCheck(multi, ['ZK']);
  assert.equal(g1.degraded, true);
  assert.deepEqual(g1.reasons, ['MULTI_ROW_PER_TARGET_KEY']);
  const sub = [{ ZK: 'B' }];
  const g2 = grainCheck(sub, ['ZK'], { columns: ['ZK'], keys: [['A']] });
  assert.deepEqual(g2.reasons, ['TARGET_KEY_SUBSTITUTION']);
  assert.equal(grainCheck(sub, ['ZK'], { columns: ['ZK'], keys: [['A']], cartesian: true }).degraded, false);
  assert.equal(grainCheck(sub, ['OTHER']).verifiable, false);
  const c = fakeClient(() => ({ body: steps(...multi) }));
  await rejects(bwSimulateDtp(c, { dtp_name: 'DTP_X', filters: F, target_keys: ['ZK'] }), 'STOP_TARGET_GRAIN_NOT_HONOURED');
  const allowed = JSON.parse(await bwSimulateDtp(c, { dtp_name: 'DTP_X', filters: F, target_keys: ['ZK'], allow_degraded_grain: true }));
  assert.equal(allowed.VERDICT, 'DEGRADED_GRAIN_ALLOWED');
});

test('maxRows per step raggiunto: PARTIAL, non un golden', async () => {
  const c = fakeClient(() => ({ body: { steps: [{ data: [{ K: 1 }, { K: 2 }] }, { data: [{ K: 3 }] }] } }));
  const out = JSON.parse(await bwSimulateDtp(c, { dtp_name: 'DTP_X', filters: F, max_rows_per_step: 2 }));
  assert.equal(out.VERDICT, 'PARTIAL_MAX_ROWS_PER_STEP');
  assert.deepEqual(out.rows_per_step, [2, 1]);
});

test('errori del servizio classificati: 400, 404, 401, 403, 500', async () => {
  const cases = [
    [400, { error: 'dtp must start with DTP_' }, 'STOP_BAD_REQUEST'],
    [404, 'not found', 'STOP_SERVICE_NOT_FOUND'],
    [401, '', 'STOP_AUTH'],
    [403, '', 'STOP_AUTH'],
    [500, 'dump', 'STOP_HTTP'],
  ];
  for (const [status, body, verdict] of cases) {
    const c = fakeClient(() => ({ status, body }));
    await rejects(bwSimulateDtp(c, { dtp_name: 'DTP_X', filters: F }), verdict);
  }
  await assert.rejects(
    bwSimulateDtp({ ...fakeClient(() => ({})), async rawPost() { throw new Error('ECONNREFUSED'); } }, { dtp_name: 'DTP_X', filters: F }),
    /ECONNREFUSED/,
  );
});

test('descrizione dei campi: GET con dtp nel query string', async () => {
  const c = fakeClient(() => ({ body: { dtp: 'DTP_X', fields: [{ field: 'LANGU', selectable: true }, { field: 'X', selectable: false }] } }));
  const out = JSON.parse(await bwGetDtpSimulationFields(c, 'DTP_X'));
  assert.equal(c.seen[0].method, 'GET');
  assert.equal(c.seen[0].url, `${DTP_SIM_DEFAULT_PATH}?sap-client=100&sap-language=EN&dtp=DTP_X`);
  assert.equal(out.n_fields, 2);
  assert.equal(out.n_selectable, 1);
  await assert.rejects(bwGetDtpSimulationFields(c, '../x'), /dtp_name/);
  assert.equal(c.seen.length, 1);
});

// ── stdio ─────────────────────────────────────────────────────────────────────

import { probe } from './helpers/stdio-probe.mjs';

/** PROD con le variabili vecchie su un indirizzo dove non risponde nessuno; DEV scrivibile, idem. */
const LEGACY_PROD = { BW_URL: 'http://127.0.0.1:9', BW_USER: 'u', BW_PASSWORD: 'p' };
const DEV_WRITABLE = { BW_DEV_URL: 'http://127.0.0.1:9', BW_DEV_USER: 'u', BW_DEV_PASSWORD: 'p', BW_DEV_READ_ONLY: '0' };

test('stdio, focused, read-only: bw_simulate_dtp tool autonomo e chiamabile, bw_run rifiutato, bw_data invariato', async () => {
  const { tools, results } = await probe(LEGACY_PROD, [
    { method: 'tools/call', params: { name: 'bw_run', arguments: { operation: 'simulate_dtp', dtp_name: 'DTP_X', filters: [] } } },
    { method: 'tools/call', params: { name: 'bw_run', arguments: { operation: 'dtp', dtp_name: 'DTP_X' } } },
    // arriva all'handler (nessun rifiuto di sola lettura): si ferma sui filtri o sulla rete (nessuno risponde)
    { method: 'tools/call', params: { name: 'bw_simulate_dtp', arguments: { dtp_name: 'DTP_X', filters: [] } } },
  ]);
  const read = tools.find((t) => t.name === 'bw_read');
  assert.ok(read.inputSchema.properties.type.enum.includes('dtp_sim_fields'));
  assert.ok(!tools.some((t) => t.name === 'bw_run'));
  const data = tools.find((t) => t.name === 'bw_data');
  assert.deepEqual([...data.inputSchema.properties.operation.enum].sort(), ['filter_values', 'preview_datasource']);
  const sim = tools.find((t) => t.name === 'bw_simulate_dtp');
  assert.ok(sim, 'bw_simulate_dtp assente in sola lettura');
  assert.equal(sim.annotations.readOnlyHint, true);
  assert.ok(sim.inputSchema.properties.filters && !sim.inputSchema.properties.operation);
  assert.match(results[0].error?.message ?? '', /read-only mode/);
  assert.match(results[1].error?.message ?? '', /read-only mode/);
  const simCall = JSON.stringify(results[2]);
  assert.doesNotMatch(simCall, /read-only mode/);
  assert.match(simCall, /filters is required|ECONNREFUSED|connect/);
});

test('stdio, full, read-only: bw_simulate_dtp offerto e chiamabile per nome', async () => {
  const { tools, results } = await probe({ BW_TOOL_MODE: 'full', ...LEGACY_PROD }, [
    { method: 'tools/call', params: { name: 'bw_simulate_dtp', arguments: { dtp_name: 'DTP_X', filters: [] } } },
    { method: 'tools/call', params: { name: 'bw_run_dtp', arguments: { dtp_name: 'DTP_X' } } },
  ]);
  assert.equal(tools.find((t) => t.name === 'bw_simulate_dtp')?.annotations.readOnlyHint, true);
  assert.doesNotMatch(JSON.stringify(results[0]), /read-only mode/);
  assert.match(results[1].error?.message ?? '', /read-only mode/);
});

test('stdio, full, DEV scrivibile: simulate_dtp c\'e\', con BW_DTP_SIM_PATH=off spariscono tutti e due', async () => {
  const on = await probe({ BW_TOOL_MODE: 'full', ...DEV_WRITABLE });
  const names = on.tools.map((t) => t.name);
  assert.ok(names.includes('bw_simulate_dtp') && names.includes('bw_get_dtp_simulation_fields'));
  assert.equal(on.tools.find((t) => t.name === 'bw_simulate_dtp').annotations.readOnlyHint, true);
  const off = await probe({ BW_TOOL_MODE: 'full', ...DEV_WRITABLE, BW_DTP_SIM_PATH: 'off' });
  const offNames = off.tools.map((t) => t.name);
  assert.ok(!offNames.includes('bw_simulate_dtp') && !offNames.includes('bw_get_dtp_simulation_fields'));
});
