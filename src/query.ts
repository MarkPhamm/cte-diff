/* The SQL a comparison runs (BigQuery, DuckDB, Redshift or Snowflake), and reading `dbt show --output json` back. No `vscode` import. */

export type Row = Record<string, unknown>;

/** The warehouses a comparison has SQL for, by dbt's `target.type`. */
export const SUPPORTED = ["bigquery", "duckdb", "redshift", "snowflake"] as const;
type Adapter = (typeof SUPPORTED)[number];

/** The start of the dbt error a comparison raises on any other warehouse; its `target.type` follows. */
const UNSUPPORTED = "CTE Diff: Compare has no SQL for";

/** Jinja that dbt renders to the profile's adapter's SQL. On any other adapter it raises an error that unsupported() reads. */
const byAdapter = (sql: Record<Adapter, string>) =>
  SUPPORTED.map((t, i) => `{% ${i ? "elif" : "if"} target.type == '${t}' %}${sql[t]}`).join("") +
  `{% else %}{{ exceptions.raise_compiler_error("${UNSUPPORTED} " ~ target.type) }}{% endif %}`;

/** `sql` as dbt renders it for one adapter: each byAdapter block becomes that adapter's branch, else its else branch,
 * and compareQuery's sides go back where it prints them. Other Jinja stays. */
export const forAdapter = (sql: string, type: string): string => {
  const sides: Record<string, string> = {};
  return sql
    .replace(/{% set (__cte_diff_\w+) %}(.*?){% endset %}/gs, (_, name: string, side: string) => {
      sides[name] = side;
      return "";
    })
    .replace(/{% if target\.type == '\w+' %}.*?{% endif %}/gs, (block) => {
      // ["", type, sql, type, sql, undefined (the else), sql]
      const parts = block.slice(0, -"{% endif %}".length).split(/{% (?:el)?if target\.type == '(\w+)' %}|{% else %}/);
      for (let i = 1; i < parts.length; i += 2) if (parts[i] === type || parts[i] === undefined) return parts[i + 1];
      return "";
    })
    .replace(/{{ (__cte_diff_\w+) }}/g, (_, name: string) => forAdapter(sides[name], type));
};

/** The warehouse a dbt error names when a comparison has no SQL for it; undefined for any other error. */
export const unsupported = (error: string) => error.match(new RegExp(`${UNSUPPORTED} (\\w+)`))?.[1];

/** A row of `__cte_diff_t` as JSON text. Snowflake's OBJECT keeps keys sorted; DuckDB's struct keeps column order, so its keys
 * are sorted by hand, through json_each, which reads every decimal back as a double: a value it reads as one takes the
 * column's own text instead (`__cte_diff_v`, the row cast to text), so decimals past a double's 17 digits still differ (decimals
 * nested in a struct or list still round), less trailing zeros, so `1.10` and `1.1` match, and less a zero's sign, so `-0.0`
 * and `0.0` match as they do in SQL. BigQuery turns the row itself (its FROM alias `__cte_diff_t`, a STRUCT) into JSON with TO_JSON_STRING,
 * which keeps the STRUCT's field order (TO_JSON would sort the keys), so a reordered column list reads as a
 * difference there. The aliases carry the extension's prefix: a model's own column named like one would be read in its
 * place, as the row. */
const rowJson: Record<Exclude<Adapter, "redshift">, string> = {
  bigquery: "TO_JSON_STRING(__cte_diff_t)",
  duckdb:
    "(select '{' || string_agg(to_json(o.key) || ':' || case when o.type = 'DOUBLE' and regexp_full_match(v.value ->> '$', '-?[0-9]+(\\.[0-9]+)?') " +
    "then regexp_replace(regexp_replace(v.value ->> '$', '(\\.[0-9]*[1-9])0+$|\\.0+$', '\\1'), '^-0$', '0') else o.value end, ',' order by o.key) || '}' from json_each(to_json(__cte_diff_t)) o " +
    "join json_each((select to_json(__cte_diff_v) from (select COLUMNS(*)::varchar from (select unnest(__cte_diff_t))) __cte_diff_v)) v on o.key = v.key)",
  snowflake: "to_json(object_construct_keep_null(*))",
};

