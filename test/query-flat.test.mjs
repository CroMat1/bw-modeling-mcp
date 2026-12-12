// Esecuzione piatta di una query (servizio ICF del cliente), offline: un client finto registra ogni
// richiesta e risponde come il servizio. Nessuna rete, nessuna credenziale.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  QUERY_API_DEFAULT_PATH,
  buildFilterTree,
  buildPayload,
  bwQueryFlat,
  splitSuffix,
  splitTotals,
  validateFilters,
  validateVariables,
  verifyFilters,
} from '../dist/tools/query_api.js';
import { isReadOnlyTool, readOnlyRefusal, scopesFor } from '../dist/scopes.js';
import { probe } from './helpers/stdio-probe.mjs';

function fakeClient(answer) {
  const seen = [];
  return {
    seen,
    sapClient: '100',
    language: 'IT',
    async rawGet() { throw new Error('GET inattesa'); },
    async rawPost(url, body) {
      const payload = JSON.parse(body);
      seen.push({ url, payload });
      const { status = 200, body: out = {} } = answer(payload, seen.length) ?? {};
      const text = typeof out === 'string' ? out : JSON.stringify(out);
      if (status >= 400) throw new Error(`POST ${url} → HTTP ${status}\n${text}`);
      return { body: text, headers: {} };
    },
  };
}

const META = {
  variables: [{ name: 'ZVAR_COMP', alternativeName: 'ZVAR_COMP', mandatory: true, text: 'Company', referenceCharacteristic: '0COMP_CODE' }],
  dimensions: [{ name: '0COMP_CODE', axis: 'ROWS', position: 1 }],
  availableDimensions: [{ name: '0COMP_CODE' }, { name: '0CALMONTH' }],
  measures: [{ cellId: 1, fieldPrefix: 'QvCell1', keyfigureName: 'AMOUNT', summable: true }],
};
const row = (code, v) => ({ '0compCodeDisplayKey': code, '0compCodeMediumText': `Text ${code}`, QvCell1numericValue: v });

async function rejects(promise, verdict) {
  await assert.rejects(promise, (err) => {
    const doc = JSON.parse(err.message);
    assert.equal(doc.VERDICT, verdict, err.message);
    return true;
  });
}

test('classificazione: bw_query_flat e\' una lettura, anche in sola lettura', () => {
  assert.equal(isReadOnlyTool('bw_query_flat'), true);
  assert.deepEqual(scopesFor('bw_query_flat'), ['read', 'write']);
  assert.equal(readOnlyRefusal('bw_query_data', { operation: 'flat' }, 'focused', true), undefined);
});

test('payload: variabili, intervalli, layout, filterTree come il contratto del servizio', () => {
  const variables = validateVariables([{ name: 'V1', value: 'A' }, { name: 'V2', low: '01.01.2026', high: '31.01.2026' }]);
  assert.deepEqual(variables, [{ name: 'V1', value: 'A' }, { name: 'V2', low: '01.01.2026', high: '31.01.2026' }]);
  assert.throws(() => validateVariables([{ name: 'V', low: '1' }]), /both low and high/);
  assert.throws(() => validateVariables([{ name: 'V', value: '1', low: '1', high: '2' }]), /not both/);
  const filters = validateFilters([{ dimension: '0calmonth', operator: 'bt', low: '01.2026', high: '03.2026' }, { dimension: 'X', low: 'Y', exclude: true }]);
  assert.deepEqual(buildFilterTree(filters), [
    { id: 1, parent: 0, nodeType: 'GROUP', logicalOperator: 'AND' },
    { id: 2, parent: 1, nodeType: 'CONDITION', dimension: '0CALMONTH', sign: 'I', operator: 'BT', low: '01.2026', high: '03.2026' },
    { id: 3, parent: 1, nodeType: 'CONDITION', dimension: 'X', sign: 'E', operator: 'EQ', low: 'Y' },
  ]);
  assert.throws(() => validateFilters([{ dimension: 'X', operator: 'BT', low: '1' }]), /both low and high/);
  assert.throws(() => validateFilters([{ dimension: 'X', operator: 'CP', low: '1' }]), /operator/);
  const p = buildPayload({ query: 'Q', variables: [], offset: 0, limit: 10, filters: [] });
  assert.deepEqual(p, { query: 'Q', offset: 0, limit: 10 });
  const p2 = buildPayload({ query: 'Q', infoprovider: 'IP', variables, offset: 5, limit: 10, rows: ['A'], filters });
  assert.deepEqual(p2.layout, { enabled: true, rows: ['A'], columns: [] });
  assert.equal(p2.infoprovider, 'IP');
  assert.equal(p2.filterTree.length, 3);
});

