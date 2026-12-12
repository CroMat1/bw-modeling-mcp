/**
 * DTP simulation through a customer ICF service (default `/sap/bc/zbw_dtp_sim`): the data of a
 * DTP after its transformation, without loading the target. It is the BW side ("golden") a
 * translated data flow is compared with.
 *
 * Two calls:
 *   GET  <path>?dtp=DTP_...   the fields of the DTP source that a filter can name
 *   POST <path>               { dtp, step, maxRows, filters } → { steps: [{ data: [...] }] }
 *
 * `step` -2 is "after transformation", the only step comparable with the output of a translated
 * flow; `maxRows` counts per step (0 = no limit); `filters` are ABAP ranges. The service
 * refuses a call without a filter (HTTP 400) and answers its own errors as `400 { error }`.
 * The asynchronous mode of the service (`?mode=async`, a background job whose packages are
 * kept for a day) is deliberately not offered: it schedules a job on the system.
 *
 * What the service answers is not always a measurement, and the verdicts below say when:
 * - an empty answer to a selection on single values (EQ, or BT with low = high) has been seen
 *   on rows that exist: STOP_FILTER_NOT_HONOURED, not an empty golden;
 * - the simulation answers at the grain of the DTP *source*. When the key of the target is
 *   derived in the transformation or the target has several sources, one target key can come
 *   back on several rows, or another key in place of the one asked for:
 *   STOP_TARGET_GRAIN_NOT_HONOURED;
 * - a golden above the row ceiling is not a slice and is not returned: STOP_PERIMETER_TOO_LARGE.
 *
 * With `output_path` the answer is written to a file, in the envelope with its provenance, and the context gets
 * only path, sha256, counts, columns and the verdict (`output_file.ts`, `bwSimulateDtpTool`). A STOP writes no file.
 */
import { pick, readToFile, type OutputContext } from './output_file.js';
import {
  DTP_SIM_DEFAULT_PATH,
  DTP_SIM_PATH_ENV,
  getJson,
  postJson,
  requireJson,
  servicePath,
  stop,
  transportVerdict,
  withLogonParams,
  type ZResponse,
  type ZServiceClient,
} from './zservice.js';

export { DTP_SIM_DEFAULT_PATH, DTP_SIM_PATH_ENV };

/** Rows returned at most, whatever the caller asks. */
export const DTP_SIM_HARD_MAX_ROWS = 5000;
export const DTP_SIM_DEFAULT_MAX_ROWS = 200;
const MAX_FILTERS = 100;
const SAMPLE = 5;

const OPTIONS = ['EQ', 'NE', 'GT', 'GE', 'LT', 'LE', 'BT', 'NB', 'CP', 'NP'] as const;
const RANGE_OPTIONS = new Set(['BT', 'NB']);

export function dtpSimPath(env: NodeJS.ProcessEnv = process.env): string | null {
  return servicePath(DTP_SIM_PATH_ENV, DTP_SIM_DEFAULT_PATH, env);
}

function requirePath(): string {
  const path = dtpSimPath();
  if (!path) throw new Error(`The DTP simulation service is switched off (${DTP_SIM_PATH_ENV}=off).`);
  return path;
}

/** A DTP technical name: DTP_ followed by letters and digits. */
export function validateDtpName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim().toUpperCase() : '';
  if (!/^DTP_[A-Z0-9]{1,60}$/.test(name)) {
    throw new Error('dtp_name must be a DTP technical name: "DTP_" followed by letters and digits (e.g. "DTP_00O2...").');
  }
  return name;
}

export interface AbapRange {
  field: string;
  sign: 'I' | 'E';
  option: string;
  low: string;
  high?: string;
}

