// Esecuzioni PROD: avvio di una process chain, ripetizione di un passo fallito, run di un DTP.
//
// PROD resta in sola lettura (environments.ts, regola 1): i tool base (`bw_start_process_chain`,
// `bw_restart_process_chain_step`, `bw_run_dtp`) con environment="prod" sono rifiutati come sempre.
// Queste tre esecuzioni passano SOLO da alias col nome proprio (`bw_prod_*`, come gli alias `dsp_prod_*`
// del server DSP), cosi' i permessi di Claude Code, i divieti delle skill e quelli degli agenti li
// governano per nome. Ogni altra scrittura resta chiusa su PROD, anche con questi alias accesi.
//
// Accensione: BW_PROD_OPS = elenco separato da virgole di start_chain, restart_step, run_dtp (la scrive il
// lanciatore di sphera dal profilo del progetto). Valore sconosciuto: errore di configurazione, il server non
// parte. Facoltativa BW_PROD_OPS_OBJECTS: le sole chain e i soli DTP ammessi (nomi esatti, o prefisso con `*`
// finale); vuota = tutti. Solo stdio: un'istanza HTTP (identita' da XSUAA) non li offre.
//
// Protezioni di ogni chiamata, nel server:
// 1. `dry_run: true` legge lo stato (la chain non gira gia', il passo e' ancora fallito, il DTP esiste) e
//    risponde con cosa farebbe e con un `confirm_token`;
// 2. la chiamata vera vuole quel `confirm_token`: vale 10 minuti, una volta sola, per gli stessi argomenti;
//    lo stato si rilegge e deve essere quello della prova, altrimenti si rifa' la prova;
// 3. dopo l'esecuzione il tool base rilegge (nuova istanza del passo, stato del run, request del DTP).
// Il resto (un piano approvato dall'utente, il clic sul permesso `ask`) sta nel progetto.

import { createHash, randomBytes } from 'node:crypto';
import { BwClient, odataString } from './bw-client.js';
import { readChainSteps, readRunStatus, isRunning, selectStepToRestart } from './tools/process_chain_run.js';
import { bwGetDtpDetails } from './tools/dtp.js';

export const PROD_OPS = {
  start_chain: { alias: 'bw_prod_start_process_chain', base: 'bw_start_process_chain', object: 'name' },
  restart_step: { alias: 'bw_prod_restart_process_chain_step', base: 'bw_restart_process_chain_step', object: 'chain_id' },
  run_dtp: { alias: 'bw_prod_run_dtp', base: 'bw_run_dtp', object: 'dtp_name' },
} as const;

export type ProdOp = keyof typeof PROD_OPS;
export const PROD_OP_KEYS = Object.keys(PROD_OPS) as ProdOp[];
export const PROD_ALIASES: readonly string[] = PROD_OP_KEYS.map((k) => PROD_OPS[k].alias);

export interface ProdOpsConfig {
  ops: Set<ProdOp>;
  /** Chain e DTP ammessi; null = tutti. */
  objects: string[] | null;
  error?: string;
}

function list(value: string | undefined): string[] {
  return (value ?? '').split(',').map((s) => s.trim()).filter(Boolean);
}

/** BW_PROD_OPS e BW_PROD_OPS_OBJECTS. Un valore sconosciuto e' un errore: non si accende niente a meta'. */
export function prodOpsFromEnv(env: NodeJS.ProcessEnv = process.env): ProdOpsConfig {
  const requested = list(env.BW_PROD_OPS).map((s) => s.toLowerCase());
  const unknown = requested.filter((s) => !(PROD_OP_KEYS as string[]).includes(s));
  const objects = list(env.BW_PROD_OPS_OBJECTS).map((s) => s.toUpperCase());
  const bad = objects.filter((o) => !/^[A-Z0-9_/]+\*?$/.test(o));
  if (unknown.length > 0) {
    return { ops: new Set(), objects: null, error: `BW_PROD_OPS: unknown value(s) ${unknown.join(', ')} (allowed: ${PROD_OP_KEYS.join(', ')})` };
  }
  if (bad.length > 0) {
    return { ops: new Set(), objects: null, error: 'BW_PROD_OPS_OBJECTS: names of letters, digits, _ and /, optionally ending in *' };
  }
  return { ops: new Set(requested as ProdOp[]), objects: objects.length > 0 ? objects : null };
}

export function prodOpOf(name: string): ProdOp | undefined {
  return PROD_OP_KEYS.find((k) => PROD_OPS[k].alias === name);
}

