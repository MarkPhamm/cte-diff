# Changelog

## 0.12.3

- A DuckDB model with a tagged dollar-quoted string that holds an apostrophe or a parenthesis, such as `regexp_extract(status, $re$^([^']+)$re$, 1)`, gets ▶ Preview and ⇄ Compare sides on its CTEs, and they show in the sidebar. Before, only `$$...$$` was read as a string, so the parser found no CTEs and ▶ Preview said "No CTE named payments".
- On DuckDB, ▶ Preview subquery works on a correlated subquery that names a column without its alias when an outer table has a column of that name, such as `in (select order_id from payments p where p.order_id = o.order_id)`. The subquery now runs in its own scope beside the outer tables, and the preview shows only its own columns. Before, the outer tables joined the subquery's `from`, and DuckDB failed with "Ambiguous reference to column name order_id". BigQuery, Redshift and Snowflake run the preview as before: there, write the column with its alias.
- A `with recursive` CTE no longer shows ▶ Preview branch above its recursive member, the branch that reads the CTE itself, such as `select n + 1 from nums`. That branch runs only inside the recursion, so its preview always failed with "Table with name nums does not exist". The anchor branch and ▶ Preview of the CTE still work.
- The sidebar marks the CTEs that read a CTE a `{% for %}` loop writes, such as `{{ s }}_payments as (...)`, as **reads a changed CTE** when that CTE changes, is added or removed, or reads a changed CTE itself, and the whole query with them. Before, a change inside the loop left every CTE and the whole query unmarked.
- ▶ Preview branch and ▶ Preview subquery inside a CTE keep a `{% set %}` written between the CTEs before it, and the CTEs a `{% for %}` loop writes there. Before, the preview dropped them: a branch such as `where status = '{{ wanted }}'` silently showed no rows, and one that read a loop's CTE failed with "Table with name success_payments does not exist".
- A BigQuery model with a triple-quoted string that holds an apostrophe, such as `'''Customer's first order'''` or `r'''don't (\w+)'''`, gets ▶ Preview and ⇄ Compare sides on its CTEs, and they show in the sidebar. Before, the parser read the apostrophe as the end of the string and found no CTEs.
- **Compare Compiled SQL** works on dbt-core 1.5 to 1.7, and so does ⇄ Compare sides on a git diff whose committed side has other macros. Before, both failed with "No such option '--log-format'", because those versions take that option only before the command.
- ▶ Preview and ⇄ Compare sides work on dbt-core 1.5 to 1.8. Before, every run there failed with "dbt failed without output": those versions print nothing for `dbt show --quiet`, so the extension now runs `dbt show` without `--quiet` when the quiet run brings back no rows.
- `cteDiff.dbtPath` and `cteDiff.projectDir` expand a leading `~`, `${userHome}` and `${workspaceFolder}`, as VS Code's own path settings do, so `"~/.local/bin/dbt"` or `"${workspaceFolder}/.venv/bin/dbt"` runs that dbt. Before, the path went to the OS as typed, and every preview failed with "dbt not found" although the file was there.
- ▶ Preview and ⇄ Compare sides work on a CTE defined in each branch of an `{% if %}` block, such as `{% if target.name == 'dev' %} orders as (... limit 100), {% else %} orders as (...), {% endif %}`. The query keeps each branch's definition, so the one dbt renders runs. Before, only the first branch was kept, and when dbt rendered `{% else %}` the preview failed with "Table with name orders does not exist".
- ▶ Preview keeps the query's column order when a column is named by a number, such as a pivot's `2023` and `2024`. So do Save CSV, Save JSON and Copy Markdown, and a BigQuery comparison. Before, those columns moved in front of the others, in ascending order, so a pivot's `region` came after its years.
- A CTE whose name has a letter outside A to Z, such as `montant_é`, `umsätze` or `π`, gets ▶ Preview and ⇄ Compare sides, and shows in the sidebar, as do the CTEs after it. DuckDB and Redshift take such names unquoted. Before, the parser stopped at the first one, so it and every CTE after it had no buttons, and ▶ Preview on them said "No CTE named final".
- A `.env` value in double quotes decodes `\n`, `\t` and the other backslash escapes, as `python-dotenv` does, so a Snowflake private key kept on one line as `"-----BEGIN PRIVATE KEY-----\nMII..."` reaches dbt with its line breaks. In single quotes, `\'` no longer ends the value. Before, dbt got the two characters `\n`, and a profile that works in the terminal failed in CTE Diff.
- ▶ Preview and ⇄ Compare sides show the model's rows when its Jinja calls `{{ print() }}` on a list, such as `{{ print(years) }}` while debugging. Before, dbt-core printed the list ahead of the rows, and the panel showed `[2023, 2024]` as the rows, or no rows for an empty list.
- A BigQuery `#` comment at the end of a line of SQL that holds an apostrophe or a `(`, such as `where status != 'cancelled'  # don't count cancelled orders`, is read as a comment. Before, the apostrophe opened a string, so the CTEs after it went missing from the sidebar and the CodeLens, and a change to one of them could be shown on the wrong CTE.
- A DuckDB model with a string that ends in a backslash, such as `split_part(path, '\', -1)`, keeps its CTEs when another string comes later in the model, such as `where file_name <> 'README.md'`. Before, the parser read the first string as running to the second and found no CTEs, so ▶ Preview said "No CTE named files".
- A BigQuery model with an escaped quote in a double-quoted string, such as `replace(name, "\"", "")` or a JSON regex like `"\"user_id\":\"([^\"]+)\""`, gets ▶ Preview and ⇄ Compare sides on its CTEs, and they show in the sidebar. Before, the parser read the string as running on past its end and found no CTEs.
- In an incremental model, ▶ Preview subquery on the `{% if is_incremental() %}` filter, such as `(select max(updated_at) from {{ this }})`, reads the model's own table, as an incremental run does. Previews and comparisons read `{{ this }}` as `{{ ref('<model>') }}`, where the model is the file's name, or a snapshot's name. Before, `{{ this }}` named dbt's inline query, and the preview failed with "Table with name inline_query does not exist".
- ▶ Preview and ⇄ Compare sides work in a snapshot file, on its CTEs, its whole query and its subqueries. The preview runs the query inside `{% snapshot name %} ... {% endsnapshot %}`. Before, every preview there failed with "Error parsing inline query", because `dbt show --inline` doesn't take a snapshot block.
- ▶ Preview query and ▶ Preview subquery work on a query that ends in its own `limit`, `offset` or `fetch first`, such as a model that ends in `{% if target.name == 'dev' %} limit 100 {% endif %}`. Before, `dbt show` added its own `limit` after the query's, and dbt failed with a syntax error at "limit".
- On DuckDB, ⇄ Compare sides finds the differences in a model with a column named `__v`, and runs on one with a column named `__t`. Before, a `__v` column made every row read as the same, so the panel said the sides matched when they didn't, and a `__t` column made the comparison fail with a binder error.
- A `{% set %}` between two CTEs whose value changes marks the CTEs that use it **reads a changed CTE**, as one above the `with` already did. Before, the sidebar said **No CTE changed**, although those CTEs' rows changed.
- ▶ Preview branch works on a UNION whose branch sits in a `{% if %}` block, such as `{% if var('with_refunds') %} union all select ... {% endif %}`. ▶ Preview subquery and ▶ Preview branch also work in a CTE that comes after one wrapped in `{% if %}`. Before, the query sent to dbt held half of the Jinja block, and dbt failed with "Error parsing inline query".
- The results table works from the keyboard. Tab to it, press Up and Down to select a row, and press Enter to open it in full, as a double click does. A value cut off at the column's width can now be read without a mouse, and Cmd/Ctrl-C copies the selected row. Before, a row's full values opened only on a double click, and the full text of a cut-off cell showed only on hover.
- Long models redraw much faster. The sidebar and the ▶ Preview / ⇄ Compare sides buttons read the file once, not once per CTE, subquery and union branch. On a 5,300-line model, the sidebar's check of a diff after an edit takes about 0.1 s, down from 1.2 s, and its CodeLens about 0.1 s, down from 0.4 s.
- A `.env` value that uses another variable, such as `KEY_PATH=${KEYS_DIR}/rsa_key.p8` or `${HOME}`, reaches dbt expanded, as `python-dotenv` and `source .env` expand it. `${NAME:-default}` takes the default when `NAME` isn't set. Before, dbt got the text `${KEYS_DIR}/rsa_key.p8`, so a profile that works in the terminal, such as a Snowflake key-pair login, failed in CTE Diff.
- A CTE whose name a `{% for %}` loop writes, such as `{{ status }}_orders`, is no longer listed in the sidebar or given ▶ Preview as `_orders`. Before, that entry named a CTE that doesn't exist, and its Preview failed with a dbt syntax error. The CTEs after the loop are still listed.
- When more rows differ than `cteDiff.limit`, ⇄ Compare sides no longer calls a changed row **only left** or **only right** because its other version was cut by the limit. Such a row is listed under **No match among these rows**, and the verdict says so. Before, a change to every row's amount could read as "4 changed rows, 2 only left".
- On DuckDB, ⇄ Compare sides treats `-0.0` and `0.0` in a DOUBLE column as the same value, as SQL does. Before, a row whose only change was a zero's sign, as from `-amount` on a zero, showed as a changed row with `0` on both lines and nothing highlighted.
- A model that divides after a closing parenthesis with DuckDB's `//`, such as `sum(units) // count(*)` or `(a + b) // c`, gets ▶ Preview and ⇄ Compare sides on its CTEs, and they show in the sidebar. Before, the `//` was read as a comment that ran to the end of the line, and the model showed no CTEs.
- ▶ Preview shows a row holding a NaN or infinite float, such as `log(0)` or `'nan'::double`, with `NaN`, `Infinity` or `-Infinity` in the cell. Before, dbt-core printed those values in a form the extension couldn't read, so the panel said **dbt failed** and showed the rows as the error. A DuckDB comparison whose differing rows held one failed the same way.
- In a multi-root workspace, `cteDiff.target`, `cteDiff.limit` and `cteDiff.projectDir` set in a workspace folder's settings apply to that folder's SQL, as `cteDiff.dbtArgs` already did. Before, VS Code ignored those folder values, so previews and comparisons ran on the profile's default target and the default limit without saying so.
- A variable's name inside a Jinja string, such as `{% set label = 'region' %}` or `{{ 'region' }}`, no longer counts as using that variable. Before, changing `{% set region %}` marked the CTEs that use `label` **reads a changed CTE**, although their SQL and rows were the same.
- ▶ Preview works on a CTE inside a `{% call %}` block whose macro wraps its body in SQL, such as `select * from ({{ caller() }}) as wrapped`. The preview's `select * from <cte>` now stays inside the block, with the CTEs. Before, it went after `{% endcall %}`, outside the macro's parentheses, and dbt reported a syntax error.
- A CTE named like a SQL clause word, such as `sample`, `model`, `start` or `sort`, counts as read by `from sample` or `join sample s`, so changing it marks its readers **reads a changed CTE**. Before, the sidebar left those readers marked unchanged.
- A `{% set %}` before the `with` that is computed from another one, such as `{% set threshold = base + 1 %}`, counts as changed when `base` changes, so the CTEs that use `threshold` are marked **reads a changed CTE**. Before, only the CTEs that used `base` itself were marked, and the sidebar showed the rest as unchanged although their rows changed.
- A model wrapped in a `{% call %}` block whose macro outputs its body, such as `{% call emit() %}with orders as (...) select * from orders{% endcall %}`, gets ▶ Preview and ⇄ Compare sides on its CTEs again, and they show in the sidebar. Since the `{% set %}` block fix above, every `{% call %}` was read as silent and the model showed no CTEs. Only dbt's `statement`, `noop_statement` and `set_sql_header` calls are read as silent now.
- A model that builds a `run_query` query in a `{% set payment_methods_query %}...{% endset %}` block before its `with`, as in dbt's Jinja docs, gets ▶ Preview and ⇄ Compare sides on its CTEs, and they show in the sidebar. The same goes for a `{% call statement() %}` or `{% macro %}` block there. Before, the parser read the block's SQL as the model's own and found no CTEs.
- A model whose `config()` holds a nested dict on one line, such as BigQuery's `partition_by={..., 'range': {'start': 0, 'end': 100, 'interval': 10}}` or `meta={'owner': {'team': 'finance'}}`, gets ▶ Preview and ⇄ Compare sides on its CTEs, and they show in the sidebar. Before, the parser ended the `{{ config(...) }}` at the inner dict's `}}` and found no CTEs.
- **Compare with Branch** offers a branch whose name ends in `/HEAD`, such as `release/HEAD` or `origin/release/HEAD`. Before, it left those out with the remote's `origin/HEAD` pointer, and with no other branch said "This repository has no other branch to compare with".
- On Redshift, a comparison's panel says that columns are matched by position, not by name, so a renamed column isn't caught. Before, comparing `select 7 as old_name` with `select 7 as new_name` said only "No differing rows", and the docs said a column change errors.
- A CTE named in BigQuery backticks, such as `` `orders` as (...) ``, gets ▶ Preview and ⇄ Compare sides, and so do the CTEs after it. Before, the parser stopped at the backtick, so those CTEs had no lens and no sidebar entry.
- A CTE backticked on only one side of its use, such as `` `sales` as (...) `` read as `from sales`, counts as one name, so a change to it marks its readers **reads a changed CTE**. Before, the sidebar marked them unchanged.
- With two diffs open on the same file, such as `a.sql ↔ model.sql` and `b.sql ↔ model.sql`, **⇄ Compare sides** and the sidebar use the diff you are looking at. Before, they used the first of the two opened, so a comparison could run against the wrong baseline.
- Copying or saving a comparison of a model with its own `side` column, such as a trades table of `buy` and `sell`, keeps both: the comparison's left/right column is headed `side_`. Before, **Save JSON** kept only one of the two values and CSV had two `side` columns.
- The sidebar marks a CTE **changed** when SQL moves onto or off a line comment's line, such as `+ 5` joining `-- adjustment`, which changes what runs. Before, the line break counted as formatting and the CTE showed as unchanged.
- A `{% set %}` before the `with` whose string gains or loses a space, such as `'a b'` to `'a  b'`, marks the CTEs that use it **reads a changed CTE**, including where it is used inside a string (`'{{ label }}'`). Before, the sidebar said **No CTE changed**.
- When **Compare sides** finds no differing row and the same row count on each side, the panel says "Same distinct rows and the same row count", and that how often each row repeats isn't compared. Before, it said "Both sides return the same rows", although ids `1, 1, 2` against `1, 2, 2` match that way.
- On Redshift, **Compare sides** works on a model with a column named `__row`, `__k` or `__side`, and shows that column. Before, a `__row` column made the comparison fail with a JSON error, and a `__k` or `__side` column was dropped from the rows shown.
- A preview of a CTE that returns exactly `cteDiff.limit` rows (100 by default) no longer says "The first 100 rows … Raise `cteDiff.limit` for more": the preview fetches one extra row to tell whether there are more. The same goes for a Redshift comparison with exactly `cteDiff.limit` differing rows.

