// Segmenti di path presi dall'input (DIF-10, parte BW, red team del 13/11), offline: un client
// finto registra ogni richiesta. Un valore fuori classe deve essere rifiutato PRIMA della rete,
// cioè senza nessuna richiesta registrata; un valore legittimo deve arrivare al path giusto.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  bwPreviewDatasource,
  bwGetDatasource,
  bwGetSourceSystem,
  bwListDatasources,
  bwListSourceSystems,
  bwListRemoteEntities,
} from '../dist/tools/datasource.js';
import { bwListContents } from '../dist/tools/repository.js';
import { bwGetRequest } from '../dist/tools/request_monitor.js';
import { bwGetDataflow } from '../dist/tools/dataflow.js';

const STOP = 'STOP: richiesta registrata';

/**
 * Client finto. Con `preview` risponde come il BW a una preview di DataSource (struttura con un
 * campo, poi `rows` righe); senza, registra la richiesta e lancia STOP.
 */
function fakeClient({ preview = false } = {}) {
  const seen = [];
  const record = (method, url) => {
    seen.push({ method, url, resolved: new URL(url, 'https://bw.example').pathname });
  };
  const structure =
    '<rsds:dataSource><segment ID="0001"><field name="F1"><fieldProperties position="1"/></field></segment></rsds:dataSource>';
  return {
    seen,
    async get(url) {
      record('GET', url);
      if (preview) return { body: structure, headers: {} };
      throw new Error(STOP);
    },
    async rawGet(url) {
      record('GET', url);
      throw new Error(STOP);
    },
    async getCsrfToken() { return 'tok'; },
    clearCsrfToken() {},
    async rawPost(url) {
      record('POST', url);
      if (!preview) throw new Error(STOP);
      const n = Number(new URL(url, 'https://bw.example').searchParams.get('records'));
      const rows = Array.from({ length: n }, (_, i) => [`R${i}`]);
      const content = Buffer.from(JSON.stringify({ T_DATA_0001: rows })).toString('base64');
      return { body: `<x><simpleParams content="${content}"/></x>`, headers: {} };
    },
  };
}

const CATTIVI = [
  '../../../bc/adt/oo/classes',
  '..',
  'LSYS/../X',
  'LSYS?x=1',
  'LSYS#frag',
  'LSYS%2F..',
  'LSYS X',
  'LSYS-1',
  'ÀLSYS',
  'ABCDEFGHIJK', // 11 caratteri: il nome logico è CHAR 10
  '',
  '   ',
];

// ── source_system ────────────────────────────────────────────────────────────────────────

for (const ss of CATTIVI) {
  test(`bw_preview_datasource: source_system ${JSON.stringify(ss)} rifiutato prima della rete`, async () => {
    const client = fakeClient({ preview: true });
    await assert.rejects(() => bwPreviewDatasource(client, 'DS_X', ss, 5), /source_system/);
    assert.deepEqual(client.seen, [], 'nessuna richiesta deve partire');
  });
}

test('source_system fuori classe rifiutato anche nelle altre letture che lo mettono nel path', async () => {
  const calls = [
    (c, ss) => bwGetDatasource(c, 'DS_X', ss),
    (c, ss) => bwGetSourceSystem(c, ss),
    (c, ss) => bwListDatasources(c, ss),
    (c, ss) => bwListRemoteEntities(c, ss),
    (c, ss) => bwGetDataflow(c, 'DS_X', 'RSDS', ss, 'both', 1, 'text'),
  ];
  for (const call of calls) {
    for (const ss of ['../../../bc/adt/x', 'LSYS/..', 'LSYS?a=b']) {
      const client = fakeClient();
      await assert.rejects(() => call(client, ss), /source_system/, `${call} con ${ss}`);
      assert.deepEqual(client.seen, [], `${call} con ${ss}: nessuna richiesta`);
    }
  }
});

test('source_system legittimo: maiuscolo o minuscolo, con cifre e underscore, arriva al path giusto', async () => {
  const client = fakeClient({ preview: true });
  const out = await bwPreviewDatasource(client, 'DS_X', 'ecc_clnt10', 3);
  assert.equal(client.seen[0].resolved, '/sap/bw/modeling/rsds/ds_x/ECC_CLNT10/m');
  assert.equal(client.seen[1].resolved, '/sap/bw/modeling/rsdsint/dataprev/DS_X/ECC_CLNT10');
  assert.match(out, /Source System: ECC_CLNT10/);

  const c2 = fakeClient();
  await assert.rejects(() => bwGetSourceSystem(c2, 'PC_FILE'), new RegExp(STOP));
  assert.equal(c2.seen[0].resolved, '/sap/bw/modeling/lsys/pc_file/a');

  const c3 = fakeClient();
  await assert.rejects(() => bwGetDatasource(c3, '/NS/DS', 'Q01CLNT100'), new RegExp(STOP));
  assert.equal(c3.seen[0].resolved, '/sap/bw/modeling/rsds/%24NS%24DS/Q01CLNT100/m');
});

