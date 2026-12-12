/**
 * `output_path`: la risposta JSON di una lettura scritta **su file**, e nel contesto solo un riassunto.
 *
 * PERCHE'
 * -------
 * Il golden di `bw_simulate_dtp` (fino a 5000 righe) e le righe di `bw_query_flat` vanno confrontati da un altro
 * programma (la CLI `sphera`, `bw2dsp confronta`). Senza file le righe restano nella conversazione e chi confronta
 * le ricopia a mano: una trascrizione che perde fedelta' e costa le righe due volte nel contesto. Con `output_path`
 * il server scrive la risposta **cosi' com'e'**, dentro una busta con la provenienza, e restituisce percorso, byte,
 * sha256 ed esito.
 *
 * Le regole sono le stesse del server MCP Datasphere del progetto (`scrivi_lettura` e
 * `client/_percorsi.py`), perche' la CLI legge le due buste allo stesso modo.
 *
 * LE REGOLE SUL PERCORSO
 * ----------------------
 * 1. **Solo `.json`.** Il contenuto e' JSON; un'altra estensione e' quasi sempre un errore di chi chiama, e
 *    impedisce di sovrascrivere sorgenti, script o configurazioni.
 * 2. **Dentro `BW_OUTPUT_ROOT`, e solo se e' impostata.** Nessun ripiego sulla cartella di lavoro del server: un
 *    server stdio parte dalla radice del progetto, con `.claude/` e `.mcp.json` dentro (red team DSP del 13/11/2026,
 *    DIF-2: `output_path=".claude/settings.json"` riscriveva i permessi del progetto da un tool in allow). Il
 *    percorso viene risolto (anche i collegamenti) PRIMA del confronto: uscire dalla radice e' un rifiuto, non una
 *    normalizzazione. Un `..` nel testo e' rifiutato comunque. Un percorso relativo vale dalla cartella di lavoro
 *    del server se cosi' cade dentro la radice, altrimenti dalla radice.
 * 3. **Nessun segmento che inizia con `.`** sotto la radice (`.claude`, `.mcp.json`, `.env`, `.git`), e nessun `:`
 *    (stream alternativi NTFS); i segmenti della radice stessa non contano.
 * 4. **Si sovrascrive solo un file scritto da questo processo** (registro in memoria). Un file che c'era gia' e che
 *    il server non ha scritto in questa sessione e' un rifiuto: si sceglie un altro nome, o lo si cancella prima. Un
 *    file nuovo si crea in modo esclusivo (`wx`): se compare fra il controllo e la scrittura, non si tocca.
 * 5. **Mai con il server remoto.** Su Cloud Foundry (`VCAP_APPLICATION`) o con una chiamata arrivata dal trasporto
 *    HTTP il file finirebbe sulla macchina del server, non su quella di chi chiama: si rifiuta e si dice di usare la
 *    risposta inline.
 * Le cartelle mancanti sotto la radice si creano; dopo averle create si ricontrolla che la cartella, risolta, stia
 * ancora dentro la radice (un collegamento piantato nel frattempo).
 *
 * TUTTO PRIMA DI BW
 * -----------------
 * Percorso e ambiente si controllano **prima** della chiamata al sistema: la simulazione di un DTP crea una request
 * di simulazione su BW, e un percorso sbagliato non deve costarne una di cui poi si perde l'esito.
 *
 * LA BUSTA
 * --------
 *     {"lettura": {"server", "versione_server", "sistema", "tool", "environment", "argomenti", "quando",
 *                  "trascritta": false},
 *      "risposta": <la risposta del tool, intera, la stessa che torna inline>}
 *
 * `server` e' il nome con cui il server si presenta (`BW_MCP_SERVER_NAME`, default `bw-modeling-mcp`), `sistema`
 * l'etichetta del sistema BW (`BW_MCP_SYSTEM_LABEL`, o null). `environment` viene da `BW_ENVIRONMENT`, che il server
 * (index.ts, `outputEnv`) imposta per ogni chiamata all'ambiente scelto con il parametro `environment`, insieme alla
 * radice (`BW_<ENV>_OUTPUT_ROOT`, altrimenti `BW_OUTPUT_ROOT`) e all'etichetta (`BW_<ENV>_LABEL`) di quell'ambiente;
 * senza ambiente `output_path` e' rifiutato, perche' una lettura senza ambiente non si puo' confrontare (la CLI la
 * ferma con STOP_PROVENIENZA). `argomenti` sono quelli che il tool ha ricevuto, interi (anche `output_path`); i valori
 * effettivi dopo default e normalizzazione stanno nella risposta (per la simulazione: `dtp`, `step`, `filters`,
 * `max_rows_per_step`, `perimeter_rows_ceiling`). `quando` e' ISO 8601 in UTC, al secondo, come il server DSP.
 * `trascritta: false` dice che il file l'ha scritto il server; la stessa busta scritta a mano porta `true`.
 *
 * UN ESITO STOP NON SCRIVE NIENTE
 * -------------------------------
 * Un guardiano che ferma (`STOP_FILTER_NOT_HONOURED`, `STOP_TARGET_GRAIN_NOT_HONOURED`,
 * `STOP_PERIMETER_TOO_LARGE`, ...) e' un errore del tool, con il suo motivo nella risposta: nessun file, come nel
 * server DSP, dove una lettura che fallisce non arriva a `scrivi_lettura`. Un file con l'esito e zero righe, letto da
 * un programma come golden, sarebbe un golden vuoto: ogni riga del flusso migrato risulterebbe in piu'.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

export const OUTPUT_ROOT_ENV = 'BW_OUTPUT_ROOT';
export const ENVIRONMENT_ENV = 'BW_ENVIRONMENT';

const { version: SERVER_VERSION } = createRequire(import.meta.url)('../../package.json') as { version: string };

/** The name the server advertises in the MCP handshake (one place, also used by `createServer`). */
export function serverName(env: NodeJS.ProcessEnv = process.env): string {
  return env.BW_MCP_SERVER_NAME || 'bw-modeling-mcp';
}