/** The counts row of a JSON comparison, as JSON text. BigQuery has no object builder, so it is a STRUCT of four numbers. */
const countsJson: Record<Exclude<Adapter, "redshift">, string> = {
  bigquery:
    "TO_JSON_STRING(STRUCT((select count(*) from __l) AS `left`, (select count(*) from __r) AS `right`, " +
    "(select count(*) from __only_l) AS `only_left`, (select count(*) from __only_r) AS `only_right`))",
  duckdb: "to_json(json_object('left', (select count(*) from __l), 'right', (select count(*) from __r), 'only_left', (select count(*) from __only_l), 'only_right', (select count(*) from __only_r)))::varchar",
  snowflake:
    "to_json(object_construct('left', (select count(*) from __l), 'right', (select count(*) from __r), 'only_left', (select count(*) from __only_l), 'only_right', (select count(*) from __only_r)))::varchar",
};

/** EXCEPT DISTINCT is BigQuery's set operator; the others take a plain EXCEPT. */
const exceptOp: Record<Exclude<Adapter, "redshift">, string> = { bigquery: "except distinct", duckdb: "except", snowflake: "except" };

/** Rows only on one side, plus row counts: one query, so one dbt run. Each row becomes JSON, so columns match by name,
 * not position, and a column missing on one side shows as a difference instead of an error. EXCEPT is a set operation,
 * so duplicate rows count once; key-based matching would catch duplicates. */
const jsonCompare = (left: string, right: string, a: Exclude<Adapter, "redshift">) => `with __l as (select ${rowJson[a]} as __row from (
${left}
) AS __cte_diff_t),
__r as (select ${rowJson[a]} as __row from (
${right}
) AS __cte_diff_t),
__only_l as (select __row from __l ${exceptOp[a]} select __row from __r),
__only_r as (select __row from __r ${exceptOp[a]} select __row from __l)
select * from (
  select 0 as __k, 'counts' as __side, ${countsJson[a]} as __row
  union all select 1, 'left', __row from __only_l
  union all select 1, 'right', __row from __only_r
) order by __k, __row, __side`;

/** Redshift has no row-to-JSON for an unknown column list, so its comparison runs on the rows themselves: the differing
 * rows come back with a `__cte_diff_side` marker and their own columns, and there is no counts row. The marker has a name
 * of its own, so a model's own `__side`, `__row` or `__k` column comes back as data. EXCEPT lines columns up by
 * position: an added or dropped column, or one whose type no longer lines up, errors in Redshift; a renamed column, or
 * a reorder of compatible types, compares by position, so a rename alone reads as no difference. */
const rawCompare = (left: string, right: string) => `with __l as (
${left}
),
__r as (
${right}
),
__only_l as (select * from __l except select * from __r),
__only_r as (select * from __r except select * from __l)
select 'left' as __cte_diff_side, * from __only_l
union all select 'right' as __cte_diff_side, * from __only_r`;

/** The comparison of `left` and `right` on whichever warehouse dbt runs it. Each side is written once, in a Jinja set
 * block that every adapter's SQL prints: dbt gets the query as one command-line argument, which Linux caps at 128 KiB. */
export function compareQuery(left: string, right: string): string {
  const l = "{{ __cte_diff_left }}";
  const r = "{{ __cte_diff_right }}";
  return (
    `{% set __cte_diff_left %}${left}{% endset %}{% set __cte_diff_right %}${right}{% endset %}` +
    byAdapter({
      bigquery: jsonCompare(l, r, "bigquery"),
      duckdb: jsonCompare(l, r, "duckdb"),
      redshift: rawCompare(l, r),
      snowflake: jsonCompare(l, r, "snowflake"),
    })
  );
}