export function objectAllowed(cfg: ProdOpsConfig, name: string): boolean {
  if (!cfg.objects) return true;
  const n = name.trim().toUpperCase();
  return cfg.objects.some((o) => (o.endsWith('*') ? n.startsWith(o.slice(0, -1)) : n === o));
}

interface ToolDef {
  name: string;
  description: string;
  inputSchema: { type: string; properties?: Record<string, unknown>; required?: string[] };
  annotations?: Record<string, unknown>;
}

const GUARD_PROPERTIES = {
  dry_run: {
    type: 'boolean',
    description:
      'true = read the state and say what would run, without running it; the answer carries confirm_token. ' +
      'Always first, with the same arguments.',
  },
  confirm_token: {
    type: 'string',
    description: 'The confirm_token of the dry run with the same arguments (valid 10 minutes, once). Required to run.',
  },
};

/** Le definizioni degli alias accesi, copiate dai tool base: stesso schema piu' dry_run e confirm_token, niente environment. */
export function prodAliasDefinitions<T extends ToolDef>(base: readonly T[], cfg: ProdOpsConfig): ToolDef[] {
  const out: ToolDef[] = [];
  for (const op of PROD_OP_KEYS) {
    if (!cfg.ops.has(op)) continue;
    const def = base.find((t) => t.name === PROD_OPS[op].base);
    if (!def) continue;
    const scope = cfg.objects ? ` Only these objects are admitted: ${cfg.objects.join(', ')}.` : '';
    out.push({
      name: PROD_OPS[op].alias,
      description:
        `PROD only (environment fixed to prod, no environment parameter): ${def.description} ` +
        'Two calls: first dry_run=true (reads the state, runs nothing, returns confirm_token), then the same arguments ' +
        'with confirm_token. A refused or expired token means: repeat the dry run, never retry blindly.' + scope,
      inputSchema: {
        ...def.inputSchema,
        properties: { ...(def.inputSchema.properties ?? {}), ...GUARD_PROPERTIES },
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    });
  }
  return out;
}

// ── confirm_token ────────────────────────────────────────────────────────────

const TOKEN_TTL_MS = 10 * 60 * 1000;

interface Issued {
  key: string;
  expires: number;
}

function canonical(op: ProdOp, args: Record<string, unknown>, snapshot: string): string {
  const clean = Object.keys(args)
    .filter((k) => k !== 'dry_run' && k !== 'confirm_token')
    .sort()
    .map((k) => [k, typeof args[k] === 'string' ? (args[k] as string).trim().toUpperCase() : args[k]]);
  return createHash('sha256').update(JSON.stringify([op, clean, snapshot])).digest('hex');
}

/** Gettoni di conferma in memoria: un processo, nessun file. */
export class ConfirmTokens {
  private issued = new Map<string, Issued>();
  constructor(private now: () => number = Date.now) {}

  issue(op: ProdOp, args: Record<string, unknown>, snapshot: string): string {
    const token = randomBytes(12).toString('hex');
    this.issued.set(token, { key: canonical(op, args, snapshot), expires: this.now() + TOKEN_TTL_MS });
    return token;
  }

  /** undefined se valido (e lo consuma), altrimenti il motivo del rifiuto. */
  consume(op: ProdOp, args: Record<string, unknown>, snapshot: string, token: unknown): string | undefined {
    if (typeof token !== 'string' || !token) {
      return 'confirm_token is missing: call first with dry_run=true and the same arguments.';
    }
    const entry = this.issued.get(token);
    if (!entry) return 'confirm_token is unknown or already used: repeat the dry run.';
    this.issued.delete(token);
    if (this.now() > entry.expires) return 'confirm_token expired (10 minutes): repeat the dry run.';
    if (entry.key !== canonical(op, args, snapshot)) {
      return 'confirm_token does not match: the arguments or the state in BW changed since the dry run. Repeat the dry run.';
    }
    return undefined;
  }
}

// ── errore del server dopo la chiamata vera ──────────────────────────────────

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

const SERVER_ERROR = /HTTP 5\d\d/;

/**
 * Un errore 5xx del sistema non dice che l'esecuzione non sia partita: il 12/12/2026 una ripetizione di passo ha risposto
 * HTTP 500 MESSAGE_TYPE_UNKNOWN da ChainProcessRestart e subito dopo la chain risultava attiva. A un errore 5xx si aggiunge
 * l'istruzione di rileggere lo stato prima di riprovare; un nuovo dry_run rifiuta comunque una chain gia' attiva.
 */
export function withServerErrorHint(op: ProdOp, result: ToolResult): ToolResult {
  if (!result.isError) return result;
  const text = result.content.map((c) => c.text).join('\n');
  if (!SERVER_ERROR.test(text)) return result;
  const what = op === 'run_dtp' ? 'the DTP requests' : 'the process chain log';
  const hint =
    `\n\nThe system answered with a server error, but the ${PROD_OPS[op].alias} call may have started anyway ` +
    `(seen with SAP: HTTP 500 MESSAGE_TYPE_UNKNOWN, chain active right after). Do NOT retry: first re-read ${what} ` +
    `with bw_monitor (environment prod). A new dry_run refuses a chain that is already running.`;
  return { ...result, content: [...result.content, { type: 'text' as const, text: hint }] };
}

// ── stato prima dell'esecuzione ──────────────────────────────────────────────

export interface Preflight {
  /** Cosa farebbe la chiamata, per l'utente. */
  summary: string[];
  /** Lo stato da cui dipende: la chiamata vera lo rilegge e deve essere uguale. */
  snapshot: string;
}

async function lastChainLog(client: BwClient, chain: string): Promise<{ found: boolean; logId: string }> {
  const filter = encodeURIComponent(`chainId eq ${odataString(chain)}`);
  const res = await client.rawGet(
    `/sap/opu/odata/sap/RV_C_PCMPROCESSCHAIN_CDS/Rv_C_PcmProcessChain?$format=json&$filter=${filter}`,
    { Accept: 'application/json' },
  );
  const rows = (JSON.parse(res.body) as { d?: { results?: Record<string, unknown>[] } }).d?.results ?? [];
  if (rows.length === 0) return { found: false, logId: '' };
  return { found: true, logId: String(rows[0]['logId'] ?? '').trim() };
}

function required(args: Record<string, unknown>, key: string): string {
  const v = args[key];
  if (typeof v !== 'string' || !v.trim()) throw new Error(`${key} is required`);
  return v.trim().toUpperCase();
}

/** Legge lo stato che la chiamata presuppone; un'esecuzione che non puo' partire e' un errore qui, prima del token. */
export async function prodPreflight(op: ProdOp, client: BwClient, args: Record<string, unknown>): Promise<Preflight> {
  if (op === 'start_chain') {
    const chain = required(args, 'name');
    const last = await lastChainLog(client, chain);
    if (!last.found) throw new Error(`Process chain ${chain} not found in the PROD process chain monitor.`);
    let state = 'never run';
    if (last.logId) {
      const status = await readRunStatus(client, last.logId);
      if (isRunning(status)) {
        throw new Error(
          `Process chain ${chain} is already running (log ${last.logId}, status ${status.status}). ` +
          'One run at a time: nothing started. Follow it with bw_get_process_chain_run_detail.',
        );
      }
      state = `last run ${last.logId}: ${status.status} (${status.statusType})`;
    }
    return {
      summary: [`Would start process chain ${chain} once, now, asynchronously, in PROD.`, `State: ${state}.`],
      snapshot: `chain|${chain}|${last.logId}`,
    };
  }
  if (op === 'restart_step') {
    const chain = required(args, 'chain_id');
    const log = required(args, 'log_id');
    const steps = await readChainSteps(client, chain, log);
    if (steps.length === 0) throw new Error(`No run ${log} of process chain ${chain} found in PROD.`);
    const step = selectStepToRestart(steps, typeof args.process_id === 'string' ? args.process_id : undefined);
    return {
      summary: [
        `Would repeat step ${step.processId} ${step.processType} ${step.processVariant}` +
          `${step.variantText ? ` (${step.variantText})` : ''} of ${chain} / ${log} in PROD.`,
        `Step status now: ${step.statusText || step.status}. The chain then continues from this step along its success links.`,
      ],
      snapshot: `step|${chain}|${log}|${step.processId}|${step.instance}|${step.status}`,
    };
  }
  const dtp = required(args, 'dtp_name');
  const details = await bwGetDtpDetails(client, dtp);
  const lines = details.split('\n').filter((l) => l.trim()).slice(0, 25);
  return {
    summary: [`Would start one run of DTP ${dtp} in PROD (a new request on its target).`, '', ...lines],
    snapshot: `dtp|${dtp}`,
  };
}