/** The schema of the `output_path` parameter, the same on every tool that offers it. */
export const OUTPUT_PATH_PARAMETER = {
  type: 'string',
  description:
    'Write the whole JSON answer to this .json file and return only path, sha256, row count, columns and verdict. ' +
    `The file is an envelope {"lettura": provenance (server, tool, environment, arguments, time), "risposta": the answer}, ` +
    `for a program that compares it. Rules: the path, resolved, must be inside ${OUTPUT_ROOT_ENV} (without it: refused), ` +
    'no ".." and no segment starting with "."; a relative path counts from there; an existing file is not overwritten ' +
    'unless this server wrote it in this session; the environment of the envelope is the one of the call. Checked before anything is sent to BW. ' +
    'A STOP verdict writes no file. Not available when the server runs remotely (HTTP, Cloud Foundry).',
} as const;

/** A refusal of `output_path`: nothing was sent to BW. */
export class OutputPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OutputPathError';
  }
}

const INLINE = 'Omit output_path and use the answer inline.';
const IS_WINDOWS = process.platform === 'win32';
const registryKey = (p: string): string => (IS_WINDOWS ? p.toLowerCase() : p);

// The files this process wrote: only these can be overwritten (rule 4). In memory and not on disk: a registry on
// file would be one more file to protect, and after a restart choosing a new name costs little.
const written = new Set<string>();

/** For the tests. */
export function resetWrittenRegistry(): void {
  written.clear();
}

function refused(raw: string, why: string): OutputPathError {
  return new OutputPathError(`output_path '${raw}' refused: ${why}`);
}

/**
 * The path with every existing part resolved (symbolic links, junctions, 8.3 short names) and the missing tail
 * appended as given. A part that exists as a link but cannot be resolved (a broken link) is a refusal: where it
 * would lead cannot be checked.
 */
function realResolve(p: string, raw: string): string {
  const abs = path.resolve(p);
  const tail: string[] = [];
  let head = abs;
  for (;;) {
    try {
      const real = fs.realpathSync.native(head);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err;
      let isLink = false;
      try {
        isLink = fs.lstatSync(head).isSymbolicLink();
      } catch {
        isLink = false;
      }
      if (isLink) throw refused(raw, `'${head}' is a broken link: where it leads cannot be checked.`);
    }
    const parent = path.dirname(head);
    if (parent === head) return abs;
    tail.push(path.basename(head));
    head = parent;
  }
}