## 0.12.2

- **New Comparison (Paste Two Queries)** in a multi-root workspace uses the chosen project folder's own `cteDiff.dbtArgs`, `target`, `limit` and `dbtPath`. Before, it read the workspace-level values, so a folder's `--vars` were silently ignored.
- **Save JSON** writes a boolean as `true` or `false` and a nested object or array as JSON, as it came from the warehouse. Before, they were saved as strings, and an object was double-encoded. A string such as `"true"` stays a string.
- Sorting a column of fractions with more than 15 significant digits, such as `0.123456789012345678` and `0.123456789012345679`, orders them by their exact values. Before, they counted as equal and kept dbt's order.
- Sorting a column of integers above 2^53, such as 64-bit hash keys, orders them by their exact values. Before, neighbours such as `9007199254740992` and `9007199254740993` counted as equal and kept dbt's order.
- Two setup mistakes now say what is wrong. A `cteDiff.projectDir` that is not a folder reports that the project folder does not exist, where it used to say dbt was not found. A `cteDiff.dbtPath` that is a folder reports that dbt could not start, where it used to say `dbt failed without output`.
- A dbt project's `.env` is read as `python-dotenv` reads it: a quoted value followed by a `# comment` loses its quotes, and a quoted value over several lines, such as a PEM private key for a Snowflake key-pair login, is kept whole. Before, dbt got the quotes or only the key's first line.
- A double-quoted `.env` value with escaped quotes, such as `LABEL="order \"ready\" today"`, is read whole. Before, dbt got only the text up to the first escaped quote.
- `cteDiff.limit` limits the differing rows **Compare sides** shows. Before, the totals row used up one of them, so a limit of 1 showed no differing row at all.
- On DuckDB, **Compare sides** catches a decimal that differs only past its 15th digit, such as `0.123456789012345678` against `0.123456789012345679`, and the changed cell shows both values in full. Before, the comparison read both as the same number and said the sides matched.
- **Preview** and **Compare sides** work on a CTE defined inside a Jinja block, such as `{% if var('include_b') %}` or `{% for %}`. Before, the query sent to dbt cut the block off before its `{% endif %}`, and dbt failed with `Unexpected end of template`.
- **Preview** and **Compare sides** work on a CTE of a query wrapped in parentheses, `(with ... select ...)`. Before, the query sent to dbt lost the closing parenthesis and failed with a syntax error.
- Previewing or comparing a whole query that ends with `;` and then a comment, such as `select * from a; -- done`, works. Before, the `;` stayed in the query sent to dbt and it failed with a syntax error. This happened most with queries pasted into **New Comparison (Paste Two Queries)**.
- Integers above 2^53, such as 64-bit hash keys from Snowflake `HASH()` or BigQuery `FARM_FINGERPRINT()`, show their exact digits in previews and comparisons, and **Save JSON** keeps them. Before, the panel showed a nearby number, and a comparison could match a changed row to the wrong partner.
- Models that use a string ending in a backslash on DuckDB or Postgres (`split_part(path, '\', -1)`), DuckDB's `//` integer division, or a BigQuery `#` comment with an apostrophe in it keep their **Preview** and **Compare sides** buttons and sidebar entries. Before, the CTEs of such a model were not found at all.
- **Preview branch** on a `UNION` branch that ends in a string, such as `select 'old' union all select 'new'` or `... where status = 'open'`, previews the whole branch. Before, the string was cut off and the query failed. The same goes for a DuckDB `$$...$$` string at the end of a branch.
- **Preview branch** no longer offers a branch for BigQuery's `select * except (column)`, and a `union all` of two such selects previews each with its exclusion list. Before, the preview was a bare `select *`.
- On DuckDB, **Compare sides** treats decimals that differ only in trailing zeros, such as `1.10` and `1.1`, as equal. Before, a column whose scale changed flagged every row as only on the left and only on the right.
- The sidebar marks a CTE **changed** when only the spacing or punctuation inside a string or a quoted name changed, such as `'a  b'` to `'a b'`. Before, it counted as formatting and the CTE showed as unchanged.
- A changed `{% set %}` before the `with`, such as `{% set cutoff = 1 %}` to `2`, marks every CTE that uses the variable **reads a changed CTE**, and the sidebar's summary starts with **Jinja before WITH changed**. Before, the sidebar said **No CTE changed** although the rows did.
- Models that divide by a column with DuckDB's `//` (`units // pack`), or have a Snowflake `//` comment starting with a number and holding a parenthesis (`// 2026 migration (temporary`), keep their **Preview** and **Compare sides** buttons and sidebar entries. Before, their CTEs were not all found.

