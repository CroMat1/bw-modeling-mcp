/**
 * Flat query execution through a customer ICF service (default `/sap/bc/zbw_query_api`): a BICS
 * instance per request, as RSRT runs a query, answered as flat JSON rows with the technical names
 * of the dimensions and key figures. A read, proved by the service's ABAP source (read on
 * 17/11/2026): no database write, no COMMIT, no job, no BICS save; the session is closed at the end
 * of the request. The side effects are those of any query execution (statistics, OLAP cache).
 *
 *   POST <path> { query, infoprovider?, parameters?, offset, limit, layout?, filterTree? }
 *     → { hasData, errorCode, errorText, offset, limit, rowCount, data, variables, dimensions,
 *         availableDimensions, measures }
 *
 * What it adds to `bw_query_data` (the standard BICS reporting endpoint): variables by name or
 * alternative name instead of the session-specific ids of a GET, a layout given as technical
 * names on rows and columns, server-side filters on dimensions, offset/limit paging, and the list
 * of the dimensions available for layout and filters. Variables and layout change only the BICS
 * instance of the request, never the saved query.
 *
 * Behaviour of the service that the tool handles rather than passes on:
 * - a filter value the service cannot interpret drops the condition silently and answers the
 *   unfiltered set; the rows are checked against every condition (STOP_FILTER_IGNORED);
 * - a variable value in the wrong format is reported as a missing variable
 *   (VARIABLE_INPUT_REQUIRED), not as an invalid value;
 * - an interval on a variable that takes single values is INVALID_VARIABLE_VALUES;
 * - total and subtotal rows are in the data: they are separated into `totals`.
 *
 * With `output_path` the answer is written to a file, in the envelope with its provenance, and the context gets
 * only path, sha256, counts, columns, warnings and the verdict (`output_file.ts`, `bwQueryFlatTool`).
 */
import { pick, readToFile, type OutputContext } from './output_file.js';
import {
  QUERY_API_DEFAULT_PATH,
  QUERY_API_PATH_ENV,
  postJson,
  requireJson,
  servicePath,
  stop,
  transportVerdict,
  withLogonParams,
  type ZServiceClient,
} from './zservice.js';

export { QUERY_API_DEFAULT_PATH, QUERY_API_PATH_ENV };

export const QUERY_API_MAX_PAGE = 5000;
export const QUERY_API_HARD_MAX_ROWS = 20000;
export const QUERY_API_DEFAULT_MAX_ROWS = 1000;

const FILTER_OPS = ['EQ', 'NE', 'BT', 'NB', 'GT', 'GE', 'LT', 'LE'] as const;
const RANGE_OPS = new Set(['BT', 'NB']);
const NAME_RE = /^[A-Z0-9_/]{1,60}$/;
const AGGREGATE_MARKER = 'SUMME';
const TOTALS_LABELS = new Set(['RISULTATOGLOBALE', 'RISULTATOCOMPLESSIVO', 'OVERALLRESULT', 'GESAMTERGEBNIS', 'RESULT', 'RISULTATO', 'TOTALE']);
const MEASURE_KEY_RE = /^QvCell\d+/i;
const KEY_SUFFIXES = ['DisplayKey', 'MediumText', 'ShortText', 'LongText', 'Text', 'Key'];
const KEY_REPS = new Set(['DisplayKey', 'Key']);
const TEXT_AS_KEY_RE = /^[A-Za-z0-9_./-]{1,20}$/;

/** What each errorCode of the service means, and what to do. */
export const QUERY_API_ERRORS: Record<string, string> = {
  INVALID_INPUT: 'query, offset or limit not valid.',
  INVALID_VARIABLE_VALUES: 'a variable not recognised, not supported, or a value not valid — an interval (low/high) on a variable that takes single values included.',
  VARIABLE_INPUT_REQUIRED: 'a mandatory variable is missing — or a value in the wrong format, which the service treats as missing (BICS dates: DD.MM.YYYY for 0CALDAY, MM.YYYY for 0CALMONTH).',
  INVALID_QUERY: 'the query does not exist, or the default query of a CompositeProvider cannot be initialized.',
  INVALID_FILTER: 'the filter tree is malformed: structure, dimension, sign, operator or values. A value the service cannot interpret does not arrive here: it is dropped silently.',
  INVALID_NAVIGATION: 'layout not valid or dimension not available: read availableDimensions with probe.',
  NO_AUTHORITY: 'the user is not authorized for the query.',
  EXECUTION_ERROR: 'BICS failed while executing. On a fine drilldown, ask at a coarser granularity instead of repeating the same call.',
};