export interface Counts {
  left: number;
  right: number;
  only_left: number;
  only_right: number;
}

export interface Comparison {
  counts?: Counts;
  rows: { side: "left" | "right"; row: Row }[];
  /** limitComparison dropped rows past the limit: how a raw comparison (Redshift), with no counts, knows it was cut. */
  cut?: boolean;
}

/** The comparison with at most `limit` differing rows. dbt is asked for limit + 1 rows, so a JSON comparison's counts
 * row does not use up one of the differing rows; a raw comparison (Redshift) has no counts row, and its extra row says
 * there were more (`cut`). */
export function limitComparison(c: Comparison, limit: number): Comparison {
  return { ...c, rows: c.rows.slice(0, limit), ...(c.rows.length > limit && { cut: true }) };
}

/** How many rows differ in all, when the result holds fewer: the totals say so for a JSON comparison. A raw comparison
 * (Redshift) has no counts row, so it is cut when limitComparison dropped its extra row; the count shown is then the
 * rows kept. Undefined when every differing row is there. */
export function cutFrom(c: Comparison, _limit: number): number | undefined {
  const total = c.counts ? c.counts.only_left + c.counts.only_right : undefined;
  if (total !== undefined) return c.rows.length < total ? total : undefined;
  return c.cut ? c.rows.length : undefined;
}

/** A column name that reads as a row's identifier: `id`, `order_id`, `ORDER_KEY`, `customer_sk`. */
const ID = /(^|_)(id|key|pk|sk)$/i;

export interface Paired {
  /** The id columns that pair rows: on both sides, unique on each. Empty: nothing pairs. */
  key: string[];
  /** One row's left and right versions: every key column agrees, another column differs. */
  pairs: [Row, Row][];
  /** Rows with no partner on the other side. */
  left: Row[];
  right: Row[];
}

/** Pairs each differing left row with the right row that has the same id, so a changed row reads as one change
 * instead of a removal and an addition. shortcut: guesses the id from column names; add a key setting if that misleads. */
export function pairRows(c: Comparison): Paired {
  const left = c.rows.filter((r) => r.side === "left").map((r) => r.row);
  const right = c.rows.filter((r) => r.side === "right").map((r) => r.row);
  const unique = (rows: Row[], k: string) => rows.every((r) => k in r) && new Set(rows.map((r) => JSON.stringify(r[k]))).size === rows.length;
  const key = [...new Set(left.flatMap((r) => Object.keys(r)))].filter((k) => ID.test(k) && unique(left, k) && unique(right, k));
  const id = (r: Row) => JSON.stringify(key.map((k) => r[k]));
  const byId = new Map(key.length ? right.map((r) => [id(r), r]) : []);
  const pairs: [Row, Row][] = [];
  const rest: Row[] = [];
  for (const l of left) {
    const r = byId.get(id(l));
    if (r) pairs.push([l, r]);
    else rest.push(l);
  }
  const paired = new Set(pairs.map((p) => p[1]));
  return { key, pairs, left: rest, right: right.filter((r) => !paired.has(r)) };
}

/** A number's significant digits: `-0.1250` and `1.25e-1` both give `125`. */
const digits = (n: string) => n.replace(/^-/, "").replace(/e.*$/i, "").replace(".", "").replace(/^0+/, "").replace(/0+$/, "");

/** A JSON.parse reviver that keeps a number's source text when a double would change its digits: a decimal past 17
 * digits, an integer past 2^53. Needs the reviver's source context (Node 22, current browsers); without it, numbers
 * stay doubles. */
const exact = (_key: string, v: unknown, ctx?: { source?: string }) =>
  typeof v === "number" && ctx?.source !== undefined && digits(ctx.source).length > 15 && digits(ctx.source) !== digits(String(v)) ? ctx.source : v;

