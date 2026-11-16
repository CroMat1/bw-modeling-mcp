// Giro 2 di DIF-10, parte BW (check del 14/11), offline: un client finto registra ogni richiesta.
// 1. log_id di bw_get_process_chain_run_detail nel path del monitoring;
// 2. un segmento che vale "." o ".." supera encodeURIComponent e risale di un livello;
// 3. bw_get_dataflow RSDS: object_name e object_type nella query string senza codifica;
// 4. chain_id, log_id e status tra apici nel $filter OData.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { bwSeg, bwSegUpper } from '../dist/bw-client.js';
import { bwGetProcessChainRunDetail, bwListProcessChainRuns } from '../dist/tools/process_chain_monitor.js';
import { readChainNodeLogs } from '../dist/tools/sap_messages.js';
import { bwGetProcessVariant } from '../dist/tools/processvariant.js';
import { bwGetPushSchema } from '../dist/tools/push.js';
import { bwGetDataflow } from '../dist/tools/dataflow.js';

const BASE = 'https://bw.example';
const STOP = 'STOP: richiesta registrata';
const LOG_ID = 'DQ1WHD8XWJ6BLHC0IQ5Z0Y8YK'; // forma reale: 25 lettere e cifre (metadata_chainlog.ts)

/**
 * Client finto. Le OData rispondono con un insieme vuoto, la radice del monitoring con nessun
 * nodo; con `stop` ogni richiesta viene registrata e poi interrotta.
 */
function fakeClient({ stop = false } = {}) {
  const seen = [];
  const answer = (url) => {
    const u = new URL(url, BASE);
    seen.push({ url, path: u.pathname, params: u.searchParams });
    if (stop) throw new Error(STOP);
    if (u.pathname.includes('/monitoring/processchainlogs/')) return { body: '{"aNode":[]}', headers: {} };
    return { body: '{"d":{"results":[]}}', headers: {} };
  };
  return {
    seen,
    async rawGet(url) { return answer(url); },
    async get(url) { return answer(url); },
    async getCsrfToken() { return 'tok'; },
    clearCsrfToken() {},
    async rawPost(url) { return answer(url); },
  };
}

// ── 1. log_id ───────────────────────────────────────────────────────────────────────────

const LOG_CATTIVI = [
  '../../../../../bc/adt/oo/classes/zcl_x/source/main',
  '..',
  'ABC/DEF',
  'ABC?x=1',
  'ABC#x',
  'ABC%2F',
  'ABC DEF',
  'A'.repeat(33),
  '',
];

for (const logId of LOG_CATTIVI) {
  test(`bw_get_process_chain_run_detail: log_id ${JSON.stringify(logId)} rifiutato prima della prima richiesta`, async () => {
    const client = fakeClient();
    await assert.rejects(() => bwGetProcessChainRunDetail(client, 'CHAIN_X', logId), /log_id/);
    assert.deepEqual(client.seen, [], 'nessuna richiesta deve partire');
  });
}

test('readChainNodeLogs: log_id fuori classe rifiutato anche chiamata da sola', async () => {
  const client = fakeClient();
  await assert.rejects(() => readChainNodeLogs(client, '../../../../../bc/adt/x'), /log_id/);
  assert.deepEqual(client.seen, []);
});

test('bw_get_process_chain_run_detail: un log_id reale arriva al path del monitoring', async () => {
  const client = fakeClient();
  await bwGetProcessChainRunDetail(client, 'CHAIN_X', LOG_ID);
  const mon = client.seen.find((s) => s.path.includes('/monitoring/'));
  assert.equal(mon.path, `/sap/bc/http/sap/bw4/v1/monitoring/processchainlogs/${LOG_ID.toLowerCase()}`);
  assert.ok(client.seen.every((s) => s.path.startsWith('/sap/opu/odata/sap/') || s.path.startsWith('/sap/bc/http/sap/bw4/v1/monitoring/')),
    JSON.stringify(client.seen.map((s) => s.path)));
});

// ── 2. "." e ".." come segmento ─────────────────────────────────────────────────────────

test('bwSeg e bwSegUpper rifiutano "." e "..", anche codificati', () => {
  for (const v of ['.', '..', '%2e', '%2e%2e', '%2E%2E', '.%2e']) {
    assert.throws(() => bwSeg(v), /not a valid object name/, v);
    assert.throws(() => bwSegUpper(v), /not a valid object name/, v);
  }
});

test('bwSeg: i nomi BW reali non cambiano', () => {
  assert.equal(bwSeg('ZSALES_01'), 'zsales_01');
  assert.equal(bwSeg('0MATERIAL'), '0material');
  assert.equal(bwSeg('/BIC/AZSALES2'), '%24bic%24azsales2');
  assert.equal(bwSeg('NS:OBJ'), 'ns!obj');
  assert.equal(bwSeg('pkg.calc_view'), 'pkg.calc_view');
  assert.equal(bwSeg('...'), '...'); // tre punti non sono un segmento speciale
  assert.equal(bwSegUpper('ds_x'), 'DS_X');
});

