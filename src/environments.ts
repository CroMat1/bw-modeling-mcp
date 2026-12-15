/**
 * Due ambienti BW, DEV e PROD, dietro una sola istanza del server: si sceglie a ogni chiamata con
 * l'argomento `environment` (`dev` | `prod`), come nel server MCP Datasphere.
 *
 * VARIABILI
 * ---------
 * Per ambiente (`<ENV>` = `DEV` o `PROD`):
 *   BW_<ENV>_URL, BW_<ENV>_USER, BW_<ENV>_PASSWORD   Basic Auth (BW/4HANA on-premise)
 *   BW_<ENV>_COOKIE_FILE                             al posto di utente e password (Bridge, SAML)
 *   BW_<ENV>_CLIENT                                  mandante, default 001
 *   BW_<ENV>_LABEL                                   etichetta del sistema (istruzioni, busta di output_path)
 *   BW_<ENV>_OUTPUT_ROOT                             radice di output_path per l'ambiente (se manca: BW_OUTPUT_ROOT)
 *   BW_DEV_READ_ONLY                                 sola lettura di DEV: attiva per default, la spegne solo 0/false
 *   BW_<ENV>_CA_FILE                                 CA (PEM) in piu' per il certificato TLS del sistema (se manca: BW_CA_FILE)
 *   BW_DEV_TLS_VERIFY                                verifica del certificato TLS di DEV: attiva per default, la spegne
 *                                                    solo 0/false (avviso all'avvio)
 *   BW_PROD_TLS_VERIFY                               NESSUN effetto (decisione D3 del 10/12/2026): su PROD la verifica non
 *                                                    si spegne; 0/false si ignora, con un avviso all'avvio
 * Comuni:
 *   BW_ALLOWED_ENVS   ambienti che il processo accetta di servire («dev», «prod», «dev,prod»).
 *                     Default `dev`, come nel DSP; con le sole variabili vecchie, default `prod`.
 *   BW_READ_ONLY      interruttore globale: un valore vero chiude TUTTI gli ambienti in sola lettura.
 *                     `0`/`false` non apre niente (si ignora, con un avviso): per DEV vale BW_DEV_READ_ONLY.
 *   BW_REQUIRE_ENVIRONMENT  un valore vero rende `environment` obbligatorio: una chiamata senza e' rifiutata anche con un
 *                     solo ambiente servito, e lo schema dei tool lo mette fra i `required` (decisione di Matteo del
 *                     15/12/2026 per sphera, che la impone dal lanciatore; spenta per default, chi usa il server da
 *                     solo non cambia comportamento).
 *   BW_LANGUAGE       lingua, condivisa dai due ambienti (la leggono anche i tool di scrittura).
 *   BW_CA_FILE        CA (PEM) comune, per gli ambienti senza BW_<ENV>_CA_FILE. NODE_EXTRA_CA_CERTS resta valida.
 *
 * REGOLE
 * ------
 * 1. **PROD e' sempre in sola lettura.** Nessuna variabile lo cambia: `BW_PROD_READ_ONLY=0` si ignora, con un avviso.
 *    Unica eccezione, fuori da qui: le tre esecuzioni degli alias `bw_prod_*` accese da `BW_PROD_OPS` (prod-ops.ts),
 *    con prova, token di conferma e rilettura; i tool base con environment="prod" restano rifiutati.
 * 2. **DEV scrive solo con `BW_DEV_READ_ONLY=0`** (o `false`), e solo se `BW_READ_ONLY` non chiude tutto.
 * 3. **Mai un ripiego.** Un ambiente chiesto e non ammesso, o ammesso e non configurato, e' un errore che nomina le
 *    variabili mancanti (mai i valori). Non si passa mai all'altro ambiente; una variabile `BW_<ENV>_*` non ricade
 *    sulla `BW_*` generica (a differenza di `_env_var` del DSP, che su dev ricade su `DSP_*`).
 * 4. **Compatibilita'.** Senza nessuna variabile nuova (`BW_DEV_*`/`BW_PROD_*` di URL o credenziali), le vecchie
 *    `BW_URL`, `BW_USER`, `BW_PASSWORD`, `BW_COOKIE_FILE`, `BW_CLIENT`, `BW_MCP_SYSTEM_LABEL` valgono come **PROD**, in
 *    sola lettura, con un avviso all'avvio. Con almeno una variabile nuova le vecchie si ignorano (avviso).
 * 5. **Default di `environment`** quando la chiamata non lo passa: `dev` se e' ammesso e configurato, altrimenti
 *    l'unico ambiente ammesso e configurato. Se non ce n'e' nessuno, la chiamata e' rifiutata.
 * 6. **Vuoto = non impostato.** Una variabile vuota o di soli spazi conta come assente: un `.mcp.json` che scrive
 *    `"BW_URL": "${X:-}"` la spegne davvero (serve al server `bwbridge`, che gira sullo stesso codice).
 *
 * Tutto qui e' funzione di un oggetto `env`, per i test; il server usa `process.env`.
 */

