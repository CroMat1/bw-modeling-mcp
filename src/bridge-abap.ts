#!/usr/bin/env node
// Server MCP di SOLA LETTURA per i sorgenti ABAP del BW Bridge (ADT, cookie del browser).
// Punto d'ingresso separato da stdio.ts: non importa BwClient ne' index.ts, quindi i server `bw-modeling-mcp`
// esistenti non cambiano. Tool con i nomi del server ABAP del BW/4 (`getObjectSource`, `revisions`, `searchObject`,
// `healthcheck`), cosi' i permessi del catalogo ABAP di sphera valgono senza adattamenti.
// Variabili: BW_URL (conta l'origine), BW_COOKIE_FILE, BW_READ_ONLY (deve valere 1: lo impone il lanciatore).
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  AdtReader,
  BridgeError,
  configFromEnv,
  getObjectSource,
  getRevisions,
  healthcheck,
  searchObject,
} from './bridge-abap-core.js';

export const SERVER_NAME = 'bw-bridge-abap-mcp';

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };

export const TOOLS = [
  {
    name: 'getObjectSource',
    description:
      'Legge il sorgente ABAP di un oggetto del BW Bridge con una GET ADT. objectSourceUrl e\' il percorso ADT, ' +
      'per esempio /sap/bc/adt/oo/classes/zcl_x/source/main, /sap/bc/adt/oo/classes/zcl_x/includes/implementations, ' +
      '/sap/bc/adt/programs/programs/zprog/source/main, oppure il contentUrl di una versione restituito da `revisions`. ' +
      'Restituisce byte e sha256 del sorgente intero (per confronti fra versioni o con un file) e, per sorgenti grandi, ' +
      'una fetta (offset/maxChars) con nextOffset.',
    inputSchema: {
      type: 'object',
      properties: {
        objectSourceUrl: { type: 'string', description: 'Percorso ADT che comincia con /sap/bc/adt/ (classi, interfacce, programmi, include, gruppi di funzioni).' },
        options: {
          type: 'object',
          properties: { version: { type: 'string', enum: ['active', 'inactive', 'workingArea'], description: 'Versione del sorgente.' } },
          additionalProperties: false,
        },
        offset: { type: 'integer', minimum: 0, description: 'Primo carattere da restituire (default 0).' },
        maxChars: { type: 'integer', minimum: 1, maximum: 400000, description: 'Caratteri da restituire (default 100000).' },
      },
      required: ['objectSourceUrl'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: 'revisions',
    description:
      'Storico delle versioni di un oggetto (feed ADT <oggetto>/source/main/versions): id, data, autore, titolo e ' +
      'contentUrl da passare a getObjectSource. objectUrl puo\' essere la classe (/sap/bc/adt/oo/classes/zcl_x) o il ' +
      'suo sorgente; clsInclude sceglie un include (definitions, implementations, macros, testclasses).',
    inputSchema: {
      type: 'object',
      properties: {
        objectUrl: { type: 'string', description: 'Percorso ADT dell\'oggetto o del suo sorgente.' },
        clsInclude: { type: 'string', enum: ['main', 'definitions', 'implementations', 'macros', 'testclasses'] },
      },
      required: ['objectUrl'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: 'searchObject',
    description: 'Ricerca rapida di oggetti del repository ABAP del Bridge per nome (jolly *). Restituisce nome, tipo, uri, pacchetto, descrizione.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Nome o prefisso con jolly, per esempio ZCLOPIHMG6K1* .' },
        objType: { type: 'string', description: 'Tipo ADT, per esempio CLAS/OC, PROG/P, PROG/I.' },
        maxResults: { type: 'integer', minimum: 1, maximum: 100, description: 'Default 50.' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: 'healthcheck',
    description: 'Prova che il cookie del Bridge e\' vivo con una lettura minima (discovery ADT). Da fare prima di una serie di letture.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: READ_ONLY,
  },
];

const TOOL_NAMES = new Set(TOOLS.map((t) => t.name));

function reply(value: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }] };
}

function fail(message: string) {
  return { isError: true, content: [{ type: 'text' as const, text: message }] };
}

function str(v: unknown, name: string): string {
  if (typeof v !== 'string' || !v) throw new BridgeError('ARGS', `${name}: stringa obbligatoria`);
  return v;
}
function int(v: unknown, name: string): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'number' || !Number.isInteger(v)) throw new BridgeError('ARGS', `${name}: intero`);
  return v;
}