// ── records ──────────────────────────────────────────────────────────────────────────────

test('bw_preview_datasource: records=100000 ridotto a 100, e la risposta lo dice', async () => {
  const client = fakeClient({ preview: true });
  const out = await bwPreviewDatasource(client, 'DS_X', 'LSYS', 100000);
  const post = client.seen.find((s) => s.method === 'POST');
  assert.equal(new URL(post.url, 'https://bw.example').searchParams.get('records'), '100');
  assert.match(out, /requested: 100000, reduced to the maximum of 100/);
});

test('bw_preview_datasource: senza records il default è basso (10)', async () => {
  const client = fakeClient({ preview: true });
  const out = await bwPreviewDatasource(client, 'DS_X', 'LSYS');
  const post = client.seen.find((s) => s.method === 'POST');
  assert.equal(new URL(post.url, 'https://bw.example').searchParams.get('records'), '10');
  assert.match(out, /Records: 10 \(requested: 10\)/);
});

test('bw_preview_datasource: records 100 passa così com\'è', async () => {
  const client = fakeClient({ preview: true });
  await bwPreviewDatasource(client, 'DS_X', 'LSYS', 100);
  const post = client.seen.find((s) => s.method === 'POST');
  assert.equal(new URL(post.url, 'https://bw.example').searchParams.get('records'), '100');
});

for (const r of [0, -5, 1.5, 'abc', '10&external=false', Number.NaN]) {
  test(`bw_preview_datasource: records ${JSON.stringify(r)} rifiutato prima della rete`, async () => {
    const client = fakeClient({ preview: true });
    await assert.rejects(() => bwPreviewDatasource(client, 'DS_X', 'LSYS', r), /records/);
    assert.deepEqual(client.seen, []);
  });
}

// ── source_system_type, storage, path del repository ────────────────────────────────────

test('bw_list_source_systems: source_system_type fuori classe rifiutato, ODP_SAP accettato', async () => {
  for (const t of ['../../bc/adt', 'ODP?x', 'ODP/..']) {
    const client = fakeClient();
    await assert.rejects(() => bwListSourceSystems(client, t), /source_system_type/);
    assert.deepEqual(client.seen, []);
  }
  const client = fakeClient();
  await assert.rejects(() => bwListSourceSystems(client, 'odp_sap'), new RegExp(STOP));
  assert.equal(client.seen[0].resolved, '/sap/bw/modeling/repo/datasourcestructure/ssys/odp_sap');
});

test('bw_get_request: storage fuori classe rifiutato, ATTE accettato', async () => {
  const tsn = '20250101120000000001000';
  for (const s of ['../../system', 'aq/..', 'AQ?x=1', 'AQ#']) {
    const client = fakeClient();
    await assert.rejects(() => bwGetRequest(client, tsn, s), /storage/);
    assert.deepEqual(client.seen, []);
  }
  const client = fakeClient();
  await bwGetRequest(client, tsn, 'ATTE').catch(() => {});
  assert.ok(client.seen.some((s) => s.resolved === `/sap/bc/http/sap/bw4/v1/manage/requests/${tsn}/atte`));
  // Le letture che portano lo storage restano sotto manage/ (dopo c'è il fallback legittimo su datapreview).
  assert.ok(client.seen.filter((s) => s.method === 'GET').every((s) => s.resolved.startsWith('/sap/bc/http/sap/bw4/v1/manage/')));
});

test('bw_list_contents: un path che risale o taglia la URL è rifiutato, un children_path no', async () => {
  for (const p of ['../../../bc/adt', 'infoareas/../../..', 'a/%2e%2e/b', 'a/%2E%2E', 'a?x=1', 'a#b', 'a\\..\\b', 'a//b', 'a/%2fb']) {
    const client = fakeClient();
    await assert.rejects(() => bwListContents(client, p), /not a repository path/, p);
    assert.deepEqual(client.seen, [], p);
  }
  for (const [p, expected] of [
    ['/', '/sap/bw/modeling/repo/infoproviderstructure'],
    ['', '/sap/bw/modeling/repo/infoproviderstructure'],
    ['/AREA/MCPBW/', '/sap/bw/modeling/repo/infoproviderstructure/area/mcpbw'],
    ['area/$ns$area/adso', '/sap/bw/modeling/repo/infoproviderstructure/area/$ns$area/adso'],
  ]) {
    const client = fakeClient();
    await assert.rejects(() => bwListContents(client, p), new RegExp(STOP), p);
    assert.equal(client.seen[0].resolved, expected, p);
  }
});