export const ENVIRONMENTS = ['dev', 'prod'] as const;
export type Environment = (typeof ENVIRONMENTS)[number];

export interface SystemConfig {
  url: string;
  client: string;
  auth:
    | { kind: 'basic'; user: string; password: string }
    | { kind: 'cookie-file'; path: string; variable: string };
  label?: string;
  outputRoot?: string;
  /** TLS del sistema: verifica (sempre; solo DEV la spegne, con BW_DEV_TLS_VERIFY=0) e un CA in piu'. Il file si legge in bw-client. */
  tls: TlsConfig;
}

/**
 * Il certificato TLS del BW si verifica sempre. Le CA sono quelle di Node (comprese NODE_EXTRA_CA_CERTS) piu',
 * se c'e', il file di `caFile`. `verify: false` solo su DEV, con `BW_DEV_TLS_VERIFY=0` esplicita, avvisata all'avvio:
 * su PROD mai (D3, 10/12/2026), nemmeno col PROD delle variabili vecchie.
 * Nei messaggi va la variabile, mai il percorso.
 */
export interface TlsConfig {
  verify: boolean;
  caFile?: { path: string; variable: string };
}

export interface EnvironmentState {
  name: Environment;
  /** Ammesso da BW_ALLOWED_ENVS (o dal default). */
  allowed: boolean;
  /** Sola lettura per questo ambiente: sempre vera per PROD. */
  readOnly: boolean;
  /** Presente solo se le variabili bastano a costruire un client. */
  system?: SystemConfig;
  /** Le variabili che mancano perche' l'ambiente sia configurato (solo nomi). */
  missing: string[];
  /** Da dove viene la configurazione: le variabili nuove, le vecchie (compatibilita') o la destination HTTP. */
  source: 'env' | 'legacy' | 'http' | 'none';
}

export interface EnvironmentsConfig {
  /** Le sole variabili vecchie, prese come PROD. */
  legacy: boolean;
  /** Trasporto HTTP: un solo ambiente, quello della destination. */
  http?: Environment;
  allowed: Environment[];
  /** Da dove viene `allowed`: BW_ALLOWED_ENVS, il suo default (dev), le variabili vecchie (prod) o la destination HTTP. */
  allowedSource: 'explicit' | 'default' | 'legacy' | 'http';
  states: Record<Environment, EnvironmentState>;
  /** L'ambiente di una chiamata senza `environment`, se ce n'e' uno (non usato con requireEnvironment). */
  defaultEnv?: Environment;
  /** BW_REQUIRE_ENVIRONMENT vera: `environment` obbligatorio su ogni chiamata, nessun default. */
  requireEnvironment: boolean;
  /** Avvisi da scrivere su stderr all'avvio. */
  warnings: string[];
  /** Errore di configurazione che ferma l'avvio (BW_ALLOWED_ENVS con un valore ignoto). */
  error?: string;
}

const LEGACY_SYSTEM_VARS = ['BW_URL', 'BW_USER', 'BW_PASSWORD', 'BW_COOKIE_FILE', 'BW_CLIENT'] as const;

/** Il valore di una variabile, o undefined se manca, e' vuota o di soli spazi. */
export function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const v = env[name];
  if (v === undefined) return undefined;
  const t = v.trim();
  return t ? t : undefined;
}

const prefix = (e: Environment) => `BW_${e.toUpperCase()}_`;

/** Spento solo da un valore esplicito "0" o "false" (senza distinzione di maiuscole). */
function explicitlyOff(value: string | undefined): boolean {
  if (value === undefined) return false;
  const v = value.toLowerCase();
  return v === '0' || v === 'false';
}

