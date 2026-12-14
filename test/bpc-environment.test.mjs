// Merge di upstream v2.3 (12/12/2026): i tool BPF di upstream chiamano `environment` l'ambiente BPC (Appset_id),
// che in questo fork e' il sistema BW della chiamata (dev | prod). Il catalogo lo espone come `bpc_environment` e
// handleToolCall lo restituisce al codice BPF come `environment`. Nessun sistema SAP: un finto BW su 127.0.0.1 che
// risponde all'InA con una lista vuota e registra i corpi delle richieste.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { probe } from './helpers/stdio-probe.mjs';

function fakeBw() {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, body });
      if (String(req.headers['x-csrf-token'] ?? '').toLowerCase() === 'fetch') {
        res.writeHead(200, { 'Content-Type': 'text/plain', 'x-csrf-token': 'tok' });
        res.end('');
        return;
      }
      if (req.method === 'POST' && req.url.startsWith('/sap/bw/ina/GetResponse')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ Data: [] }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not here');
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, seen, url: `http://127.0.0.1:${server.address().port}` })));
}

const inaBodies = (seen) => seen.filter((r) => r.method === 'POST' && r.url.startsWith('/sap/bw/ina/')).map((r) => JSON.parse(r.body));

test('BPF: lo schema ha bpc_environment (obbligatorio) e environment resta il sistema BW', async () => {
  const { tools } = await probe({ BW_TOOL_MODE: 'full', BW_DEV_URL: 'http://dev.invalid:1', BW_DEV_USER: 'u', BW_DEV_PASSWORD: 'p', BW_DEV_READ_ONLY: '0' });
  const bpf = tools.filter((t) => /_bpf_/.test(t.name));
  // bw_get_bpf_report_variables legge un workbook o una query, senza ambiente BPC.
  const withBpc = bpf.filter((t) => t.inputSchema.properties.bpc_environment);
  assert.ok(withBpc.length >= 30, `tool BPF con bpc_environment: ${withBpc.length}`);
  for (const t of withBpc) {
    assert.ok(t.inputSchema.required.includes('bpc_environment'), `${t.name}: bpc_environment non obbligatorio`);
    assert.match(t.inputSchema.properties.bpc_environment.description, /BPC environment/, t.name);
  }
  for (const t of tools) {
    assert.ok(!(t.inputSchema.required ?? []).includes('environment'), `${t.name}: environment obbligatorio`);
    // l'alias DEV (dev-ops.ts) ha l'ambiente fisso, come gli alias PROD: niente parametro environment
    if (t.name === 'bw_dev_delete_request') { assert.equal(t.inputSchema.properties.environment, undefined); continue; }
    assert.deepEqual(t.inputSchema.properties.environment.enum, ['dev', 'prod'], t.name);
  }
});

test('BPF in focused: bw_find porta bpc_environment, e bw_describe lo nomina', async () => {
  const { tools, results } = await probe({ BW_DEV_URL: 'http://dev.invalid:1', BW_DEV_USER: 'u', BW_DEV_PASSWORD: 'p' }, [
    { method: 'tools/call', params: { name: 'bw_describe', arguments: { tool: 'bw_find', operation: 'bpf_templates' } } },
  ]);
  const find = tools.find((t) => t.name === 'bw_find');
  assert.ok(find.inputSchema.properties.bpc_environment, 'bw_find senza bpc_environment');
  assert.deepEqual(find.inputSchema.properties.environment.enum, ['dev', 'prod']);
  const text = results[0].result.content.map((c) => c.text).join('\n');
  assert.match(text, /bpc_environment/);
});

test('stdio: bw_list_bpf_templates manda l\'ambiente BPC come Appset_id e va sul sistema scelto con environment', async () => {
  const dev = await fakeBw();
  try {
    const env = { BW_TOOL_MODE: 'full', BW_SESSION_CLOSE: 'off', BW_DEV_URL: dev.url, BW_DEV_USER: 'u', BW_DEV_PASSWORD: 'p' };
    const { results } = await probe(env, [
      { method: 'tools/call', params: { name: 'bw_list_bpf_templates', arguments: { environment: 'dev', bpc_environment: 'MYENV' } } },
      { method: 'tools/call', params: { name: 'bw_list_bpf_templates', arguments: { environment: 'dev' } } },
    ]);
    const [full, missing] = results;
    assert.ok(!full.error, JSON.stringify(full.error));
    assert.notEqual(full.result.isError, true, full.result.content?.[0]?.text);
    const bodies = inaBodies(dev.seen);
    assert.equal(bodies[0]?.Analytics?.Modeling?.Appset_id, 'MYENV', JSON.stringify(bodies));
    assert.equal(bodies[0].Analytics.Modeling.Action, 'LIST');
    // senza bpc_environment: rifiuto dello schema, nessuna richiesta InA in piu'
    assert.equal(missing.result.isError, true);
    assert.match(missing.result.content[0].text, /bpc_environment/);
    assert.equal(inaBodies(dev.seen).length, 1);
  } finally {
    dev.server.close();
  }
});

test('stdio focused: bw_find bpf_templates passa bpc_environment al membro', async () => {
  const dev = await fakeBw();
  try {
    const env = { BW_SESSION_CLOSE: 'off', BW_DEV_URL: dev.url, BW_DEV_USER: 'u', BW_DEV_PASSWORD: 'p' };
    const { results } = await probe(env, [
      { method: 'tools/call', params: { name: 'bw_find', arguments: { operation: 'bpf_templates', bpc_environment: 'OTHERENV' } } },
    ]);
    assert.notEqual(results[0].result?.isError, true, JSON.stringify(results[0]));
    assert.equal(inaBodies(dev.seen)[0]?.Analytics?.Modeling?.Appset_id, 'OTHERENV');
  } finally {
    dev.server.close();
  }
});
