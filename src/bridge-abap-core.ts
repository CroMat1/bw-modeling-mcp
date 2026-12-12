// Lettore ADT di sola lettura per il BW Bridge (cookie del browser). Non usa BwClient: niente CSRF (un GET non lo
// richiede e il fetch del token e' il punto in cui la modalita' cookie falliva), niente lock, niente logoff,
// niente rilevazione della piattaforma. L'unico verbo che esiste qui e' GET.
//
// Regole che il codice impone da solo:
//  - un solo punto di uscita (`AdtReader.get`), che accetta solo percorsi della lista chiusa di `assertReadablePath`;
//  - una richiesta alla volta (coda in processo);
//  - nessun redirect seguito, nessun nuovo tentativo; una sessione scaduta e' un errore chiaro;
//  - ne' il cookie ne' l'indirizzo compaiono mai in uscita: gli errori sono costruiti da zero, non rilanciati.
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import { createHash } from 'node:crypto';
import { XMLParser } from 'fast-xml-parser';

export const COOKIE_EXPIRED =
  'cookie scaduto o login non completato: riesporta il file di cookie dopo un login completo e fai /mcp reconnect';

export class BridgeError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'BridgeError';
  }
}

// ── Cookie ──────────────────────────────────────────────────────────────────────────────────────

/**
 * Formato Netscape (7 campi separati da tab) o righe `nome=valore` (anche piu' coppie separate da `;`).
 * Le righe `#HttpOnly_<dominio>` sono cookie veri (i cookie di sessione stanno proprio li'): si tolgono il prefisso e
 * si leggono; ogni altra riga che comincia con `#` e' un commento.
 */
export interface Cookie {
  name: string;
  value: string;
}

export function parseCookieFile(raw: string): Cookie[] {
  // Una lista, non una mappa: un export puo' avere lo stesso nome per domini o percorsi diversi e il browser li manda
  // tutti (la sonda PowerShell li manda tutti). Si tolgono solo le coppie identiche.
  const cookies: Cookie[] = [];
  const add = (name: string, value: string) => {
    if (!cookies.some((c) => c.name === name && c.value === value)) cookies.push({ name, value });
  };
  for (const line of raw.split(/\r?\n/)) {
    let r = line.trim();
    if (!r) continue;
    if (r.startsWith('#HttpOnly_')) r = r.slice('#HttpOnly_'.length);
    else if (r.startsWith('#')) continue;
    const fields = r.split('\t');
    if (fields.length >= 7) {
      if (fields[5]) add(fields[5], fields[6]);
      continue;
    }
    for (const piece of r.split(';')) {
      const p = piece.trim();
      const eq = p.indexOf('=');
      if (eq > 0 && !/\s/.test(p.slice(0, eq))) add(p.slice(0, eq), p.slice(eq + 1));
    }
  }
  return cookies;
}

export interface BridgeConfig {
  origin: string;
  cookies: Cookie[];
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/** BW_URL (di cui conta solo l'origine) e BW_COOKIE_FILE. Messaggi senza percorsi, indirizzi o valori. */
export function configFromEnv(env: NodeJS.ProcessEnv = process.env): BridgeConfig {
  const rawUrl = env.BW_URL?.trim();
  const cookieFile = env.BW_COOKIE_FILE?.trim();
  if (!rawUrl) throw new BridgeError('CONFIG', 'Variabile mancante: BW_URL');
  if (!cookieFile) throw new BridgeError('CONFIG', 'Variabile mancante: BW_COOKIE_FILE');
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new BridgeError('CONFIG', 'BW_URL non e\' un indirizzo valido');
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname))) {
    throw new BridgeError('CONFIG', 'BW_URL deve essere https (il cookie non viaggia in chiaro)');
  }
  let raw: string;
  try {
    raw = fs.readFileSync(cookieFile, 'utf-8');
  } catch {
    throw new BridgeError('CONFIG', 'BW_COOKIE_FILE non leggibile');
  }
  const cookies = parseCookieFile(raw);
  if (cookies.length === 0) {
    throw new BridgeError('CONFIG', 'BW_COOKIE_FILE non contiene cookie riconoscibili (formato Netscape o nome=valore)');
  }
  return { origin: url.origin, cookies };
}

