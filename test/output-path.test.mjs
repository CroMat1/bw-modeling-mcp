// output_path su bw_simulate_dtp e bw_query_flat, offline: client finto, file in una cartella temporanea.
// Le regole sono quelle del server DSP (tools/_su_file.py, client/_percorsi.py): radice obbligatoria, solo .json,
// niente uscite dalla radice, niente segmenti nascosti, nessuna sovrascrittura di un file non nostro, ambiente
// dichiarato, tutto controllato prima di BW; un STOP non scrive niente.
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { bwSimulateDtp, bwSimulateDtpTool, simulationSummary } from '../dist/tools/dtp_simulation.js';
import { bwQueryFlatTool } from '../dist/tools/query_api.js';
import {
  ENVIRONMENT_ENV,
  OUTPUT_ROOT_ENV,
  OutputPathError,
  admittedOutputPath,
  outputEnvironment,
  resetWrittenRegistry,
} from '../dist/tools/output_file.js';
import { isReadOnlyTool, readOnlyRefusal } from '../dist/scopes.js';
import { probe } from './helpers/stdio-probe.mjs';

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
const ROWS = [
  { '/BIC/ZKEY': 'K1', CALMONTH: '202601', AMOUNT: '10.50' },
  { '/BIC/ZKEY': 'K2', CALMONTH: '202601', AMOUNT: '7.25' },
];
const ARGS = {
  dtp_name: 'DTP_00O2TEST',
  filters: [{ field: 'CALMONTH', option: 'BT', low: '202601', high: '202612' }],
  post_filter: { columns: ['ZKEY'], keys: [['K1'], ['K2']] },
  target_keys: ['ZKEY'],
};

const temporanee = [];
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temporanee.push(dir);
  return dir;
}
after(() => {
  for (const d of temporanee) fs.rmSync(d, { recursive: true, force: true });
});

/** Una radice nuova per ogni test, con il suo ambiente. `real` e' la radice risolta (nomi lunghi, niente 8.3). */
function sandbox(extra = {}) {
  const dir = tempDir('bw-out-');
  const real = fs.realpathSync.native(dir);
  return { dir, real, env: { [OUTPUT_ROOT_ENV]: dir, [ENVIRONMENT_ENV]: 'prod', BW_MCP_SERVER_NAME: 'esempio-bw4-modeling', ...extra } };
}

const sha = (buf) => createHash('sha256').update(buf).digest('hex');

async function refused(promise, pattern) {
  await assert.rejects(promise, (err) => {
    assert.ok(err instanceof OutputPathError, `atteso OutputPathError, arrivato: ${err}`);
    assert.match(err.message, pattern);
    return true;
  });
}

beforeEach(() => resetWrittenRegistry());

test('caso felice: la busta su file, nel contesto solo percorso, sha256, conteggi, colonne ed esito', async () => {
  const { real, env } = sandbox({ BW_MCP_SYSTEM_LABEL: 'BW4 test' });
  const c = fakeClient(() => ({ body: steps(...ROWS) }));
  const args = { ...ARGS, output_path: 'golden/bw.json' };
  const summary = JSON.parse(await bwSimulateDtpTool(c, args, { env }));
  const file = path.join(real, 'golden', 'bw.json');

  assert.equal(summary.written, true);
  assert.equal(summary.output_path, file);
  const bytes = fs.readFileSync(file);
  assert.equal(summary.bytes, bytes.length);
  assert.equal(summary.sha256, sha(bytes));
  assert.equal(summary.tool, 'bw_simulate_dtp');
  assert.equal(summary.environment, 'prod');
  assert.equal(summary.VERDICT, 'OK');
  assert.equal(summary.n_rows, 2);
  assert.equal(summary.n_columns, 3);
  assert.deepEqual(summary.columns, ['/BIC/ZKEY', 'CALMONTH', 'AMOUNT']);
  assert.equal(summary.grain.degraded, false);
  assert.equal(summary.truncated, false);
  // mai le righe nel contesto
  assert.ok(!('rows' in summary));
  assert.doesNotMatch(JSON.stringify(summary), /10\.50|7\.25/);

  const doc = JSON.parse(bytes.toString('utf8'));
  assert.deepEqual(Object.keys(doc), ['lettura', 'risposta']);
  const l = doc.lettura;
  assert.deepEqual(Object.keys(l), ['server', 'versione_server', 'sistema', 'tool', 'environment', 'argomenti', 'quando', 'trascritta']);
  assert.equal(l.server, 'esempio-bw4-modeling');
  assert.match(l.versione_server, /^\d+\.\d+\.\d+/);
  assert.equal(l.sistema, 'BW4 test');
  assert.equal(l.tool, 'bw_simulate_dtp');
  assert.equal(l.environment, 'prod');
  assert.deepEqual(l.argomenti, args, 'argomenti interi, come li ha ricevuti il tool');
  assert.match(l.quando, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+00:00$/);
  assert.equal(l.trascritta, false);

  // risposta = la stessa risposta inline, intera
  const inline = JSON.parse(await bwSimulateDtp(fakeClient(() => ({ body: steps(...ROWS) })), ARGS));
  const { generated_at: g1, ...a } = doc.risposta;
  const { generated_at: g2, ...b } = inline;
  assert.deepEqual(a, b);
  assert.ok(g1 && g2);
  assert.deepEqual(doc.risposta.rows, ROWS);
  assert.deepEqual(simulationSummary(doc.risposta).columns, summary.columns);
  // una sola richiesta a BW, la simulazione
  assert.equal(c.seen.length, 1);
});