test('validazione prima della rete: nome query, page_size, max_rows', async () => {
  const c = fakeClient(() => ({ body: { ...META, data: [] } }));
  await assert.rejects(bwQueryFlat(c, { query: 'Q; DROP' }), /query must be/);
  await assert.rejects(bwQueryFlat(c, { query: 'Q', page_size: 6000 }), /page_size/);
  await assert.rejects(bwQueryFlat(c, { query: 'Q', max_rows: 0 }), /max_rows/);
  await assert.rejects(bwQueryFlat(c, { query: 'Q', rows: ['A', 'A'] }), /twice/);
  assert.equal(c.seen.length, 0);
});

test('probe: una chiamata a limit 1 e i metadati, con le obbligatorie mancanti', async () => {
  const c = fakeClient(() => ({ body: { ...META, errorCode: 'VARIABLE_INPUT_REQUIRED', data: [] } }));
  const out = JSON.parse(await bwQueryFlat(c, { query: 'ZQ_TEST', probe: true }));
  assert.equal(c.seen.length, 1);
  assert.equal(c.seen[0].url, `${QUERY_API_DEFAULT_PATH}?sap-client=100&sap-language=IT`);
  assert.equal(c.seen[0].payload.limit, 1);
  assert.equal(out.VERDICT, 'PROBE_MISSING_VARIABLE');
  assert.equal(out.missing_variables[0].name, 'ZVAR_COMP');
  assert.equal(out.meta.availableDimensions.length, 2);
  const ok = fakeClient(() => ({ body: { ...META, data: [row('A', 1)] } }));
  assert.equal(JSON.parse(await bwQueryFlat(ok, { query: '!ZPROV', probe: true, query_variables: [{ name: 'ZVAR_COMP', value: 'A' }] })).VERDICT, 'PROBE');
});

test('esecuzione: variabile mancante -> STOP_MISSING_VARIABLE, errori BICS spiegati', async () => {
  const missing = fakeClient(() => ({ status: 400, body: { ...META, errorCode: 'VARIABLE_INPUT_REQUIRED', errorText: 'x' } }));
  await rejects(bwQueryFlat(missing, { query: 'ZQ' }), 'STOP_MISSING_VARIABLE');
  const interval = fakeClient(() => ({ status: 400, body: { errorCode: 'INVALID_VARIABLE_VALUES', errorText: 'bad' } }));
  await assert.rejects(bwQueryFlat(interval, { query: 'ZQ', query_variables: [{ name: 'V', low: '1', high: '2' }] }), (err) => {
    const doc = JSON.parse(err.message);
    assert.equal(doc.VERDICT, 'STOP_BICS');
    assert.match(doc.hint, /interval was given on V/);
    return true;
  });
  await rejects(bwQueryFlat(fakeClient(() => ({ status: 403, body: { errorCode: 'NO_AUTHORITY' } })), { query: 'ZQ' }), 'STOP_BICS');
  await rejects(bwQueryFlat(fakeClient(() => ({ status: 404, body: '<html><title>Logon Error</title></html>' })), { query: 'ZQ' }), 'STOP_SERVICE_NOT_FOUND');
  await rejects(bwQueryFlat(fakeClient(() => ({ body: { ...META, errorCode: 'NO_APPLICABLE_DATA', data: [] } })), { query: 'ZQ' }), 'STOP_NODATA');
});

test('paginazione: avanza delle righe ricevute, si ferma sulla pagina corta, tetto max_rows', async () => {
  const total = 25;
  const page = (p) => {
    const rows = [];
    for (let i = p.offset; i < Math.min(total, p.offset + p.limit); i++) rows.push(row(`C${String(i).padStart(2, '0')}`, i));
    return { body: { ...META, rowCount: rows.length, data: rows } };
  };
  const all = fakeClient(page);
  const out = JSON.parse(await bwQueryFlat(all, { query: 'ZQ', page_size: 10, all_pages: true }));
  assert.equal(out.provenance.row_count, 25);
  assert.deepEqual(all.seen.map((s) => s.payload.offset), [0, 10, 20]);
  assert.equal(out.provenance.truncated, false);

  const one = fakeClient(page);
  const first = JSON.parse(await bwQueryFlat(one, { query: 'ZQ', page_size: 10 }));
  assert.equal(one.seen.length, 1);
  assert.equal(first.provenance.more_rows, true);
  assert.equal(first.provenance.next_offset, 10);

  const capped = fakeClient(page);
  const cut = JSON.parse(await bwQueryFlat(capped, { query: 'ZQ', page_size: 10, all_pages: true, max_rows: 15 }));
  assert.equal(cut.provenance.row_count, 15);
  assert.equal(cut.provenance.truncated, true);
});