## 0.12.1

- A CTE written `as materialized (...)` or `as not materialized (...)`, as DuckDB allows, is found like any other. Before, it and every CTE after it were missing from the sidebar, the CodeLens and the Command Palette.
- The sidebar marks a CTE **reads a changed CTE** only when it reads that CTE in a `from` or `join`. Before, a column with the same name as a changed CTE marked it too.
- **Check Setup** stops a preview or comparison still running, as a new preview does, and has a Cancel button. Before, its `dbt debug` ran alongside the other dbt run in the same project.

## 0.12.0

- **Sort the results**: click a column header to sort the rows by it, ascending, then descending, then back to dbt's order. A click on a second header sorts by it, and the first breaks ties. No `ORDER BY` and no rerun: the sort acts on the rows already fetched. In a comparison, each changed row's old and new versions stay together.
- **Filter the results**: the box above the table keeps the rows with a cell that contains what you type, and says how many are left. In a comparison, a changed row stays when either version matches.
- **Hide columns**: **Columns**, beside the filter, lists the columns with a box to hide each, for a wide CTE where the columns you care about are off screen.
- **Copy and save the results**: click a cell, Shift-click for a block, or click a row's number for the row; Cmd/Ctrl-C copies it, ready to paste into a spreadsheet. **Copy Markdown** puts the selection, or every row shown, on the clipboard as a table for a pull request. **Save CSV** and **Save JSON** save the rows shown. In CSV and copied cells, text that starts like a spreadsheet formula (`=`, `+`, `-`, `@`) gets a leading `'`, so opening or pasting it can't run a formula.
- **Wide rows**: a long value is cut off at the column's width, with the full value on hover. Double-click a row to read it in full, JSON laid out, and a changed row's old and new values side by side. **Columns** can pin a column so it stays in view when you scroll sideways; a comparison pins its id columns.

## 0.11.0

- **`cteDiff.dbtArgs`**: extra arguments for every dbt run, such as `["--vars", "{cob_date: 20271015}"]` for a model that reads `var()`. Without them dbt uses the `var()` default, which can return the wrong rows without an error. The results heading and **Check Setup** show them.
- A preview's heading names the branch of the side it ran on, such as `orders.sql (qa)`, for a CTE as it already did for a subquery or a branch.
- **⇄ Compare sides** no longer fails with `spawn E2BIG` on large models on Linux: the query it sends to dbt holds each side's SQL once instead of four times. A query still too long for the command line now says how large it is.
- The old side of a diff now uses its own macros. When a macro or another project file differs from the branch, commit or staged version on the left, **▶ Preview**, **⇄ Compare sides** and **Compare Compiled SQL** compile that side in a temporary copy of the project as it was there, so a macro-only change shows up. Before, both sides used your working tree's macros. That side takes a few seconds more, as dbt parses the copy in full.

## 0.10.0

- **Nested CTEs**: a CTE inside another CTE's `with` gets **▶ Preview** and, in a diff, **⇄ Compare sides**, like a top-level one. The preview keeps the CTE inside the one that holds it, so names resolve as they do in the model. The sidebar lists nested CTEs under their holder, marked changed / new / removed / affected; an inner CTE that reads a changed CTE from outside is marked affected. The Command Palette's pick lists them as `holder.inner`.
- The sidebar's CTEs open to show what is under them. The subqueries listed in 0.9.0 couldn't be expanded.
- **▶ Preview branch** above each `select` of a `union`, `union all`, `intersect`, `except` or `minus`, in a CTE, the final query or a subquery. It runs that one `select` with the CTEs it reads, so you can see which branch brings in a row. An `order by` or `limit` after the last branch sorts the whole set, so the last branch's preview leaves it out.

## 0.9.0

- **▶ Preview subquery** above any subquery: an `exists`, `in`, scalar subquery or derived table. A correlated subquery runs with the outer relations it reads, so references such as `renamed.game_id` resolve as they do in the model.
- The sidebar lists each CTE's subqueries under it, with **▶** to preview one. In a diff, a changed or affected CTE lists its old and new subqueries.
- Sharing a link to the site shows a preview of the `order_payments` comparison.

## 0.8.2

- **Compare Compiled SQL** is in the CTE Diff sidebar when a diff is open: the first row of the CTE list, and a button in the sidebar's title bar. It does the same thing as the button on the diff.

## 0.8.1

- **Compare Compiled SQL** shows what dbt renders for both sides of an open diff, as a diff: the Jinja, `ref`s, sources and macros resolved, with nothing run on the warehouse. After Compare with Branch, it shows the branch's compiled SQL against your working tree's.

## 0.8.0

- Comparisons now run on **BigQuery** and **Redshift**, as well as Snowflake and DuckDB. On BigQuery a reordered column list shows as a difference. On Redshift there are no row counts, and the two sides' columns must line up: adding, dropping, renaming or reordering a column makes the warehouse reject the comparison. The marketplace name is now **CTE Diff for dbt**.
- The demo shows Compare with Branch: orders.sql compared with the qa branch, and three order totals that changed. It is 37 seconds, and the docs have a GIF of it.

## 0.7.1

- **Compare with Branch…** opens the SQL file in a diff with another branch's version on the left, such as `qa` while you work on `dev`, so you can compare its CTEs across branches. It is in the sidebar's title bar, beside each file in Compare Files, and in the Command Palette. The results heading names the branch: `orders.sql (qa) ↔ orders.sql`.

- The demo is 28 seconds. The camera glides after the cursor instead of jerking with it, each result holds on screen with its title long enough to read, and the scenes hand over with a pan, a blur and a whip instead of hard cuts.

## 0.7.0

- The demo previews a CTE on both sides of a git diff, then compares that CTE across two files.
- The first time a SQL diff opens, CTE Diff offers to show the **▶ Preview | ⇄ Compare sides** buttons above each CTE, which diff editors hide by default. One click sets `"diffEditor.codeLens": true`.
- **CTE Diff: Check Setup** runs `dbt debug` with CTE Diff's settings and shows the dbt it found, the project, the target, and dbt's own words when something is wrong. A failed run links to it.
- A **Get started with CTE Diff** walkthrough on VS Code's Welcome page.
- **CTE Diff: Choose dbt Project** changes the project that runs pasted SQL, without reloading VS Code.
- Under each result's heading: the files, the dbt target and how long the run took.
- Cancelling a run says "Cancelled", not "dbt failed".
- Errors from before dbt runs, such as no dbt project found, show in the results panel instead of a pop-up.
- A comparison on a warehouse other than Snowflake or DuckDB says so plainly, says that Preview works there, and links to ask for that warehouse. It used to show the warehouse's SQL error.
- dbt-core's errors show without colour codes.
- The sidebar's welcome text names all three ways to open a comparison: Source Control, Compare Files, and pasting two queries.
- `examples/duckdb` is now the change from the docs site and the demo video: jaffle_shop's `orders` model and a new version of it.
- Settings explains that the buttons above a CTE in a diff need `"diffEditor.codeLens": true`. The sidebar and the title bar work without it.

## 0.6.2

- Docs, the Marketplace page and the README now use ctediff.dev.
- On the docs home page, the install command is as wide as the buttons. Screenshots in the README and the docs fill the column.
- The README and the docs play each step of the demo: opening the diff, the sidebar's marks, a preview, a comparison, and columns that differ.
- The docs home page plays a 38-second silent demo of a real change, and the README links to it.

## 0.6.1

- The Marketplace and Open VSX pages show the extension at work: a demo, screenshots and a quick start. The docs have an [FAQ and limits](https://ctediff.dev/faq/) page.
- **⇄ Compare sides** no longer shows above a CTE that only one side has. It could only fail there.
- The sidebar's summary reads "2 read a changed CTE", not "2 reads".

## 0.6.0

- **Compare Files** in the sidebar, below the CTEs: an **Old** and a **New** slot and the workspace's SQL files by folder. Hover a file and click **←** or **→** to put it in a slot, then **Open the diff**. **Old** starts as the SQL file you open.

## 0.5.1

- **Compare Two Files…** picks from a searchable list of the workspace's SQL files, the open file first, instead of the system's file dialog.

## 0.5.0

- **Compare Two Files…** in the sidebar's title bar and the Command Palette: pick an old and a new SQL file, and they open side by side, ready to compare CTE by CTE.

## 0.4.0

- A comparison lists a changed row as a pair, old above new, with the changed cells highlighted. Rows pair up by their id columns (`id`, `*_id`, `*_key`, `*_pk`, `*_sk`). Rows with no partner follow, under **Only on the left** and **Only on the right**.
- The results show their counts as badges, say plainly whether the sides differ, number a preview's rows, and right-align numbers.
- **Compare a CTE…** in the editor's title bar of a SQL diff: pick a CTE to compare. It works without CodeLens, which diff editors hide by default. Outside a diff it is **Preview a CTE…**.
- **Run Again** and **Show Log** in the results' title bar.
- Hover a CTE in the sidebar for what its mark means.
- The site's playground works again after moving between pages, and shows the comparison SQL for Snowflake or DuckDB instead of both in Jinja.

## 0.3.0

- **Compare** works on DuckDB (dbt-duckdb), as well as Snowflake. Rows still match by column name, so reordered columns don't show as differences.
- Results open in the **CTE Diff** tab of the bottom panel, beside the Terminal, instead of an editor tab.
- A comparison cut short by `cteDiff.limit` now says so, with how many rows differ in all ("the first 99 of 300").
- `examples/duckdb`: a small dbt project on a local DuckDB file, to try the extension without a warehouse.

## 0.2.0

- New: the **CTE Diff** sidebar (its icon is in the Activity Bar). It lists the CTEs of the SQL you're on. On a diff, every CTE of both sides is marked **changed**, **new**, **removed**, or **reads a changed CTE** (same text, but its data can still change), with a summary at the top.
- Each CTE's row has buttons: preview the left (old) side, preview the right (new) side, compare both. Click a CTE to jump to it.
- **New Comparison** is a button in the sidebar's title bar.
- The project's `.env` is loaded before running dbt, so profiles that read `env_var()` work in VS Code.

## 0.1.0

- First release: **▶ Preview** any CTE (or the whole query), and **⇄ Compare sides** of a diff editor, through `dbt show`.
- **New Comparison** opens two blank panes to paste an old and a new query into.