/** True se una variabile nuova di sistema e' impostata per almeno un ambiente. */
function hasNewSystemVars(env: NodeJS.ProcessEnv): boolean {
  return ENVIRONMENTS.some((e) =>
    ['URL', 'USER', 'PASSWORD', 'COOKIE_FILE'].some((k) => envValue(env, `${prefix(e)}${k}`) !== undefined),
  );
}

/**
 * Il TLS di un ambiente: `BW_<ENV>_CA_FILE` (altrimenti `BW_CA_FILE`) e `BW_<ENV>_TLS_VERIFY`. Valgono anche per il PROD
 * delle variabili vecchie: non sono variabili di sistema, e non decidono il modo (hasNewSystemVars).
 * D3 (decisione del 10/12/2026): su PROD la verifica non si spegne. `BW_PROD_TLS_VERIFY=0` non ha effetto (avviso in
 * resolveEnvironments). La regola sta qui, e non solo negli avvisi, perche' da qui passano tutti e due i modi.
 */
export function tlsFromEnv(env: NodeJS.ProcessEnv, e: Environment): TlsConfig {
  const P = prefix(e);
  const own = envValue(env, `${P}CA_FILE`);
  const common = envValue(env, 'BW_CA_FILE');
  const caFile = own
    ? { path: own, variable: `${P}CA_FILE` }
    : common
      ? { path: common, variable: 'BW_CA_FILE' }
      : undefined;
  const verify = e === 'prod' ? true : !explicitlyOff(envValue(env, `${P}TLS_VERIFY`));
  return { verify, ...(caFile ? { caFile } : {}) };
}

/** Il sistema di un ambiente dalle variabili date, o l'elenco di quelle che mancano. */
function readSystem(
  env: NodeJS.ProcessEnv,
  names: { url: string; user: string; password: string; cookieFile: string; client: string; label: string; outputRoot: string },
  tls: TlsConfig,
): { system?: SystemConfig; missing: string[] } {
  const url = envValue(env, names.url);
  const cookieFile = envValue(env, names.cookieFile);
  const user = envValue(env, names.user);
  const password = envValue(env, names.password);
  const missing: string[] = [];
  if (!url) missing.push(names.url);
  if (!cookieFile) {
    if (!user) missing.push(names.user);
    if (!password) missing.push(names.password);
  }
  if (missing.length > 0 || !url) return { missing };
  return {
    missing: [],
    system: {
      url,
      client: envValue(env, names.client) ?? '001',
      auth: cookieFile
        ? { kind: 'cookie-file', path: cookieFile, variable: names.cookieFile }
        : { kind: 'basic', user: user as string, password: password as string },
      label: envValue(env, names.label),
      outputRoot: envValue(env, names.outputRoot) ?? envValue(env, 'BW_OUTPUT_ROOT'),
      tls,
    },
  };
}

/** BW_ALLOWED_ENVS letta e validata; undefined se non impostata. */
function allowedFromEnv(env: NodeJS.ProcessEnv): { values?: Environment[]; error?: string } {
  const raw = envValue(env, 'BW_ALLOWED_ENVS');
  if (raw === undefined) return {};
  const values = raw.split(',').map((v) => v.trim().toLowerCase()).filter(Boolean);
  if (values.length === 0) {
    // «,» non e' «non impostata»: e' un refuso, e non si sceglie al posto di chi lo ha scritto.
    return { error: `BW_ALLOWED_ENVS is set but names no environment: expected values among ${ENVIRONMENTS.join(', ')}.` };
  }
  const unknown = values.filter((v) => !(ENVIRONMENTS as readonly string[]).includes(v));
  if (unknown.length > 0) {
    return { error: `BW_ALLOWED_ENVS contains ${unknown.join(', ')}: expected values among ${ENVIRONMENTS.join(', ')}.` };
  }
  return { values: [...new Set(values)] as Environment[] };
}

/** La sola lettura di un ambiente. PROD: sempre. DEV: salvo BW_DEV_READ_ONLY=0, e mai con BW_READ_ONLY vero. */
export function environmentReadOnly(name: Environment, env: NodeJS.ProcessEnv = process.env): boolean {
  if (name === 'prod') return true;
  const global = envValue(env, 'BW_READ_ONLY');
  if (global !== undefined && !explicitlyOff(global)) return true;
  return !explicitlyOff(envValue(env, 'BW_DEV_READ_ONLY'));
}