test('percorso assoluto dentro la radice e cartelle mancanti create; senza output_path la risposta resta inline', async () => {
  const { real, env } = sandbox();
  const target = path.join(real, 'a', 'b', 'c.json');
  const summary = JSON.parse(await bwSimulateDtpTool(fakeClient(() => ({ body: steps(...ROWS) })), { ...ARGS, output_path: target }, { env }));
  assert.equal(summary.output_path, target);
  assert.ok(fs.existsSync(target));
  const inline = JSON.parse(await bwSimulateDtpTool(fakeClient(() => ({ body: steps(...ROWS) })), ARGS, { env }));
  assert.deepEqual(inline.rows, ROWS);
  assert.ok(!('written' in inline));
});

test('radice mancante: rifiuto leggibile, nessuna richiesta a BW', async () => {
  const c = fakeClient(() => ({ body: steps(...ROWS) }));
  await refused(bwSimulateDtpTool(c, { ...ARGS, output_path: 'bw.json' }, { env: { [ENVIRONMENT_ENV]: 'prod' } }), /BW_OUTPUT_ROOT not set/);
  await refused(bwSimulateDtpTool(c, { ...ARGS, output_path: 'bw.json' }, { env: { [OUTPUT_ROOT_ENV]: '  ', [ENVIRONMENT_ENV]: 'prod' } }), /BW_OUTPUT_ROOT not set/);
  assert.equal(c.seen.length, 0);
});

test('ambiente mancante o non valido: rifiuto, nessuna richiesta a BW', async () => {
  const { env } = sandbox();
  const c = fakeClient(() => ({ body: steps(...ROWS) }));
  const { [ENVIRONMENT_ENV]: _drop, ...noEnv } = env;
  await refused(bwSimulateDtpTool(c, { ...ARGS, output_path: 'bw.json' }, { env: noEnv }), /BW_ENVIRONMENT is not set/);
  await refused(bwSimulateDtpTool(c, { ...ARGS, output_path: 'bw.json' }, { env: { ...env, [ENVIRONMENT_ENV]: 'prod; rm' } }), /short name/);
  assert.equal(c.seen.length, 0);
  assert.equal(outputEnvironment({ [ENVIRONMENT_ENV]: ' PROD ' }), 'prod');
});