export function queryApiPath(env: NodeJS.ProcessEnv = process.env): string | null {
  return servicePath(QUERY_API_PATH_ENV, QUERY_API_DEFAULT_PATH, env);
}

const norm = (s: unknown): string => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

export interface QueryVariable { name: string; value?: string; low?: string; high?: string }
export interface DimensionFilter { dimension: string; sign: 'I' | 'E'; operator: string; low: string; high?: string }

export interface QueryFlatArgs {
  query: unknown;
  infoprovider?: unknown;
  query_variables?: unknown;
  rows?: unknown;
  columns?: unknown;
  dimension_filters?: unknown;
  offset?: unknown;
  page_size?: unknown;
  all_pages?: unknown;
  max_rows?: unknown;
  probe?: unknown;
}

function name(value: unknown, what: string, allowBang = false): string {
  const s = typeof value === 'string' ? value.trim().toUpperCase() : '';
  const bare = allowBang && s.startsWith('!') ? s.slice(1) : s;
  if (!NAME_RE.test(bare)) {
    throw new Error(`${what} must be a technical name (letters, digits, "_" and "/"${allowBang ? '; "!" in front reads a provider directly' : ''}).`);
  }
  return s;
}

function intArg(value: unknown, what: string, dflt: number, min: number, max: number): number {
  if (value === undefined || value === null) return dflt;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${what} must be an integer from ${min} to ${max}.`);
  return n;
}

export function validateVariables(value: unknown): QueryVariable[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error('query_variables must be an array of { name, value } or { name, low, high }.');
  return value.map((raw, i) => {
    const v = (raw ?? {}) as Record<string, unknown>;
    const where = `query_variables[${i}]`;
    const n = typeof v.name === 'string' ? v.name.trim() : '';
    if (!n || n.length > 60) throw new Error(`${where}.name is required (the technical or the alternative name).`);
    const has = (k: string) => v[k] !== undefined && v[k] !== null && String(v[k]).trim() !== '';
    if (has('value') && (has('low') || has('high'))) throw new Error(`${where}: value, or low and high — not both.`);
    if (has('value')) return { name: n, value: String(v.value).trim() };
    if (has('low') && has('high')) return { name: n, low: String(v.low).trim(), high: String(v.high).trim() };
    throw new Error(`${where}: give value, or both low and high (an interval needs both bounds).`);
  });
}

export function validateFilters(value: unknown): DimensionFilter[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error('dimension_filters must be an array.');
  if (value.length > 50) throw new Error('dimension_filters: at most 50 conditions.');
  return value.map((raw, i) => {
    const f = (raw ?? {}) as Record<string, unknown>;
    const where = `dimension_filters[${i}]`;
    const dimension = name(f.dimension, `${where}.dimension`);
    const operator = typeof f.operator === 'string' ? f.operator.trim().toUpperCase() : 'EQ';
    if (!(FILTER_OPS as readonly string[]).includes(operator)) throw new Error(`${where}.operator must be one of ${FILTER_OPS.join(', ')}.`);
    const low = f.low === undefined || f.low === null ? '' : String(f.low).trim();
    if (!low) throw new Error(`${where}.low is required (the value in external key format, as DisplayKey shows it).`);
    const high = f.high === undefined || f.high === null || String(f.high).trim() === '' ? undefined : String(f.high).trim();
    if (RANGE_OPS.has(operator) && high === undefined) throw new Error(`${where}: ${operator} needs both low and high.`);
    if (!RANGE_OPS.has(operator) && high !== undefined) throw new Error(`${where}: only BT and NB take high.`);
    const c: DimensionFilter = { dimension, sign: f.exclude === true ? 'E' : 'I', operator, low };
    if (high !== undefined) c.high = high;
    return c;
  });
}

function validateAxis(value: unknown, what: string): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new Error(`${what} must be an array of dimension names.`);
  const out = value.map((v, i) => name(v, `${what}[${i}]`));
  if (new Set(out).size !== out.length) throw new Error(`${what}: a dimension appears twice.`);
  return out;
}

/** One AND group at the root and the conditions under it: nested groups and OR are not part of the service's contract. */
export function buildFilterTree(conds: DimensionFilter[]): Array<Record<string, unknown>> | undefined {
  if (conds.length === 0) return undefined;
  return [
    { id: 1, parent: 0, nodeType: 'GROUP', logicalOperator: 'AND' },
    ...conds.map((c, i) => ({
      id: i + 2, parent: 1, nodeType: 'CONDITION', dimension: c.dimension, sign: c.sign, operator: c.operator, low: c.low,
      ...(c.high !== undefined ? { high: c.high } : {}),
    })),
  ];
}

export function buildPayload(p: {
  query: string; infoprovider?: string; variables: QueryVariable[]; offset: number; limit: number;
  rows?: string[]; columns?: string[]; filters: DimensionFilter[];
}): Record<string, unknown> {
  const out: Record<string, unknown> = { query: p.query, offset: p.offset, limit: p.limit };
  if (p.infoprovider) out.infoprovider = p.infoprovider;
  if (p.variables.length) out.parameters = p.variables;
  if (p.rows !== undefined || p.columns !== undefined) out.layout = { enabled: true, rows: p.rows ?? [], columns: p.columns ?? [] };
  const tree = buildFilterTree(p.filters);
  if (tree) out.filterTree = tree;
  return out;
}

type Row = Record<string, unknown>;

const dimKeys = (row: Row): string[] => Object.keys(row).filter((k) => !MEASURE_KEY_RE.test(k));

/** (base, representation) of a flat dimension key; names are truncated, so the longest suffix prefix wins. */
export function splitSuffix(key: string): [string, string] {
  const kl = key.toLowerCase();
  let best: [number, string] | undefined;
  for (const s of KEY_SUFFIXES) {
    for (let ln = s.length; ln >= 3; ln--) {
      if (key.length > ln && kl.endsWith(s.slice(0, ln).toLowerCase())) {
        if (!best || ln > best[0]) best = [ln, s];
        break;
      }
    }
  }
  return best ? [key.slice(0, -best[0]), best[1]] : [key, '(plain)'];
}

/** The flat key that carries the dimension, DisplayKey preferred. */
export function flatKeyForDim(row: Row, dim: string): string | undefined {
  const target = norm(dim);
  const hits = dimKeys(row)
    .map((k) => [k, splitSuffix(k)] as const)
    .filter(([, [base]]) => norm(base) === target)
    .map(([k, [, suff]]) => [suff === 'DisplayKey' ? 0 : 1, k] as const)
    .sort((a, b) => a[0] - b[0] || a[1].localeCompare(b[1]));
  return hits[0]?.[1];
}

const DATE_RE = /^(\d{2})\.(\d{2})\.(\d{4})$/;
/** A period in external format: MM.YYYY (0CALMONTH, 0CALWEEK) or PPP.YYYY (0FISCPER). Not a decimal number. */
const PERIOD_RE = /^(\d{2,3})\.(\d{4})$/;
const NUM_RE = /^[-+]?\d+(?:[.,]\d+)?$/;

/**
 * Compare two values as the service does: periods by (year, period), numbers as numbers, BICS
 * dates (DD.MM.YYYY) by date, the rest as text. Periods first: "11.2023" read as a number lies
 * between "01.2024" and "12.2024".
 */
function compare(a: unknown, b: unknown): number {
  const sa = a === undefined || a === null ? '' : String(a).trim();
  const sb = b === undefined || b === null ? '' : String(b).trim();
  const pa = sa.match(PERIOD_RE);
  const pb = sb.match(PERIOD_RE);
  if (pa && pb) return Math.sign(Number(pa[2]) - Number(pb[2]) || Number(pa[1]) - Number(pb[1]));
  if (NUM_RE.test(sa) && NUM_RE.test(sb)) return Math.sign(Number(sa.replace(',', '.')) - Number(sb.replace(',', '.')));
  const key = (s: string) => {
    const d = s.match(DATE_RE);
    return d ? `${d[3]}${d[2]}${d[1]}` : s.toUpperCase();
  };
  const ka = key(sa);
  const kb = key(sb);
  return ka < kb ? -1 : ka > kb ? 1 : 0;
}

function satisfies(value: unknown, c: DimensionFilter): boolean {
  const lo = compare(value, c.low);
  const hi = compare(value, c.high);
  let ok: boolean;
  switch (c.operator) {
    case 'EQ': ok = lo === 0; break;
    case 'NE': ok = lo !== 0; break;
    case 'BT': ok = lo >= 0 && hi <= 0; break;
    case 'NB': ok = !(lo >= 0 && hi <= 0); break;
    case 'GT': ok = lo > 0; break;
    case 'GE': ok = lo >= 0; break;
    case 'LT': ok = lo < 0; break;
    default: ok = lo <= 0;
  }
  return c.sign === 'E' ? !ok : ok;
}

/**
 * Did each filter bite? APPLIED, IGNORED (a row breaks a condition: the perimeter is wider than
 * asked) or UNVERIFIABLE (the dimension is not in the result, or shown only as text with an
 * operator other than EQ). On a text-only dimension an EQ is checked by cardinality: several
 * distinct texts break it; a single one that is not the value asked for proves nothing, since it
 * can be the text of another member.
 */
export function verifyFilters(rows: Row[], conds: DimensionFilter[]): { status: string; conditions: Array<Record<string, unknown>> } {
  if (conds.length === 0) return { status: 'NOT_REQUESTED', conditions: [] };
  const head = rows[0];
  let violated = 0;
  let verified = 0;
  const details: Array<Record<string, unknown>> = [];
  for (const c of conds) {
    const key = head ? flatKeyForDim(head, c.dimension) : undefined;
    if (!key) {
      details.push({ ...c, verifiable: false, reason: 'dimension not in the result: put it on rows to make the filter verifiable' });
      continue;
    }
    const members = rows.map((r) => r[key]).filter((v) => String(v ?? '').trim().toUpperCase() !== AGGREGATE_MARKER);
    let outside = members.filter((v) => !satisfies(v, c));
    let method = 'value';
    if (!KEY_REPS.has(splitSuffix(key)[1])) {
      const eq = c.operator === 'EQ' && c.sign === 'I';
      const keyLike = members.length > 0 && members.every((v) => TEXT_AS_KEY_RE.test(String(v ?? '').trim()));
      if (eq && outside.length === 0) method = 'text_as_key';
      else if (eq) {
        const distinct = new Set(members.map(norm));
        if (distinct.size <= 1) {
          details.push({
            ...c, verifiable: false, flat_key: key,
            reason: 'the dimension shows only its text, one distinct text that is not the value asked for: it can be another member. Put the key on rows to verify.',
          });
          continue;
        }
        method = 'cardinality';
        outside = [...new Set(members.map(String))];
      } else if (keyLike) method = 'text_as_key';
      else {
        details.push({ ...c, verifiable: false, flat_key: key, reason: 'the dimension shows only its text and the operator is not EQ' });
        continue;
      }
    }
    verified++;
    if (outside.length) violated++;
    details.push({ ...c, verifiable: true, flat_key: key, method, violations: outside.length, sample: outside.slice(0, 5) });
  }
  return { status: violated ? 'IGNORED' : verified ? 'APPLIED' : 'UNVERIFIABLE', conditions: details };
}

/** A total or subtotal row: a dimension carries a total label, or every dimension field is empty. */
export function isTotalRow(row: Row, dkeys: string[]): boolean {
  const vals = dkeys.map((k) => row[k]);
  if (vals.some((v) => typeof v === 'string' && TOTALS_LABELS.has(norm(v)))) return true;
  return vals.length > 0 && vals.every((v) => v === null || v === undefined || (typeof v === 'string' && !v.trim()));
}

export function splitTotals(rows: Row[]): { data: Row[]; totals: Row[] } {
  if (rows.length === 0) return { data: [], totals: [] };
  const dkeys = dimKeys(rows[0]);
  if (dkeys.length === 0) return { data: rows, totals: [] };
  const data: Row[] = [];
  const totals: Row[] = [];
  for (const r of rows) (isTotalRow(r, dkeys) ? totals : data).push(r);
  return { data, totals };
}

/** Mandatory variables of the answer that the call did not fill, by name or alternative name. */
export function missingMandatory(resp: unknown, given: QueryVariable[]): Array<Record<string, unknown>> {
  const names = new Set(given.map((v) => norm(v.name)));
  const vars = (resp as { variables?: unknown })?.variables;
  if (!Array.isArray(vars)) return [];
  return (vars as Array<Record<string, unknown>>)
    .filter((v) => v.mandatory === true)
    .filter((v) => ![norm(v.name), norm(v.alternativeName)].some((n) => n && names.has(n)))
    .map((v) => ({
      name: v.name, alternativeName: v.alternativeName, text: v.text,
      referenceCharacteristic: v.referenceCharacteristic, inputEnabled: v.inputEnabled,
    }));
}

interface Answer {
  errorCode?: string; errorText?: string; rowCount?: number; data?: Row[];
  variables?: unknown[]; dimensions?: unknown[]; availableDimensions?: unknown[]; measures?: Array<Record<string, unknown>>;
}

/**
 * Execute the query (or read a provider with "!NAME") with variables, layout and filters on a
 * BICS instance of its own, and return flat rows with the technical names, or a STOP verdict.
 */
export async function bwQueryFlat(client: ZServiceClient, args: QueryFlatArgs): Promise<string> {
  const query = name(args.query, 'query', true);
  const infoprovider = args.infoprovider === undefined || args.infoprovider === null || args.infoprovider === ''
    ? undefined : name(args.infoprovider, 'infoprovider');
  const variables = validateVariables(args.query_variables);
  const rows = validateAxis(args.rows, 'rows');
  const columns = validateAxis(args.columns, 'columns');
  const filters = validateFilters(args.dimension_filters);
  const probe = args.probe === true;
  const offset0 = intArg(args.offset, 'offset', 0, 0, 10_000_000);
  const pageSize = probe ? 1 : intArg(args.page_size, 'page_size', 1000, 1, QUERY_API_MAX_PAGE);
  const maxRows = intArg(args.max_rows, 'max_rows', QUERY_API_DEFAULT_MAX_ROWS, 1, QUERY_API_HARD_MAX_ROWS);
  const allPages = !probe && args.all_pages === true;
  const path = queryApiPath();
  if (!path) throw new Error(`The flat query service is switched off (${QUERY_API_PATH_ENV}=off).`);
  const url = withLogonParams(path, client);
  const intervals = variables.filter((v) => v.low !== undefined).map((v) => v.name);
  const base = { query, ...(infoprovider ? { infoprovider } : {}), endpoint: path };

  const collected: Row[] = [];
  let last: Answer = {};
  let pages = 0;
  let offset = offset0;
  let truncated = false;
  /** true: a full page, there are more rows; 'possible': page_size - 1 rows, the end or a full page of the service's limit - 1 defect. */
  let more: boolean | 'possible' = false;
  const maxPages = Math.ceil(maxRows / pageSize) + 1;

  for (;;) {
    const payload = probe
      ? buildPayload({ query, infoprovider, variables, offset: 0, limit: 1, filters: [] })
      : buildPayload({ query, infoprovider, variables, offset, limit: pageSize, rows, columns, filters });
    const r = await postJson(client, url, payload);
    requireJson('of the flat query', path, r, { ...base, page_offset: offset });
    const ans = (r.json ?? {}) as Answer;
    const code = typeof ans.errorCode === 'string' ? ans.errorCode : '';
    pages++;

    if (code === 'VARIABLE_INPUT_REQUIRED' || (probe && missingMandatory(ans, variables).length > 0)) {
      const missing = missingMandatory(ans, variables);
      const verdict = {
        VERDICT: 'STOP_MISSING_VARIABLE',
        why: missing.length
          ? 'the query needs variables that were not given: ask the user for their values, do not guess them.'
          : 'the service reports a missing variable although every mandatory one was given by name: the format of a value is almost always the cause. ' +
            QUERY_API_ERRORS.VARIABLE_INPUT_REQUIRED,
        missing_variables: missing,
        ...base,
        variables_given: variables,
        meta: { variables: ans.variables ?? [] },
      };
      if (probe) return JSON.stringify({ ...verdict, VERDICT: 'PROBE_MISSING_VARIABLE', meta: meta(ans) }, null, 2);
      stop(verdict);
    }
    if (code && code !== 'NO_APPLICABLE_DATA') {
      stop({
        VERDICT: 'STOP_BICS',
        errorCode: code,
        errorText: ans.errorText ?? '',
        http_status: r.status,
        meaning: QUERY_API_ERRORS[code] ?? 'not a documented error code of the service.',
        ...(code === 'INVALID_VARIABLE_VALUES' && intervals.length
          ? { hint: `an interval was given on ${intervals.join(', ')}: a variable that takes single values answers exactly this. Give it a single value, and close the window with a dimension filter instead.` }
          : {}),
        ...base,
        page_offset: offset,
      });
    }
    if (r.status >= 400) {
      const t = transportVerdict('of the flat query', path, r);
      stop({ ...(t ?? { VERDICT: 'STOP_HTTP', why: `HTTP ${r.status} without errorCode: ${r.text.slice(0, 400)}` }), ...base });
    }

    last = ans;
    if (probe) {
      return JSON.stringify(
        { VERDICT: 'PROBE', ...base, variables_given: variables, generated_at: new Date().toISOString(), meta: meta(ans), sample_row: (ans.data ?? [])[0] },
        null,
        2,
      );
    }
    const page = Array.isArray(ans.data) ? ans.data : [];
    collected.push(...page);
    // A short page ends the result. Not `< pageSize`: the service has returned limit - 1 rows on
    // full pages, and that condition stopped the paging after the first page.
    const short = page.length === 0 || page.length < pageSize - 1;
    if (collected.length >= maxRows) {
      truncated = collected.length > maxRows || !short;
      collected.length = Math.min(collected.length, maxRows);
      break;
    }
    if (short) break;
    if (!allPages) { more = page.length >= pageSize ? true : 'possible'; break; }
    if (pages >= maxPages) { truncated = true; break; }
    offset += page.length;
  }

  if (collected.length === 0) {
    stop({
      VERDICT: 'STOP_NODATA',
      why: 'no rows for this query, variables and filters (NO_APPLICABLE_DATA or an empty answer). Check the variables and the system.',
      ...base,
      variables_given: variables,
      filters,
    });
  }

  const { data, totals } = splitTotals(collected);
  const check = verifyFilters(data, filters);
  if (check.status === 'IGNORED') {
    stop({
      VERDICT: 'STOP_FILTER_IGNORED',
      why: 'a filter did not bite: rows outside the condition came back. A value the service cannot interpret drops the condition silently ' +
        'and answers a wider set. Check the value format (external key, as DisplayKey shows it; dates DD.MM.YYYY).',
      filters_check: check,
      ...base,
    });
  }
  const dimsInData = data[0] ? dimKeys(data[0]) : [];
  const aggregateRows = data.filter((r) => dimsInData.some((k) => String(r[k] ?? '').trim().toUpperCase() === AGGREGATE_MARKER)).length;
  const measures = Array.isArray(last.measures) ? last.measures : [];
  const nonSummable = measures.filter((m) => m.summable === false).map((m) => m.fieldPrefix ?? m.name);
  const warnings: string[] = [];
  if (aggregateRows) warnings.push(`${aggregateRows} row(s) carry ${AGGREGATE_MARKER} on a dimension: partial aggregates. Summing the data without them double counts.`);
  if (nonSummable.length) warnings.push(`measures with exception aggregation (${nonSummable.join(', ')}): the sum of the rows is not the total; compare cell by cell at the same drilldown.`);
  if (truncated) warnings.push(`cut at max_rows ${maxRows}: there are more rows.`);
  if (more === 'possible') warnings.push(`the page has page_size - 1 rows: it can be the last one, or a full page (the service has answered full pages with limit - 1 rows). Ask next_offset to know.`);
  if ((rows?.length ?? 0) > 0) warnings.push('per-member values of a drilldown: confirm a number that matters with a call filtered on that member.');
  if (check.status === 'UNVERIFIABLE') warnings.push('the filters could not be verified on the result: put the filtered dimensions on rows.');

  return JSON.stringify(
    {
      VERDICT: 'OK',
      ...base,
      provenance: {
        variables: variables,
        layout: rows !== undefined || columns !== undefined ? { rows: rows ?? [], columns: columns ?? [] } : 'query default',
        filters,
        filters_applied: check.status === 'APPLIED' ? true : check.status === 'NOT_REQUESTED' ? undefined : null,
        offset: offset0,
        page_size: pageSize,
        pages,
        row_count: data.length,
        excluded_total_rows: totals.length,
        truncated,
        ...(more || truncated ? { more_rows: truncated ? true : more, next_offset: offset0 + collected.length } : {}),
        generated_at: new Date().toISOString(),
      },
      warnings,
      filters_check: check,
      meta: meta(last),
      data,
      totals,
    },
    null,
    2,
  );
}

/**
 * What the context gets of a flat query written to file: verdict, counts, paging, filter check, columns, warnings
 * and the measures (to read the QvCell columns). Never the rows, the totals or the probe's sample row.
 */
export function queryFlatSummary(answer: unknown): Record<string, unknown> {
  const a = (answer ?? {}) as Record<string, unknown>;
  const data = Array.isArray(a.data) ? (a.data as Row[]) : undefined;
  const totals = Array.isArray(a.totals) ? (a.totals as Row[]) : undefined;
  const columns: string[] = [];
  for (const r of data ?? []) for (const k of Object.keys(r)) if (!columns.includes(k)) columns.push(k);
  const fc = a.filters_check as { status?: unknown } | undefined;
  const m = a.meta as { measures?: unknown } | undefined;
  return {
    ...pick(a, ['VERDICT', 'why', 'query', 'infoprovider', 'missing_variables', 'warnings']),
    ...(a.provenance && typeof a.provenance === 'object'
      ? { provenance: pick(a.provenance, ['row_count', 'excluded_total_rows', 'pages', 'truncated', 'more_rows', 'next_offset', 'filters_applied', 'generated_at']) }
      : {}),
    ...(fc?.status !== undefined ? { filters_check_status: fc.status } : {}),
    ...(data ? { n_rows: data.length, n_columns: columns.length, columns } : {}),
    ...(totals ? { n_totals: totals.length } : {}),
    ...(Array.isArray(m?.measures) ? { measures: m.measures } : {}),
    rows_in_file: data ? 'risposta.data (one object per row); totals in risposta.totals' : 'no rows in this answer: metadata in risposta.meta',
  };
}

/** `bw_query_flat` as the server calls it: the arguments as received, `output_path` checked before the query. */
export async function bwQueryFlatTool(
  client: ZServiceClient,
  args: Record<string, unknown> | undefined,
  ctx: OutputContext = {},
): Promise<string> {
  const a = args ?? {};
  return readToFile(
    { outputPath: a.output_path, tool: 'bw_query_flat', args: a, remote: ctx.remote, env: ctx.env },
    () =>
      bwQueryFlat(client, {
        query: a.query,
        infoprovider: a.infoprovider,
        query_variables: a.query_variables,
        rows: a.rows,
        columns: a.columns,
        dimension_filters: a.dimension_filters,
        offset: a.offset,
        page_size: a.page_size,
        all_pages: a.all_pages,
        max_rows: a.max_rows,
        probe: a.probe,
      }),
    queryFlatSummary,
  );
}

function meta(ans: Answer): Record<string, unknown> {
  return {
    variables: ans.variables ?? [],
    dimensions: ans.dimensions ?? [],
    availableDimensions: ans.availableDimensions ?? [],
    measures: ans.measures ?? [],
  };
}