/**
 * La configurazione degli ambienti per il trasporto stdio (variabili d'ambiente), oppure, con `http`, per il
 * trasporto HTTP: lì il sistema e' la destination BTP, uno solo, e l'ambiente lo dichiara BW_BTP_ENVIRONMENT.
 */
export function resolveEnvironments(env: NodeJS.ProcessEnv = process.env, http?: Environment): EnvironmentsConfig {
  const warnings: string[] = [];
  const allowedRead = allowedFromEnv(env);
  const legacy = !http && !hasNewSystemVars(env) && envValue(env, 'BW_URL') !== undefined;

  const global = envValue(env, 'BW_READ_ONLY');
  if (global !== undefined && explicitlyOff(global)) {
    warnings.push(
      'BW_READ_ONLY=0 is ignored: it no longer opens writes. PROD is always read-only; DEV writes only with BW_DEV_READ_ONLY=0.',
    );
  }
  if (explicitlyOff(envValue(env, 'BW_PROD_READ_ONLY'))) {
    warnings.push('BW_PROD_READ_ONLY=0 is ignored: PROD is always read-only.');
  }
  const declared = envValue(env, 'BW_ENVIRONMENT')?.toLowerCase();
  if (declared !== undefined && !(legacy && declared === 'prod')) {
    warnings.push(
      `BW_ENVIRONMENT=${declared} is ignored: the environment written by output_path is the one of the call` +
        `${legacy ? ' (prod, with the old variables)' : ''}.`,
    );
  }

  // TLS: la verifica si spegne solo su DEV, in modo esplicito, e lo si dice all'avvio. Su PROD mai (D3): la variabile
  // si ignora, con un avviso. Anche in HTTP: li' le variabili TLS non valgono, ma chi la scrive va avvisato.
  if (explicitlyOff(envValue(env, 'BW_PROD_TLS_VERIFY'))) {
    warnings.push(
      'BW_PROD_TLS_VERIFY=0 is ignored: TLS verification cannot be switched off for prod, the certificate is still checked. ' +
        'Give the CA with BW_PROD_CA_FILE (or NODE_EXTRA_CA_CERTS).',
    );
  }
  if (!http) {
    for (const e of ENVIRONMENTS) {
      if (!tlsFromEnv(env, e).verify) {
        warnings.push(
          `${prefix(e)}TLS_VERIFY=0: TLS verification is OFF for ${e}, the certificate of that BW system is not checked.`,
        );
      }
    }
  }
  if (envValue(env, 'NODE_TLS_REJECT_UNAUTHORIZED') === '0') {
    warnings.push(
      'NODE_TLS_REJECT_UNAUTHORIZED=0 does not switch off the verification of the BW certificate: ' +
        'give the CA with BW_<ENV>_CA_FILE (or NODE_EXTRA_CA_CERTS). Only DEV can be left unverified, with BW_DEV_TLS_VERIFY=0.',
    );
  }

  const states = {} as Record<Environment, EnvironmentState>;
  let allowed: Environment[];

  if (http) {
    allowed = [http];
    for (const e of ENVIRONMENTS) {
      states[e] = {
        name: e,
        allowed: e === http,
        readOnly: environmentReadOnly(e, env),
        missing: [],
        source: e === http ? 'http' : 'none',
      };
    }
  } else {
    allowed = allowedRead.values ?? [legacy ? 'prod' : 'dev'];
    for (const e of ENVIRONMENTS) {
      const P = prefix(e);
      let read: { system?: SystemConfig; missing: string[] };
      let source: EnvironmentState['source'];
      if (legacy && e === 'prod') {
        read = readSystem(env, {
          url: 'BW_URL', user: 'BW_USER', password: 'BW_PASSWORD', cookieFile: 'BW_COOKIE_FILE',
          client: 'BW_CLIENT', label: 'BW_MCP_SYSTEM_LABEL', outputRoot: 'BW_OUTPUT_ROOT',
        }, tlsFromEnv(env, e));
        source = 'legacy';
      } else {
        read = readSystem(env, {
          url: `${P}URL`, user: `${P}USER`, password: `${P}PASSWORD`, cookieFile: `${P}COOKIE_FILE`,
          client: `${P}CLIENT`, label: `${P}LABEL`, outputRoot: `${P}OUTPUT_ROOT`,
        }, tlsFromEnv(env, e));
        source = envValue(env, `${P}URL`) !== undefined ? 'env' : 'none';
      }
      states[e] = {
        name: e,
        allowed: allowed.includes(e),
        readOnly: environmentReadOnly(e, env),
        system: read.system,
        missing: read.missing,
        source,
      };
      if (!allowed.includes(e) && source !== 'none') {
        warnings.push(
          `${source === 'legacy' ? 'BW_URL (taken as prod)' : `${P}URL`} is set but ${e} is not in BW_ALLOWED_ENVS: calls with environment="${e}" are refused.`,
        );
      }
    }
    if (legacy) {
      warnings.push(
        'Old variables BW_URL/BW_USER/BW_PASSWORD without BW_DEV_*/BW_PROD_*: they are taken as PROD, read-only. ' +
          'Move them to BW_PROD_URL/BW_PROD_USER/BW_PROD_PASSWORD.',
      );
    } else {
      const ignored = LEGACY_SYSTEM_VARS.filter((v) => envValue(env, v) !== undefined);
      if (ignored.length > 0 && hasNewSystemVars(env)) {
        warnings.push(`${ignored.join(', ')} ignored: BW_DEV_*/BW_PROD_* are set, and the two are never mixed.`);
      }
    }
  }

  const usable = (e: Environment) =>
    states[e].allowed && (states[e].source === 'http' || states[e].system !== undefined);
  const configured = ENVIRONMENTS.filter(usable);
  const defaultEnv: Environment | undefined = usable('dev') ? 'dev' : configured.length === 1 ? configured[0] : undefined;

  return {
    legacy,
    http,
    allowed,
    allowedSource: http ? 'http' : allowedRead.values ? 'explicit' : legacy ? 'legacy' : 'default',
    states,
    defaultEnv,
    requireEnvironment: (() => {
      const v = envValue(env, 'BW_REQUIRE_ENVIRONMENT');
      return v !== undefined && !explicitlyOff(v);
    })(),
    warnings,
    error: http ? undefined : allowedRead.error,
  };
}