// ── Percorsi ammessi ─────────────────────────────────────────────────────────────────────────────

const OBJECT_PATH =
  /^\/sap\/bc\/adt\/(?:oo\/classes|oo\/interfaces|programs\/programs|programs\/includes|functions\/groups)\/[^/]+(?:\/[^/]+)*$/;
const PATH_CHARS = /^[A-Za-z0-9_\-.~%$/]+$/;
const VERSIONS = new Set(['active', 'inactive', 'workingArea']);
export const SEARCH_PATH = '/sap/bc/adt/repository/informationsystem/search';
export const DISCOVERY_PATH = '/sap/bc/adt/core/discovery';

function refuse(why: string): never {
  throw new BridgeError('PATH_REFUSED', `percorso non ammesso: ${why}`);
}

/**
 * Il solo filtro fra i tool e la rete. Ammessi: oggetti di classi, interfacce, programmi, include e gruppi di funzioni
 * (con i loro sorgenti, include e versioni), la ricerca, la discovery. Query ammesse: `version` sugli oggetti; solo
 * `operation=quickSearch`, `query`, `maxResults`, `objectType` sulla ricerca. Niente host, schema, `..`, `%2e`, `%5c`.
 */
export function assertReadablePath(input: string): string {
  if (typeof input !== 'string' || !input.startsWith('/sap/bc/adt/')) refuse('deve cominciare con /sap/bc/adt/');
  if (input.length > 600) refuse('troppo lungo');
  const q = input.indexOf('?');
  const pathPart = q < 0 ? input : input.slice(0, q);
  const queryPart = q < 0 ? '' : input.slice(q + 1);
  if (!PATH_CHARS.test(pathPart)) refuse('caratteri non ammessi');
  if (/%(?:2e|5c|00|25)/i.test(pathPart)) refuse('codifica non ammessa');
  for (const seg of pathPart.split('/').slice(1)) {
    if (!seg) refuse('segmento vuoto');
    let dec: string;
    try {
      dec = decodeURIComponent(seg);
    } catch {
      return refuse('codifica non valida');
    }
    if (dec === '.' || dec === '..') refuse('segmento relativo');
    // eslint-disable-next-line no-control-regex
    if (/[\x00-\x1f\\]/.test(dec)) refuse('caratteri non ammessi');
  }
  const params = new URLSearchParams(queryPart);
  const keys = [...params.keys()];
  if (pathPart === DISCOVERY_PATH) {
    if (keys.length) refuse('la discovery non ha parametri');
    return pathPart;
  }
  if (pathPart === SEARCH_PATH) {
    const allowed = new Set(['operation', 'query', 'maxResults', 'objectType']);
    if (keys.some((k) => !allowed.has(k)) || new Set(keys).size !== keys.length) refuse('parametri della ricerca');
    if (params.get('operation') !== 'quickSearch') refuse('solo quickSearch');
    return pathPart + '?' + queryPart;
  }
  if (!OBJECT_PATH.test(pathPart)) refuse('oggetto fuori dalla lista (classi, interfacce, programmi, include, gruppi di funzioni)');
  if (keys.length > 1 || (keys.length === 1 && keys[0] !== 'version')) refuse('parametro non ammesso');
  if (keys.length === 1 && !VERSIONS.has(params.get('version') ?? '')) refuse('version: active, inactive o workingArea');
  return queryPart ? pathPart + '?' + queryPart : pathPart;
}

// ── Esito di una risposta ────────────────────────────────────────────────────────────────────────

export interface RawResponse {
  status: number;
  contentType: string;
  body: string;
}

function plainMessage(body: string, origin?: string): string {
  let t = body.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  if (origin) {
    const host = new URL(origin).host;
    t = t.split(origin).join('<sistema>').split(host).join('<sistema>');
  }
  return t.slice(0, 300);
}

