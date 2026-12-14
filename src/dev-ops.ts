// Alias DEV: `bw_dev_delete_request`, la cancellazione di UNA request su DEV, col nome proprio.
//
// Il tool base `bw_delete_request` ha anche `all_requests` (svuota un provider), e i permessi di Claude Code
// vanno per nome, non per argomento: per dare la cancellazione di una request senza dare lo svuotamento serve
// un nome a se'. Lo schema e' quello ridotto di prod-ops.ts (request, storage e provider obbligatori, niente
// `all_requests`, rifiutato anche se arriva). Su DEV nessuna prova e nessun token, e ogni request e' ammessa
// (su PROD solo le rosse, con bw_prod_delete_request).
//
// L'alias c'e' solo se DEV e' ammesso, configurato e scrivibile (BW_DEV_READ_ONLY=0 e nessun BW_READ_ONLY):
// su un DEV in sola lettura non compare e chiamarlo e' un rifiuto. Solo stdio, come gli alias PROD.

import { SINGLE_REQUEST_DESCRIPTION, SINGLE_REQUEST_SCHEMA } from './prod-ops.js';

export const DEV_DELETE_REQUEST = { alias: 'bw_dev_delete_request', base: 'bw_delete_request' } as const;
export const DEV_ALIASES: readonly string[] = [DEV_DELETE_REQUEST.alias];

interface ToolDef {
  name: string;
  description: string;
  inputSchema: { type: string; properties?: Record<string, unknown>; required?: string[] };
  annotations?: Record<string, unknown>;
}

/** La definizione dell'alias DEV, se il tool base c'e' (filtro della piattaforma). */
export function devAliasDefinitions<T extends { name: string }>(base: readonly T[]): ToolDef[] {
  if (!base.some((t) => t.name === DEV_DELETE_REQUEST.base)) return [];
  return [{
    name: DEV_DELETE_REQUEST.alias,
    description:
      `DEV only (environment fixed to dev, no environment parameter): ${SINGLE_REQUEST_DESCRIPTION} ` +
      'Runs at once, without dry run: read the requests with bw_monitor first.',
    inputSchema: SINGLE_REQUEST_SCHEMA,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  }];
}
