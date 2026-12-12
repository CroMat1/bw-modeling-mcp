/**
 * Calls to customer ICF services under `/sap/bc/...` that answer JSON: the DTP simulation
 * service and the flat query service. They are not part of the BW modeling API, so they
 * are not in the discovery document and their path is configuration, not a constant.
 *
 * Every call goes through the same `BwClient` as the rest of the server (`rawPost` /
 * `rawGet`): destination, principal propagation and the Cloud Connector proxy apply here
 * too, and no credential is handled in this file.
 */

/** The part of `BwClient` these calls use; tests pass a fake with the same shape. */
export interface ZServiceClient {
  rawPost(url: string, body: string | Buffer, headers: Record<string, string>): Promise<{ body: string; headers: Record<string, string> }>;
  rawGet(url: string, headers: Record<string, string>): Promise<{ body: string; headers: Record<string, string> }>;
  readonly sapClient?: string;
  readonly language?: string;
}

/**
 * A path under /sap/bc/ made of plain segments: no `..`, no query, no host. The modeling API
 * (`/sap/bw/modeling/...`) is outside by construction: a tool classified as a read must not be
 * able to POST there because of a configuration value.
 */
const PATH_RE = /^\/sap\/bc\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+$/;

/** ICF nodes under /sap/bc/ that write or run code, never a customer JSON service. ICF paths ignore case. */
const FORBIDDEN_NODES = ['/sap/bc/adt', '/sap/bc/soap'];

export const DTP_SIM_PATH_ENV = 'BW_DTP_SIM_PATH';
export const DTP_SIM_DEFAULT_PATH = '/sap/bc/zbw_dtp_sim';
export const QUERY_API_PATH_ENV = 'BW_QUERY_API_PATH';
export const QUERY_API_DEFAULT_PATH = '/sap/bc/zbw_query_api';

/**
 * The customer services, each with the paths the others must keep away from. The flat query is a
 * read and the simulation is not: the query path is never the simulation's, nor one of its
 * subpaths (an ICF handler answers its subpaths too), even with the simulation switched off,
 * since its node still exists on the system.
 */
const SERVICES: Record<string, { fallback: string; what: string }> = {
  [DTP_SIM_PATH_ENV]: { fallback: DTP_SIM_DEFAULT_PATH, what: 'the DTP simulation service' },
  [QUERY_API_PATH_ENV]: { fallback: QUERY_API_DEFAULT_PATH, what: 'the flat query service' },
};

const OFF_RE = /^(off|none|false|0)$/i;

const within = (a: string, b: string): boolean => {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x === y || x.startsWith(`${y}/`);
};

/**
 * The service path from the environment, the fallback when it is not set, or `null` when it is
 * switched off (`off`). A malformed value, a node that is not a customer service, or a path that
 * overlaps another customer service is a configuration error, reported instead of used — before
 * any request.
 */
export function servicePath(envName: string, fallback: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = (env[envName] ?? '').trim();
  if (OFF_RE.test(raw)) return null;
  const value = raw || fallback;
  if (!PATH_RE.test(value)) {
    throw new Error(`${envName} must be an ICF path under /sap/bc/ such as ${fallback} (letters, digits, "_" and "-" between slashes); got an invalid value.`);
  }
  const forbidden = FORBIDDEN_NODES.find((n) => within(value, n));
  if (forbidden) throw new Error(`${envName} must not point to ${forbidden}: it is not a customer JSON service.`);
  for (const [otherEnv, other] of Object.entries(SERVICES)) {
    if (otherEnv === envName) continue;
    const configured = (env[otherEnv] ?? '').trim();
    const paths = [other.fallback, ...(configured && !OFF_RE.test(configured) ? [configured] : [])];
    if (paths.some((p) => within(value, p) || within(p, value))) {
      throw new Error(`${envName} must not be the path of ${other.what} (${otherEnv}), nor overlap it: the two services are classified differently.`);
    }
  }
  return value;
}