/** Whether `v` is a number kept as its digits by the reader, because a double would round it. */
export const isExactNumber = (v: unknown): v is string =>
  typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v) && digits(v).length > 15 && digits(v) !== digits(String(Number(v)));

/** The order each row read here had its columns in. A plain object can't keep it for a name like `2023`: JavaScript
 * lists integer-like keys first. */
const order = new WeakMap<Row, string[]>();

/** A row's column names in the order the warehouse returned them, for a row parseShow or readComparison read; else its keys. */
export const columnsOf = (r: Row): string[] => order.get(r) ?? Object.keys(r);

/** `row`, remembered as having its columns in the order `cols` gives. */
function ordered(cols: string[], row: Row): Row {
  order.set(row, cols);
  return row;
}

/** `text` as JSON, numbers read as `exact` reads them, and each object's keys remembered in their order in the text
 * (columnsOf). Each key is read with a `_` in front, so none reads as an integer, then the `_` is dropped. */
function parseJson(text: string): unknown {
  let marked = "";
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '"') continue;
    const open = i;
    for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === "\\") i++;
    if (!/^\s*:/.test(text.slice(i + 1, i + 64))) continue; // a value, not a key
    marked += `${text.slice(from, open + 1)}_`;
    from = open + 1;
  }
  return JSON.parse(marked + text.slice(from), (key, value, ctx?: { source?: string }) => {
    const v = exact(key, value, ctx);
    if (v === null || typeof v !== "object" || Array.isArray(v)) return v;
    const entries = Object.entries(v).map(([k, x]): [string, unknown] => [k.slice(1), x]);
    return ordered(
      entries.map(([k]) => k),
      Object.fromEntries(entries),
    );
  });
}

/** Reads compareQuery's rows. Column names come back in whatever case the warehouse uses. A JSON comparison's rows hold
 * their data as a `__row` JSON string (counts first); Redshift's hold the row's own columns beside `__cte_diff_side`. */
export function readComparison(rows: Row[]): Comparison {
  const get = (r: Row, k: string) => r[k] ?? r[k.toUpperCase()];
  const out: Comparison = { rows: [] };
  for (const r of rows) {
    const raw = get(r, "__cte_diff_side");
    if (raw !== undefined) {
      const cols = columnsOf(r).filter((k) => k.toLowerCase() !== "__cte_diff_side");
      out.rows.push({ side: raw === "left" ? "left" : "right", row: ordered(cols, Object.fromEntries(cols.map((k) => [k, r[k]]))) });
      continue;
    }
    const side = get(r, "__side");
    const text = get(r, "__row");
    if (side === "counts") out.counts = JSON.parse(String(text));
    else out.rows.push({ side: side === "left" ? "left" : "right", row: parseJson(quoteNonFinite(String(text))) as Row });
  }
  return out;
}

/** The rows from `dbt show --output json`'s stdout, a number a double would round kept as its digits, and a NaN or
 * infinite float as the text dbt-core prints for it (`NaN`, `Infinity`, `-Infinity`): dbt Fusion prints a JSON array on a line of its own; dbt-core
 * prints `{"node": ..., "show": [...]}`, possibly over several lines, after a log time stamp when run without -q. Log lines around it are ignored, and so is what
 * the model's `{{ print() }}` wrote before it: dbt-core's show object wins, else Fusion's last array of rows. */
