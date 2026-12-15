// bw_delete su un oggetto che non esiste. Dal vivo su BW bridge DEV il 15/12/2026: lock e DELETE di
// un'InfoArea inesistente rispondono 200 e bw_delete diceva success:true. Ora una lettura dello stesso
// oggetto viene prima del lock: un 404 «does not exist» ferma tutto, senza lock e senza DELETE.
// Nessun sistema SAP: un finto BW su 127.0.0.1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const { BwClient } = await import(pathToFileURL(path.join(root, 'dist', 'bw-client.js')).href);
const { bwDelete } = await import(pathToFileURL(path.join(root, 'dist', 'tools', 'delete.js')).href);

async function fakeBw({ exists, readStatus }) {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    for await (const _ of req);
    const url = new URL(req.url, 'http://fake');
    const action = url.searchParams.get('action');
    seen.push({ method: req.method, path: url.pathname, action, handle: url.searchParams.get('lockHandle') });
    if (url.pathname.endsWith('/repo/is/systeminfo')) {
      res.setHeader('x-csrf-token', 'tok');
      res.end('<systeminfo/>');
      return;
    }
    if (req.method === 'GET') {
      if (readStatus) {
        res.statusCode = readStatus;
        res.end('<error>not acceptable</error>');
        return;
      }
      if (!exists) {
        res.statusCode = 404;
        res.end('<exc:exception><type id="ExceptionResourceNotFound"/><message>Object AREA with object name ZMISSING does not exist</message></exc:exception>');
        return;
      }
      res.end('<area/>');
      return;
    }
    if (action === 'lock') {
      res.end('<asx:abap><asx:values><DATA><LOCK_HANDLE>H1</LOCK_HANDLE></DATA></asx:values></asx:abap>');
      return;
    }
    res.end(''); // DELETE e unlock: 200 anche quando l'oggetto non c'e' (come il bridge)
  });
  server.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, seen, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}

const client = (url) => new BwClient({ url, auth: { kind: 'basic', user: 'u', password: 'p' } });

test('oggetto inesistente: errore, nessun lock e nessun DELETE', async () => {
  const f = await fakeBw({ exists: false });
  try {
    await assert.rejects(bwDelete(client(f.url), 'area', 'ZMISSING'), /AREA ZMISSING does not exist: nothing was deleted/);
    assert.equal(f.seen.filter((r) => r.action === 'lock').length, 0, JSON.stringify(f.seen));
    assert.equal(f.seen.filter((r) => r.method === 'DELETE').length, 0);
  } finally {
    await f.close();
  }
});

test('oggetto esistente: lettura, lock, DELETE e unlock come prima', async () => {
  const f = await fakeBw({ exists: true });
  try {
    const out = JSON.parse(await bwDelete(client(f.url), 'area', 'ZTHERE'));
    assert.equal(out.success, true);
    const steps = f.seen.filter((r) => !r.path.endsWith('/systeminfo')).map((r) => r.action ?? r.method);
    assert.deepEqual(steps, ['GET', 'lock', 'DELETE', 'unlock']);
    assert.equal(f.seen.find((r) => r.method === 'GET' && !r.path.endsWith('/systeminfo')).path, '/sap/bw/modeling/area/zthere/m');
  } finally {
    await f.close();
  }
});

test('lettura con un errore che non dice nulla sull\'esistenza (406): la cancellazione procede come prima', async () => {
  const f = await fakeBw({ exists: true, readStatus: 406 });
  try {
    const out = JSON.parse(await bwDelete(client(f.url), 'area', 'ZTHERE'));
    assert.equal(out.success, true);
    assert.equal(f.seen.filter((r) => r.method === 'DELETE').length, 1);
  } finally {
    await f.close();
  }
});