/** The segments of `target` under `base`, or null when it is not strictly inside. Case-insensitive on Windows. */
function segmentsUnder(base: string, target: string): string[] | null {
  const rel = path.relative(base, target);
  if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  return rel.split(path.sep);
}

/** The root `output_path` can write in, resolved; null without `BW_OUTPUT_ROOT`. */
export function outputRoot(env: NodeJS.ProcessEnv = process.env): string | null {
  const value = (env[OUTPUT_ROOT_ENV] ?? '').trim();
  return value ? realResolve(value, value) : null;
}

export interface OutputContext {
  /** The call came through the HTTP transport: the file would land on the server's machine. */
  remote?: boolean;
  env?: NodeJS.ProcessEnv;
}

/** The resolved file to write, or an `OutputPathError` naming the rule it breaks. Touches nothing on disk. */
export function admittedOutputPath(value: unknown, ctx: OutputContext = {}): string {
  const env = ctx.env ?? process.env;
  if (ctx.remote || env.VCAP_APPLICATION) {
    throw new OutputPathError(
      'output_path is not available with the server running remotely (HTTP transport or Cloud Foundry): the file ' +
        `would land on the server's machine, not on yours. ${INLINE}`,
    );
  }
  if (typeof value !== 'string' || !value.trim()) {
    throw new OutputPathError('output_path is empty or not a string: give the path of a .json file, or omit it.');
  }
  const raw = value.trim();
  const base = outputRoot(env);
  if (base === null) {
    throw new OutputPathError(
      `output_path is not available: the server has no root for files (${OUTPUT_ROOT_ENV} not set) and writes no ` +
        `file outside a declared root. ${INLINE} Or whoever launches the server sets ${OUTPUT_ROOT_ENV}.`,
    );
  }
  if (raw.split(/[\\/]+/).some((part) => part === '..')) {
    throw refused(raw, 'it contains "..". Give the direct path, inside the root.');
  }
  const candidates = path.isAbsolute(raw) ? [raw] : [path.resolve(process.cwd(), raw), path.resolve(base, raw)];
  let resolved: string | undefined;
  let segments: string[] | null = null;
  for (const candidate of candidates) {
    const r = realResolve(candidate, raw);
    segments = segmentsUnder(base, r);
    if (segments) {
      resolved = r;
      break;
    }
  }
  if (!resolved || !segments) {
    const last = realResolve(candidates[candidates.length - 1], raw);
    throw refused(raw, `it resolves to '${last}', outside the admitted root '${base}' (${OUTPUT_ROOT_ENV}). Use a file under that folder (a relative path counts from there).`);
  }
  const unanchored = raw.replace(/^[A-Za-z]:/, '');
  if (unanchored.includes(':') || segments.some((s) => s.includes(':'))) {
    throw refused(raw, 'it contains ":" under the root (NTFS alternate streams): not admitted.');
  }
  const hidden = segments.find((s) => s.startsWith('.'));
  if (hidden) {
    throw refused(raw, `the segment '${hidden}' starts with ".": hidden files and folders (.claude, .mcp.json, .env, .git) are never written by this server.`);
  }
  if (path.extname(resolved).toLowerCase() !== '.json') {
    throw refused(raw, 'it must end in .json: the server writes only JSON files.');
  }
  let stat: fs.Stats | undefined;
  try {
    stat = fs.lstatSync(resolved);
  } catch {
    stat = undefined;
  }
  if (stat?.isDirectory()) throw refused(raw, `'${resolved}' is a folder: give a .json file.`);
  if (stat && !written.has(registryKey(resolved))) {
    throw refused(
      raw,
      `'${resolved}' already exists and this server did not write it in this session: a file the server did not ` +
        'create is not overwritten. Choose another name, or delete the file first.',
    );
  }
  return resolved;
}

/** The environment of this instance from `BW_ENVIRONMENT` (lower case), or an `OutputPathError`. */
export function outputEnvironment(env: NodeJS.ProcessEnv = process.env): string {
  const value = (env[ENVIRONMENT_ENV] ?? '').trim().toLowerCase();
  if (!value) {
    throw new OutputPathError(
      `output_path is not available: ${ENVIRONMENT_ENV} is not set, and a file without the environment it was read ` +
        `from cannot be compared with another system. ${INLINE} Or whoever launches the server sets ${ENVIRONMENT_ENV} ` +
        '(e.g. "prod").',
    );
  }
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(value)) {
    throw new OutputPathError(`output_path is not available: ${ENVIRONMENT_ENV} must be a short name such as "prod" or "dev" (letters, digits, "_" and "-").`);
  }
  return value;
}

