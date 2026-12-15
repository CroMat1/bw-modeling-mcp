# bw-modeling-mcp

A Model Context Protocol (MCP) server that enables AI assistants like Claude to work directly inside SAP BW/4HANA or SAP BW 7.5 on HANA systems — reading, creating and modifying BW modeling objects via the same internal SAP APIs that Eclipse BWMT and the BW/4HANA Cockpit use: the **BW Modeling REST API** (`/sap/bw/modeling/`) for objects, queries and live data, the **ADT API** (`/sap/bc/adt/`) for the ABAP and AMDP routines BW generates, the **BW/4HANA manage API** for the request monitor and runtime, and the **Push API** (`/sap/bw4/`) for data loads.

**This is not a simulation.** Every tool call connects to a live BW system — write operations produce real changes.

---

## ☁️ Running on SAP BTP Cloud Foundry

![Central MCP server for AI-assisted SAP BW modeling: MCP-capable AI clients connect via OAuth to bw-modeling-mcp, whose analyst, reader and developer roles reach on-premise, private cloud and BW Bridge systems via principal propagation](docs/btp-hosting.png)

Besides stdio, the server can run as an HTTP service on SAP BTP Cloud Foundry with XSUAA
OAuth in front and a BTP destination behind — either a shared technical user
(`BasicAuthentication`) or **principal propagation**, where each caller reaches BW as
themselves and BW applies their own authorizations.

Three role collections decide what a user is offered: **BW MCP Reader** (everything that only reads), **BW MCP Analyst** (a small reporting client — run queries and understand what they return) and **BW MCP Developer** (everything, including changes).
stdio is unchanged — `npm start` behaves exactly as before. Setup:
[docs/CENTRAL-HOSTING-SETUP.md](docs/CENTRAL-HOSTING-SETUP.md) (step-by-step) and
[docs/CLOUD-FOUNDRY.md](docs/CLOUD-FOUNDRY.md) (reference).

### What central hosting changes

| Scenario | stdio only | Hosted on BTP |
|---|---|---|
| **One analyst, one BW system** | runs on the analyst's machine | server-side, the analyst logs in with their own identity |
| **Several analysts, one server** | not possible, no central auth | all log in via BTP, each caller's identity reaches BW |
| **Tool permissions** | none — whoever runs it can call every tool | granted per role, **independent of BW authorizations**: a BW developer can be read-only in the MCP, or the querying tools can be withheld from someone who may otherwise view data |
| **BW authorizations** | enforced through the user's own credentials | unchanged, still fully enforced — with principal propagation each caller acts as themselves, never as a shared identity |
| **Audit trail** | limited | XSUAA logs every login; with principal propagation the BW session log shows the real user |

A new tool stays unavailable to read-only callers until it is explicitly classified as a
read, so the surface never widens by accident; `write` implies `read`, never the reverse.
The three role collections are a starting point and can be split further in `xs-security.json`.
Principal propagation additionally needs a certificate rule and ICM trust on the BW side.

---

## System Compatibility

| System | Support |
|---|---|
| SAP BW/4HANA (all versions) | ✅ Full support |
| SAP BW Bridge (SAP BTP ABAP stack) | ✅ Via cookie authentication (`BW_COOKIE_FILE`) |
| SAP BW on HANA (7.5) | ✅ Modelling reads after a small ABAP enhancement, and modelling **writes** for every object type that has a REST resource there — InfoObjects, aDSOs, InfoAreas, InfoSources, CompositeProviders, Open Hub Destinations, queries and their reusable components, aggregation levels. The tool surface adjusts to what the system publishes, and the objects without a REST resource — including planning, chain runs and the APD — are read from their metadata tables. `bw_system_profile` states per write tool what was verified there. See [BW 7.5 Support](bw75/BW75-SUPPORT.md) |

<p><em><sub>On SAP BW 7.5 the REST framework looks up the <code>Accept</code> header case-sensitively while the kernel delivers header names in lower case, so almost every call fails with HTTP 406. A ~20-line post-exit enhancement (no modification) resolves this and makes all REST endpoints that exist on 7.5 reachable. Objects for which BW 7.5 ships no REST resource at all — transformations, DTPs, process chains and their runs, classic DSOs, InfoCubes, the planning objects and the Analysis Process Designer — are readable through <code>bw_read_metadata_tables</code>, which goes to their metadata tables instead, but they cannot be written; Eclipse opens the embedded SAP GUI for those as well. Details, ABAP code and setup steps: <a href="bw75/BW75-SUPPORT.md">bw75/BW75-SUPPORT.md</a>.</sub></em></p>

