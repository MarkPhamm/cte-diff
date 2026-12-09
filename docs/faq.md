# FAQ and limits

## Using it

### I don't see ▶ Preview or ⇄ Compare sides in a diff

VS Code hides CodeLens in diff editors unless `"diffEditor.codeLens": true` is in your [settings](settings.md). CTE Diff offers to turn it on the first time a SQL diff opens. Without it, use the **CTE Diff** sidebar, or **⇄ Compare a CTE…** in the editor's title bar: both work in any diff.

### dbt fails, and I don't know why

Run **CTE Diff: Check Setup** from the Command Palette, or click **Check Setup** under the error. It runs `dbt debug` with CTE Diff's settings and shows the dbt it found, the project and the target, and dbt's own words when something is wrong.

### Why is ⇄ missing above one CTE?

That CTE is only on one side, **new** or **removed**, so there is nothing to compare it with. **▶ Preview** shows its rows.

### dbt isn't found

CTE Diff runs `cteDiff.dbtPath` when it's set. Otherwise it looks in the project's (or the workspace's) `.venv`, then `~/.local/bin`, then Homebrew, then `PATH`. Set `cteDiff.dbtPath` to the `dbt` you run in a terminal.

### dbt can't find my profile, or a variable

dbt runs in the dbt project's folder, so it finds `profiles.yml` there or in `~/.dbt`, as it does in a terminal. If the project has a `.env` file, its variables are loaded first. Variables already set in VS Code's environment take precedence. Pick a target other than the profile's default with `cteDiff.target`.

### It runs in the wrong dbt project

It runs in the project holding the SQL file: the nearest folder up with a `dbt_project.yml`. Pasted SQL has no file, so it runs in the workspace's project. When the workspace has several, it asks once, and keeps the answer until VS Code reloads. **CTE Diff: Choose dbt Project** changes that answer. Set `cteDiff.projectDir` to choose one for good.

### Comparing with a branch: does the left side read that branch's tables?

No. Both sides run on your one dbt target, so `ref('stg_orders')` reads your target's `stg_orders` on both sides. The comparison shows what the model's own SQL changes, on the same upstream data, not what another environment such as QA holds.

The left side does use the branch's macros. When anything in the dbt project other than the model differs from the branch, such as a macro, CTE Diff copies the project as the branch has it to a temporary folder, compiles the left side there with your profile, `.env` and installed packages, and runs the result on your target. The copy is deleted after the run. A git diff from Source Control works the same way, with the staged or committed version on the left.

### What does a run cost?

One query per click, on your warehouse. A comparison computes the CTE on both sides in full, so it scans what the CTE scans, twice. `cteDiff.limit` caps the rows returned, not the rows scanned. A new run cancels the one still going, and **Cancel** on the progress notification stops it.

### Does it send my data anywhere?

No. dbt runs on your machine with your profile, and the rows go from your warehouse to the panel. The extension collects no telemetry. Each run is logged to **Output › CTE Diff** with the exact SQL.

## Known limits

- **Duplicates.** `EXCEPT` compares distinct rows. On Snowflake, DuckDB and BigQuery, when only duplicated rows differ, the row counts show it and no rows are listed. When the counts match too, as with ids `1, 1, 2` against `1, 2, 2`, the panel says the distinct rows and the row count match, not that the rows are the same. On Redshift there are no counts, so a change to duplicates alone shows as no difference.
- **Warehouses.** Comparisons run on BigQuery, DuckDB, Redshift and Snowflake. On another warehouse the panel says so, with a link to ask for it. Previews run on any warehouse dbt supports. On Redshift, columns match by position and there are no row counts: adding or dropping a column, or changing one's type so it no longer lines up, makes the warehouse reject the comparison instead of showing it as a difference, and a renamed column, or a reorder of compatible types, compares by position, so a rename alone shows no differing rows. On BigQuery a reordered column list shows as a difference; on Snowflake and DuckDB it doesn't.
- **Pairing.** A changed row shows as an old and new pair when an id column (`id`, or a name ending in `_id`, `_key`, `_pk` or `_sk`) is unique among the differing rows. Without one, rows are listed as only left and only right. When more rows differ than `cteDiff.limit`, a changed row's other version can be past the limit; such a row is listed as having no match among the rows shown, not as only on one side.
- **CTEs written by Jinja.** The CTE list comes from the SQL as written, with Jinja tags skipped. CTEs that a `{% for %}` loop or a macro writes, such as `{{ status }}_orders`, aren't listed; the CTEs after them still are. Otherwise the list stops at the first thing it can't read.
- **`//` in SQL.** It is DuckDB's integer division and a Snowflake comment, so CTE Diff tells them apart from the SQL around it. A comment that reads like a division, or a division that reads like a comment, can hide the CTEs after it.
- **Large integers.** Values above 2⁵³ (9,007,199,254,740,992) can show rounded in the panel.
- **Very long models on Windows.** The SQL goes to dbt on the command line, which Windows caps at about 32,000 characters.