/** Gli ambienti a cui una chiamata puo' arrivare: ammessi e configurati. */
export function usableEnvironments(cfg: EnvironmentsConfig): EnvironmentState[] {
  return ENVIRONMENTS.map((e) => cfg.states[e]).filter((s) => s.allowed && (s.source === 'http' || s.system));
}

/** True se almeno un ambiente raggiungibile puo' scrivere: allora i tool di scrittura restano nell'elenco. */
export function anyWritable(cfg: EnvironmentsConfig): boolean {
  return usableEnvironments(cfg).some((s) => !s.readOnly);
}

export type Selection =
  | { ok: true; state: EnvironmentState }
  | { ok: false; message: string };

/**
 * L'ambiente di una chiamata. `requested` e' l'argomento `environment` cosi' come arriva; senza, il default.
 * Ogni rifiuto nomina le variabili, mai i valori, e non ripiega mai su un altro ambiente.
 */
export function selectEnvironment(cfg: EnvironmentsConfig, requested: unknown): Selection {
  if (cfg.error) return { ok: false, message: `Configuration error: ${cfg.error}` };
  let name: Environment;
  if (requested === undefined || requested === null || requested === '') {
    if (!cfg.defaultEnv || cfg.requireEnvironment) {
      const usable = usableEnvironments(cfg).map((s) => s.name);
      return {
        ok: false,
        message:
          usable.length === 0
            ? `No BW environment is configured on this server: nothing was sent to BW. ${configurationHint(cfg)}`
            : `Pass environment: one of ${usable.map((e) => `"${e}"`).join(', ')}.`,
      };
    }
    name = cfg.defaultEnv;
  } else {
    const value = typeof requested === 'string' ? requested.trim().toLowerCase() : undefined;
    if (!value || !(ENVIRONMENTS as readonly string[]).includes(value)) {
      return {
        ok: false,
        message: `environment ${JSON.stringify(requested)} is not valid: expected ${ENVIRONMENTS.map((e) => `"${e}"`).join(' or ')}. Nothing was sent to BW.`,
      };
    }
    name = value as Environment;
  }
  const state = cfg.states[name];
  if (cfg.http && name !== cfg.http) {
    return {
      ok: false,
      message:
        `environment "${name}" is not served by this HTTP instance: its BTP destination is the ${cfg.http} system ` +
        `(BW_BTP_ENVIRONMENT). Nothing was sent to BW, and no other system is tried.`,
    };
  }
  if (!state.allowed) {
    return {
      ok: false,
      message:
        `environment "${name}" is not allowed on this server (${allowedReason(cfg)}). ` +
        'Nothing was sent to BW, and no other environment is tried.',
    };
  }
  if (state.source !== 'http' && !state.system) {
    return {
      ok: false,
      message:
        `environment "${name}" is not configured: missing ${state.missing.join(', ')}. ` +
        'Nothing was sent to BW, and no other environment is tried.',
    };
  }
  return { ok: true, state };
}

