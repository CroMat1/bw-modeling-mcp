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
  'bw_get_bpf_instance',
  'bw_get_bpf_monitor',
  'bw_get_bpf_report_variables',
  'bw_get_bpf_template',
  'bw_get_aggregation_level',
  'bw_get_ckf',
  'bw_get_composite_provider',
  'bw_get_dataflow',
  'bw_get_datasource',
  'bw_get_dtp',
  'bw_get_dtp_simulation_fields',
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
  'bw_check_query_component',
  'bw_get_remodeling_request',
  'bw_get_request',
  'bw_get_key_figure_folders',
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
  'bw_list_bpf_instances',
  'bw_list_bpf_reopen_activities',
  'bw_list_bpf_template_versions',
  'bw_list_bpf_templates',
  'bw_list_bpf_todo',
  'bw_list_bpf_web_applications',
  'bw_list_datasources',
  'bw_list_process_chain_last_status',
  'bw_list_process_chain_runs',
  'bw_list_remodeling_requests',
  'bw_list_remote_entities',
  'bw_list_requests',
  'bw_list_source_systems',
  'bw_preview_datasource',
  'bw_query_data',
  'bw_query_flat',
  'bw_query_statistics',
  'bw_read_metadata_tables',
  'bw_search',
  'bw_simulate_dtp',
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

// ── Sola lettura per ambiente ────────────────────────────────────────────────
//
// Quale ambiente e' in sola lettura lo decide environments.ts (PROD sempre, DEV salvo
// BW_DEV_READ_ONLY=0, tutti con BW_READ_ONLY vero); qui si decide cosa e' una scrittura.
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
  // upstream v2.2-v2.3 (merge del 12/12/2026): BPF e query
  'bw_delete_bpf_instance',
  'bw_delete_bpf_template_draft',
  'bw_remove_bpf_activity',
  'bw_remove_bpf_action',
  'bw_create_bpf_instance',
  'bw_start_bpf_instance',
  'bw_suspend_bpf_instance',
  'bw_resume_bpf_instance',
  'bw_reset_bpf_instance',
  'bw_finalize_bpf_instance',
  'bw_archive_bpf_instance',
  'bw_complete_bpf_activity',
  'bw_approve_bpf_activity',
  'bw_reject_bpf_activity',
  'bw_reopen_bpf_activity',
  'bw_activate_bpf_template',
  'bw_unlock_bpf_template',
  'bw_add_bpf_template_to_transport',
  'bw_generate_query',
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

// Letture nuove di upstream v2.2-v2.3, verificate nel sorgente al merge del 12/12/2026 e lasciate in
// sola lettura: `bw_check_query_component` fa una GET su `/sap/bw/modeling/comp/checkrepair/{name}`
// (solo il controllo, nessuna riparazione); `bw_get_key_figure_folders` una GET dell'albero delle
// cartelle; le letture BPF (`bw_get_bpf_*`, `bw_list_bpf_*`) usano GET o il servizio InA con le sole
// azioni di lettura `LIST`, `GET`, `get_version_list`, `get_version_info`, `get_version_identity_dim`,
// `get_version_assignment`, `get_monitor`, `get_todolist`, `get_reopen_list` (una POST che legge, come
// `bw_query_data`). `bw_validate_bpf_template` resta fuori da READ_TOOLS, come nella sorgente.

// `bw_simulate_dtp` sta in READ_TOOLS per decisione dell'utente del 17/11/2026 («mettilo
// sempre allow. non scrive, simula. lancia ma non succede nulla è una api costruita appositamente per
// lanciare in produzione»; e poi, su `bw_run` e `bw_data`: «questi 2 mi raccomando ask, solo
// simulate è allow»): compare e funziona anche con BW_READ_ONLY=1. Nella superficie focused e' un
// tool autonomo con il suo nome (`STANDALONE_TOOLS` in `surface/focused.ts`), fuori da `bw_run` e
// da `bw_data`, perche' i permessi di Claude Code vanno per nome di tool: cosi' `bw_simulate_dtp`
// sta in allow mentre `bw_run` e `bw_data` restano in ask. Solo la modalita' sincrona; quella
// asincrona (crea un job) non e' portata. Fatti dal sorgente ABAP del servizio (`/sap/bc/zbw_dtp_sim`, pacchetto
// ZBW_MCP_DTP_SIM, classi ZCL_BW_DTP_SIM_HTTP e ZCL_BW_DTP_SIM_READER, letto il 17/11/2026): la POST
// sincrona crea per ogni DTP una request di simulazione; su un DTP delta crea anche una copia FULL
// temporanea del DTP, la attiva (COMMIT WORK) e poi la cancella con force_deletion, best effort (se la
// cancellazione fallisce la copia resta); un DTP delta senza filtri e' rifiutato dal servizio;
// autorizzazione S_RS_DTP 16 (Execute).
// `bw_get_dtp_simulation_fields` e' una lettura provata dallo stesso sorgente: la GET `?dtp=` fa solo
// SELECT su RSBKDTP/RSDSSEGFD/DD03L/DD02L/RSDCUBEIOBJ e legge l'oggetto DTP, autorizzazione S_RS_DTP 03
// (Display). `bw_query_flat` e' una lettura provata dal sorgente di `/sap/bc/zbw_query_api` (pacchetto
// ZBW_MCP_QUERY_API, classi ZCL_BW_QUERY_API_HTTP e ZCL_BW_QUERY_API_READER, letto il 17/11/2026):
// nessuna scrittura su DB, nessun COMMIT, nessun job, nessun salvataggio BICS; layout, filtri e
// variabili restano nella sessione BICS, chiusa a fine richiesta. Restano gli effetti di ogni
// esecuzione di query (statistiche, cache OLAP, generazione del runtime), come `bw_query_data`/RSRT.
// Perche' una lettura non finisca su un altro nodo per un valore di configurazione, i path stanno
// sotto `/sap/bc/` (mai `/sap/bw/modeling`, ADT o SOAP) e quello della query non e' mai quello della
// simulazione (`servicePath` in `tools/zservice.ts`, rifiuto prima di ogni richiesta).

/** True se il tool non modifica nulla nel BW. Un nome sconosciuto e' una scrittura. */
export function isReadOnlyTool(toolName: string): boolean {
  return READ_TOOLS.has(toolName) && !READ_ONLY_EXCLUDED.has(toolName);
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
  readOnly: boolean = true,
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
  readOnly: boolean = true,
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
 * Un nome sconosciuto e' trattato come scrittura. `environment` e' l'ambiente della chiamata, per il
 * messaggio; senza, il rifiuto parla del server.
 */
export function readOnlyRefusal(
  name: string,
  args: Record<string, unknown> | undefined,
  mode: ToolMode,
  readOnly: boolean = true,
  environment?: string,
): string | undefined {
  if (!readOnly) return undefined;
  const where =
    environment === 'prod'
      ? "environment 'prod' runs in read-only mode (PROD is always read-only)"
      : environment
        ? `environment '${environment}' runs in read-only mode (DEV writes only with BW_DEV_READ_ONLY=0, and never while BW_READ_ONLY is set to a true value)`
        : 'this server runs in read-only mode';
  const refusal = (target: string) =>
    `Tool '${target}' is a write tool and ${where}: ` +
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