---

## 📖 Further Reading

Overview page: **[Agentic AI for SAP BW](https://www.nextlytics.com/en/agentic-ai-for-sap-bw)** — what the server does, use cases and the hosting options.

Three blog posts about this project (all available in German and English):

1. April 2026 · **Agentic AI meets SAP BW** — the full story behind this project: why I built it, what's inside, what happens when Claude walks through a complete BW data lineage on its own.
   https://www.nextlytics.com/blog/agentic-ai-meets-sap-bw

2. July 2026 · **Agentic AI in practice: MCP server for SAP BW/4HANA** — how the server is operated company-wide on SAP BTP Cloud Foundry with role-based access and per-user identity, plus two real customer projects.
   https://www.nextlytics.com/blog/agentic-ai-in-practice-mcp-server-for-sap-bw/4hana

3. November 2026 · **Agentic Planning with Analysis for Office** — a planning model built by an agent in SAP BW, from the aDSO to the planning function, and the workbook that plans on it, built with [afo-mcp](https://github.com/dnic-dev/afo-mcp), the MCP server for Analysis for Office workbooks.
   https://www.nextlytics.com/blog/agentic-planning-analysis-for-office

---

## 🆕 What's New — v2.3.0 · Deep Query Modeling

Queries and their reusable components can now be modeled in the depth the modeling tools
offer: everything a filter, a structure member, a cell, an exception or a variable can
hold is within reach, and `bw_get_query` shows all of it. Nothing changes in the
configuration.

### 🔎 Queries

- **Filter** — default values next to the fixed filter, comparison operators, intervals
  with bounds from variables and an offset, hierarchy nodes and node variables. A query
  can use a reusable filter, drop it again, or save its own filter as one
- **Structure members** — restrictions by variables with operator and offset, constant
  selection per characteristic, currency translation and unit conversion, highlighting,
  technical names, cumulation direction, delta disaggregation, and the formula operators
  `LEAF`, `SCAL` and `VECT`
- **Conditions** — the new operation `update_conditions` keeps only the rows or columns
  whose values meet a comparison or a ranking such as the ten largest
- **Cells and exceptions** — selection cells on an intersection, every member property
  on a cell, priorities between the two structures; exceptions narrowed per
  characteristic and shown in characteristic cells
- **Layout and characteristics** — place and move elements without losing their
  settings, display attributes, filter value selection, and a hierarchy that comes from
  variables
- **Settings** — key date, zero suppression mode, remote access and the runtime
  properties (read mode, cache, operations in SAP HANA and the rest), checked against
  the value rules of the system
- **Generate** — `bw_activate` with operation `generate_query` regenerates the runtime
  object of a query (BW/4HANA)

### Reusable components

- **Restricted and calculated key figures** — a restricted key figure on another
  reusable key figure, restrictions with variables and hierarchy nodes, display and
  planning properties, and the folders they are filed under
- **Structures** — formula and selection members, saving a query structure as a reusable
  one, and turning a reusable structure back into one of the query's own
- **Filters** — reusable filters on any InfoProvider, not only on aggregation levels
- **Variables** — default values, default hierarchy and default node, characteristic
  value variables replaced from another variable, formula variables by replacement path
- **Copy** — `copy_component` saves a key figure, structure, variable or filter under a
  new name

### Also in this release

- **Key figures** — `bw_update_infoobject` changes the type of an existing key figure,
  for example a number into an amount
- **No leftovers** — a variable whose last use is removed leaves the query with it, and
  a property set on a member holds against the other structure
- **Changed** — `access_type` of `update_characteristic` now sets the access type for
  result values; the value help in new lines has its own parameter
- **Tool surface** — 23 focused tools as before, 185 operations instead of 180

Details: [CHANGELOG.md](CHANGELOG.md).

---

**Earlier releases** — the "What's New" notes for v2.2.0 and older are archived in [WHATS_NEW.md](WHATS_NEW.md); the full structured history is in [CHANGELOG.md](CHANGELOG.md).

---

## What it can do

An overview by area. Every tool in detail — parameters, behaviour, and the sequences it belongs in — is in the **[Tools Reference](TOOLS.md)** (188 operations behind 24 focused tools: upstream's 185 and 23, plus `bw_simulate_dtp`, `bw_query_flat` and `bw_get_dtp_simulation_fields` of this fork).

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/dnic-dev/bw-modeling-mcp/main/docs/landkarte-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/dnic-dev/bw-modeling-mcp/main/docs/landkarte-light.svg">
    <img src="https://raw.githubusercontent.com/dnic-dev/bw-modeling-mcp/main/docs/landkarte-light.svg" alt="What the server can read, create and run in SAP BW, by object area, and how much of it works on classic SAP BW 7.5 on HANA" width="100%">
  </picture>
</p>

---

## Combining with an ADT MCP Server

**bw-modeling-mcp works best alongside an ADT MCP server** such as [vibing-steampunk](https://github.com/oisee/vibing-steampunk) or [ARC-1](https://github.com/arc-mcp/arc-1). The two do not overlap as much as it may look.

This server owns the BW object and, with it, the body of the ABAP that BW generated for that object: the class behind a transformation routine, the program behind a DTP filter routine. Write those through `bw_set_transformation_routine`, `bw_set_transformation_expert_routine` and `bw_set_dtp_filter_routine` rather than through ADT — they do not only replace the source, they save the transformation master back afterwards, which is what re-registers the code in the transportable metadata. A class-only edit survives until the next regeneration or transport and is then gone.

The ADT MCP server covers ABAP as a subject in its own right: your own reports, classes, function modules and DDIC tables, repository search and navigation, arbitrary table reads, debugging, ATC, unit tests, dumps and transports. Together they cover the full cycle from BW object to ABAP logic.

---

## Requirements

- SAP BW/4HANA system with the internal SAP APIs enabled (SAP BW 7.5 works for modeling reads and most modelling writes once the enhancement in [bw75/BW75-SUPPORT.md](bw75/BW75-SUPPORT.md) is in place)
- Node.js 22 or later
- An MCP-compatible AI client (Claude Desktop, Claude Code, etc.)

---

## Installation

> **Two ways to run.** Locally as a **stdio** server (one user, one machine — the steps below), or **centrally hosted** on SAP BTP Cloud Foundry behind XSUAA OAuth for a whole team → see [docs/CENTRAL-HOSTING-SETUP.md](docs/CENTRAL-HOSTING-SETUP.md). The installation and configuration below cover local stdio use. Upgrading from 1.x: see [Upgrading to 2.0](#upgrading-to-20).

```bash
# Option 1: Install via npm (recommended)
npm install -g bw-modeling-mcp

# Option 2: Clone and build
git clone https://github.com/dnic-dev/bw-modeling-mcp.git
cd bw-modeling-mcp
npm install
npm run build
```

---

## Configuration

For **local (stdio)** use, the server is configured via environment variables. For **central BTP hosting**, connection and credentials come from the BTP destination and service bindings instead — see [docs/CENTRAL-HOSTING-SETUP.md](docs/CENTRAL-HOSTING-SETUP.md).

| Variable | Description | Required |
|---|---|---|
| `BW_DEV_URL`, `BW_PROD_URL` | URL del sistema BW di quell'ambiente (es. `https://myhost:50001`). Vedi [Due ambienti](#due-ambienti-dev-e-prod). | almeno uno |
| `BW_DEV_USER` / `BW_DEV_PASSWORD`, `BW_PROD_USER` / `BW_PROD_PASSWORD` | Utente e password SAP dell'ambiente | sì (o il cookie file) |
| `BW_DEV_COOKIE_FILE`, `BW_PROD_COOKIE_FILE` | File di cookie esportato dal browser, per sistemi dietro SAML/OAuth (BW Bridge). Formato Netscape o `name=value`. Con il file, utente e password non servono. | no |
| `BW_DEV_CLIENT`, `BW_PROD_CLIENT` | Mandante dell'ambiente. Default `001`. | no |
| `BW_DEV_LABEL`, `BW_PROD_LABEL` | Etichetta del sistema (es. `AP4 (BW produzione)`), nelle istruzioni MCP, nella descrizione di `environment` e in `sistema` della busta di `output_path`. | no |
| `BW_ALLOWED_ENVS` | Ambienti che il processo serve: `dev`, `prod` o `dev,prod`. Default `dev` (come il server DSP); con le sole variabili vecchie, `prod`. Un valore ignoto ferma l'avvio. | no |
| `BW_REQUIRE_ENVIRONMENT` | `1`: `environment` è obbligatorio su ogni tool (nello schema fra i `required`, tranne `bw_describe`), anche con un solo ambiente; una chiamata senza è rifiutata con l'elenco degli ambienti. Gli alias `bw_prod_*` e `bw_dev_delete_request` hanno l'ambiente fisso e non cambiano. Default spento: senza `environment` vale l'ambiente di default. | no |
| `BW_DEV_READ_ONLY` | Sola lettura di DEV, **attiva per default**. La spegne solo `0` o `false`. PROD è **sempre** in sola lettura. | no |
| `BW_DEV_CA_FILE`, `BW_PROD_CA_FILE`, `BW_CA_FILE` | CA (PEM) in più per il certificato TLS del sistema: quella dell'ambiente, altrimenti `BW_CA_FILE` (comune). Si aggiunge alle CA di Node, **`NODE_EXTRA_CA_CERTS` compresa**, che resta il modo di oggi per passare il bundle aziendale. Un file illeggibile è un errore che nomina la variabile, mai il percorso. Vedi [TLS](#tls). | no |
| `BW_DEV_TLS_VERIFY` | Verifica del certificato TLS di DEV, **attiva per default**. La spegne solo `0` o `false`, per DEV soltanto, con un avviso su stderr all'avvio. Non c'è un interruttore globale, e `NODE_TLS_REJECT_UNAUTHORIZED=0` non spegne niente. | no |
| `BW_TLS_VERIFY` | **Nessun effetto** in questo fork: l'interruttore globale di upstream (v2.1) non esiste, la verifica è per ambiente (righe sopra e sotto) e su PROD non si spegne. | no |
| `BW_PROD_TLS_VERIFY` | **Nessun effetto** (decisione D3 del 10/12/2026): su PROD la verifica non si spegne. `0`/`false` si ignora, con un avviso su stderr all'avvio; vale anche col PROD delle variabili vecchie. Per un certificato non fidato si dà la CA con `BW_PROD_CA_FILE` o `NODE_EXTRA_CA_CERTS`. | no |
| `BW_URL`, `BW_USER`, `BW_PASSWORD`, `BW_COOKIE_FILE`, `BW_CLIENT` | **Compatibilità**: senza nessuna `BW_DEV_*`/`BW_PROD_*` valgono come **PROD**, in sola lettura, con un avviso all'avvio. Con le variabili nuove si ignorano. | no |
| `BW_LANGUAGE` | Language for object texts (e.g. `EN`, `DE`). Default: `DE`. Condivisa dai due ambienti. | no |
| `BW_MCP_SERVER_NAME` | Server name advertised in the MCP `initialize` handshake. Default: `bw-modeling-mcp`. | no |
| `BW_MCP_SYSTEM_LABEL` | Etichetta dell'istanza, in testa alle istruzioni MCP. Con le sole variabili vecchie è l'etichetta di PROD. | no |
| `BW_TOOL_MODE` | `focused` (default) or `full`. The default offers 24 tools: each stands for a group of operations and selects one through its `type` or `operation` parameter, and `bw_describe` gives the complete parameter definition of any operation. `full` offers every operation as a tool of its own (188 on BW/4HANA, three times the tool payload in the model's context) for clients that hold allowlists or scripts on the full tool names. See [Tool modes](TOOLS.md#tool-modes). | no |
| `BW_PLATFORM` | `auto` (default), `classic` or `bw4`. The server detects whether it is talking to BW/4HANA or a classic release and offers only the tools that release can answer. `classic` forces that verdict when detection cannot run, `bw4` switches the filter off. See [bw75/BW75-SUPPORT.md](bw75/BW75-SUPPORT.md). | no |
| `BW_SESSION_CLOSE` | `on` (default) or `off`. The server ends the SAP sessions of a tool call once it is answered, and all remaining ones when it stops. Set `off` only behind a proxy that holds the SAP session itself. | no |
| `BW_READ_ONLY` | Interruttore globale: un valore vero (`1`, `true`, ...) chiude in sola lettura **tutti** gli ambienti, DEV compreso. `0`/`false` **non apre niente** e si ignora con un avviso: per DEV vale `BW_DEV_READ_ONLY`. Vedi sotto. | no |
| `BW_DTP_SIM_PATH` | ICF path of the customer DTP simulation service behind `bw_simulate_dtp` and `bw_get_dtp_simulation_fields` (default `/sap/bc/zbw_dtp_sim`); `off` hides both tools. | no |
| `BW_QUERY_API_PATH` | ICF path of the customer flat query service behind `bw_query_flat` (default `/sap/bc/zbw_query_api`); `off` hides it. | no |
| `BW_DEV_OUTPUT_ROOT`, `BW_PROD_OUTPUT_ROOT`, `BW_OUTPUT_ROOT` | Folder inside which `output_path` of `bw_simulate_dtp` and `bw_query_flat` may write `.json` files: quella dell'ambiente della chiamata, altrimenti `BW_OUTPUT_ROOT` (comune). Not set: `output_path` is refused. See [TOOLS.md](TOOLS.md#bw_simulate_dtp-read-only-by-user-decision). | no |
| `BW_ENVIRONMENT` | Non serve più: l'`environment` della busta di `output_path` è l'ambiente della chiamata. Se impostata, si ignora. | no |
| `BW_SKILLS` | `on` (default) or `off`. Serves the skills in `skills/` over MCP (extension `io.modelcontextprotocol/skills`, and as plain resources). See [Skills over MCP](#skills-over-mcp). | no |
| `BW_SKILLS_DIR` | A different skills directory than the package's `skills/`. | no |

### Due ambienti: DEV e PROD

Un'istanza del server serve **DEV e PROD**: ogni tool ha il parametro `environment` (`"dev"` | `"prod"`), come il
server MCP Datasphere. Il codice sta in `src/environments.ts`.

- **Ambienti ammessi**: `BW_ALLOWED_ENVS`. Default `dev`; con le sole variabili vecchie, `prod`.
- **Ambiente configurato**: ammesso, con `BW_<ENV>_URL` e utente e password (o il cookie file).
- **Default di `environment`** quando la chiamata non lo passa: `dev` se è configurato, altrimenti l'unico
  ambiente configurato. Senza nessun ambiente configurato la chiamata è rifiutata.
- **Mai un ripiego.** Un ambiente non valido, non ammesso o non configurato è un errore che nomina le variabili
  mancanti (mai i valori), e la chiamata non va all'altro sistema. `BW_<ENV>_*` non ricade sulla `BW_*` generica.
- **Vuoto vale non impostato**: un `.mcp.json` che scrive `"BW_URL": "${X:-}"` spegne davvero la variabile.
- **Compatibilità**: `BW_URL`/`BW_USER`/`BW_PASSWORD` (e `BW_COOKIE_FILE`, `BW_CLIENT`, `BW_MCP_SYSTEM_LABEL`,
  `BW_OUTPUT_ROOT`) senza nessuna `BW_DEV_*`/`BW_PROD_*` valgono come **PROD in sola lettura**, con un avviso su
  stderr all'avvio. Con almeno una variabile nuova le vecchie si ignorano, con un avviso: le due forme non si mescolano.
- **HTTP/BTP**: la destination è una sola, quindi un'istanza HTTP serve un solo ambiente, `BW_BTP_ENVIRONMENT`
  (default `prod`). Una chiamata per l'altro ambiente è rifiutata.
- Cache per ambiente: rilevazione della piattaforma, `masterSystem`. Restano di processo i media type della
  discovery (DEV e PROD hanno la stessa release) e `BW_LANGUAGE`, `BW_PLATFORM`, `BW_DTP_SIM_PATH`, `BW_QUERY_API_PATH`.

### TLS

Il certificato del BW si **verifica sempre** (fino al 10/12/2026 gli agent https avevano `rejectUnauthorized: false`:
un certificato falso passava e `NODE_EXTRA_CA_CERTS` non contava).

- CA usate: quelle di Node, compresa `NODE_EXTRA_CA_CERTS`, più `BW_<ENV>_CA_FILE` (o `BW_CA_FILE`) se c'è.
- `BW_DEV_TLS_VERIFY=0` spegne la verifica per DEV soltanto; all'avvio stderr scrive
  `Warning: BW_DEV_TLS_VERIFY=0: TLS verification is OFF for dev` e `TLS (dev): certificate NOT verified`.
- **Su PROD la verifica non si spegne** (decisione D3 del 10/12/2026): `BW_PROD_TLS_VERIFY=0` si ignora, anche col
  PROD delle variabili vecchie (`BW_URL`), e all'avvio stderr scrive `Warning: BW_PROD_TLS_VERIFY=0 is ignored: ...`.
  Il server parte lo stesso, con la verifica accesa.
- All'avvio, per ogni ambiente servito: `TLS (<env>): certificate verified (...)`, con il nome della variabile del CA.
- Trasporto HTTP/BTP: i client della destination verificano con le CA di Node (Internet, `https://`); dietro il
  Cloud Connector la destination è `http://` verso il proxy, e anche l'agent https del proxy ora verifica.

### Ambiente nella risposta

Ogni risposta di un tool che ha raggiunto un sistema dice quale: `_meta: {"environment": "prod",
"environmentDefaulted": true|false}` e, come **ultimo** blocco di `content`, il testo `environment: prod` (con
`(default: the call did not pass environment)` se il parametro mancava). Il primo blocco resta la risposta del tool.
Fanno eccezione `bw_describe`, che non contatta nessun sistema, e i rifiuti (errori JSON-RPC, che nominano già
l'ambiente chiesto).

### Modalità sola lettura

| ambiente | scrive? | come |
|---|---|---|
| `prod` | **mai** | nessuna variabile lo apre (`BW_PROD_READ_ONLY=0` e `BW_READ_ONLY=0` si ignorano, con un avviso) |
| `dev` | solo con `BW_DEV_READ_ONLY=0` (o `false`) | e solo se `BW_READ_ONLY` non è un valore vero, che chiude tutto |

`tools/list` è uno solo per tutti gli ambienti: i tool di scrittura compaiono solo se **almeno un ambiente può
scrivere**, e una scrittura con `environment="prod"` (o su un DEV in sola lettura) è rifiutata prima di contattare
SAP. Se nessun ambiente può scrivere, l'elenco è quello di sola lettura descritto qui sotto (67 tool su 188 in `full`).

In sola lettura i tool di scrittura (crea, modifica, attiva, controlla, cancella, sblocca, esegui
DTP/catene/remodeling, ripeti step di catena, push dati, trasporti) **non vengono registrati** in `tools/list`
(67 tool esposti su 188 in `full`) e, se un client li chiama comunque, la chiamata viene rifiutata prima di
contattare SAP. Le istruzioni MCP del server lo dichiarano.

Vale per entrambe le superfici (`BW_TOOL_MODE`, dalla v2.0.0 il default è `focused`):

- `full`: restano le 67 letture elencate in [`tools-readonly.txt`](tools-readonly.txt).
- `focused`: i tool focused sono costruiti sulle sole letture, quindi spariscono quelli che contengono solo
  scritture (`bw_activate`, `bw_delete`, `bw_run`, `bw_write_*`) e quelli misti espongono nel discriminatore
  solo le operazioni di lettura (`bw_data`: `filter_values`, `preview_datasource`; `bw_manage`:
  `changeable_transports`). Restano `bw_read`, `bw_find`, `bw_monitor`, `bw_query_data`, `bw_data`,
  `bw_manage` e `bw_describe`. Una chiamata che porterebbe a una scrittura (un'operazione di scrittura di un
  tool focused, il tool full omonimo chiamato senza discriminatore, un tool full di scrittura per nome) è
  rifiutata da `readOnlyRefusal` prima della risoluzione, e di nuovo in `handleToolCall`.

`bw_check` (v2.0.0, controlli d'attivazione senza attivare) per gli scope della sorgente è una lettura, ma
esegue una POST a `/sap/bw/modeling/checkruns` sul sistema: in sola lettura è trattato come scrittura
(`READ_ONLY_EXCLUDED` in `src/scopes.ts`).

`bw_simulate_dtp` (simulazione di un DTP attraverso il servizio ICF del cliente `/sap/bc/zbw_dtp_sim`) sta
fra le letture per **decisione dell'utente del 17/11/2026**: compare e funziona anche con `BW_READ_ONLY=1`, in
`focused` è un **tool autonomo** con il suo nome e lo schema completo, fuori da `bw_run` e da `bw_data`: i
permessi di Claude Code vanno per nome di tool, così `bw_simulate_dtp` può stare in allow mentre `bw_run` e
`bw_data` restano in ask (decisione dell'utente del 17/11/2026). Solo la modalità sincrona; quella asincrona, che crea un job, non è offerta. Fatti dal sorgente
ABAP del servizio (pacchetto ZBW_MCP_DTP_SIM, letto il 17/11/2026): la POST sincrona crea per ogni DTP una
request di simulazione; su un DTP delta crea anche una copia FULL temporanea del DTP, la attiva
(`COMMIT WORK`) e poi la cancella con `force_deletion`, in modo «best effort» (se la cancellazione fallisce la
copia resta); un DTP delta senza filtri è rifiutato dal servizio; autorizzazione S_RS_DTP 16 (Execute). La descrizione dei campi
(`bw_get_dtp_simulation_fields`, GET `?dtp=`) è una lettura provata dallo stesso sorgente: solo SELECT sulle
tabelle del DTP e del dizionario, autorizzazione S_RS_DTP 03 (Display).

Anche `bw_query_flat` è una lettura provata dal sorgente del servizio `/sap/bc/zbw_query_api` (pacchetto
ZBW_MCP_QUERY_API, letto il 17/11/2026): nessuna scrittura su database, nessun COMMIT, nessun job, nessun
salvataggio BICS; layout, filtri e variabili restano nella sessione BICS della richiesta. Restano gli effetti
di ogni esecuzione di query (statistiche RSDDSTAT, cache OLAP, generazione del runtime), come per
`bw_query_data` e RSRT.

`output_path` (su `bw_simulate_dtp` e `bw_query_flat`) scrive la risposta in un file `.json` locale, dentro
`BW_OUTPUT_ROOT`, nella busta `{"lettura": ..., "risposta": ...}` del server Datasphere: non è una scrittura su
BW, e i due tool restano fra le letture anche con `BW_READ_ONLY=1`. Percorso e ambiente (`BW_ENVIRONMENT`) si
controllano prima della chiamata a BW; un esito STOP non scrive niente (regole in `src/tools/output_file.ts`).

Le classificazioni valgono per i nodi letti. Perché una lettura non finisca su un nodo che scrive per un
valore di configurazione, `BW_DTP_SIM_PATH` e `BW_QUERY_API_PATH` devono stare sotto `/sap/bc/` (mai
`/sap/bw/modeling`, `/sap/bc/adt`, `/sap/bc/soap`) e non possono coincidere né contenersi: il path della query
non è mai quello della simulazione, anche spenta. Un valore che viola queste regole è rifiutato prima di ogni
richiesta.

La classificazione sta in un solo punto, `src/scopes.ts`: l'insieme `READ_TOOLS` elenca le letture e tutto il
resto è scrittura (un tool nuovo non classificato resta quindi nascosto in sola lettura); `DESTRUCTIVE_TOOLS`
marca il sottoinsieme distruttivo. Ogni tool pubblica le annotazioni MCP standard `readOnlyHint` e
`destructiveHint` (più `openWorldHint: true`), in entrambe le modalità.

Il filtro vale per ogni trasporto, quindi anche per l'HTTP/BTP: un deploy che deve scrivere va configurato
con `BW_BTP_ENVIRONMENT=dev` e `BW_DEV_READ_ONLY=0`. Nota: `bw_query_data`, `bw_query_flat` e `bw_preview_datasource` sono letture ma restituiscono dati.

L'elenco dei tool esposti in sola lettura è in [`tools-readonly.txt`](tools-readonly.txt). I test
(`npm test`, cartella `test/`, senza SAP) verificano, in `focused` e in `full`, che in sola lettura `tools/list`
non contenga scritture e che le chiamate di scrittura per nome siano rifiutate, e che con un DEV scrivibile le
scritture tornino; `test/environments.test.mjs` verifica le regole dei due ambienti contro due finti BW locali e che
`tools-readonly.txt` coincida con la superficie `full` in sola lettura. Per avviare il server senza rete usare
`BW_PLATFORM=bw4`.

**Cookie authentication (BW Bridge / SAP BTP):** For BW systems that sit behind a SAML or OAuth login (such as BW Bridge on the SAP BTP ABAP stack), Basic Auth is not available. Export the authenticated session cookies from your browser into a file and point `BW_COOKIE_FILE` at it. The login/session approach is analogous to [vibing-steampunk](https://github.com/oisee/vibing-steampunk) and [ARC-1](https://github.com/arc-mcp/arc-1). When the session expires, refresh the cookie file and restart the server.

### Skills over MCP

The server serves the skills in `skills/` — one directory per skill with a `SKILL.md` (frontmatter `name`
and `description`, `name` equal to the directory) and optional supporting files — through the official
extension `io.modelcontextprotocol/skills` (SEP-2640): it declares
`capabilities.extensions["io.modelcontextprotocol/skills"]` and `resources`, answers `skills/list` and
`skills/get` with the frontmatter and the complete file manifest (URI, `sha256:` digest, size in bytes),
and serves each file as `skill://<name>/<path>` through `resources/read`. An unknown skill, file or cursor
is JSON-RPC `-32602`.

The files are also listed by `resources/list`, and the server instructions name each `SKILL.md`, so a
client that does not implement the extension yet reads them as ordinary resources (Claude Code, as of
November 2026, through its MCP resource tools). Limits: the MCP SDK in use speaks protocol revision
2025-11-25, so the extension is declared in the `initialize` capabilities rather than in a
`server/discover` answer (revision 2026-07-28); `resources/directory/read` is not offered
(`directoryRead` is not declared); `skills/list` answers in one page.

Shipped skills: `bw-dtp-simulation-golden` (simulate a DTP and build the BW reference rows a migrated flow
is compared with) and `bw-query-with-variables` (execute a query with variables, layout and filters).

### Claude Desktop

Add to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "bw-modeling-mcp": {
      "command": "node",
      "args": ["/path/to/bw-modeling-mcp/dist/stdio.js"],
      "env": {
        "BW_URL": "https://your-bw-host:50001",
        "BW_USER": "YOUR_USER",
        "BW_PASSWORD": "YOUR_PASSWORD",
        "BW_CLIENT": "001",
        "BW_LANGUAGE": "EN"
      }
    }
  }
}
```

### Claude Code (VS Code extension)

Add `.mcp.json` to your project root:

```json
{
  "mcpServers": {
    "bw-modeling-mcp": {
      "command": "node",
      "args": ["/path/to/bw-modeling-mcp/dist/stdio.js"],
      "env": {
        "BW_URL": "https://your-bw-host:50001",
        "BW_USER": "YOUR_USER",
        "BW_PASSWORD": "YOUR_PASSWORD",
        "BW_CLIENT": "001",
        "BW_LANGUAGE": "EN"
      }
    }
  }
}
```

---

## How it works

The server talks to four SAP APIs, and only one of them needs a protocol worth describing.

**The BW Modeling REST API** (`/sap/bw/modeling/`) is a full-document API: there is no way to
change one attribute of an object. Every write therefore runs the same six steps.

1. **Lock** — acquires an exclusive lock and returns a `lockHandle`
2. **Read** — fetches the current complete XML of the object
3. **Modify** — applies the change to that XML
4. **PUT** — sends the whole document back, never a fragment
5. **Activate** — promotes the inactive version to the active one
6. **Unlock** — releases the lock

Two consequences are worth knowing. Saving and activating are separate: a document the server
accepts can still fail to activate, so a successful write proves less than it appears to. And
because the whole document travels, a read that came from a stale session buffer will silently
write old values back — the tools read fresh for exactly this reason.

The other three need none of it. The **ADT API** (`/sap/bc/adt/`) is used narrowly and always for
an object BW generated itself: the body of a transformation routine (its generated class), the
body of a DTP filter routine (its generated program), the DataPreview service behind
`bw_read_metadata_tables`, plus transport checks and activation runs. Everything else ABAP —
writing your own reports, classes or DDIC tables, searching the repository, reading arbitrary
tables, debugging — is the job of an ABAP ADT MCP server alongside this one, see
[Combining with an ADT MCP Server](#combining-with-an-adt-mcp-server). The **BW/4HANA manage API** (`/sap/bc/http/sap/bw4/`) answers the request
monitor, the remodeling monitor and runtime operations. The **Push API** (`/sap/bw4/v1/push/`)
takes a JSON record array straight into a write-interface aDSO.

Session cookies and CSRF tokens are handled for all four.

See [ARCHITECTURE.md](ARCHITECTURE.md) for the full technical architecture and the complete
endpoint reference.

---

## Contributing

Issues and feature requests are welcome — please use the [Issue templates](https://github.com/dnic-dev/bw-modeling-mcp/issues/new/choose).

If you have access to a BW/4HANA system and want to help expand coverage, I am happy to hear from you. The best way to contribute is to try it out and report what works, what doesn't, and what's missing.

---

## License

MIT