/** Validate and normalize the ABAP ranges before anything is sent. */
export function validateRanges(value: unknown): AbapRange[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error('filters is required: at least one ABAP range. The service refuses a simulation without a filter (HTTP 400).');
  }
  if (value.length > MAX_FILTERS) throw new Error(`filters: at most ${MAX_FILTERS} ranges.`);
  return value.map((raw, i) => {
    const f = (raw ?? {}) as Record<string, unknown>;
    const where = `filters[${i}]`;
    const field = typeof f.field === 'string' ? f.field.trim().toUpperCase() : '';
    if (!/^[A-Z0-9_/]{1,40}$/.test(field)) throw new Error(`${where}.field must be a field name (letters, digits, "_" and "/", e.g. "/BIC/ZFIELD").`);
    const sign = typeof f.sign === 'string' && f.sign.trim() ? f.sign.trim().toUpperCase() : 'I';
    if (sign !== 'I' && sign !== 'E') throw new Error(`${where}.sign must be "I" or "E".`);
    const option = typeof f.option === 'string' ? f.option.trim().toUpperCase() : '';
    if (!(OPTIONS as readonly string[]).includes(option)) throw new Error(`${where}.option must be one of ${OPTIONS.join(', ')}.`);
    const low = f.low === undefined || f.low === null ? '' : String(f.low);
    const high = f.high === undefined || f.high === null || f.high === '' ? undefined : String(f.high);
    if (RANGE_OPTIONS.has(option) && high === undefined) throw new Error(`${where}: ${option} needs both low and high.`);
    if (!RANGE_OPTIONS.has(option) && high !== undefined) throw new Error(`${where}: only BT and NB take high.`);
    const range: AbapRange = { field, sign, option, low };
    if (high !== undefined) range.high = high;
    return range;
  });
}

/** The fields filtered on a single value: EQ, or BT with low = high. */
export function punctualFields(filters: AbapRange[]): string[] {
  return filters.filter((f) => f.option === 'EQ' || (f.option === 'BT' && f.low === f.high)).map((f) => f.field);
}

type Row = Record<string, unknown>;

/** Rows of every step of the answer, and the row count of each step. */
export function extractRows(resp: unknown): { rows: Row[]; perStep: number[] } {
  const steps = (resp as { steps?: unknown } | undefined)?.steps;
  const rows: Row[] = [];
  const perStep: number[] = [];
  if (Array.isArray(steps)) {
    for (const st of steps) {
      const data = (st as { data?: unknown })?.data;
      const list = Array.isArray(data) ? (data as Row[]) : [];
      perStep.push(list.length);
      rows.push(...list);
    }
  }
  return { rows, perStep };
}

/**
 * The column of the answer that carries each requested name: the name itself, without
 * `/BIC/`, or with it. Field by field, since a key often mixes `/BIC/` fields and plain ones.
 */
export function resolveColumns(rows: Row[], names: string[]): { resolved: Record<string, string>; missing: string[] } {
  const head = new Set<string>();
  for (const r of rows.slice(0, 50)) for (const k of Object.keys(r)) head.add(k);
  const resolved: Record<string, string> = {};
  const missing: string[] = [];
  for (const n of names) {
    const bare = n.startsWith('/BIC/') ? n.slice(5) : n;
    const hit = [n, bare, `/BIC/${bare}`].find((c) => head.has(c));
    if (hit) resolved[n] = hit;
    else missing.push(n);
  }
  return { resolved, missing };
}

const tuple = (row: Row, cols: string[]): string => JSON.stringify(cols.map((c) => String(row[c] ?? '').trim()));

export interface PostFilter {
  columns: string[];
  keys: string[][];
  /** The ranges are a cartesian superset of the keys (one range per key field): rows outside the keys are expected. */
  cartesian?: boolean;
}

export function validatePostFilter(value: unknown): PostFilter | undefined {
  if (value === undefined || value === null) return undefined;
  const p = value as Record<string, unknown>;
  const columns = Array.isArray(p.columns) ? p.columns.map((c) => String(c).trim()).filter(Boolean) : [];
  if (columns.length === 0) throw new Error('post_filter.columns: at least one column name.');
  if (!Array.isArray(p.keys) || p.keys.length === 0) throw new Error('post_filter.keys: at least one key, as an array of values in the order of columns.');
  if (p.keys.length > 10000) throw new Error('post_filter.keys: at most 10000 keys.');
  const keys = p.keys.map((k, i) => {
    if (!Array.isArray(k) || k.length !== columns.length) {
      throw new Error(`post_filter.keys[${i}] must be an array of ${columns.length} value(s), one per column.`);
    }
    return k.map((v) => String(v ?? '').trim());
  });
  return { columns, keys, cartesian: p.cartesian === true };
}

/**
 * Keep the rows whose values on the post-filter columns are one of the keys. Only when every
 * column is in the answer: on a part of the key the filter would keep a superset and call it
 * the slice, so with a column missing nothing is filtered (`applied: false`).
 */
export function postFilterRows(rows: Row[], pf: PostFilter): { rows: Row[]; present: string[]; missing: string[]; applied: boolean } {
  const { resolved, missing } = resolveColumns(rows, pf.columns);
  const present = pf.columns.filter((c) => c in resolved);
  if (missing.length > 0) return { rows, present, missing, applied: false };
  const keyset = new Set(pf.keys.map((k) => JSON.stringify(k)));
  const cols = pf.columns.map((c) => resolved[c]);
  return { rows: rows.filter((r) => keyset.has(tuple(r, cols))), present, missing, applied: true };
}