/** Dall'esito HTTP all'errore (o null se la risposta e' una lettura valida). 403 NON e' una sessione scaduta. */
export function classify(res: RawResponse, origin?: string): BridgeError | null {
  const ct = res.contentType.toLowerCase();
  if (res.status >= 300 && res.status < 400) return new BridgeError('COOKIE_EXPIRED', COOKIE_EXPIRED);
  if (res.status === 401) return new BridgeError('COOKIE_EXPIRED', COOKIE_EXPIRED);
  if (res.status === 200) {
    const logon = ct.includes('text/html') || /fragmentAfterLogin|locationAfterLogin/.test(res.body.slice(0, 4000));
    return logon ? new BridgeError('COOKIE_EXPIRED', COOKIE_EXPIRED) : null;
  }
  if (res.status >= 200 && res.status < 300) return null;
  const detail = plainMessage(res.body, origin);
  if (res.status === 404) return new BridgeError('NOT_FOUND', `non trovato (HTTP 404)${detail ? ': ' + detail : ''}`);
  if (res.status === 403) return new BridgeError('FORBIDDEN', `non autorizzato (HTTP 403, mancano permessi sul sistema)${detail ? ': ' + detail : ''}`);
  return new BridgeError('HTTP', `HTTP ${res.status}${detail ? ': ' + detail : ''}`);
}

// ── Lettore ──────────────────────────────────────────────────────────────────────────────────────

export interface ReadResult {
  status: number;
  contentType: string;
  text: string;
  bytes: number;
  sha256: string;
}

export interface ReaderOptions {
  timeoutMs?: number;
  maxBytes?: number;
}

export class AdtReader {
  private chain: Promise<unknown> = Promise.resolve();
  private readonly timeoutMs: number;
  private readonly maxBytes: number;
  public requestsSent = 0;

  constructor(private readonly origin: string, private cookies: Cookie[], opts: ReaderOptions = {}) {
    this.timeoutMs = opts.timeoutMs ?? 60_000;
    this.maxBytes = opts.maxBytes ?? 8 * 1024 * 1024;
  }