test('totali separati, filtro che non morde -> STOP_FILTER_IGNORED', async () => {
  const rows = [row('A', 1), row('B', 2), { '0compCodeDisplayKey': 'SUMME', '0compCodeMediumText': 'Overall Result', QvCell1numericValue: 3 }];
  const { data, totals } = splitTotals(rows);
  assert.equal(data.length, 2);
  assert.equal(totals.length, 1);
  const bites = fakeClient(() => ({ body: { ...META, data: [row('A', 1)] } }));
  const ok = JSON.parse(await bwQueryFlat(bites, { query: 'ZQ', rows: ['0COMP_CODE'], dimension_filters: [{ dimension: '0COMP_CODE', low: 'A' }] }));
  assert.equal(ok.filters_check.status, 'APPLIED');
  assert.equal(ok.provenance.filters_applied, true);
  const ignored = fakeClient(() => ({ body: { ...META, data: rows } }));
  await rejects(bwQueryFlat(ignored, { query: 'ZQ', rows: ['0COMP_CODE'], dimension_filters: [{ dimension: '0COMP_CODE', low: 'A' }] }), 'STOP_FILTER_IGNORED');
});

test('verifica filtri: nomi troncati, solo testo per cardinalita\', confronti numerici e date', () => {
  assert.deepEqual(splitSuffix('0ucinstalla_0ucmtrdunitDisp'), ['0ucinstalla_0ucmtrdunit', 'DisplayKey']);
  assert.deepEqual(splitSuffix('0ucinstalla_0cityCodeMediu'), ['0ucinstalla_0cityCode', 'MediumText']);
  // Solo testo, un unico valore distinto e nessuna chiave da confrontare: puo' essere un altro membro.
  const textOnly = [{ zrateLongText: 'Acqua' }, { zrateLongText: 'Acqua' }];
  const one = verifyFilters(textOnly, validateFilters([{ dimension: 'ZRATE', low: 'ACG' }]));
  assert.equal(one.status, 'UNVERIFIABLE');
  assert.equal(one.conditions[0].verifiable, false);
  const two = verifyFilters([...textOnly, { zrateLongText: 'Gas' }], validateFilters([{ dimension: 'ZRATE', low: 'ACG' }]));
  assert.equal(two.status, 'IGNORED');
  assert.equal(two.conditions[0].method, 'cardinality');
  assert.equal(verifyFilters([{ zrateLongText: 'ACG' }], validateFilters([{ dimension: 'ZRATE', low: 'ACG' }])).status, 'APPLIED');
  const nums = [{ zyearDisplayKey: '-5' }, { zyearDisplayKey: '10' }];
  assert.equal(verifyFilters(nums, validateFilters([{ dimension: 'ZYEAR', operator: 'BT', low: '-10', high: '20' }])).status, 'APPLIED');
  const dates = [{ zdayDisplayKey: '15.01.2026' }];
  assert.equal(verifyFilters(dates, validateFilters([{ dimension: 'ZDAY', operator: 'BT', low: '01.01.2026', high: '31.01.2026' }])).status, 'APPLIED');
  assert.equal(verifyFilters([{ OTHER: 1 }], validateFilters([{ dimension: 'ZDAY', low: 'X' }])).status, 'UNVERIFIABLE');
});