/** The path with `sap-client`, `sap-language` and the extra parameters in its query string. */
export function withLogonParams(path: string, client: ZServiceClient, extra: Record<string, string> = {}): string {
  const params = new URLSearchParams();
  if (client.sapClient) params.set('sap-client', client.sapClient);
  if (client.language) params.set('sap-language', client.language);
  for (const [k, v] of Object.entries(extra)) params.set(k, v);
  const qs = params.toString();
  return qs ? `${path}?${qs}` : path;
}

export interface ZResponse {
  status: number;
  /** The parsed body, or undefined when it is not JSON. */
  json: unknown;
  /** The body as text, cut to a readable length when it is not JSON. */
  text: string;
}

/**
 * `rawPost` / `rawGet` throw on HTTP >= 400 with `"<METHOD> <url> → HTTP <status>\n<body>"`
 * (`bwHttpError`). The services answer their own errors with a JSON body and a 4xx status, and
 * that body is what the caller classifies, so it is taken back out of the message here.
 * A transport failure (no status) is rethrown.
 */
function fromError(err: unknown): ZResponse {
  const message = err instanceof Error ? err.message : String(err);
  const m = message.match(/→ HTTP (\d{3})\n?([\s\S]*)$/);
  if (!m) throw err;
  return parsed(Number(m[1]), m[2]);
}

function parsed(status: number, body: string): ZResponse {
  let json: unknown;
  try {
    json = body.trim() ? JSON.parse(body) : undefined;
  } catch {
    json = undefined;
  }
  return { status, json, text: json === undefined ? body.slice(0, 600) : body };
}

export async function postJson(client: ZServiceClient, url: string, payload: unknown): Promise<ZResponse> {
  try {
    const { body } = await client.rawPost(url, JSON.stringify(payload), {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    });
    return parsed(200, body);
  } catch (err) {
    return fromError(err);
  }
}

export async function getJson(client: ZServiceClient, url: string): Promise<ZResponse> {
  try {
    const { body } = await client.rawGet(url, { Accept: 'application/json' });
    return parsed(200, body);
  } catch (err) {
    return fromError(err);
  }
}

/**
 * A refusal of the service that is not about the request itself: the path, the logon, the
 * authorization. Named the same way by both tools.
 */
export function transportVerdict(service: string, path: string, r: ZResponse): { VERDICT: string; why: string } | undefined {
  if (r.status === 404) {
    return {
      VERDICT: 'STOP_SERVICE_NOT_FOUND',
      why: `HTTP 404 on ${path}: the ICF service ${service} is not active or not installed on this system (transaction SICF), ` +
        'or the configured path is wrong. This says nothing about the object asked for.',
    };
  }
  if (r.status === 401) {
    return { VERDICT: 'STOP_AUTH', why: `HTTP 401 on ${path}: the logon was refused. A 401 does not prove the service exists.` };
  }
  if (r.status === 403) {
    return { VERDICT: 'STOP_AUTH', why: `HTTP 403 on ${path}: the user is not authorized for ${service}, or the ICF node refuses the call.` };
  }
  return undefined;
}

/**
 * An answer below 400 whose body is not JSON — a logon page in HTML, an empty body — is not an
 * empty result: without this it would read as 0 rows or 0 fields.
 */
export function requireJson(service: string, path: string, r: ZResponse, extra: Record<string, unknown> = {}): void {
  if (r.status >= 400 || r.json !== undefined) return;
  stop({
    VERDICT: 'STOP_NOT_JSON',
    why: `HTTP ${r.status} on ${path} with a body that is not JSON: not an answer ${service}. ` +
      'Typically a logon page (an expired session, SSO, a proxy) or a node that is not this service. Nothing was measured.',
    http_status: r.status,
    body_start: r.text.slice(0, 200),
    ...extra,
  });
}

/** Throw a verdict as the tool's error answer, so the caller sees it as a failure with its reason. */
export function stop(verdict: Record<string, unknown>): never {
  throw new Error(JSON.stringify(verdict, null, 2));
}