export interface GrainReport {
  evaluated: boolean;
  target_keys?: string[];
  verifiable?: boolean;
  degraded?: boolean;
  reasons?: string[];
  why?: string;
  [k: string]: unknown;
}

/**
 * Is the answer at the grain of the target key? Measured on the raw answer, before the post
 * filter, which would throw away the rows that carry the signal.
 *
 * MULTI_ROW_PER_TARGET_KEY: one target key on several rows.
 * TARGET_KEY_SUBSTITUTION: the post filter asked for target keys, and the answer misses some of
 * them while bringing keys never asked for. An absent key can be a DTP filter; a substituted one
 * cannot. Only when the post-filter columns are the target key, and not on a cartesian superset.
 */
export function grainCheck(rows: Row[], targetKeys: string[], pf?: PostFilter): GrainReport {
  const g: GrainReport = { evaluated: true, target_keys: targetKeys, degraded: false, verifiable: true, reasons: [], n_rows_raw: rows.length };
  const { resolved, missing } = resolveColumns(rows, targetKeys);
  g.resolved_columns = resolved;
  g.missing_columns = missing;
  if (missing.length > 0) {
    g.verifiable = false;
    g.why = `the target key columns ${missing.join(', ')} are not in the answer: the grain cannot be verified. ` +
      'Not a proof that it is wrong, and not a proof that it is right.';
    return g;
  }
  const cols = targetKeys.map((k) => resolved[k]);
  const counts = new Map<string, number>();
  for (const r of rows) {
    const t = tuple(r, cols);
    counts.set(t, (counts.get(t) ?? 0) + 1);
  }
  g.n_distinct_target_keys = counts.size;
  g.max_rows_per_target_key = Math.max(0, ...counts.values());
  const dupes = [...counts.entries()].filter(([, n]) => n > 1).sort((a, b) => b[1] - a[1]);
  if (dupes.length > 0) {
    g.degraded = true;
    g.reasons!.push('MULTI_ROW_PER_TARGET_KEY');
    g.n_duplicated_target_keys = dupes.length;
    g.duplicated_target_keys_sample = dupes.slice(0, SAMPLE).map(([t, n]) => ({ key: JSON.parse(t), n_rows: n }));
  }
  if (pf) {
    const same = pf.columns.length === targetKeys.length && pf.columns.every((c, i) => c === targetKeys[i]);
    if (!same) {
      g.coverage_skipped = 'post_filter.columns is not the target key: its keys are another vocabulary.';
    } else if (pf.cartesian) {
      g.coverage_skipped = 'cartesian perimeter: keys outside the requested set are expected.';
    } else {
      const asked = new Set(pf.keys.map((k) => JSON.stringify(k)));
      const found = new Set(counts.keys());
      const notCovered = [...asked].filter((k) => !found.has(k)).sort();
      const outside = [...found].filter((k) => !asked.has(k)).sort();
      g.n_requested_target_keys = asked.size;
      g.n_requested_not_covered = notCovered.length;
      g.n_keys_outside_request = outside.length;
      g.requested_not_covered_sample = notCovered.slice(0, SAMPLE).map((k) => JSON.parse(k));
      g.keys_outside_request_sample = outside.slice(0, SAMPLE).map((k) => JSON.parse(k));
      if (notCovered.length > 0 && outside.length > 0) {
        g.degraded = true;
        g.reasons!.push('TARGET_KEY_SUBSTITUTION');
      }
    }
  }
  if (g.degraded) {
    g.why = `the answer is not at the grain of the target key ${targetKeys.join(', ')} (${g.reasons!.join(', ')}): ` +
      'a comparison on it produces false differences. The simulation answers at the grain of the DTP source; ' +
      'the reference for this target is its active table, not the simulation.';
  }
  return g;
}

function serviceError(r: ZResponse): string {
  const j = r.json as { error?: unknown; message?: unknown } | undefined;
  const msg = j?.error ?? j?.message;
  return typeof msg === 'string' ? msg : r.text;
}

function failOn(r: ZResponse, path: string, dtp: string): void {
  if (r.status < 400) return;
  const t = transportVerdict('of the DTP simulation', path, r);
  if (t) stop({ ...t, dtp });
  if (r.status === 400) {
    stop({
      VERDICT: 'STOP_BAD_REQUEST',
      why: 'the simulation service refused the request: ' + serviceError(r) +
        ' (typical causes: a name that is not a DTP, no filter, a field the DTP does not expose — read them with bw_get_dtp_simulation_fields).',
      dtp,
    });
  }
  stop({ VERDICT: 'STOP_HTTP', why: `HTTP ${r.status} from the simulation service: ${serviceError(r)}`, dtp });
}