test('fuori dalla radice: assoluto altrove, "..", collegamento che porta fuori; nessuna richiesta a BW', async () => {
  const { dir, real, env } = sandbox();
  const outside = tempDir('bw-fuori-');
  const c = fakeClient(() => ({ body: steps(...ROWS) }));
  await refused(bwSimulateDtpTool(c, { ...ARGS, output_path: path.join(outside, 'bw.json') }, { env }), /outside the admitted root/);
  await refused(bwSimulateDtpTool(c, { ...ARGS, output_path: '../bw.json' }, { env }), /contains "\.\."/);
  await refused(bwSimulateDtpTool(c, { ...ARGS, output_path: 'golden/../../bw.json' }, { env }), /contains "\.\."/);
  await refused(bwSimulateDtpTool(c, { ...ARGS, output_path: 'golden\\..\\bw.json' }, { env }), /contains "\.\."/);
  // un collegamento dentro la radice che porta fuori (junction su Windows: non chiede privilegi)
  fs.symlinkSync(outside, path.join(dir, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  await refused(bwSimulateDtpTool(c, { ...ARGS, output_path: 'link/bw.json' }, { env }), /outside the admitted root/);
  await refused(bwSimulateDtpTool(c, { ...ARGS, output_path: path.join(real, 'link', 'bw.json') }, { env }), /outside the admitted root/);
  assert.equal(c.seen.length, 0);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('estensione sbagliata, segmenti nascosti, stream NTFS, cartella, vuoto: rifiutati', async () => {
  const { dir, env } = sandbox();
  const c = fakeClient(() => ({ body: steps(...ROWS) }));
  for (const bad of ['bw.csv', 'bw.json.txt', 'bw', 'golden/bw.JSONL']) {
    await refused(bwSimulateDtpTool(c, { ...ARGS, output_path: bad }, { env }), /must end in \.json/);
  }
  for (const bad of ['.claude/settings.json', '.mcp.json', 'golden/.git/x.json']) {
    await refused(bwSimulateDtpTool(c, { ...ARGS, output_path: bad }, { env }), /starts with "\."/);
  }
  await refused(bwSimulateDtpTool(c, { ...ARGS, output_path: 'golden/bw.json:x.json' }, { env }), /":"/);
  fs.mkdirSync(path.join(dir, 'cartella.json'));
  await refused(bwSimulateDtpTool(c, { ...ARGS, output_path: 'cartella.json' }, { env }), /is a folder/);
  for (const bad of ['', '   ', 42]) {
    await refused(bwSimulateDtpTool(c, { ...ARGS, output_path: bad }, { env }), /empty or not a string/);
  }
  assert.equal(c.seen.length, 0);
  // `.xxx` nella radice stessa non conta (come `sphera/.sphera/lavori`)
  const hiddenRoot = path.join(dir, '.sphera', 'lavori');
  assert.match(admittedOutputPath('X/bw.json', { env: { [OUTPUT_ROOT_ENV]: hiddenRoot } }), /[\\/]\.sphera[\\/]lavori[\\/]X[\\/]bw\.json$/);
});

test('sovrascrittura: un file non nostro mai; uno scritto da questo processo si', async () => {
  const { real, env } = sandbox();
  const theirs = path.join(real, 'theirs.json');
  fs.writeFileSync(theirs, '{"di":"altri"}');
  const c = fakeClient(() => ({ body: steps(...ROWS) }));
  await refused(bwSimulateDtpTool(c, { ...ARGS, output_path: 'theirs.json' }, { env }), /already exists and this server did not write it/);
  assert.equal(fs.readFileSync(theirs, 'utf8'), '{"di":"altri"}');
  assert.equal(c.seen.length, 0);

  const first = JSON.parse(await bwSimulateDtpTool(c, { ...ARGS, output_path: 'mine.json' }, { env }));
  const second = JSON.parse(await bwSimulateDtpTool(fakeClient(() => ({ body: steps(ROWS[0]) })), { ...ARGS, post_filter: undefined, output_path: 'mine.json' }, { env }));
  assert.equal(second.output_path, first.output_path);
  assert.equal(second.n_rows, 1);
  assert.equal(JSON.parse(fs.readFileSync(first.output_path, 'utf8')).risposta.n_rows, 1);
  // dopo un riavvio (registro vuoto) lo stesso file non e' piu' nostro
  resetWrittenRegistry();
  await refused(bwSimulateDtpTool(c, { ...ARGS, output_path: 'mine.json' }, { env }), /already exists/);
});

test('un guardiano che ferma: l\'errore col suo motivo, nessun file', async () => {
  const { real, env } = sandbox();
  const cases = [
    [fakeClient(() => ({ body: steps() })), { dtp_name: 'DTP_X', filters: [{ field: 'K', option: 'EQ', low: '1' }] }, 'STOP_FILTER_NOT_HONOURED'],
    [fakeClient(() => ({ body: steps(...Array.from({ length: 30 }, (_, i) => ({ ZKEY: `K${i}` }))) })), { dtp_name: 'DTP_X', filters: ARGS.filters, max_rows: 10 }, 'STOP_PERIMETER_TOO_LARGE'],
    [fakeClient(() => ({ body: steps({ ZKEY: 'A', V: 1 }, { ZKEY: 'A', V: 2 }) })), { dtp_name: 'DTP_X', filters: ARGS.filters, target_keys: ['ZKEY'] }, 'STOP_TARGET_GRAIN_NOT_HONOURED'],
    [fakeClient(() => ({ body: steps({ ZKEY: 'A' }) })), { dtp_name: 'DTP_X', filters: ARGS.filters, post_filter: { columns: ['NOPE'], keys: [['A']] } }, 'STOP_FILTER_NOT_HONOURED'],
    [fakeClient(() => ({ status: 404, body: 'x' })), { dtp_name: 'DTP_X', filters: ARGS.filters }, 'STOP_SERVICE_NOT_FOUND'],
  ];
  for (const [c, args, verdict] of cases) {
    await assert.rejects(bwSimulateDtpTool(c, { ...args, output_path: `stop/${verdict}.json` }, { env }), (err) => {
      assert.equal(JSON.parse(err.message).VERDICT, verdict);
      return true;
    });
  }
  // la cartella non e' nemmeno creata: il percorso si controlla prima, si scrive solo dopo una risposta buona
  assert.deepEqual(fs.readdirSync(real), []);
});

test('PARTIAL e DEGRADED_GRAIN_ALLOWED: il file c\'e\' con il suo esito, truncated per il taglio', async () => {
  const { env } = sandbox();
  const partial = JSON.parse(await bwSimulateDtpTool(
    fakeClient(() => ({ body: { steps: [{ data: [{ K: 1 }, { K: 2 }] }] } })),
    { dtp_name: 'DTP_X', filters: ARGS.filters, max_rows_per_step: 2, output_path: 'p.json' }, { env },
  ));
  assert.equal(partial.VERDICT, 'PARTIAL_MAX_ROWS_PER_STEP');
  assert.equal(partial.truncated, true);
  assert.match(partial.why, /not a golden/);
  assert.equal(JSON.parse(fs.readFileSync(partial.output_path, 'utf8')).risposta.truncated, true);
  const degraded = JSON.parse(await bwSimulateDtpTool(
    fakeClient(() => ({ body: steps({ ZKEY: 'A', V: 1 }, { ZKEY: 'A', V: 2 }) })),
    { dtp_name: 'DTP_X', filters: ARGS.filters, target_keys: ['ZKEY'], allow_degraded_grain: true, output_path: 'd.json' }, { env },
  ));
  assert.equal(degraded.VERDICT, 'DEGRADED_GRAIN_ALLOWED');
  assert.deepEqual(degraded.grain.reasons, ['MULTI_ROW_PER_TARGET_KEY']);
});

test('server remoto (HTTP o Cloud Foundry): rifiuto, nessuna richiesta', async () => {
  const { env } = sandbox();
  const c = fakeClient(() => ({ body: steps(...ROWS) }));
  await refused(bwSimulateDtpTool(c, { ...ARGS, output_path: 'bw.json' }, { env, remote: true }), /running remotely/);
  await refused(bwSimulateDtpTool(c, { ...ARGS, output_path: 'bw.json' }, { env: { ...env, VCAP_APPLICATION: '{}' } }), /running remotely/);
  assert.equal(c.seen.length, 0);
});

test('sola lettura: scrivere un file locale non e\' una scrittura su BW', () => {
  assert.equal(isReadOnlyTool('bw_simulate_dtp'), true);
  assert.equal(isReadOnlyTool('bw_query_flat'), true);
  for (const mode of ['focused', 'full']) {
    assert.equal(readOnlyRefusal('bw_simulate_dtp', { ...ARGS, output_path: 'bw.json' }, mode, true), undefined);
  }
  assert.equal(readOnlyRefusal('bw_query_data', { operation: 'flat', query: 'ZQ', output_path: 'q.json' }, 'focused', true), undefined);
});

test('bw_query_flat: la busta con data e totals su file, nel contesto conteggi, colonne e avvisi', async () => {
  const { real, env } = sandbox();
  const answer = {
    hasData: true, errorCode: '', rowCount: 3, offset: 0, limit: 1000,
    data: [
      { '0CALMONTH_DisplayKey': '01.2026', QvCell1Value: 5 },
      { '0CALMONTH_DisplayKey': '02.2026', QvCell1Value: 6 },
      { '0CALMONTH_DisplayKey': 'Overall Result', QvCell1Value: 11 },
    ],
    measures: [{ name: 'AMOUNT', fieldPrefix: 'QvCell1' }],
  };
  const c = fakeClient(() => ({ body: answer }));
  const args = { query: 'ZQ_TEST', rows: ['0CALMONTH'], output_path: 'q/flat.json' };
  const summary = JSON.parse(await bwQueryFlatTool(c, args, { env }));
  assert.equal(summary.output_path, path.join(real, 'q', 'flat.json'));
  assert.equal(summary.tool, 'bw_query_flat');
  assert.equal(summary.VERDICT, 'OK');
  assert.equal(summary.n_rows, 2);
  assert.equal(summary.n_totals, 1);
  assert.deepEqual(summary.columns, ['0CALMONTH_DisplayKey', 'QvCell1Value']);
  assert.deepEqual(summary.measures, [{ name: 'AMOUNT', fieldPrefix: 'QvCell1' }]);
  assert.equal(summary.provenance.truncated, false);
  assert.ok(!('data' in summary) && !('totals' in summary));
  const doc = JSON.parse(fs.readFileSync(summary.output_path, 'utf8'));
  assert.equal(doc.lettura.tool, 'bw_query_flat');
  assert.deepEqual(doc.lettura.argomenti, args);
  assert.equal(doc.risposta.data.length, 2);
  assert.equal(doc.risposta.totals.length, 1);
  // un percorso sbagliato non costa la query
  const c2 = fakeClient(() => ({ body: answer }));
  await refused(bwQueryFlatTool(c2, { ...args, output_path: 'q/flat.txt' }, { env }), /must end in \.json/);
  assert.equal(c2.seen.length, 0);
});

// ── stdio, con un finto servizio HTTP locale (nessun sistema SAP) ──────────────

/** Un servizio HTTP su 127.0.0.1 che registra le richieste e risponde alla simulazione con due righe. */
function fakeBw() {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url });
      if (req.method === 'POST' && req.url.startsWith('/sap/bc/zbw_dtp_sim')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(steps(...ROWS)));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not here');
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, seen, url: `http://127.0.0.1:${server.address().port}` })));
}

