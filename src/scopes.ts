/**
 * Scope enforcement for the HTTP transport.
 *
 * Three scopes, matching three role collections:
 *   read    — everything that only reads, the modelling surface and the data alike.
 *   analyst — reporting: run a query (or query a provider directly) and everything needed to
 *             find and understand what to run. Deliberately small, and a strict subset of
 *             `read` — it exists to give a business user a client with fourteen tools instead
 *             of a hundred, not to take anything away from a reader.
 *   write   — create, update, delete, activate, push, run, unlock. Implies both others.
 * The exact counts live in tests/tool-surface.test.mjs, where they are enforced rather
 * than left to rot in a comment.
 *
 * Every analyst tool is also a read tool, so a reader lost nothing when the role was added.
 * The two are still separate sets rather than one with a flag: what belongs in a reporting
 * client is a different question from what only reads, and a tool therefore carries the *set*
 * of scopes that admit it rather than one required scope.
 *
 * The sets are the explicit part, and anything unrecognised requires `write`. That direction
 * matters: a tool added later without touching this file is unavailable to read-only callers
 * rather than silently offered to them. The opposite arrangement — listing the writes —
 * would default a new mutating tool to `read`.
 *
 * Classification comes from what the implementation actually does, not from the tool name:
 * `bw_query_data` and `bw_preview_datasource` issue POSTs but only read, while `bw_unlock`
 * looks harmless and mutates server-side lock state.
 *
 * This gates who may call the server. What a caller can actually see or change in BW is
 * decided by BW, against the ABAP user behind the request — under principal propagation
 * that is the caller themselves. Scopes restrict; they never widen.
 *
 * stdio has no authInfo and therefore no scopes: whoever runs the process already holds
 * the credentials.
 */
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { DESCRIBE_TOOL, FOCUSED_TOOLS, type ToolMode } from './surface/focused.js';

export type Scope = 'read' | 'analyst' | 'write';

export const SCOPES: readonly Scope[] = ['read', 'analyst', 'write'];

const READ_TOOLS = new Set([
  'bw_check',
  'bw_get_adso',
  'bw_get_afo_workbook',
  'bw_get_aggregation_level',
  'bw_get_ckf',
  'bw_get_composite_provider',
  'bw_get_dataflow',
  'bw_get_datasource',
  'bw_get_dtp',
  'bw_get_dtps',
  'bw_get_filter_values',
  'bw_get_infoarea',
  'bw_get_infoobject',
  'bw_get_infosource',
  'bw_get_open_hub',
  'bw_get_planning_function',
  'bw_get_conversion_type',
  'bw_get_planning_filter',
  'bw_get_planning_properties',
  'bw_get_planning_sequence',
  'bw_get_process_chain',
  'bw_get_process_chain_run_detail',
  'bw_get_process_variant',
  'bw_get_push_schema',
  'bw_get_hierarchy',
  'bw_get_query',
  'bw_get_query_roles',
  'bw_get_remodeling_request',
  'bw_get_request',
  'bw_get_rkf',
  'bw_get_role_queries',
  'bw_get_roles',
  'bw_get_source_system',
  'bw_get_structure',
  'bw_get_transformation',
  'bw_get_variable',
  'bw_list_changeable_transports',
  'bw_list_contents',
  'bw_list_afo_workbooks',
  'bw_list_datasources',
  'bw_list_process_chain_last_status',
  'bw_list_process_chain_runs',
  'bw_list_remodeling_requests',
  'bw_list_remote_entities',
  'bw_list_requests',
  'bw_list_source_systems',
  'bw_preview_datasource',
  'bw_query_data',
  'bw_query_statistics',
  'bw_read_metadata_tables',
  'bw_search',
  'bw_system_profile',
  'bw_xref',
]);

/**
 * What a business user needs to ask a question of the data, and nothing else.
 *
 * Three groups: run the query, find what can be run, understand what the numbers mean. The
 * modelling surface is deliberately absent — an analyst has no use for transformations, DTPs,
 * process chains or routine source, and a client carrying all 105 tools picks the wrong one
 * far more often than one carrying fourteen. The size of this set is a feature.
 *
 * `bw_preview_datasource` is *not* here although it returns rows: it previews source-system
 * data while modelling an extraction, which is an ETL task, not reporting. It stays available
 * under `read`, as does everything else left out here — this set narrows a client, not a
 * permission.
 * `bw_list_contents` is not here either — it walks the repository tree by object type folder
 * (`adso`, `trfn`, `dtpa`), which is the modeller's way in; an analyst starts from the roles
 * assigned to them or from a search.
 */