  /** Una richiesta alla volta: le chiamate si mettono in coda, non si sovrappongono. */
  get(path: string, accept: string): Promise<ReadResult> {
    let safe: string;
    try {
      safe = assertReadablePath(path); // rifiuta prima di entrare in coda, sempre con una promessa respinta
    } catch (e) {
      return Promise.reject(e);
    }
    const run = () => this.once(safe, accept);
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => undefined);
    return p;
  }

  private cookieHeader(): string {
    return this.cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  }

  private mergeSetCookie(raw: string[] | undefined): void {
    for (const c of raw ?? []) {
      const attrs = c.split(';');
      const eq = attrs[0].indexOf('=');
      if (eq <= 0) continue;
      const name = attrs[0].slice(0, eq).trim();
      const value = attrs[0].slice(eq + 1).trim();
      const maxAge = attrs.slice(1).map((a) => a.trim().toLowerCase()).find((a) => a.startsWith('max-age='));
      // Un Set-Cookie sostituisce TUTTI i cookie con quel nome (anche quelli arrivati da domini diversi nel file).
      this.cookies = this.cookies.filter((c) => c.name !== name);
      if (!(maxAge && parseInt(maxAge.slice(8), 10) <= 0)) this.cookies.push({ name, value });
    }
  }

  private once(path: string, accept: string): Promise<ReadResult> {
    return new Promise<ReadResult>((resolve, reject) => {
      const url = new URL(path, this.origin);
      const lib = url.protocol === 'https:' ? https : http;
      let settled = false;
      const fail = (e: BridgeError) => {
        if (!settled) {
          settled = true;
          reject(e);
        }
      };
      this.requestsSent++;
      const req = lib.request(
        url,
        {
          method: 'GET', // l'unico verbo di questo modulo
          headers: { Accept: accept, Cookie: this.cookieHeader(), 'User-Agent': 'bwbridge-abap/1' },
          timeout: this.timeoutMs,
          // D3 (10/12/2026): il bridge e' solo PROD, e su PROD la verifica TLS non si spegne. Esplicito, cosi' una
          // NODE_TLS_REJECT_UNAUTHORIZED=0 ereditata non la spegne. Nessun `ca`: valgono le CA di Node, comprese
          // NODE_EXTRA_CA_CERTS (cosi' il lanciatore passa il bundle aziendale).
          ...(lib === https ? { rejectUnauthorized: true } : {}),
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('data', (c: Buffer) => {
            size += c.length;
            if (size > this.maxBytes) {
              req.destroy();
              fail(new BridgeError('TOO_BIG', `risposta oltre ${this.maxBytes} byte: interrotta`));
              return;
            }
            chunks.push(c);
          });
          res.on('error', () => fail(new BridgeError('TRANSPORT', 'lettura della risposta interrotta')));
          res.on('end', () => {
            if (settled) return;
            const buf = Buffer.concat(chunks);
            const body = buf.toString('utf-8');
            const contentType = String(res.headers['content-type'] ?? '');
            const status = res.statusCode ?? 0;
            const err = classify({ status, contentType, body }, this.origin);
            if (err) return fail(err);
            this.mergeSetCookie(res.headers['set-cookie']);
            settled = true;
            resolve({ status, contentType, text: body, bytes: buf.length, sha256: createHash('sha256').update(buf).digest('hex') });
          });
        },
      );
      req.on('timeout', () => {
        req.destroy();
        fail(new BridgeError('TIMEOUT', `nessuna risposta entro ${Math.round(this.timeoutMs / 1000)} s`));
      });
      // Mai l'errore originale: porta con se' indirizzo e intestazioni.
      req.on('error', (e: NodeJS.ErrnoException) =>
        fail(new BridgeError('TRANSPORT', `richiesta non riuscita (${/^[A-Z_]{3,20}$/.test(String(e.code)) ? e.code : 'errore di rete'})`)),
      );
      req.end();
    });
  }
}

// ── Letture di alto livello ──────────────────────────────────────────────────────────────────────

export interface SourceSlice {
  status: 'success';
  path: string;
  version: string;
  bytes: number;
  sha256: string;
  offset: number;
  returnedChars: number;
  totalChars: number;
  nextOffset: number | null;
  source: string;
}

export async function getObjectSource(
  reader: AdtReader,
  objectSourceUrl: string,
  version?: string,
  offset = 0,
  maxChars = 100_000,
): Promise<SourceSlice> {
  if (version !== undefined && !VERSIONS.has(version)) refuse('version: active, inactive o workingArea');
  const base = objectSourceUrl.split('?')[0];
  const path = version ? `${base}?version=${version}` : objectSourceUrl;
  const res = await reader.get(path, 'text/plain');
  const total = res.text.length;
  const start = Math.max(0, Math.min(offset, total));
  const end = Math.min(total, start + Math.max(1, Math.min(maxChars, 400_000)));
  return {
    status: 'success',
    path: assertReadablePath(path),
    version: version ?? '(predefinita del sistema)',
    bytes: res.bytes,
    sha256: res.sha256,
    offset: start,
    returnedChars: end - start,
    totalChars: total,
    nextOffset: end < total ? end : null,
    source: res.text.slice(start, end),
  };
}

