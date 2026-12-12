---
name: bw-query-with-variables
description: Execute a BW query with variables, a chosen layout and filters, as RSRT does, and read its numbers as flat rows with technical names. Use it to get the BW figures of a query for a given selection without changing the saved query.
---

# Execute a BW query with variables

`bw_query_data` with `operation: "flat"` (full name `bw_query_flat`) runs the query on a BICS
instance of its own: variables, layout and filters change only that run, never the saved query.

## Method

1. **State the system** you read from. Numbers from one system compared with another are false
   differences.
2. **Probe first**: `operation: "flat"`, `query`, `probe: true`. Read `meta.variables` (which are
   mandatory, their `alternativeName`), `meta.availableDimensions` (what can go on rows, columns or
   in a filter) and `meta.measures`. `"!PROVIDER"` as `query` reads an InfoProvider directly; give
   it a selection, a large provider without one runs for minutes.
3. **Fill the mandatory variables** in `query_variables` by `alternativeName`: `{ name, value }`, or
   `{ name, low, high }` for an interval. If a value is missing, ask the user: do not guess it.
   Formats are the BICS external ones: 0CALDAY `DD.MM.YYYY`, 0CALMONTH `MM.YYYY`. A value in the
   wrong format comes back as a *missing* variable.
4. **Choose the layout**: `rows` and `columns` with technical names from `availableDimensions`.
   Without them the query's default layout applies; summing its rows is wrong for averages and
   ratios. For a total, ask for it (`rows: []`, `columns: []`), do not rebuild it.
5. **Filter on dimensions** with `dimension_filters` (value in external key format, as `DisplayKey`
   shows it). Put the filtered dimension on `rows`: only then can the tool check that the filter bit.
6. **Page**: `page_size`, `all_pages`, `max_rows`. `provenance.truncated` or `next_offset` say
   there is more.
7. **Read the answer through its own metadata**: measure cells `QvCell<n>…` map to key figures by
   `meta.measures[].fieldPrefix`; total and subtotal rows are in `totals`, not in `data`. A measure
   in `warnings` as not summable is compared cell by cell, never by sum.
8. **When a program compares the rows**, pass `output_path` (a `.json` file inside the server's
   output root): the whole answer goes to the file in an envelope `{"lettura": provenance,
   "risposta": answer}` (rows in `risposta.data`, totals in `risposta.totals`) and only counts,
   columns, warnings and the verdict come back. Do not copy rows by hand.

## Rules

- A number per member of a drilldown that matters is confirmed by a call filtered on that member.
- On a STOP verdict, report it with its meaning and the fix it names; do not try another route to
  the same numbers. `STOP_MISSING_VARIABLE` lists the variables to ask the user for.
- `EXECUTION_ERROR` on a fine drilldown: ask at a coarser granularity.

## Done when

You have the rows with verdict `OK`, the variables, layout and filters that produced them, and
`filters_check.status` `APPLIED` (or the filtered dimensions reported as not verifiable).