export async function callTool(reader: AdtReader, name: string, args: Record<string, unknown>) {
  if (!TOOL_NAMES.has(name)) {
    return fail(`${name} non esiste su questo server (solo lettura: ${[...TOOL_NAMES].join(', ')})`);
  }
  try {
    switch (name) {
      case 'getObjectSource': {
        const opt = (args.options ?? {}) as Record<string, unknown>;
        const r = await getObjectSource(
          reader,
          str(args.objectSourceUrl, 'objectSourceUrl'),
          opt.version === undefined ? undefined : str(opt.version, 'options.version'),
          int(args.offset, 'offset'),
          int(args.maxChars, 'maxChars'),
        );
        const { source, ...meta } = r;
        return { content: [{ type: 'text' as const, text: JSON.stringify(meta, null, 2) }, { type: 'text' as const, text: source }] };
      }
      case 'revisions':
        return reply(await getRevisions(reader, str(args.objectUrl, 'objectUrl'), args.clsInclude === undefined ? undefined : str(args.clsInclude, 'clsInclude')));
      case 'searchObject':
        return reply(await searchObject(reader, str(args.query, 'query'), args.objType === undefined ? undefined : str(args.objType, 'objType'), int(args.maxResults, 'maxResults')));
      default:
        return reply(await healthcheck(reader));
    }
  } catch (e) {
    // Solo messaggi costruiti da noi: mai l'errore di rete originale.
    return fail(e instanceof BridgeError ? e.message : 'errore interno del server (nessun dettaglio per non esporre indirizzi o cookie)');
  }
}

export function buildServer(reader: AdtReader): Server {
  const server = new Server(
    { name: SERVER_NAME, version: '1.0.0' },
    {
      capabilities: { tools: {} },
      instructions:
        'Sola lettura dei sorgenti ABAP del BW Bridge via ADT (GET). Una richiesta alla volta. Se risponde "cookie scaduto", ' +
        'va riesportato il file di cookie e fatto /mcp reconnect: non si ritenta.',
    },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async (request) =>
    callTool(reader, request.params.name, (request.params.arguments ?? {}) as Record<string, unknown>),
  );
  return server;
}

const TRUE = new Set(['1', 'true', 'yes', 'y']);

export async function main(): Promise<void> {
  if (!TRUE.has((process.env.BW_READ_ONLY ?? '').trim().toLowerCase())) {
    process.stderr.write('bw-bridge-abap-mcp: avvio rifiutato, BW_READ_ONLY deve valere 1 (lo impone il lanciatore)\n');
    process.exit(3);
  }
  if ((process.env.NODE_TLS_REJECT_UNAUTHORIZED ?? '').trim() === '0') {
    process.stderr.write(
      'bw-bridge-abap-mcp: NODE_TLS_REJECT_UNAUTHORIZED=0 ignorata: il certificato del Bridge si verifica sempre ' +
        '(CA di Node, NODE_EXTRA_CA_CERTS compresa)\n',
    );
  }
  let reader: AdtReader;
  try {
    const cfg = configFromEnv();
    reader = new AdtReader(cfg.origin, cfg.cookies);
  } catch (e) {
    process.stderr.write(`bw-bridge-abap-mcp: ${e instanceof BridgeError ? e.message : 'configurazione non valida'}\n`);
    process.exit(5);
  }
  await buildServer(reader).connect(new StdioServerTransport());
}

// Parte solo se e' il file lanciato: i test importano callTool e TOOLS senza avviare niente.
const isEntry = (() => {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (isEntry) {
  main().catch(() => {
    process.stderr.write('bw-bridge-abap-mcp: errore fatale all\'avvio\n');
    process.exit(1);
  });
}