export function parseShow(stdout: string): Row[] | undefined {
  // Without -q, dbt-core prints the show object as a log line, after a time stamp (and a colour reset): `12:00:00  {`.
  const lines = stdout.split(/\r?\n/).map((l) => l.replace(/^(?:\x1b\[[\d;]*m)*\d\d:\d\d:\d\d(?:\.\d+)?\s+(?=[[{])/, ""));
  let rows: Row[] | undefined;
  for (let i = 0; i < lines.length; i++) {
    const c = lines[i].trimStart()[0];
    if (c !== "[" && c !== "{") continue;
    const text = balanced(lines.slice(i).join("\n").trimStart());
    if (!text) continue;
    try {
      const v = parseJson(quoteNonFinite(text)) as { show?: unknown } | null;
      if (Array.isArray(v?.show)) return v.show;
      if (Array.isArray(v) && v.every((r) => r !== null && typeof r === "object" && !Array.isArray(r))) rows = v as Row[];
    } catch {
      // a log line that happens to start with a bracket
    }
  }
  return rows;
}

/** dbt's heading before the compiled SQL: "Compiled inline node is:" from dbt 1.7 and Fusion, "Compiled node
 * 'inline_query' is:" from dbt 1.5 and 1.6. */
const COMPILED = /Compiled (?:inline )?node(?: '[^']*')? is:\s*/;

/** The SQL `dbt compile --inline --log-format json` printed: its CompiledNode event, which dbt-core and Fusion write
 * to stdout. Undefined when dbt printed none, so the caller shows dbt's error instead. */
export function parseCompiled(stdout: string): string | undefined {
  for (const line of stdout.split(/\r?\n/)) {
    const text = line.trim();
    if (!text.startsWith("{")) continue;
    let event: { data?: { compiled?: unknown }; info?: { compiled_code?: unknown; msg?: unknown } };
    try {
      event = JSON.parse(text);
    } catch {
      continue; // a log line that happens to start with a brace
    }
    const compiled = event.data?.compiled ?? event.info?.compiled_code;
    if (typeof compiled === "string" && compiled.trim()) return compiled.trim();
    const msg = event.info?.msg;
    if (typeof msg !== "string") continue;
    const m = COMPILED.exec(msg);
    if (m) return msg.slice(m.index + m[0].length).trim() || undefined;
  }
  return undefined;
}

/** `text` with the bare `NaN`, `Infinity` and `-Infinity` values dbt-core prints for such floats written as JSON
 * strings, which JSON.parse would otherwise reject. Strings are left alone. */
function quoteNonFinite(text: string): string {
  let out = "";
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '"') {
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === "\\") i++;
      continue;
    }
    const m = /^-?(?:NaN|Infinity)\b/.exec(text.slice(i, i + 9));
    if (!m) continue;
    out += `${text.slice(from, i)}"${m[0]}"`;
    i += m[0].length - 1;
    from = i + 1;
  }
  return out + text.slice(from);
}

/** The leading balanced JSON value of `s` (brackets matched outside strings), or undefined. */
function balanced(s: string): string | undefined {
  let depth = 0;
  let inString = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inString) {
      if (c === "\\") i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === "[" || c === "{") depth++;
    else if ((c === "]" || c === "}") && --depth === 0) return s.slice(0, i + 1);
  }
  return undefined;
}

/** dbt's error, without the noise: Fusion's `[error]` blocks, a JSON log's error events, else the last lines of
 * output. */
export function dbtError(stdout: string, stderr: string): string {
  const all = `${stderr}\n${stdout}`;
  const blocks = all.split(/\n(?=\[(?:error|warning)\])/).filter((b) => b.trimStart().startsWith("[error]"));
  if (blocks.length) return blocks.map((b) => b.trim()).join("\n\n");
  const errors = jsonErrors(all);
  if (errors) return errors;
  const lines = all.split(/\r?\n/).filter((l) => l.trim());
  return lines.slice(-25).join("\n") || "dbt failed without output";
}

/** The messages of `--log-format json`'s error events, which is where dbt puts the error itself. */
function jsonErrors(all: string): string | undefined {
  const messages: string[] = [];
  for (const line of all.split(/\r?\n/)) {
    const text = line.trim();
    if (!text.startsWith("{")) continue;
    try {
      const event = JSON.parse(text);
      if (event?.info?.level === "error" && typeof event.info.msg === "string") messages.push(event.info.msg.trim());
    } catch {
      // a log line that happens to start with a brace
    }
  }
  return messages.length ? messages.join("\n\n") : undefined;
}