/**
 * Perche' gli ambienti ammessi sono quelli: va nei messaggi di rifiuto. Nomina BW_ALLOWED_ENVS col suo valore solo se e'
 * impostata davvero; altrimenti dice da dove viene l'elenco (prova dal vivo 10/12/2026: in modo compatibile il rifiuto
 * di dev citava «BW_ALLOWED_ENVS=prod», una variabile che non c'era).
 */
export function allowedReason(cfg: EnvironmentsConfig): string {
  const list = cfg.allowed.join(',');
  switch (cfg.allowedSource) {
    case 'explicit':
      return `BW_ALLOWED_ENVS=${list}`;
    case 'legacy':
      return 'it runs on the old variables BW_URL/BW_USER/BW_PASSWORD, which stand for prod only; ' +
        'dev needs BW_DEV_* and BW_PROD_* instead of them, and BW_ALLOWED_ENVS';
    case 'http':
      return `its BTP destination is the ${list} system (BW_BTP_ENVIRONMENT)`;
    default:
      return `BW_ALLOWED_ENVS is not set, and its default is ${list}`;
  }
}

function configurationHint(cfg: EnvironmentsConfig): string {
  const parts = cfg.allowed.map((e) => {
    const s = cfg.states[e];
    return `${e}: missing ${s.missing.join(', ') || 'configuration'}`;
  });
  return `Allowed: ${cfg.allowed.join(', ')} (${allowedReason(cfg)}). ${parts.join('; ')}.`;
}

/**
 * L'ambiente del trasporto HTTP: BW_BTP_ENVIRONMENT, default `prod` (in sola lettura, la scelta prudente).
 * Un valore ignoto ferma l'avvio.
 */
export function httpEnvironment(env: NodeJS.ProcessEnv = process.env): Environment {
  const raw = (envValue(env, 'BW_BTP_ENVIRONMENT') ?? 'prod').toLowerCase();
  if (!(ENVIRONMENTS as readonly string[]).includes(raw)) {
    throw new Error(`BW_BTP_ENVIRONMENT must be one of ${ENVIRONMENTS.join(', ')}.`);
  }
  return raw as Environment;
}

// ── Configurazione del processo ───────────────────────────────────────────────

let processConfig: EnvironmentsConfig | null = null;
let httpServed: Environment | undefined;

/** Il trasporto HTTP dichiara il suo unico ambiente prima di costruire il server. */
export function useHttpEnvironment(name: Environment): void {
  httpServed = name;
  processConfig = null;
}

/** La configurazione del processo, letta una volta da process.env. */
export function serverEnvironments(): EnvironmentsConfig {
  if (!processConfig) processConfig = resolveEnvironments(process.env, httpServed);
  return processConfig;
}

/** Lo schema del parametro `environment`, aggiunto a ogni tool in tools/list. */
export function environmentParameter(cfg: EnvironmentsConfig): Record<string, unknown> {
  const usable = usableEnvironments(cfg);
  const offered = cfg.http ? [cfg.http] : [...ENVIRONMENTS];
  const status = usable.length
    ? usable.map((s) => `${s.name}${s.system?.label ? ` (${s.system.label})` : ''} ${s.readOnly ? 'read-only' : 'writable'}`).join(', ')
    : 'none configured';
  return {
    type: 'string',
    enum: offered,
    description:
      `Target BW system. Configured: ${status}. ` +
      (cfg.requireEnvironment
        ? 'Required on every call: there is no default. '
        : cfg.defaultEnv
          ? `Default when omitted: "${cfg.defaultEnv}". `
          : 'No default: pass it. ') +
      'prod is always read-only: write tools are refused there.',
  };
}