const ANALYST_TOOLS = new Set([
  // Ask the question
  'bw_query_data',
  'bw_get_filter_values',
  // Find what there is to ask
  'bw_search',
  'bw_get_roles',
  'bw_get_role_queries',
  // Understand what is being asked
  'bw_get_query',
  'bw_get_ckf',
  'bw_get_rkf',
  'bw_get_structure',
  'bw_get_infoobject',
  'bw_get_composite_provider',
  'bw_get_adso',
  'bw_get_aggregation_level',
  // "Is today's data loaded yet?" — a reporting question, not a monitoring one
  'bw_list_requests',
]);

/**
 * Every scope that admits this tool.
 *
 * `write` is in every list: a caller who may change things may read them. A reporting tool
 * appears with `read` and `analyst` both, since the analyst set is a subset — the caller
 * needs only one of them.
 */
export function scopesFor(toolName: string): Scope[] {
  const scopes: Scope[] = [];
  if (READ_TOOLS.has(toolName)) scopes.push('read');
  if (ANALYST_TOOLS.has(toolName)) scopes.push('analyst');
  scopes.push('write');
  return scopes;
}

/**
 * The narrowest scope that admits this tool, for the message a rejected caller gets.
 * `scopesFor` is what decides access; this only names it.
 */
export function requiredScope(toolName: string): Scope {
  return scopesFor(toolName)[0];
}

// ── Modalita' sola lettura (BW_READ_ONLY) ─────────────────────────────────────
//
// Unico punto di classificazione: READ_TOOLS (sopra) dice cosa legge, tutto il resto e'
// scrittura. DESTRUCTIVE_TOOLS e' il sottoinsieme delle scritture che cancellano dati o
// oggetti, muovono dati (DTP, catene, push, remodeling) o cambiano stati difficili da
// ripristinare. Serve solo per l'annotazione `destructiveHint`.

const DESTRUCTIVE_TOOLS = new Set([
  // cancellazioni
  'bw_delete',
  'bw_delete_request',
  'bw_delete_adso_data_selective',
  'bw_delete_hierarchy',
  'bw_delete_transformation_routine',
  'bw_remove_process_chain_step',
  'bw_remove_process_chain_edge',
  // esecuzioni che muovono dati
  'bw_run_dtp',
  'bw_start_process_chain',
  'bw_run_remodeling',
  'bw_push_data',
  'bw_activate_request',
  // cambi di stato rischiosi
  'bw_change_datasource_delta',
  'bw_set_adso_planning_mode',
  'bw_update_hierarchy',
  'bw_save_afo_workbook',
  'bw_unlock',
  'bw_activate',
  'bw_activate_process_chain',
  'bw_create_transport_task',
  'bw_restart_process_chain_step',
]);

/**
 * Tool che la sorgente classifica `read` per gli scope ma che la sola lettura tiene fuori,
 * perche' nel dubbio si trattano come scritture.
 *
 * - `bw_check` (v2.0.0): esegue i controlli d'attivazione sulla versione inattiva con una POST
 *   a `/sap/bw/modeling/checkruns`, con token CSRF e una sessione nuova. Non attiva e non chiede
 *   lock, ma e' un'esecuzione lato server sul sistema di produzione e non una lettura del
 *   repository: in sola lettura non serve (non c'e' nulla di inattivo da controllare) e non
 *   si espone.
 */
const READ_ONLY_EXCLUDED = new Set(['bw_check']);

/** True se il tool non modifica nulla nel BW. Un nome sconosciuto e' una scrittura. */
export function isReadOnlyTool(toolName: string): boolean {
  return READ_TOOLS.has(toolName) && !READ_ONLY_EXCLUDED.has(toolName);
}

/**
 * BW_READ_ONLY: attivo per default. Lo spegne solo un valore esplicito "0" o "false"
 * (senza distinzione di maiuscole). Qualunque altro valore, o l'assenza, lo lascia attivo.
 */
export function readOnlyMode(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env.BW_READ_ONLY ?? '').trim().toLowerCase();
  return !(v === '0' || v === 'false');
}

/** Annotazioni MCP standard derivate dalla classificazione. */
export function toolAnnotations(toolName: string): {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  openWorldHint: boolean;
} {
  const readOnly = isReadOnlyTool(toolName);
  return {
    readOnlyHint: readOnly,
    destructiveHint: !readOnly && DESTRUCTIVE_TOOLS.has(toolName),
    openWorldHint: true,
  };
}

/**
 * Catalogo da pubblicare: in sola lettura toglie le scritture, e in ogni caso aggiunge le
 * annotazioni (senza toccare eventuali annotazioni gia' presenti nella definizione).
 */
export function applyServerMode<T extends { name: string; annotations?: Record<string, unknown> }>(
  tools: readonly T[],
  readOnly: boolean = readOnlyMode(),
): Array<T & { annotations: Record<string, unknown> }> {
  return tools
    .filter((t) => !readOnly || isReadOnlyTool(t.name))
    .map((t) => ({ ...t, annotations: { ...toolAnnotations(t.name), ...(t.annotations ?? {}) } }));
}

