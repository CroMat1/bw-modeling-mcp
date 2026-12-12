# Verdicts of the DTP simulation

| Verdict | What it means | What to do |
|---|---|---|
| `OK` | Rows at the requested slice, within the ceiling. | Use them as the golden, with their request. |
| `PARTIAL_MAX_ROWS_PER_STEP` | A step returned `max_rows_per_step` rows: the answer may be cut. | Repeat with `max_rows_per_step: 0`. Not a golden. |
| `DEGRADED_GRAIN_ALLOWED` | Rows returned although the grain check failed, because you asked for it. | Look at them; do not compare on them. |
| `STOP_FILTER_NOT_HONOURED` | 0 rows to a selection on single values, or `post_filter` named no column of the answer. | Ask a wider range and narrow with `post_filter`; check the column names against the answer. |
| `STOP_POST_FILTER_INCOMPLETE` | Some `post_filter` columns are not in the answer; filtering on the others would keep a superset. | Use only columns the answer has, with keys of that size. |
| `STOP_EMPTY_SOURCE` | 0 rows to a wide selection. | The empty answer is information: check the slice. |
| `STOP_TARGET_GRAIN_NOT_HONOURED` | One target key on several rows, or a requested key replaced by another. The simulation answers at the grain of the source; the target key is derived or the target has several sources. | The reference for this target is its active table, not the simulation. |
| `STOP_PERIMETER_TOO_LARGE` | More rows than `max_rows` after the post filter. | Narrow the slice. Raise `max_rows` only with a reason. |
| `STOP_BAD_REQUEST` | The service refused the request (no filter, a name that is not a DTP, a field it does not expose). | Fix the request from the message. |
| `STOP_SERVICE_NOT_FOUND` | HTTP 404: the service is not active on this system, or the path is wrong. Says nothing about the DTP. | Report it; check the DTP exists with `bw_read` `type: "dtpa"`. |
| `STOP_AUTH` / `STOP_HTTP` | Logon or authorization refused, or another HTTP failure. | Report it. A 401 does not prove the service exists. |
| `STOP_NOT_JSON` | HTTP below 400 with a body that is not JSON, typically a logon page. Nothing was measured. | Report it; it is not an empty golden. |

An empty golden is never a measurement: a comparison against it shows every row of the flow as
extra, which looks like a bug of the flow.

With `output_path`, a STOP verdict writes no file: the verdict comes back as the error of the call.
`PARTIAL_MAX_ROWS_PER_STEP` and `DEGRADED_GRAIN_ALLOWED` do write the file, with their verdict in
`risposta.VERDICT` (and `risposta.truncated: true` for a partial answer): a program that compares
the file checks the verdict first.