test('verifica filtri: periodi MM.YYYY e PPP.YYYY confrontati per (anno, periodo), non come numeri', async () => {
  const month = (v) => [{ '0calmonthDisplayKey': v }];
  const bt = (low, high) => validateFilters([{ dimension: '0CALMONTH', operator: 'BT', low, high }]);
  // 11.2023 non sta in 01.2024–12.2024 (come numero 11.2023 sta fra 1.2024 e 12.2024)
  assert.equal(verifyFilters(month('11.2023'), bt('01.2024', '12.2024')).status, 'IGNORED');
  // 12.2023 sta in 11.2023–02.2024 (come numero 12.2023 > 2.2024)
  assert.equal(verifyFilters(month('12.2023'), bt('11.2023', '02.2024')).status, 'APPLIED');
  assert.equal(verifyFilters(month('03.2024'), bt('01.2024', '12.2024')).status, 'APPLIED');
  const fp = (v, op, low, high) => verifyFilters([{ '0fiscperDisplayKey': v }], validateFilters([{ dimension: '0FISCPER', operator: op, low, high }])).status;
  assert.equal(fp('012.2023', 'GE', '001.2024'), 'IGNORED');
  assert.equal(fp('002.2024', 'BT', '012.2023', '003.2024'), 'APPLIED');
  assert.equal(fp('013.2023', 'LT', '001.2024'), 'APPLIED');
  // Dal tool: la riga fuori dal filtro ferma la risposta.
  const c = fakeClient(() => ({ body: { ...META, data: [{ '0calmonthDisplayKey': '11.2023', QvCell1numericValue: 1 }] } }));
  await rejects(bwQueryFlat(c, { query: 'ZQ', rows: ['0CALMONTH'], dimension_filters: [{ dimension: '0CALMONTH', operator: 'BT', low: '01.2024', high: '12.2024' }] }), 'STOP_FILTER_IGNORED');
});

test('200 non JSON (pagina di logon HTML): STOP_NOT_JSON, non STOP_NODATA ne\' un probe vuoto', async () => {
  const html = '<html><head><title>Logon</title></head><body>SAP NetWeaver</body></html>';
  await rejects(bwQueryFlat(fakeClient(() => ({ body: html })), { query: 'ZQ' }), 'STOP_NOT_JSON');
  await rejects(bwQueryFlat(fakeClient(() => ({ body: html })), { query: 'ZQ', probe: true }), 'STOP_NOT_JSON');
  await rejects(bwQueryFlat(fakeClient(() => ({ body: '' })), { query: 'ZQ' }), 'STOP_NOT_JSON');
});

test('paginazione: ultima pagina con page_size-1 righe e page_size > max_rows', async () => {
  const pages = (total) => (p) => {
    const rows = [];
    for (let i = p.offset; i < Math.min(total, p.offset + p.limit); i++) rows.push(row(`C${String(i).padStart(2, '0')}`, i));
    return { body: { ...META, rowCount: rows.length, data: rows } };
  };
  // 9 righe con page_size 10: puo' essere la fine o una pagina piena del vecchio difetto limit-1.
  const nine = JSON.parse(await bwQueryFlat(fakeClient(pages(9)), { query: 'ZQ', page_size: 10 }));
  assert.notEqual(nine.provenance.more_rows, true);
  assert.equal(nine.provenance.more_rows, 'possible');
  assert.equal(nine.provenance.next_offset, 9);
  // Una pagina piena: altre righe ci sono.
  const full = JSON.parse(await bwQueryFlat(fakeClient(pages(25)), { query: 'ZQ', page_size: 10 }));
  assert.equal(full.provenance.more_rows, true);
  // page_size oltre max_rows, senza all_pages: tagliata, e si sa da dove ripartire.
  const cut = JSON.parse(await bwQueryFlat(fakeClient(pages(25)), { query: 'ZQ', page_size: 10, max_rows: 5 }));
  assert.equal(cut.provenance.row_count, 5);
  assert.equal(cut.provenance.truncated, true);
  assert.equal(cut.provenance.more_rows, true);
  assert.equal(cut.provenance.next_offset, 5);
  // Fine vera: nessun more_rows.
  const end = JSON.parse(await bwQueryFlat(fakeClient(pages(3)), { query: 'ZQ', page_size: 10 }));
  assert.equal(end.provenance.more_rows, undefined);
});

test('stdio, focused, read-only: bw_query_data offre run e flat', async () => {
  const { tools } = await probe({});
  const q = tools.find((t) => t.name === 'bw_query_data');
  assert.deepEqual(q.inputSchema.properties.operation.enum, ['run', 'flat']);
  assert.ok(q.inputSchema.properties.query_variables);
  assert.equal(q.annotations.readOnlyHint, true);
  const off = await probe({ BW_QUERY_API_PATH: 'off' });
  assert.deepEqual(off.tools.find((t) => t.name === 'bw_query_data').inputSchema.properties.operation.enum, ['run']);
});