/**
 * Annotazioni di un tool della superficie focused, derivate dai tool full che espone in questo
 * momento (`offered`): e' readOnly solo se tutte le sue operazioni sono letture. `bw_describe`
 * non contatta il BW: descrive soltanto il catalogo.
 */
export function focusedToolAnnotations(focusedName: string, offered: ReadonlySet<string>): {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  openWorldHint: boolean;
} {
  if (focusedName === DESCRIBE_TOOL) return { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
  const spec = FOCUSED_TOOLS.find((t) => t.name === focusedName);
  const members = spec ? spec.members.map((m) => m.tool).filter((t) => offered.has(t)) : [focusedName];
  const readOnly = members.length > 0 && members.every(isReadOnlyTool);
  return {
    readOnlyHint: readOnly,
    destructiveHint: !readOnly && members.some((t) => DESTRUCTIVE_TOOLS.has(t)),
    openWorldHint: true,
  };
}

/**
 * Catalogo focused da pubblicare: i tool focused sono gia' costruiti sui soli tool full offerti
 * (in sola lettura: le sole letture); qui si aggiungono le annotazioni e, per difesa, si toglie
 * in sola lettura ogni tool focused che non risulti di sola lettura.
 */
export function applyFocusedServerMode<T extends { name: string; annotations?: Record<string, unknown> }>(
  focused: readonly T[],
  offered: ReadonlyArray<{ name: string }>,
  readOnly: boolean = readOnlyMode(),
): Array<T & { annotations: Record<string, unknown> }> {
  const names = new Set(offered.map((t) => t.name));
  return focused
    .map((t) => ({ ...t, annotations: { ...focusedToolAnnotations(t.name, names), ...(t.annotations ?? {}) } }))
    .filter((t) => !readOnly || t.annotations.readOnlyHint === true);
}

/**
 * In sola lettura: il motivo per cui una chiamata va rifiutata, o `undefined` se e' una lettura.
 *
 * Si guarda il tool full a cui la chiamata arriverebbe, a prescindere da cosa e' offerto:
 * - in focused mode un tool focused porta al membro scelto dal discriminatore; senza
 *   discriminatore, al tool full omonimo (bw_activate, bw_delete, bw_query_data: vedi
 *   `resolveFocusedCall`). Un discriminatore sconosciuto passa solo se il tool focused ha
 *   almeno una lettura: la risoluzione rispondera' con i valori ammessi;
 * - ogni altro nome e' un tool full, e passa solo se e' una lettura.
 * Un nome sconosciuto e' trattato come scrittura.
 */
export function readOnlyRefusal(
  name: string,
  args: Record<string, unknown> | undefined,
  mode: ToolMode,
  readOnly: boolean = readOnlyMode(),
): string | undefined {
  if (!readOnly) return undefined;
  const refusal = (target: string) =>
    `Tool '${target}' is a write tool and this server runs in read-only mode (BW_READ_ONLY): ` +
    'nothing can be created, changed, activated, checked, deleted, run or transported.';
  if (mode === 'focused') {
    if (name === DESCRIBE_TOOL) return undefined;
    const spec = FOCUSED_TOOLS.find((t) => t.name === name);
    if (spec) {
      const value = args?.[spec.discriminator];
      const target =
        typeof value === 'string'
          ? spec.members.find((m) => m.value === value)?.tool
          : value === undefined
            ? spec.members.find((m) => m.tool === name)?.tool
            : undefined;
      if (target) return isReadOnlyTool(target) ? undefined : refusal(target);
      return spec.members.some((m) => isReadOnlyTool(m.tool)) ? undefined : refusal(name);
    }
  }
  return isReadOnlyTool(name) ? undefined : refusal(name);
}

/** Accepts bare or XSUAA-qualified scopes (`bwmcp!t123.read`). */
function has(scopes: readonly string[], scope: Scope): boolean {
  return scopes.some((s) => s === scope || s.endsWith(`.${scope}`));
}

export function hasScope(authInfo: AuthInfo | undefined, scope: Scope): boolean {
  if (!authInfo) return true; // stdio
  const scopes = authInfo.scopes ?? [];
  if (has(scopes, scope)) return true;
  return scope !== 'write' && has(scopes, 'write'); // write implies read and analyst
}

/** May this caller invoke this tool? True when any scope admitting it is held. */
export function mayCall(toolName: string, authInfo: AuthInfo | undefined): boolean {
  if (!authInfo) return true; // stdio
  return scopesFor(toolName).some((s) => hasScope(authInfo, s));
}

/** Hide tools the caller cannot invoke, so a model never proposes a call that will be denied. */
export function filterToolsByScope<T extends { name: string }>(
  tools: T[],
  authInfo: AuthInfo | undefined,
): T[] {
  if (!authInfo) return tools;
  return tools.filter((t) => mayCall(t.name, authInfo));
}