test('stdio, focused, sola lettura: output_path nello schema, file scritto, rifiuti prima di BW', async () => {
  const bw = await fakeBw();
  const { real, env } = sandbox();
  // credenziali finte per un servizio finto locale
  const base = { BW_URL: bw.url, BW_USER: 'test', BW_PASSWORD: 'test', BW_CLIENT: '100', BW_SESSION_CLOSE: 'off' };
  try {
    const { tools, results } = await probe({ ...base, ...env }, [
      { method: 'tools/call', params: { name: 'bw_simulate_dtp', arguments: { ...ARGS, output_path: 'stdio/bw.json' } } },
      { method: 'tools/call', params: { name: 'bw_query_data', arguments: { operation: 'run', comp_id: 'ZQ', output_path: 'q.json' } } },
    ]);
    const sim = tools.find((t) => t.name === 'bw_simulate_dtp');
    assert.equal(sim.annotations.readOnlyHint, true);
    assert.equal(sim.inputSchema.properties.output_path.type, 'string');
    const q = tools.find((t) => t.name === 'bw_query_data');
    assert.match(q.inputSchema.properties.output_path.description, /\[flat\]/);

    const out = JSON.parse(results[0].result.content[0].text);
    assert.ok(!results[0].result.isError, results[0].result.content[0].text);
    assert.equal(out.output_path, path.join(real, 'stdio', 'bw.json'));
    assert.equal(out.n_rows, 2);
    const doc = JSON.parse(fs.readFileSync(out.output_path, 'utf8'));
    assert.equal(doc.lettura.server, 'esempio-bw4-modeling');
    assert.deepEqual(doc.risposta.rows, ROWS);

    assert.equal(results[1].result.isError, true);
    assert.match(results[1].result.content[0].text, /output_path is not supported by bw_query_data/);
    assert.ok(!bw.seen.some((r) => r.url.startsWith('/sap/bw/modeling/comp/reporting')));
  } finally {
    bw.server.close();
  }

  // senza radice: rifiuto, e al servizio di simulazione non arriva nessuna POST
  const bw2 = await fakeBw();
  try {
    const { results } = await probe({ ...base, BW_URL: bw2.url, [ENVIRONMENT_ENV]: 'prod' }, [
      { method: 'tools/call', params: { name: 'bw_simulate_dtp', arguments: { ...ARGS, output_path: 'bw.json' } } },
    ]);
    assert.equal(results[0].result.isError, true);
    assert.match(results[0].result.content[0].text, /BW_OUTPUT_ROOT not set/);
    assert.doesNotMatch(results[0].result.content[0].text, /read-only mode/);
    assert.ok(!bw2.seen.some((r) => r.url.startsWith('/sap/bc/zbw_dtp_sim')), JSON.stringify(bw2.seen));
  } finally {
    bw2.server.close();
  }
});
