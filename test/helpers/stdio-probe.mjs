// initialize + tools/list via stdio, poi le richieste in `calls` (JSON-RPC, una alla volta).
// Nessun contatto con SAP: ambiente senza BW_* e BW_PLATFORM=bw4, che salta la rilevazione.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const entry = path.join(root, 'dist', 'stdio.js');

export function cleanEnv(extra) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^BW_/i.test(k) || /^(HTTPS?|NO)_PROXY$/i.test(k)) continue;
    env[k] = v;
  }
  return { ...env, BW_PLATFORM: 'bw4', ...extra };
}

/** `calls`: [{ method, params }]. Restituisce { init, tools, results, stderr } con le risposte JSON-RPC intere. */
export function probe(extraEnv, calls = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entry], { env: cleanEnv(extraEnv), stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '';
    let stderr = '';
    let init;
    let tools;
    const results = [];
    const timer = setTimeout(() => { child.kill(); reject(new Error('timeout')); }, 20000);
    const send = (msg) => child.stdin.write(JSON.stringify(msg) + '\n');
    const done = () => { clearTimeout(timer); child.stdin.end(); child.kill(); resolve({ init, tools, results, stderr }); };
    const next = () => {
      const i = results.length;
      if (i >= calls.length) return done();
      send({ jsonrpc: '2.0', id: 100 + i, method: calls[i].method, params: calls[i].params ?? {} });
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
          next();
        } else if (msg.id >= 100) {
          results.push(msg);
          next();
        }
      }
    });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    send({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } },
    });
  });
}