/** ISO 8601 in UTC to the second, as the Datasphere server writes it: 2026-11-18T09:30:00+00:00. */
function nowUtc(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, '+00:00');
}

export interface Provenance {
  server: string;
  versione_server: string;
  sistema: string | null;
  tool: string;
  environment: string;
  argomenti: Record<string, unknown>;
  quando: string;
  trascritta: false;
}

export function provenance(tool: string, args: Record<string, unknown>, environment: string, env: NodeJS.ProcessEnv = process.env): Provenance {
  return {
    server: serverName(env),
    versione_server: SERVER_VERSION,
    sistema: (env.BW_MCP_SYSTEM_LABEL ?? '').trim() || null,
    tool,
    environment,
    argomenti: { ...args },
    quando: nowUtc(),
    trascritta: false,
  };
}

/** Write `data` to `dest`: exclusive creation for a new file, overwrite only of a file this process wrote. */
function writeFile(dest: string, data: Buffer, base: string): void {
  const dir = path.dirname(dest);
  fs.mkdirSync(dir, { recursive: true });
  const realDir = fs.realpathSync.native(dir);
  const under = path.relative(base, realDir) === '' ? [] : segmentsUnder(base, realDir);
  if (under === null || under.some((s) => s.startsWith('.'))) {
    throw new OutputPathError(`output_path refused: the folder '${dir}' resolves to '${realDir}', outside the root '${base}' or hidden. Nothing was written.`);
  }
  const key = registryKey(dest);
  try {
    fs.writeFileSync(dest, data, { flag: written.has(key) ? 'w' : 'wx' });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new OutputPathError(`output_path '${dest}' appeared during the write and this server did not create it: not overwritten. Choose another name.`);
    }
    throw err;
  }
  written.add(key);
}

export interface ReadToFileRequest {
  /** The `output_path` argument as received; undefined or null = answer inline. */
  outputPath: unknown;
  /** The full tool name. */
  tool: string;
  /** The arguments the tool received, whole: they go into the envelope as `argomenti`. */
  args: Record<string, unknown>;
  remote?: boolean;
  env?: NodeJS.ProcessEnv;
}

/**
 * Run a read and answer inline, or, with `output_path`, write the envelope and answer with the summary.
 *
 * Path and environment are checked before `run` (before BW). A STOP of the tool is its error and propagates: no
 * file. `summarize` picks from the answer what the context needs to decide the next step, never the rows.
 */
export async function readToFile(
  req: ReadToFileRequest,
  run: () => Promise<string>,
  summarize: (answer: unknown) => Record<string, unknown>,
): Promise<string> {
  if (req.outputPath === undefined || req.outputPath === null) return run();
  const env = req.env ?? process.env;
  const dest = admittedOutputPath(req.outputPath, { remote: req.remote, env });
  const environment = outputEnvironment(env);
  const base = outputRoot(env) as string;
  const lettura = provenance(req.tool, req.args, environment, env);

  const text = await run();
  let risposta: unknown;
  try {
    risposta = JSON.parse(text);
  } catch (err) {
    // Not expected: the tools that offer output_path answer JSON. Better an error than a file that looks good.
    throw new Error(`the answer of ${req.tool} is not valid JSON and is not written: ${(err as Error).message}`);
  }
  const data = Buffer.from(JSON.stringify({ lettura, risposta }, null, 2), 'utf8');
  writeFile(dest, data, base);
  return JSON.stringify(
    {
      written: true,
      output_path: dest,
      bytes: data.length,
      sha256: createHash('sha256').update(data).digest('hex'),
      tool: req.tool,
      environment,
      ...summarize(risposta),
      note:
        'The answer is not in the context: read it from the file, an envelope {"lettura": provenance, "risposta": the ' +
        'whole answer}. Two files with the same sha256 are identical.',
    },
    null,
    2,
  );
}

/** The keys of `obj` that are present, in the order given. */
export function pick(obj: unknown, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!obj || typeof obj !== 'object') return out;
  const o = obj as Record<string, unknown>;
  for (const k of keys) if (o[k] !== undefined) out[k] = o[k];
  return out;
}