/** The fields a filter of the simulation can name, as the service describes them. */
export async function bwGetDtpSimulationFields(client: ZServiceClient, dtpName: unknown): Promise<string> {
  const dtp = validateDtpName(dtpName);
  const path = requirePath();
  const r = await getJson(client, withLogonParams(path, client, { dtp }));
  failOn(r, path, dtp);
  requireJson('of the DTP simulation', path, r, { dtp });
  const doc = (r.json ?? {}) as { fields?: unknown };
  const fields = Array.isArray(doc.fields) ? (doc.fields as Array<Record<string, unknown>>) : [];
  return JSON.stringify(
    {
      dtp,
      endpoint: path,
      n_fields: fields.length,
      n_selectable: fields.filter((f) => f.selectable === true).length,
      note: 'selectable: true says what the service exposes, not that a filter on it is honoured: check the answer of the simulation.',
      fields,
    },
    null,
    2,
  );
}

export interface SimulateDtpArgs {
  dtp_name: unknown;
  filters: unknown;
  step?: unknown;
  max_rows_per_step?: unknown;
  max_rows?: unknown;
  post_filter?: unknown;
  target_keys?: unknown;
  allow_degraded_grain?: unknown;
}

function intArg(value: unknown, name: string, dflt: number, min: number, max: number): number {
  if (value === undefined || value === null) return dflt;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be an integer from ${min} to ${max}.`);
  return n;
}

/**
 * Simulate the DTP and return its rows after the transformation, or a STOP verdict that says
 * why the answer is not a usable golden.
 */
export async function bwSimulateDtp(client: ZServiceClient, args: SimulateDtpArgs): Promise<string> {
  const dtp = validateDtpName(args.dtp_name);
  const filters = validateRanges(args.filters);
  const step = intArg(args.step, 'step', -2, -10, 999);
  const maxRowsPerStep = intArg(args.max_rows_per_step, 'max_rows_per_step', 0, 0, 1_000_000);
  const maxRows = intArg(args.max_rows, 'max_rows', DTP_SIM_DEFAULT_MAX_ROWS, 1, DTP_SIM_HARD_MAX_ROWS);
  const pf = validatePostFilter(args.post_filter);
  const targetKeys = Array.isArray(args.target_keys) ? args.target_keys.map((k) => String(k).trim()).filter(Boolean) : [];
  const allowDegraded = args.allow_degraded_grain === true;
  const path = requirePath();

  const r = await postJson(client, withLogonParams(path, client), { dtp, step, maxRows: maxRowsPerStep, filters });
  failOn(r, path, dtp);
  const base = { dtp, step, endpoint: path, n_filters: filters.length };
  requireJson('of the DTP simulation', path, r, base);
  const { rows: raw, perStep } = extractRows(r.json);

  if (raw.length === 0) {
    const punctual = punctualFields(filters);
    if (punctual.length > 0) {
      stop({
        VERDICT: 'STOP_FILTER_NOT_HONOURED',
        why: `the simulation answered 0 rows to a selection on single values (${punctual.join(', ')}). ` +
          'On a narrow selection it has answered empty on rows that exist: this 0 is not a measurement. ' +
          'Ask wider (a range, or a low-cardinality field of the same selection) and narrow with post_filter.',
        punctual_fields: punctual,
        ...base,
      });
    }
    stop({
      VERDICT: 'STOP_EMPTY_SOURCE',
      why: 'the simulation answered 0 rows to a selection that is not on single values: here the empty answer is information. Check the perimeter.',
      ...base,
    });
  }

  const grain: GrainReport = targetKeys.length > 0
    ? grainCheck(raw, targetKeys, pf)
    : { evaluated: false, why: 'target_keys not given: the grain of the answer against the target key was not checked.' };
  if (grain.degraded && !allowDegraded) stop({ VERDICT: 'STOP_TARGET_GRAIN_NOT_HONOURED', ...base, grain });

  let rows = raw;
  let postFilter: Record<string, unknown> | undefined;
  if (pf) {
    const out = postFilterRows(raw, pf);
    if (out.present.length === 0) {
      const columns = [...new Set(raw.slice(0, 50).flatMap((x) => Object.keys(x)))].sort();
      stop({
        VERDICT: 'STOP_FILTER_NOT_HONOURED',
        why: `post_filter asked but not applied: none of the columns ${pf.columns.join(', ')} is in the answer. ` +
          `The rows would be the whole superset (${raw.length}). Check the column names against the answer.`,
        answer_columns: columns,
        ...base,
      });
    }
    if (!out.applied) {
      stop({
        VERDICT: 'STOP_POST_FILTER_INCOMPLETE',
        why: `post_filter not applied: the columns ${out.missing.join(', ')} are not in the answer. ` +
          `Filtering on the others (${out.present.join(', ')}) only would keep a superset of the asked keys and call it the slice. ` +
          'Check the column names against the answer, or give post_filter only columns the answer has, with keys of that size.',
        columns_present: out.present,
        columns_missing: out.missing,
        answer_columns: [...new Set(raw.slice(0, 50).flatMap((x) => Object.keys(x)))].sort(),
        n_rows_raw: raw.length,
        ...base,
      });
    }
    rows = out.rows;
    postFilter = { columns_applied: out.present, columns_missing: out.missing, n_rows_before: raw.length, n_rows_after: rows.length };
  }

  if (rows.length > maxRows) {
    stop({
      VERDICT: 'STOP_PERIMETER_TOO_LARGE',
      why: `the golden has ${rows.length} rows, above the ceiling of ${maxRows}: not a slice, and a comparison on that volume cannot be read. ` +
        `Narrow the perimeter, or raise max_rows (at most ${DTP_SIM_HARD_MAX_ROWS}) saying why.`,
      perimeter_rows_out: rows.length,
      perimeter_rows_ceiling: maxRows,
      ...base,
    });
  }

  const columns = [...new Set(rows.flatMap((x) => Object.keys(x)))];
  const truncatedSteps = maxRowsPerStep > 0 ? perStep.filter((n) => n >= maxRowsPerStep).length : 0;
  const verdict = truncatedSteps > 0 ? 'PARTIAL_MAX_ROWS_PER_STEP' : grain.degraded ? 'DEGRADED_GRAIN_ALLOWED' : 'OK';
  return JSON.stringify(
    {
      VERDICT: verdict,
      ...(truncatedSteps > 0
        ? { why: `${truncatedSteps} step(s) returned max_rows_per_step rows: the answer may be cut, so it is not a golden. Set max_rows_per_step 0.` }
        : {}),
      ...base,
      filters,
      max_rows_per_step: maxRowsPerStep,
      n_steps: perStep.length,
      rows_per_step: perStep,
      // true when a step hit max_rows_per_step: the name a program reading the answer checks for a cut result.
      truncated: truncatedSteps > 0,
      n_rows_raw: raw.length,
      n_rows: rows.length,
      n_columns: columns.length,
      perimeter_rows_ceiling: maxRows,
      ...(postFilter ? { post_filter: postFilter } : {}),
      grain,
      generated_at: new Date().toISOString(),
      columns,
      rows,
    },
    null,
    2,
  );
}

/** What the context gets of a simulation written to file: verdict, request, counts, grain, columns. Never the rows. */
export function simulationSummary(answer: unknown): Record<string, unknown> {
  return {
    ...pick(answer, [
      'VERDICT', 'why', 'dtp', 'step', 'n_filters', 'max_rows_per_step', 'n_steps', 'rows_per_step', 'truncated',
      'n_rows_raw', 'n_rows', 'n_columns', 'perimeter_rows_ceiling', 'post_filter', 'grain', 'generated_at', 'columns',
    ]),
    rows_in_file: 'risposta.rows (one object per row, keyed by the names in risposta.columns)',
  };
}

/**
 * `bw_simulate_dtp` as the server calls it: the arguments as received, and `output_path` checked before the
 * simulation (which creates a simulation request on BW) and honoured after it.
 */
export async function bwSimulateDtpTool(
  client: ZServiceClient,
  args: Record<string, unknown> | undefined,
  ctx: OutputContext = {},
): Promise<string> {
  const a = args ?? {};
  return readToFile(
    { outputPath: a.output_path, tool: 'bw_simulate_dtp', args: a, remote: ctx.remote, env: ctx.env },
    () =>
      bwSimulateDtp(client, {
        dtp_name: a.dtp_name,
        filters: a.filters,
        step: a.step,
        max_rows_per_step: a.max_rows_per_step,
        max_rows: a.max_rows,
        post_filter: a.post_filter,
        target_keys: a.target_keys,
        allow_degraded_grain: a.allow_degraded_grain,
      }),
    simulationSummary,
  );
}
