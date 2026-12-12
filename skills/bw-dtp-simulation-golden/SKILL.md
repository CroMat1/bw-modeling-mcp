---
name: bw-dtp-simulation-golden
description: Simulate a BW DTP after its transformation and build the BW reference rows (the golden) a migrated data flow is compared with. Use it when a translated transformation must be checked against what BW produces for the same slice.
---

# Simulate a DTP and build the BW golden

The simulation returns the rows of a DTP **after the transformation** (step -2) without loading the
target. Those rows are the BW side of a comparison with a translated flow. The method below exists
because the simulation does not always answer what was asked, and a golden that lies costs more
than no golden.

## Before you start

- The simulation is the tool `bw_simulate_dtp`, in both tool surfaces and in read-only mode
  too. If the server does not offer it, say so and stop.
  Do not rebuild the call by hand or through another tool.
- State the system you read from. A golden from one system compared with a flow on another
  produces false differences.
- Know the DTP (`bw_find` with `operation: "dtps"`, or `bw_read` `type: "dtpa"`) and the key of
  the target (`bw_read` on the target aDSO).

## Method

1. **Read the filterable fields**: `bw_read` with `type: "dtp_sim_fields"` and the DTP name.
   `selectable: true` says what the service exposes, not that a filter on that field is honoured.
2. **Choose a small slice and ask it wide.** Filters are ABAP ranges
   (`field`, `sign`, `option`, `low`, `high`). Prefer a range, or a low-cardinality field, over a
   filter on single values: on a narrow selection the service has answered 0 rows on data that
   exists.
3. **Narrow locally**: pass the exact keys in `post_filter` (`columns`, `keys`). For a composite key,
   per-field ranges are a cartesian superset; set `cartesian: true` then.
4. **Pass `target_keys`** (the key fields of the target). The simulation answers at the grain of the
   DTP *source*; the check tells you when the rows are not at the grain of the target.
5. **Keep the ceiling** (`max_rows`, default 200). A golden is a slice you can read line by line.
   Leave `max_rows_per_step` at 0: a step cut by it makes the answer partial.
6. **Read the verdict before the rows.** Only `OK` is a golden. Keep the request (DTP, filters,
   post filter, system, time) next to the rows you save: a golden without its origin cannot be
   attributed.
7. **Save the golden to a file with `output_path`** whenever a program compares it with the
   migrated flow (for example the sphera CLI, `sphera bw2dsp confronta --bw <file>`). Give a `.json`
   path inside the server's output root (`BW_OUTPUT_ROOT`; a relative path counts from there), in
   the folder of the work, with a name not used yet. The server writes the whole answer in an
   envelope, `{"lettura": {server, tool, environment, argomenti, quando, ...}, "risposta": <the
   answer>}`: the request and the system travel with the rows, so step 6 is done by the file. What
   comes back is only path, sha256, row count, columns, grain and verdict. Do not copy rows by hand
   into a file, and do not ask for them inline as well. In the file the rows are `risposta.rows`
   (one object per row) and their names `risposta.columns`; check `risposta.VERDICT` is `OK` before
   comparing. A STOP writes no file. If `output_path` is refused because the server has no output
   root (`BW_<ENV>_OUTPUT_ROOT` or `BW_OUTPUT_ROOT`), report it: whoever launches the server sets it.

## When the verdict is not OK

The verdicts and what to do are in `references/verdicts.md`. In short: never turn a STOP into an
empty golden, never compare on a degraded grain, and never retry the same call hoping for another
answer.

## Done when

You have the rows with verdict `OK`, the request that produced them, and the target key checked
(`grain.evaluated: true`, `degraded: false`), on file with its sha256 when a program compares them,
or you have reported the STOP verdict with its reason and the next step.