const xml = new XMLParser({ ignoreAttributes: false, removeNSPrefix: true, attributeNamePrefix: '@_' });
const asArray = <T>(v: T | T[] | undefined): T[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
const text = (v: unknown): string => (typeof v === 'object' && v !== null ? String((v as Record<string, unknown>)['#text'] ?? '') : String(v ?? ''));

export interface RevisionEntry {
  id: string;
  title: string;
  updated: string;
  author: string;
  contentUrl: string | null;
}

export interface Revisions {
  status: 'success';
  versionsPath: string;
  count: number;
  revisions: RevisionEntry[];
  rawExcerpt?: string;
}

/** Il feed delle versioni: `<oggetto>/source/main/versions` (o l'include, con `clsInclude`). */
export async function getRevisions(reader: AdtReader, objectUrl: string, clsInclude?: string): Promise<Revisions> {
  let base = objectUrl.split('?')[0].replace(/\/+$/, '');
  if (!base.endsWith('/versions')) {
    if (!/\/(source|includes)\//.test(base)) {
      base += clsInclude && clsInclude !== 'main' ? `/includes/${encodeURIComponent(clsInclude)}` : '/source/main';
    }
    base += '/versions';
  }
  const res = await reader.get(base, 'application/atom+xml;type=feed, application/atom+xml, application/xml');
  let parsed: Record<string, any> = {};
  try {
    parsed = xml.parse(res.text) as Record<string, any>;
  } catch {
    /* il feed non si legge: resta l'estratto grezzo */
  }
  const entries = asArray<any>(parsed?.feed?.entry);
  const revisions: RevisionEntry[] = entries.map((e) => {
    const src = e?.content?.['@_src'] ? String(e.content['@_src']) : null;
    let contentUrl: string | null = null;
    if (src) {
      try {
        const u = new URL(src, new URL(base, 'http://x'));
        contentUrl = assertReadablePath(u.pathname + u.search);
      } catch {
        contentUrl = null;
      }
    }
    return { id: text(e?.id), title: text(e?.title), updated: text(e?.updated), author: text(e?.author?.name), contentUrl };
  });
  return {
    status: 'success',
    versionsPath: base,
    count: revisions.length,
    revisions,
    ...(revisions.length === 0 ? { rawExcerpt: res.text.slice(0, 3000) } : {}),
  };
}

export interface FoundObject {
  name: string;
  type: string;
  uri: string;
  packageName: string;
  description: string;
}

const QUERY_OK = /^[A-Za-z0-9_*/.$~-]{1,80}$/;
const TYPE_OK = /^[A-Z]{2,4}(?:\/[A-Z0-9]{1,4})?$/;

export async function searchObject(reader: AdtReader, query: string, objType?: string, maxResults = 50): Promise<{ status: 'success'; count: number; objects: FoundObject[] }> {
  if (!QUERY_OK.test(query)) refuse('query: lettere, cifre, _ * / . $ ~ -, fino a 80 caratteri');
  if (objType !== undefined && !TYPE_OK.test(objType)) refuse('objType: per esempio CLAS/OC, PROG/P');
  const n = Math.max(1, Math.min(Math.floor(maxResults), 100));
  const qs =
    `operation=quickSearch&query=${encodeURIComponent(query)}&maxResults=${n}` +
    (objType ? `&objectType=${encodeURIComponent(objType)}` : '');
  const res = await reader.get(`${SEARCH_PATH}?${qs}`, 'application/xml');
  let parsed: Record<string, any> = {};
  try {
    parsed = xml.parse(res.text) as Record<string, any>;
  } catch {
    /* vuoto */
  }
  const objects = asArray<any>(parsed?.objectReferences?.objectReference).map((o) => ({
    name: String(o?.['@_name'] ?? ''),
    type: String(o?.['@_type'] ?? ''),
    uri: String(o?.['@_uri'] ?? ''),
    packageName: String(o?.['@_packageName'] ?? ''),
    description: String(o?.['@_description'] ?? ''),
  }));
  return { status: 'success', count: objects.length, objects };
}

/** Una lettura minima per sapere se il cookie e' vivo (la discovery ADT). */
export async function healthcheck(reader: AdtReader): Promise<{ status: 'success'; httpStatus: number; bytes: number; message: string }> {
  const res = await reader.get(DISCOVERY_PATH, 'application/atomsvc+xml, application/xml');
  return { status: 'success', httpStatus: res.status, bytes: res.bytes, message: 'cookie valido: la discovery ADT risponde' };
}