test('bw_get_process_variant: process_type ".." rifiutato prima della rete, DTP_LOAD accettato', async () => {
  for (const pt of ['..', '.', '%2e%2e']) {
    const client = fakeClient({ stop: true });
    await assert.rejects(() => bwGetProcessVariant(client, pt, 'V'), /not a valid object name/, pt);
    assert.deepEqual(client.seen, [], pt);
  }
  const client = fakeClient({ stop: true });
  await assert.rejects(() => bwGetProcessVariant(client, 'DTP_LOAD', 'DTP_X'), new RegExp(STOP));
  assert.equal(client.seen[0].path, '/sap/bw4/v1/modeling/processtypes/dtp_load/variants/dtp_x/m');
});

test('bw_get_push_schema: aDSO ".." rifiutato prima della rete', async () => {
  const client = fakeClient({ stop: true });
  await assert.rejects(() => bwGetPushSchema(client, '..'), /not a valid object name/);
  assert.deepEqual(client.seen, []);
});

// ── 3. bw_get_dataflow, query string ────────────────────────────────────────────────────

test('bw_get_dataflow RSDS: & e = nel nome non aggiungono parametri', async () => {
  const client = fakeClient({ stop: true });
  await assert.rejects(
    () => bwGetDataflow(client, 'DS_X&levelupwards=99#', 'RSDS', 'LSYS', 'upwards', 1, 'text'),
    new RegExp(STOP),
  );
  const p = client.seen[0].params;
  assert.deepEqual([...p.keys()].sort(), ['levelupwards', 'objectname', 'objecttype']);
  assert.equal(p.get('levelupwards'), '1');
  assert.equal(p.get('objectname'), 'DS_X&LEVELUPWARDS=99#'.padEnd(30) + 'LSYS');
});

test('bw_get_dataflow: & e = nel tipo non aggiungono parametri', async () => {
  const client = fakeClient({ stop: true });
  await assert.rejects(
    () => bwGetDataflow(client, 'ADSO_X', 'ADSO&leveldownwards=99', undefined, 'upwards', 1, 'text'),
    new RegExp(STOP),
  );
  const p = client.seen[0].params;
  assert.deepEqual([...p.keys()].sort(), ['levelupwards', 'objectname', 'objecttype']);
  assert.equal(p.get('objecttype'), 'ADSO&LEVELDOWNWARDS=99');
});

test('bw_get_dataflow RSDS: un nome reale produce la stessa query di prima (spazi come +)', async () => {
  const client = fakeClient({ stop: true });
  await assert.rejects(() => bwGetDataflow(client, 'ds_x', 'rsds', 'lsys', 'both', 2, 'text'), new RegExp(STOP));
  assert.match(client.seen[0].url, /\?objecttype=RSDS&objectname=DS_X\+{26}LSYS&levelupwards=2&leveldownwards=2$/);
});

// ── 4. apici nel $filter OData ──────────────────────────────────────────────────────────

test('bw_get_process_chain_run_detail: un apice in chain_id è raddoppiato, il filtro non cambia forma', async () => {
  const client = fakeClient();
  await bwGetProcessChainRunDetail(client, "X' or chainId ne '", LOG_ID);
  const odata = client.seen.filter((s) => s.path.startsWith('/sap/opu/odata/sap/BW4_PCM_SRV/'));
  assert.ok(odata.length >= 1);
  for (const s of odata) {
    assert.equal(s.params.get('$filter'), `chainId eq 'X'' or chainId ne ''' and logId eq '${LOG_ID}'`);
  }
});

test('bw_list_process_chain_runs: apici in chain e status raddoppiati', async () => {
  const client = fakeClient();
  await bwListProcessChainRuns(client, "A'B", undefined, undefined, "G' or '1' eq '1");
  const s = client.seen.find((x) => x.path.endsWith('/Rv_C_PcmLog'));
  assert.equal(s.params.get('$filter'), "chainId eq 'A''B' and status eq 'G'' or ''1'' eq ''1'");
});

test('bw_get_process_chain_run_detail: valori reali, filtro identico a prima', async () => {
  const client = fakeClient();
  await bwGetProcessChainRunDetail(client, 'ZPC_LOAD_01', LOG_ID);
  const s = client.seen.find((x) => x.path.endsWith('/ChainProcessSet'));
  assert.equal(s.params.get('$filter'), `chainId eq 'ZPC_LOAD_01' and logId eq '${LOG_ID}'`);
});
