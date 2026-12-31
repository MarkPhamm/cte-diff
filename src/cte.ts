/* Finds the CTEs (nested ones too), the subqueries and the UNION branches of a SQL (or un-rendered dbt Jinja SQL) query, and builds the query that
 * selects one of them. No `vscode` import, so `node --test` runs this directly. */

export interface Cte {
  /** As written, quotes included: what goes into `select * from <name>`. */
  name: string;
  /** Offsets of the name in the text. */
  start: number;
  end: number;
  /** Offset of the `(` that opens the CTE's body. */
  bodyStart: number;
  /** Offset just past the CTE's closing parenthesis. */
  bodyEnd: number;
}

export interface Parsed {
  /** Offset of the top-level `with`, or -1 when the query has none. */
  withStart: number;
  ctes: Cte[];
  /** CTEs whose name a `{{ }}` writes, as in a `{% for %}` loop: `name` is the name as written, `{{ s }}_orders`. They
   * aren't in `ctes`: no query names them as written. */
  templated: Cte[];
  /** Offset of the first token after the WITH's CTEs, Jinja-named ones included: where the query that follows them
   * starts. Undefined without a WITH, or when nothing follows. */
  queryStart?: number;
}

interface Token {
  kind: "word" | "quoted" | "punct" | "jinja" | "string" | "comment";
  text: string;
  start: number;
  end: number;
  /** A Jinja block whose body isn't output, read whole: `{% set x %}...{% endset %}`, `{% call %}` or `{% macro %}`. */
  block?: boolean;
}

const isWord = (t: Token | undefined, w: string) => t?.kind === "word" && t.text.toLowerCase() === w;
const isIdent = (t: Token | undefined) => t?.kind === "word" || t?.kind === "quoted";

/** A name's first character: a letter in any script, as DuckDB and Redshift allow (`montant_é`, `π`), or `_`. */
const WORD_START = /[\p{L}_]/uy;

/** Whether a word starts at `at` in `sql`. */
const startsWord = (sql: string, at: number) => {
  WORD_START.lastIndex = at;
  return WORD_START.test(sql);
};

/** A whole word from `lastIndex`: letters in any script, their accents, digits, `_` and `$`. */
const WORD = /[\p{L}\p{M}\p{N}_$]+/uy;

/** The word that starts at `at` in `sql`. */
const wordAt = (sql: string, at: number) => {
  WORD.lastIndex = at;
  return WORD.exec(sql)![0];
};

/** Offset past the 'string', "quoted" name or string, or `quoted` name opened at `from`, or undefined when it never
 * closes. A doubled quote stands for one; `escapes` reads a backslash as escaping the next character. */
function stringEnd(sql: string, from: number, escapes: boolean): number | undefined {
  const q = sql[from];
  for (let i = from + 1; i < sql.length; ) {
    if (escapes && sql[i] === "\\") i += 2;
    else if (sql[i] === q && sql[i + 1] === q) i += 2;
    else if (sql[i] === q) return i + 1;
    else i++;
  }
  return undefined;
}

/** Offset past the quote opened at `from`, where a backslash may or may not escape: BigQuery escapes, DuckDB, Postgres
 * and a Snowflake name don't. Read without escapes when the escaping reading leaves it open, or when that reading's
 * quote ends on a backslash and SQL follows it, with no quote left open on its line (`'\', -1)`, `"dir\" as`); else
 * with them (`"\""`, `'it\'s'`, `'x\')'`). */
function quoteEnd(sql: string, from: number): number | undefined {
  const escaped = stringEnd(sql, from, true);
  const plain = stringEnd(sql, from, false);
  if (escaped === undefined || plain === undefined || plain === escaped) return escaped ?? plain;
  const rest = sql.slice(plain, (sql.indexOf("\n", plain) + 1 || sql.length + 1) - 1);
  const sqlFollows = /^[ \t]*(?:[,);|=}]|$|as\b)/i.test(rest) && rest.split(sql[from]).length % 2 === 1;
  return sql[plain - 2] === "\\" && sqlFollows ? plain : escaped;
}

/** Offset past a BigQuery triple-quoted string opened at `from`, `'''…'''` or `"""…"""`, which can hold a lone quote, as
 * in `'''it's'''`. Undefined when the text reads as standard SQL's doubled quotes (`''''`, `'''x'''`), which quoteEnd
 * reads to the same end, or when it never closes. */
function tripleEnd(sql: string, from: number): number | undefined {
  const q = sql[from];
  const three = q.repeat(3);
  if (!sql.startsWith(three, from) || sql[from + 3] === q) return undefined;
  for (let i = from + 3; i < sql.length; i++) {
    if (sql[i] === "\\") i++;
    else if (sql.startsWith(three, i)) return sql.slice(from + 3, i).replaceAll(q + q, "").includes(q) ? i + 3 : undefined;
  }
  return undefined;
}

/** `//` between two operands is DuckDB integer division; otherwise a Snowflake comment. A comment can start like an
 * operand (`// 2026 migration`), so the rest of the line must also read as SQL: no `(` left open, no string left open.
 * A word after a CTE's closing `)` stays a comment, as in `) // final CTE` between two CTEs; after the `)` of a call or
 * an expression (`afterExpr`), as in `sum(x) // count(*)`, it is a divisor. */
function isDivision(sql: string, at: number, afterExpr = false): boolean {
  const before = sql.slice(sql.lastIndexOf("\n", at - 1) + 1, at).trimEnd();
  const rest = sql.slice(at + 2, (sql.indexOf("\n", at) + 1 || sql.length + 1) - 1);
  const operand = /^\s*\d/.test(rest)
    ? /[\p{L}\p{M}\p{N}_)"\]]$/u.test(before)
    : /^\s*[\p{L}_("]/u.test(rest) && (afterExpr ? /[\p{L}\p{M}\p{N}_")\]]$/u : /[\p{L}\p{M}\p{N}_"\]]$/u).test(before);
  return operand && rest.split("'").length % 2 === 1 && rest.split("(").length <= rest.split(")").length;
}

/** Offset past the dollar-quoted string at `at`: `$$...$$` (Snowflake, DuckDB), which runs to the end when left open,
 * or `$tag$...$tag$` (DuckDB, Postgres), which only the same tag closes. Undefined when no such string starts there,
 * as for a Snowflake `$1` or `$variable`, or a tag that never closes. */
function dollarEnd(sql: string, at: number): number | undefined {
  if (sql.startsWith("$$", at)) {
    const j = sql.indexOf("$$", at + 2);
    return j < 0 ? sql.length : j + 2;
  }
  const tag = /^\$[\p{L}_][\p{L}\p{N}_]*\$/u.exec(sql.slice(at, at + 66))?.[0];
  if (!tag) return undefined;
  const j = sql.indexOf(tag, at + tag.length);
  return j < 0 ? undefined : j + tag.length;
}

/** A BigQuery `#` comment starts a line or follows a comma or `(`. After an expression `#` can be Postgres XOR, so
 * there it is a comment only when the rest of its line wouldn't read as SQL: a quote or a `(` left open, as in
 * `# don't count cancelled`. */
function isHashComment(sql: string, at: number): boolean {
  const line = sql.slice(sql.lastIndexOf("\n", at - 1) + 1, at).trimEnd();
  if (line === "" || /[,(]$/.test(line)) return true;
  const rest = sql.slice(at + 1, (sql.indexOf("\n", at) + 1 || sql.length + 1) - 1);
  return rest.split("'").length % 2 === 0 || rest.split("(").length > rest.split(")").length;
}

/** Tokens outside strings and comments: words, "quoted" and `quoted` identifiers, single punctuation, and whole Jinja tags.
 * `withStrings` adds string literals; `withComments` adds line comments, each with the line break that ends it. */
function* tokens(sql: string, withStrings = false, withComments = false): Generator<Token> {
  let i = 0;
  const n = sql.length;
  const skipTo = (close: string, from: number) => {
    const j = sql.indexOf(close, from);
    return j < 0 ? n : j + close.length;
  };
  // Whether each open `(` starts a CTE's body (it follows `as`, or `as [not] materialized`), and whether the last
  // token was a `)` closing a call or an expression rather than a CTE's body: a `//` after it can divide.
  const opens: boolean[] = [];
  let prev = "";
  let afterExpr = false;
  while (i < n) {
    const c = sql[i];
    const two = sql.slice(i, i + 2);
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    const wasAfterExpr = afterExpr;
    afterExpr = false;
    if (c === "(") opens.push(/^(as|materialized)$/i.test(prev));
    else if (c === ")") afterExpr = opens.pop() === false;
    if (startsWord(sql, i)) prev = wordAt(sql, i);
    else if (two !== "--" && two !== "//" && two !== "/*" && c !== "#") prev = c;
    if (two === "--" || (two === "//" && !isDivision(sql, i, wasAfterExpr)) || (c === "#" && isHashComment(sql, i))) {
      const start = i;
      i = skipTo("\n", i);
      if (withComments) yield { kind: "comment", text: sql.slice(start, i), start, end: i };
    }
    else if (two === "/*") i = skipTo("*/", i + 2);
    else if (two === "{{" || two === "{%" || two === "{#") {
      const start = i;
      i = two === "{#" ? skipTo("#}", i + 2) : (jinjaTagEnd(sql, i, two === "{{" ? "}}" : "%}") ?? skipTo(two === "{{" ? "}}" : "%}", i + 2));
      const end = two === "{%" ? silentBlockEnd(sql, start, i) : undefined;
      if (end === undefined) yield { kind: "jinja", text: sql.slice(start, i), start, end: i };
      else {
        yield { kind: "jinja", text: sql.slice(start, end), start, end, block: true };
        i = end;
      }
    } else if ((c === "'" || c === '"') && tripleEnd(sql, i) !== undefined) {
      const end = tripleEnd(sql, i)!;
      if (withStrings) yield { kind: "string", text: sql.slice(i, end), start: i, end };
      i = end;
    } else if (dollarEnd(sql, i) !== undefined) {
      const end = dollarEnd(sql, i)!;
      if (withStrings) yield { kind: "string", text: sql.slice(i, end), start: i, end };
      i = end;
    }
    else if (c === "'") {
      // Backslash escapes in BigQuery and Snowflake, not in DuckDB or Postgres.
      const end = quoteEnd(sql, i);
      if (end === undefined) yield { kind: "punct", text: c, start: i, end: ++i };
      else {
        if (withStrings) yield { kind: "string", text: sql.slice(i, end), start: i, end };
        i = end;
      }
    } else if (c === '"' || c === "`") {
      // A "quoted" name, a BigQuery "string", or a BigQuery `quoted` name. BigQuery escapes with a backslash in both;
      // when the escaping reading leaves a "…" open, it is a Snowflake, DuckDB or Redshift name read without.
      const start = i;
      i = (c === '"' ? quoteEnd(sql, i) : stringEnd(sql, i, true)) ?? n;
      yield { kind: "quoted", text: sql.slice(start, i), start, end: i };
    } else if (startsWord(sql, i)) {
      const start = i;
      i += wordAt(sql, i).length;
      yield { kind: "word", text: sql.slice(start, i), start, end: i };
    } else {
      yield { kind: "punct", text: c, start: i, end: ++i };
    }
  }
}

/** Jinja blocks whose body is not output: a query built for `run_query`, a statement, a macro. */
const SILENT_BLOCK = /^{%[-+]?\s*(set|call|macro)\b([^]*?)[-+]?%}$/;

/** dbt's macros that capture a `{% call %}` body rather than output it: a statement run for its result, a SQL header.
 * Any other call outputs whatever its macro does with `caller()`, often the body itself. */
const SILENT_CALL = /^\s*(?:\w+\.)?(?:statement|noop_statement|set_sql_header)\s*\(/;

/** When the tag from `start` to `tagEnd` opens a block whose body isn't output (`{% set x %}`, not `{% set x = 1 %}`;
 * `{% call statement(...) %}`; `{% macro %}`), the offset past its matching end tag; undefined for any other tag, or a
 * block left open. */
function silentBlockEnd(sql: string, start: number, tagEnd: number): number | undefined {
  const m = SILENT_BLOCK.exec(sql.slice(start, tagEnd));
  if (!m || (m[1] === "set" && m[2].includes("=")) || (m[1] === "call" && !SILENT_CALL.test(m[2]))) return undefined;
  const tag = m[1];
  const tags = /{%[-+]?\s*(end)?(\w+)([^]*?)%}/g;
  tags.lastIndex = tagEnd;
  let depth = 1;
  for (let t = tags.exec(sql); t; t = tags.exec(sql)) {
    if (t[2] !== tag) continue;
    if (t[1]) {
      if (--depth === 0) return t.index + t[0].length;
    } else if (!(tag === "set" && t[3].includes("="))) depth++;
  }
  return undefined;
}

/** Offset past the `close` (`}}` or `%}`) that ends the Jinja tag opened at `from`, as Jinja reads it: past its quoted
 * strings and the braces of a dict inside it, so `{{ config(meta={'a': {'b': 1}}) }}` ends at its last `}}`. Undefined
 * when it never closes that way. */
function jinjaTagEnd(sql: string, from: number, close: string): number | undefined {
  let depth = 0;
  for (let i = from + 2; i < sql.length; ) {
    const c = sql[i];
    if (depth === 0 && sql.startsWith(close, i)) return i + close.length;
    if (c === "'" || c === '"') {
      i++;
      while (i < sql.length && sql[i] !== c) i += sql[i] === "\\" ? 2 : 1;
      i++;
    } else {
      if (c === "{") depth++;
      else if (c === "}" && depth > 0) depth--;
      i++;
    }
  }
  return undefined;
}

/** The top-level CTEs. Lenient: stops at the first thing it doesn't understand and keeps what it found. */
export function parse(sql: string): Parsed {
  const it = tokens(sql);
  let expr = false;
  /** Whether a {{ }} expression came just before the token next() last returned. */
  const afterExpr = () => expr;
  const next = (): Token | undefined => {
    expr = false;
    for (let v = it.next(); !v.done; v = it.next()) {
      if (v.value.kind !== "jinja") return v.value;
      if (v.value.text.startsWith("{{")) expr = true;
    }
    return undefined;
  };
  // Skips a balanced parenthesised group whose "(" was just read; returns the offset past its ")".
  const skipGroup = (): number | undefined => {
    for (let depth = 1, t = next(); t; t = next()) {
      if (t.text === "(") depth++;
      else if (t.text === ")" && --depth === 0) return t.end;
    }
    return undefined;
  };

  let t = next();
  while (t?.text === "(") t = next(); // `(with ...)` wrapped in parentheses
  if (!isWord(t, "with")) return { withStart: -1, ctes: [], templated: [] };
  const withStart = t!.start;
  const ctes: Cte[] = [];
  const templated: Cte[] = [];
  let queryStart: number | undefined;
  t = next();
  if (isWord(t, "recursive")) t = next();
  while (t && (t.kind === "word" || t.kind === "quoted")) {
    queryStart = t.start;
    const name = t;
    // A name that a {{ }} expression writes, whole or in part (`{{ status }}_orders` in a {% for %} loop), is not a CTE
    // as written, so it is left out; the CTEs after it still count.
    let jinja = isWord(t, "as") && afterExpr();
    if (!jinja) {
      jinja = sql.startsWith("}}", name.start - 2);
      t = next();
      while (sql.startsWith("{{", name.end) && t?.kind === "word" && !isWord(t, "as")) t = next(); // `pre_{{ x }}_post`
      jinja ||= sql.startsWith("{{", name.end);
    }
    // Where a Jinja-written name starts (at its first `{{`) and ends (before what follows it).
    const written = sql.startsWith("}}", name.start - 2) || isWord(name, "as") ? sql.lastIndexOf("{{", name.start) : name.start;
    const writtenName = sql.slice(written, t?.start ?? name.end).trim();
    if (t?.text === "(") {
      if (skipGroup() === undefined) break; // column list: `name (a, b) as (...)`
      t = next();
    }
    if (!isWord(t, "as")) break;
    t = next();
    // `as [not] materialized (...)`, as DuckDB and Postgres allow.
    if (isWord(t, "not")) t = next();
    if (isWord(t, "materialized")) t = next();
    if (t?.text !== "(") break;
    const bodyStart = t.start;
    const bodyEnd = skipGroup();
    if (bodyEnd === undefined) break;
    if (!jinja) ctes.push({ name: name.text, start: name.start, end: name.end, bodyStart, bodyEnd });
    else templated.push({ name: writtenName, start: written, end: written + writtenName.length, bodyStart, bodyEnd });
    t = next();
    queryStart = t?.start;
    if (t?.text !== ",") break;
    t = next();
  }
  return { withStart, ctes, templated, queryStart };
}

/** The CTEs of `cte`'s own WITH, when its body starts with one, with offsets in `sql`. */
export function innerCtes(sql: string, cte: Cte): Cte[] {
  const from = cte.bodyStart + 1;
  const own = parse(sql.slice(from, cte.bodyEnd - 1));
  return own.ctes.map((c) => ({ name: c.name, start: c.start + from, end: c.end + from, bodyStart: c.bodyStart + from, bodyEnd: c.bodyEnd + from }));
}

/** A CTE defined in another CTE's own WITH. */
export interface NestedCte extends Cte {
  /** Names of the CTEs holding it, outermost first. */
  path: string[];
}

/** Every CTE inside another CTE's WITH, at any depth, in source order. */
export function nestedCtes(sql: string): NestedCte[] {
  const out: NestedCte[] = [];
  const walk = (holder: Cte, path: string[]) => {
    for (const c of innerCtes(sql, holder)) {
      out.push({ ...c, path });
      walk(c, [...path, c.name]);
    }
  };
  for (const c of parse(sql).ctes) walk(c, [c.name]);
  return out;
}

/** The CTE `name` inside the CTEs named by `path` (outermost first; empty for a top-level CTE), and those holders. */
export function findCte(sql: string, name: string, path: string[] = []): { cte: Cte; holders: Cte[] } | undefined {
  let ctes = parse(sql).ctes;
  const holders: Cte[] = [];
  for (const p of path) {
    const holder = ctes.find((c) => sameName(c.name, p));
    if (!holder) return undefined;
    holders.push(holder);
    ctes = innerCtes(sql, holder);
  }
  const cte = ctes.find((c) => sameName(c.name, name));
  return cte && { cte, holders };
}

/** How a CTE is named in messages: `holder.inner` for a nested one. */
export const cteLabel = (name: string, path: string[] = []) => [...path, name].join(".");

/** The query that selects CTE `name` (matched case-insensitively, as Snowflake does for unquoted names), or the
 * whole query when `name` is undefined. Text before the `with` (dbt `{{ config() }}`, `{% set %}`) is kept. A CTE
 * nested in others' WITHs (`path`, outermost first) keeps that nesting: each holder selects the CTE inside it, so names
 * resolve as they do in the model. */
export function cteQuery(sql: string, name?: string, path: string[] = []): string {
  if (name === undefined) return withoutSnapshotTags(ownLimitWrapped(withoutFinalSemicolon(sql))).trim();
  const found = findCte(sql, name, path);
  if (!found) throw new Error(`No CTE named ${cteLabel(name, path)}`);
  // shortcut: a holder with a column list, `h (a, b) as (...)`, renames the inner CTE's columns or fails on a count
  // mismatch; rare in dbt models, revisit if someone hits it.
  const names = [...found.holders, found.cte].map((c) => c.name);
  let tail = "";
  for (let i = names.length - 1; i > 0; i--) tail += `\nselect * from ${names[i]})`;
  const holder = found.holders.at(-1);
  const kept = withAlternatives(sql, holder ? innerCtes(sql, holder) : parse(sql).ctes, found.cte);
  // `(with ...)`: the query wrapped in parentheses keeps them, so each one opened before the WITH closes at the end.
  let wraps = 0;
  for (const t of tokens(sql.slice(0, parse(sql).withStart))) if (t.text === "(") wraps++;
  // `{% call %}` and `{% filter %}` pass their body on whole (to a macro's caller(), to a filter), so the SELECT goes
  // inside the innermost one, and only the blocks opened within it close first.
  const { inner, outer } = closersAround(kept);
  return withoutSnapshotTags(`${kept}${endTags(inner)}${tail}\nselect * from ${names[0]}${")".repeat(wraps)}${endTags(outer)}`);
}

/** `sql` up to the end of `cte`'s body, plus each later definition of the same name in an `{% elif %}` or `{% else %}`
 * branch of the block that holds it, as in `{% if dev %} b as (... limit 100), {% else %} b as (...), {% endif %}`:
 * each branch keeps its text up to that definition, so whichever branch Jinja renders defines the CTE. `ctes` are
 * the CTEs of the WITH that `cte` is in. */
function withAlternatives(sql: string, ctes: Cte[], cte: Cte): string {
  const tags = [...tokens(sql)].flatMap((t) => {
    const b = blockTag(t);
    return b ? [{ ...b, start: t.start }] : [];
  });
  let kept = sql.slice(0, cte.bodyEnd);
  let prev = cte;
  for (const next of ctes.filter((c) => c.start > cte.start && sameName(c.name, cte.name))) {
    // The `{% elif %}` or `{% else %}` of the block that holds `prev`, last before `next`; none when that block ends first.
    let depth = 0;
    let branch: number | undefined;
    for (const t of tags) {
      if (t.start < prev.bodyEnd || t.start > next.start) continue;
      if (t.role === "open") depth++;
      else if (t.role === "mid" && depth === 0) branch = t.start;
      else if (t.role === "end" && depth-- === 0) return kept;
    }
    if (branch === undefined) return kept;
    kept += sql.slice(branch, next.bodyEnd);
    prev = next;
  }
  return kept;
}

/** The Jinja blocks `kept` leaves open, innermost first, split at the innermost `{% call %}` or `{% filter %}`: those
 * pass their body on whole, so a query added after `kept` goes inside them, after `inner` closes and before `outer`. */
function closersAround(kept: string): { inner: string[]; outer: string[] } {
  const open = openBlocks(kept);
  const cut = open.findIndex((tag) => tag === "call" || tag === "filter");
  return { inner: cut < 0 ? open : open.slice(0, cut), outer: cut < 0 ? [] : open.slice(cut) };
}

/** The model `sql` is, as `{{ this }}` names it in a run: a snapshot file's `{% snapshot name %}`, else the file's name
 * without `.sql`. Undefined for SQL in no file, such as a pasted query. */
export function modelName(sql: string, file?: string): string | undefined {
  for (const t of tokens(sql)) {
    const m = t.kind === "jinja" ? /^{%[-+]?\s*snapshot\s+(\w+)/.exec(t.text) : null;
    if (m) return m[1];
  }
  return file?.replace(/\.sql$/i, "") || undefined;
}

/** `query` with each `{{ this }}` read as `{{ ref('<model>') }}`. In `dbt show --inline`, `this` is the inline query,
 * which no table holds, so an incremental model's `(select max(updated_at) from {{ this }})` failed; in a run it is the
 * model's own relation, which `ref()` names. Unchanged without a model. */
export function thisAsRef(query: string, model?: string): string {
  if (!model) return query;
  let out = "";
  let from = 0;
  for (const t of tokens(query)) {
    if (t.kind !== "jinja" || !/^{{[-+]?\s*this\s*[-+]?}}$/.test(t.text)) continue;
    out += `${query.slice(from, t.start)}{{ ref('${model}') }}`;
    from = t.end;
  }
  return out + query.slice(from);
}

/** `query` without a snapshot file's `{% snapshot name %}` and `{% endsnapshot %}` tags, which `dbt show --inline`
 * rejects ("Error parsing inline query"): the query inside the block is what the snapshot selects. */
function withoutSnapshotTags(query: string): string {
  let out = "";
  let from = 0;
  for (const t of tokens(query)) {
    if (t.kind !== "jinja" || !/^{%[-+]?\s*(?:end)?snapshot\b/.test(t.text)) continue;
    out += query.slice(from, t.start);
    from = t.end;
  }
  return out + query.slice(from);
}

/** Words that give a query a row limit of its own: `limit 10`, `offset 5`, `fetch first 3 rows only`. */
const ROW_LIMIT = new Set(["limit", "offset", "fetch"]);

/** `query` ready for dbt show, which writes `limit <n>` after the query it previews (dbt-core's `get_limit_sql`): when
 * the query's last SELECT has a row limit of its own, as in `{% if target.name == 'dev' %} limit 100 {% endif %}`, that
 * SELECT goes in `select * from (...)`, so the two limits don't meet. The CTEs before it stay outside. Left as it is
 * when a Jinja block or a parenthesis spans the cut. */
function ownLimitWrapped(query: string): string {
  const { ctes } = parse(query);
  const from = ctes.at(-1)?.bodyEnd ?? 0;
  const head = query.slice(0, from);
  const toks = tokensInRange(query, from, query.length);
  let open = 0;
  for (const { token } of toks) if ((open += token.text === "(" ? 1 : token.text === ")" ? -1 : 0) < 0) return query;
  if (openBlocks(head).length || openBlocks(query).length) return query;
  if (!toks.some(({ token, depth }) => depth === 0 && token.kind === "word" && ROW_LIMIT.has(token.text.toLowerCase()))) return query;
  return `${head}${head ? "\n" : ""}select * from (\n${query.slice(from).trim()}\n) as __cte_diff_preview`;
}

/** `sql` trimmed, without the `;` that ends it and any comments after that: the query goes inside other SQL. */
function withoutFinalSemicolon(sql: string): string {
  let cut: number | undefined;
  for (const t of tokens(sql)) {
    if (t.kind === "jinja" && t.text.startsWith("{#")) continue; // a Jinja comment
    if (t.text === ";") cut ??= t.start;
    else cut = undefined;
  }
  return (cut === undefined ? sql : sql.slice(0, cut)).trim();
}

/** Jinja tags that open a block closed by `{% end<tag> %}`. `set` opens one only without `=`: `{% set x %}...{% endset %}`. */
const JINJA_BLOCKS = new Set(["if", "for", "macro", "call", "filter", "set", "with", "block", "autoescape", "raw"]);

/** The end tags of the Jinja blocks `sql` leaves open, innermost first: a CTE inside `{% if %}` is cut off before the
 * `{% endif %}`, and dbt rejects a template whose block never closes. */
export function jinjaClosers(sql: string): string {
  return endTags(openBlocks(sql));
}

/** The end tags for Jinja blocks, given innermost first. */
const endTags = (open: string[]) => open.map((tag) => `\n{% end${tag} %}`).join("");

/** What a Jinja tag does to block nesting: opens a block, continues one (`else`, `elif`), or ends one. */
function blockTag(t: Token): { tag: string; role: "open" | "mid" | "end" } | undefined {
  if (t.kind !== "jinja" || t.block || !t.text.startsWith("{%")) return undefined;
  const m = /^{%[-+]?\s*(\w+)([^]*?)[-+]?%}$/.exec(t.text);
  if (!m) return undefined;
  const [, tag, rest] = m;
  if (tag.startsWith("end")) return { tag: tag.slice(3), role: "end" };
  if (tag === "else" || tag === "elif") return { tag, role: "mid" };
  if (JINJA_BLOCKS.has(tag) && !(tag === "set" && rest.includes("="))) return { tag, role: "open" };
  return undefined;
}

/** The Jinja blocks `sql` leaves open, innermost first. */
function openBlocks(sql: string): string[] {
  const open: string[] = [];
  for (const t of tokens(sql)) {
    const b = blockTag(t);
    if (b?.role === "end") {
      const i = open.lastIndexOf(b.tag);
      if (i >= 0) open.length = i;
    } else if (b?.role === "open") open.push(b.tag);
  }
  return open.reverse();
}

/** `last`, less the Jinja tags at the end of `toks[first..last]` that belong to a block reaching outside that range:
 * the `{% if %}` before a UNION's optional branch, or the `{% endif %}` after it. */
function withoutOuterTags(toks: Positioned[], first: number, last: number): number {
  const open: { at: number; tag: string }[] = [];
  const stray = new Set<number>();
  for (let i = first; i <= last; i++) {
    const b = blockTag(toks[i].token);
    if (!b) continue;
    if (b.role === "open") open.push({ at: i, tag: b.tag });
    else if (b.role === "mid") {
      if (!open.length) stray.add(i);
    } else {
      const j = open.map((o) => o.tag).lastIndexOf(b.tag);
      if (j < 0) stray.add(i);
      else open.length = j;
    }
  }
  for (const o of open) stray.add(o.at);
  while (last > first && stray.has(last)) last--;
  return last;
}

/** A name as the warehouse resolves it: a double-quoted name exactly; BigQuery's backticks dropped from a single
 * identifier, so `` `sales` `` and `sales` are one CTE; else case-insensitive. */
const norm = (s: string) => (s.startsWith('"') ? s : s.replace(/^`([^`.]*)`$/, "$1").toUpperCase());

/** Whether two spellings of a name refer to the same CTE or table. */
export function sameName(a: string, b: string): boolean {
  return norm(a) === norm(b);
}

/** A parenthesized SELECT (or WITH) inside the query: a derived table, or an EXISTS / IN / scalar subquery. */
export interface Subquery {
  /** Offset of its first word, `select` or `with`. */
  start: number;
  /** Offset just past its closing parenthesis. */
  end: number;
  /** Offsets of its parentheses. */
  open: number;
  close: number;
  /** Index of the top-level CTE holding it, or -1 for the query after the CTEs. */
  cte: number;
}

/** Every subquery, in source order. A CTE's own body, nested ones' too, is not one: CTEs have their own preview. */
export function subqueries(sql: string): Subquery[] {
  const { withStart, ctes } = parse(sql);
  const bodies = new Set([...ctes, ...nestedCtes(sql)].map((c) => c.bodyStart));
  const first = sql.search(/\S/);
  const out: Subquery[] = [];
  const stack: { open: number; first?: Token }[] = [];
  for (const t of tokens(sql)) {
    if (t.kind === "jinja") continue;
    if (t.text === "(") {
      stack.push({ open: t.start });
      continue;
    }
    if (t.text === ")") {
      const g = stack.pop();
      if (!g?.first || bodies.has(g.open)) continue;
      if (!isWord(g.first, "select") && !isWord(g.first, "with")) continue;
      // `(with ...) select ...` and a query wrapped whole in parentheses are the query, not a subquery.
      if (withStart > g.open && withStart < t.end) continue;
      if (g.open === first && !sql.slice(t.end).trim()) continue;
      let cte = -1;
      for (let i = 0; i < ctes.length; i++) if (ctes[i].bodyStart < g.open && t.end <= ctes[i].bodyEnd) cte = i;
      out.push({ start: g.first.start, end: t.end, open: g.open, close: t.start, cte });
      continue;
    }
    const top = stack[stack.length - 1];
    if (top && !top.first) top.first = t;
  }
  return out.sort((a, b) => a.start - b.start);
}

interface Positioned {
  token: Token;
  depth: number;
}

/** The last few texts' tokens, by the options they were read with: the sidebar and the CodeLens read ranges of the same
 * text once per CTE, subquery and branch, and reading it whole each time made a long model slow to redraw. */
const cached: { sql: string; key: string; toks: Token[] }[] = [];

/** All of `sql`'s tokens, read once for the last few texts. */
function allTokens(sql: string, withStrings: boolean, withComments: boolean): Token[] {
  const key = `${withStrings}${withComments}`;
  let hit = cached.find((c) => c.key === key && c.sql === sql);
  if (!hit) {
    hit = { sql, key, toks: [...tokens(sql, withStrings, withComments)] };
    cached.unshift(hit);
    cached.length = Math.min(cached.length, 8);
  }
  return hit.toks;
}

/** Tokens in `[start, end)` with their parenthesis depth, the range's own level being 0. */
function tokensInRange(sql: string, start: number, end: number, withStrings = false, withComments = false): Positioned[] {
  const out: Positioned[] = [];
  let depth = 0;
  const toks = allTokens(sql, withStrings, withComments);
  // The first token that ends past `start`: tokens are in order and don't overlap.
  let lo = 0;
  for (let hi = toks.length; lo < hi; ) {
    const mid = (lo + hi) >> 1;
    if (toks[mid].end <= start) lo = mid + 1;
    else hi = mid;
  }
  for (let i = lo; i < toks.length; i++) {
    const token = toks[i];
    if (token.start >= end) break;
    if (token.text === ")") depth--;
    out.push({ token, depth: Math.max(0, depth) });
    if (token.text === "(") depth++;
  }
  return out;
}

/** The index after the `)` that closes the group opened at `i`. */
function skipGroupAt(toks: Positioned[], i: number): number {
  const depth = toks[i]?.depth;
  if (depth === undefined) return i;
  for (let j = i + 1; j < toks.length; j++) if (toks[j].token.text === ")" && toks[j].depth === depth) return j + 1;
  return toks.length;
}

/** The relation a dbt `ref()` or `source()` names, to qualify its columns with. */
function jinjaName(text: string): string | undefined {
  if (!/\b(?:ref|source)\s*\(/.test(text)) return undefined;
  const names = [...text.matchAll(/'([^']+)'|"([^"]+)"/g)].map((m) => m[1] ?? m[2]);
  return names.at(-1)?.split(".").at(-1);
}

interface FromItem {
  /** Names a query can use to read it: its alias, else its table name's last parts. */
  keys: string[];
  /** As written, to put in a FROM clause. */
  text: string;
  /** Its name when unqualified, so it can be a CTE. */
  table?: string;
  start: number;
  end: number;
}

/** A relation in a FROM clause, with its alias if it has one. */
function relationAt(toks: Positioned[], i: number, sql: string): (FromItem & { next: number }) | undefined {
  while (i < toks.length && (isWord(toks[i].token, "lateral") || isWord(toks[i].token, "only"))) i++;
  const first = toks[i];
  if (!first) return undefined;
  const depth = first.depth;
  const start = first.token.start;
  let end = first.token.end;
  let keys: string[] = [];
  let table: string | undefined;
  if (first.token.text === "(") {
    const close = skipGroupAt(toks, i);
    if (close <= i) return undefined;
    end = toks[close - 1].token.end;
    i = close;
  } else if (first.token.kind === "jinja") {
    const name = jinjaName(first.token.text);
    if (name) keys = [name];
    i++;
  } else if (isIdent(first.token)) {
    const parts = [first.token.text];
    i++;
    while (i + 1 < toks.length && toks[i].token.text === "." && toks[i].depth === depth && isIdent(toks[i + 1].token)) {
      parts.push(toks[i + 1].token.text);
      end = toks[i + 1].token.end;
      i += 2;
    }
    keys = parts.map((_, j) => parts.slice(j).join("."));
    if (parts.length === 1) table = parts[0];
    if (i < toks.length && toks[i].token.text === "(" && toks[i].depth === depth) {
      const close = skipGroupAt(toks, i);
      end = toks[close - 1].token.end;
      i = close;
      keys = []; // a table function has no name to qualify it by
      table = undefined;
    }
  } else return undefined;
  // AS alias, or a bare alias.
  let j = i;
  if (j < toks.length && isWord(toks[j].token, "as")) j++;
  const alias = toks[j];
  if (alias && alias.depth === depth && isIdent(alias.token) && (alias.token.kind === "quoted" || !NOT_ALIAS.has(alias.token.text.toLowerCase()))) {
    keys = [alias.token.text];
    end = alias.token.end;
    i = j + 1;
  }
  return { keys, text: sql.slice(start, end), table, start, end, next: i };
}

const JOIN_WORDS = new Set(["left", "right", "full", "inner", "outer", "cross", "natural", "semi", "anti", "lateral", "asof"]);
const FROM_END = new Set([
  "where", "group", "having", "qualify", "order", "limit", "fetch", "union", "except", "intersect", "window",
  "connect", "start", "model", "sample", "pivot", "unpivot", "cluster", "distribute", "sort", "into", "for", "option",
]);
/** Words that end a relation's alias slot: an unquoted clause, join or operator, never a bare alias. */
const NOT_ALIAS = new Set([...FROM_END, ...JOIN_WORDS, "join", "on", "using", "as", "and", "or", "not", "in", "is", "null", "true", "false", "case", "when", "then", "else", "end", "asc", "desc", "offset", "tablesample", "at", "with", "all", "distinct", "by"]);

/** Whether a join, with any modifiers (`left outer`, `cross`, ...), starts at `i`. */
function isJoinStart(toks: Positioned[], i: number): boolean {
  const depth = toks[i]?.depth;
  for (let j = i; j < toks.length && j < i + 6 && toks[j].depth === depth; j++) {
    const t = toks[j].token;
    if (t.kind !== "word") return false;
    const w = t.text.toLowerCase();
    if (w === "join") return true;
    if (!JOIN_WORDS.has(w)) return false;
  }
  return false;
}

/** Reads a FROM clause from just after its `from`, adding each relation to `out`; returns the index after it. */
function parseFromList(toks: Positioned[], i: number, depth: number, sql: string, out: FromItem[]): number {
  let want = true;
  while (i < toks.length) {
    const { token, depth: d } = toks[i];
    if (d < depth) break;
    if (d === depth) {
      // Where a relation is wanted, `sample` or `model` is a table's name; only after one is it a clause.
      if (!want && token.kind === "word" && FROM_END.has(token.text.toLowerCase())) break;
      if (want) {
        const relation = relationAt(toks, i, sql);
        if (!relation) return i;
        if (relation.keys.length) out.push({ keys: relation.keys, text: relation.text, table: relation.table, start: relation.start, end: relation.end });
        i = relation.next;
        want = false;
        continue;
      }
      if (token.text === ",") {
        i++;
        want = true;
        continue;
      }
      if (isJoinStart(toks, i)) {
        while (i < toks.length && !(toks[i].depth === depth && isWord(toks[i].token, "join"))) i++;
        i++;
        want = true;
        continue;
      }
    }
    i = token.text === "(" ? skipGroupAt(toks, i) : i + 1;
  }
  return i;
}

/** The relations of a query block's own FROM clauses, not those of subqueries inside it. */
function topLevelFromItems(sql: string, start: number, end: number): FromItem[] {
  const toks = tokensInRange(sql, start, end);
  const items: FromItem[] = [];
  for (let i = 0; i < toks.length; i++) if (toks[i].depth === 0 && isWord(toks[i].token, "from")) i = parseFromList(toks, i + 1, 0, sql, items);
  return items;
}

interface Block {
  start: number;
  end: number;
  /** The narrowest block that holds it, or -1 for a top-level query block. */
  parent: number;
}

/** Every query block: each CTE's body (nested ones' too), the final query, and every subquery. */
function queryBlocks(sql: string, subs: Subquery[]): Block[] {
  const { ctes } = parse(sql);
  const blocks: Block[] = [...ctes, ...nestedCtes(sql)].map((c) => ({ start: c.bodyStart + 1, end: c.bodyEnd - 1, parent: -1 }));
  const last = ctes.at(-1);
  blocks.push({ start: last ? last.bodyEnd : 0, end: sql.length, parent: -1 });
  for (const s of subs) blocks.push({ start: s.open + 1, end: s.close, parent: -1 });
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    let parent = -1;
    for (let j = 0; j < blocks.length; j++) {
      const a = blocks[j];
      if (j === i || a.start > b.start || a.end < b.end || a.end - a.start <= b.end - b.start) continue;
      if (parent < 0 || a.end - a.start < blocks[parent].end - blocks[parent].start) parent = j;
    }
    b.parent = parent;
  }
  return blocks;
}

/** The names a block's FROM relations give columns: its own and its nested blocks'. */
function localAliases(sql: string, blocks: Block[], start: number, end: number): string[] {
  const keys: string[] = [];
  for (const b of blocks) {
    if (b.start < start || b.end > end) continue;
    for (const item of topLevelFromItems(sql, b.start, b.end)) keys.push(...item.keys);
  }
  return keys;
}

/** Where a block's own FROM relations are written, to skip them when looking for outer references. */
function fromRanges(sql: string, blocks: Block[], start: number, end: number): [number, number][] {
  const out: [number, number][] = [];
  for (const b of blocks) {
    if (b.start < start || b.end > end) continue;
    for (const item of topLevelFromItems(sql, b.start, b.end)) out.push([item.start, item.end]);
  }
  return out;
}

/** The `alias` of each `alias.column` in a stretch of SQL, ignoring its own FROM relations and `local` aliases. */
function qualifiedRefs(sql: string, start: number, end: number, local: Set<string>, ranges: [number, number][]): string[] {
  const toks = tokensInRange(sql, start, end);
  const inside = (t: Token) => ranges.some(([a, b]) => t.start >= a && t.end <= b);
  const out: string[] = [];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i].token;
    if (t.kind === "jinja" || !isIdent(t)) continue;
    if (!(i + 2 < toks.length && toks[i + 1].token.text === "." && isIdent(toks[i + 2].token))) continue;
    let j = i + 2;
    while (j + 2 < toks.length && toks[j + 1].token.text === "." && isIdent(toks[j + 2].token)) j += 2;
    const chain = toks.slice(i, j + 1).map((x) => x.token);
    i = j;
    if (chain.some(inside)) continue;
    const qualifier = chain[0].text;
    if (!local.has(norm(qualifier))) out.push(qualifier);
  }
  return out;
}

/** The FROM relation that gives `key` its columns, from a block outwards: a sibling before an outer query's table. */
function resolveFromItem(sql: string, blocks: Block[], key: string, from: number): { item: FromItem; block: number } | undefined {
  for (let b = from; b >= 0; b = blocks[b].parent) {
    for (const item of topLevelFromItems(sql, blocks[b].start, blocks[b].end)) if (item.keys.some((k) => sameName(k, key))) return { item, block: b };
  }
  return undefined;
}

/** The outer FROM relations a correlated subquery reads, including the ones its own derived tables read. */
function outerFromItems(sql: string, sub: Subquery, blocks: Block[]): string[] {
  const target = blocks.findIndex((b) => b.start === sub.open + 1 && b.end === sub.close);
  if (target < 0) return [];
  const local = new Set(localAliases(sql, blocks, sub.open + 1, sub.close).map(norm));
  const ranges = fromRanges(sql, blocks, sub.open + 1, sub.close);
  const items: { text: string; start: number }[] = [];
  const seen = new Set<string>();
  const add = (key: string, from: number) => {
    const hit = resolveFromItem(sql, blocks, key, from);
    if (!hit) return;
    const id = `${hit.item.start}:${hit.item.end}`;
    if (seen.has(id)) return;
    seen.add(id);
    // A derived table in the outer query can itself read a sibling, as in `(select ... where p.id = o.id) x`. Add what
    // it reads first, so a preview's FROM stays left to right: `orders o, (select ... o.id) x`.
    const innerLocal = new Set(localAliases(sql, blocks, hit.item.start, hit.item.end).map(norm));
    const innerRanges = fromRanges(sql, blocks, hit.item.start, hit.item.end);
    for (const q of qualifiedRefs(sql, hit.item.start, hit.item.end, innerLocal, innerRanges)) add(q, hit.block);
    items.push({ text: hit.item.text, start: hit.item.start });
  };
  for (const q of qualifiedRefs(sql, sub.open + 1, sub.close, local, ranges)) add(q, blocks[target].parent);
  return items.map((i) => i.text);
}

/** `inner` with `outer` relations cross-joined into its own FROM clause, so its outer references resolve. */
function addFrom(inner: string, outer: string): string {
  const toks = tokensInRange(inner, 0, inner.length);
  for (const t of toks) if (t.depth === 0 && isWord(t.token, "from")) return `${inner.slice(0, t.token.end)} ${outer},${inner.slice(t.token.end)}`;
  for (const t of toks) {
    if (t.depth !== 0 || t.token.kind !== "word" || !FROM_END.has(t.token.text.toLowerCase())) continue;
    return `${inner.slice(0, t.token.start)}from ${outer} ${inner.slice(t.token.start)}`;
  }
  return `${inner} from ${outer}`;
}

/** A correlated subquery with the outer relations it reads. Cross-joined into its own FROM, a bare column such as
 * `order_id` can name both its own table and an outer one, and the warehouse calls it ambiguous; DuckDB keeps it in its
 * own scope instead, as a LATERAL subquery whose columns alone are shown. The other warehouses get the cross join: not
 * all of them take a correlated LATERAL subquery. A subquery holding a Jinja tag always gets the cross join, so the
 * `{% if %}` that picks the adapter can't split a block. */
function correlated(inner: string, outer: string[]): string {
  const crossed = ownLimitWrapped(addFrom(inner, outer.join(",\n    ")));
  if (inner.includes("{%")) return crossed;
  const lateral = `select __cte_diff_sub.* from ${outer.join(",\n    ")},\n    lateral (\n${inner}\n) as __cte_diff_sub`;
  return `{% if target.type == 'duckdb' %}${lateral}{% else %}${crossed}{% endif %}`;
}

const stripWith = (s: string) => s.replace(/^\s*with\s+(?:recursive\s+)?/i, "");

/** The text before the first thing that isn't Jinja: a model's `config()` block, usually. */
function leadingText(sql: string): string {
  for (const t of tokens(sql)) if (t.kind !== "jinja") return sql.slice(0, t.start);
  return "";
}

/** The top-level CTEs a subquery can read, plus any WITHs of the blocks around it, as one WITH clause. */
function previewPrefix(sql: string, ctes: Cte[], cteIndex: number, blocks: Block[], target: number): string {
  const { withStart, queryStart } = parse(sql);
  const kept = cteIndex >= 0 ? cteIndex : ctes.length;
  let leading = withStart >= 0 ? sql.slice(0, withStart) : leadingText(sql);
  const parts: string[] = [];
  let recursive = false;
  if (withStart >= 0) {
    const top = topCtes(sql, withStart, kept > 0 ? ctes[kept - 1].bodyEnd : undefined, cteIndex >= 0 ? ctes[cteIndex].start : queryStart, cteIndex >= 0);
    recursive = /^\s*with\s+recursive\b/i.test(top);
    const own = stripWith(top);
    // Only Jinja, such as a `{% set %}` before the first CTE: it goes before the WITH.
    if (tokensInRange(own, 0, own.length).some(({ token }) => token.kind !== "jinja")) parts.push(own);
    else if (own.trim()) leading += `${leading && !leading.endsWith("\n") ? "\n" : ""}${own.trim()}\n`;
  }
  const chain: number[] = [];
  // The target's own WITH stays in the query; only the blocks around it are hoisted, so it can read their CTEs.
  for (let b = blocks[target].parent; b >= 0; b = blocks[b].parent) chain.unshift(b);
  for (const [k, b] of chain.entries()) {
    const text = sql.slice(blocks[b].start, blocks[b].end);
    if (!/^\s*with\b/i.test(text)) continue;
    const p = parse(text);
    if (p.withStart < 0 || !p.ctes.length) continue;
    // Inside one of this WITH's CTEs, only the CTEs before that one are in scope.
    const inner = blocks[chain[k + 1] ?? target].start - blocks[b].start;
    const holder = p.ctes.findIndex((c) => c.bodyStart < inner && inner < c.bodyEnd);
    const kept = holder < 0 ? p.ctes : p.ctes.slice(0, holder);
    if (!kept.length) continue;
    const body = text.slice(p.withStart, kept.at(-1)!.bodyEnd);
    recursive ||= /^\s*with\s+recursive\b/i.test(body);
    parts.push(stripWith(body));
  }
  const withClause = parts.length ? `with ${recursive ? "recursive " : ""}${parts.join(",\n")}\n` : "";
  return `${leading}${leading && !leading.endsWith("\n") ? "\n" : ""}${withClause}`;
}

/** The top-level WITH's text that a query inside it can read: its CTEs before `cut` (the CTE holding that query, or
 * where the query after the CTEs starts), from `with`. `prevEnd` is where the last listed CTE before `cut` ends. When
 * only a comma and Jinja block tags lie between the two, the text stops at `prevEnd`, and a block left open closes
 * later. Anything else there, a `{% set %}` or CTEs a `{% for %}` loop writes, is kept, less the comma that ends it; a
 * comma inside a Jinja block can't be cut, so before a CTE (`beforeCte`) a placeholder CTE ends the clause instead.
 * Empty when nothing is kept. */
function topCtes(sql: string, withStart: number, prevEnd: number | undefined, cut: number | undefined, beforeCte: boolean): string {
  const head = prevEnd ?? withStart;
  if (cut === undefined || cut <= head) return prevEnd === undefined ? "" : sql.slice(withStart, prevEnd);
  // The parts of the gap that render: SQL, {{ }} and block tags; not comments, `{% set x = 1 %}` or a set block.
  const from = prevEnd ?? withStart + /^with(?:\s+recursive\b)?/i.exec(sql.slice(withStart))![0].length;
  const toks = tokensInRange(sql, from, cut).map((p) => p.token);
  const shown = toks.filter((t) => t.kind !== "jinja" || t.text.startsWith("{{") || blockTag(t));
  const quiet = toks.every((t) => t.text === "," || blockTag(t));
  if (quiet) return prevEnd === undefined ? "" : sql.slice(withStart, prevEnd);
  if (!toks.some((t) => t.kind !== "jinja")) return sql.slice(withStart, cut).trimEnd(); // only a `{% set %}` before the first CTE
  const last = shown.at(-1)!;
  if (last.text === ",") return (sql.slice(withStart, last.start) + sql.slice(last.end, cut)).trimEnd();
  // Before the query after the CTEs, a valid model's WITH already ends without a comma, as `{% if not loop.last %}` does.
  if (!beforeCte) return sql.slice(withStart, cut).trimEnd();
  return `${sql.slice(withStart, cut).trimEnd()}\n__cte_diff_end as (select 1)`;
}

/** The item starting at `at`, or the nearest one on the same line: the text may have shifted since the lens was drawn. */
function nearest<T extends { start: number }>(sql: string, items: T[], at: number): T | undefined {
  const lineOf = (offset: number) => sql.slice(0, offset).split(/\r?\n/).length - 1;
  const line = lineOf(Math.max(0, Math.min(at, sql.length)));
  return (
    items.find((s) => s.start === at) ??
    items.filter((s) => lineOf(s.start) === line).sort((a, b) => Math.abs(a.start - at) - Math.abs(b.start - at))[0]
  );
}

/** The query that previews `sub`, one of `subs`, with the outer FROM relations it reads so correlation resolves. */
function blockQuery(sql: string, subs: Subquery[], sub: Subquery): string {
  const inner = sql.slice(sub.open + 1, sub.close).trim();
  const { ctes } = parse(sql);
  const blocks = queryBlocks(sql, subs);
  const target = blocks.findIndex((b) => b.start === sub.open + 1 && b.end === sub.close);
  const outer = outerFromItems(sql, sub, blocks);
  const query = outer.length ? correlated(inner, outer) : ownLimitWrapped(inner);
  // The CTEs kept before it can sit in a Jinja block, such as `{% if %}` around an optional CTE: it closes before the query.
  const prefix = previewPrefix(sql, ctes, sub.cte, blocks, target);
  const around = closersAround(prefix);
  const head = around.inner.length ? `${prefix.trimEnd()}${endTags(around.inner)}\n` : prefix;
  return withoutSnapshotTags(`${head}${query}${jinjaClosers(query)}${endTags(around.outer)}`).trim();
}

/** The query that previews the subquery at `at`, with the outer FROM relations it reads so correlation resolves. */
export function subqueryQuery(sql: string, at: number): string {
  const subs = subqueries(sql);
  const sub = nearest(sql, subs, at);
  if (!sub) throw new Error("That subquery moved. Click ▶ Preview subquery again.");
  return blockQuery(sql, subs, sub);
}

/** One SELECT of a UNION, INTERSECT, EXCEPT or MINUS, in a CTE body, the final query or a subquery. */
export interface Branch {
  /** Offset of its first word, and just past its last token. A trailing ORDER BY or LIMIT of the whole set is left out. */
  start: number;
  end: number;
  /** Index of the top-level CTE holding it, or -1 for the query after the CTEs. */
  cte: number;
}

const SET_OPS = new Set(["union", "intersect", "except", "minus"]);
const SET_OP_MODIFIERS = new Set(["all", "distinct", "by", "name"]);
const SET_TAIL = new Set(["order", "limit", "fetch", "offset"]);

/** Every branch of every set operation, in source order. A branch in parentheses is left to its subquery preview, and
 * a recursive CTE's branch that reads that CTE is left out: it runs only inside the recursion. */
export function branches(sql: string): Branch[] {
  const { ctes, withStart } = parse(sql);
  const out: Branch[] = [];
  // The CTEs of a WITH RECURSIVE, top-level or nested: a branch that reads the one holding it can't run on its own.
  const isRecursive = (text: string) => /^\s*with\s+recursive\b/i.test(text);
  const recursive = [
    ...(withStart >= 0 && isRecursive(sql.slice(withStart)) ? ctes : []),
    ...nestedCtes(sql).filter((c) => {
      const holder = findCte(sql, c.path.at(-1)!, c.path.slice(0, -1))?.cte;
      return holder && isRecursive(sql.slice(holder.bodyStart + 1, holder.bodyEnd));
    }),
  ];
  const readsItself = (start: number, end: number) => {
    const holder = recursive.filter((c) => c.bodyStart < start && end <= c.bodyEnd).sort((a, b) => b.bodyStart - a.bodyStart)[0];
    if (!holder) return false;
    const toks = tokensInRange(sql, start, end);
    const items: FromItem[] = [];
    for (let i = 0; i < toks.length; i++) if (isWord(toks[i].token, "from")) parseFromList(toks, i + 1, toks[i].depth, sql, items);
    return items.some((item) => item.table !== undefined && sameName(item.table, holder.name));
  };
  for (const block of queryBlocks(sql, subqueries(sql))) {
    let from = block.start;
    // A block's own WITH comes before its branches; the preview hoists it.
    const own = parse(sql.slice(block.start, block.end));
    if (own.ctes.length && /^\s*with\b/i.test(sql.slice(block.start, block.end))) from = block.start + own.ctes.at(-1)!.bodyEnd;
    // String literals count here: a branch can end in one.
    const toks = tokensInRange(sql, from, block.end, true);
    const parts: { first: number; last: number }[] = [];
    let first = -1;
    let last = -1;
    for (let i = 0; i < toks.length; i++) {
      const { token, depth } = toks[i];
      // BigQuery's `select * except (col)` excludes columns; it follows a `*` and opens a column list.
      const starExcept = isWord(token, "except") && toks[i - 1]?.token.text === "*" && toks[i + 1]?.token.text === "(";
      if (depth === 0 && token.kind === "word" && SET_OPS.has(token.text.toLowerCase()) && !starExcept) {
        if (first >= 0) parts.push({ first, last });
        first = -1;
        while (i + 1 < toks.length && toks[i + 1].depth === 0 && SET_OP_MODIFIERS.has(toks[i + 1].token.text.toLowerCase())) i++;
        continue;
      }
      if (token.text === ";" || (first < 0 && token.kind === "jinja")) continue;
      if (first < 0) first = i;
      last = i;
    }
    if (first >= 0) parts.push({ first, last });
    if (parts.length < 2) continue;
    // ORDER BY / LIMIT after the last branch sorts the whole set, not that branch.
    const tail = parts.at(-1)!;
    for (let i = tail.first + 1; i <= tail.last; i++) {
      const { token, depth } = toks[i];
      if (depth === 0 && token.kind === "word" && SET_TAIL.has(token.text.toLowerCase())) {
        tail.last = i - 1;
        break;
      }
    }
    for (const p of parts) {
      if (toks[p.first].token.text === "(") continue;
      p.last = withoutOuterTags(toks, p.first, p.last);
      const start = toks[p.first].token.start;
      const end = toks[p.last].token.end;
      if (readsItself(start, end)) continue;
      let cte = -1;
      for (let i = 0; i < ctes.length; i++) if (ctes[i].bodyStart < start && end <= ctes[i].bodyEnd) cte = i;
      out.push({ start, end, cte });
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

/** The query that previews the set-operation branch at `at`: the CTEs it can read, then the branch on its own. */
export function branchQuery(sql: string, at: number): string {
  const branch = nearest(sql, branches(sql), at);
  if (!branch) throw new Error("That branch moved. Click ▶ Preview branch again.");
  // Treated as a subquery of the block holding it, so that block's WITH and outer relations come along.
  const sub: Subquery = { start: branch.start, end: branch.end, open: branch.start - 1, close: branch.end, cte: branch.cte };
  return blockQuery(sql, [...subqueries(sql), sub], sub);
}

/** How a CTE differs between two versions of a query. `affected`: same text, but it reads a CTE that changed. */
export type Status = "added" | "removed" | "changed" | "affected" | "same";

/** A CTE's status, with the CTEs of its own WITH under it. */
export interface CteStatus {
  /** Undefined: the whole query. */
  name?: string;
  status: Status;
  nested?: CteStatus[];
  /** The whole query only: the Jinja before its WITH, such as a `{% set %}`, differs. */
  jinjaChanged?: boolean;
}

/** One entry per CTE (the right side's order, then CTEs only on the left), then the whole query (`name` undefined).
 * A CTE with its own WITH lists those CTEs' statuses under `nested`, the same way. */
export function compareCtes(left: string, right: string): CteStatus[] {
  const lp = parse(left);
  const rp = parse(right);
  const l = lp.ctes;
  const r = rp.ctes;
  // A CTE's text from after its name to its closing parenthesis, whitespace collapsed outside strings and quoted names;
  // the final select after the last. A line comment keeps the line break that ends it, since SQL after the break runs
  // and SQL before it doesn't; a Jinja tag keeps the spacing inside its own quoted strings.
  const text = (sql: string, from: number, to: number) => {
    const squash = (s: string) => s.replace(/\s+/g, " ").replace(/ ?([(),;]) ?/g, "$1");
    const jinja = (s: string) => s.split(/('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")/).map((part, i) => (i % 2 ? part : squash(part))).join("");
    let out = "";
    for (const { token } of tokensInRange(sql, from, to, true, true)) {
      const kept =
        token.kind === "string" || token.kind === "quoted"
          ? token.text
          : token.kind === "comment"
            ? token.text.trimEnd() + "\n"
            : token.kind === "jinja"
              ? jinja(token.text)
              : undefined;
      if (kept === undefined) continue;
      out += squash(sql.slice(from, Math.max(from, token.start))) + kept;
      from = Math.max(from, token.end);
    }
    return (out + squash(sql.slice(from, to))).trim();
  };
  const finalText = (sql: string, ctes: Cte[]) => text(sql, ctes.at(-1)?.bodyEnd ?? 0, sql.length).replace(/;$/, "");
  // Names (normalised) of the relations a stretch of SQL reads, in the FROM clauses of every query block in it.
  const reads = (from: number, to: number) => {
    const toks = tokensInRange(right, from, to);
    const items: FromItem[] = [];
    for (let i = 0; i < toks.length; i++) if (isWord(toks[i].token, "from")) parseFromList(toks, i + 1, toks[i].depth, right, items);
    return new Set(items.flatMap((item) => (item.table ? [norm(item.table)] : [])));
  };
  // Each `{% set %}`, by name, before the WITH or between its CTEs: Jinja applies it wherever it sits. A name set
  // differently on the two sides makes whatever uses it affected. A name set twice keeps both, in order.
  const sets = (sql: string) => {
    const out = new Map<string, string>();
    for (const m of sql.matchAll(/{%-?\s*set\s+(\w+)\s*(=)?/g)) {
      // `{% set x = ... %}` ends at its own tag; a block `{% set x %}...{% endset %}` at its endset.
      const end = m[2] ? sql.indexOf("%}", m.index) : sql.slice(m.index).search(/{%-?\s*endset\s*-?%}/) + m.index;
      const def = text(sql, m.index, end < m.index ? sql.length : end);
      out.set(m[1], out.has(m[1]) ? `${out.get(m[1])}\n${def}` : def);
    }
    return out;
  };
  const ls = sets(left);
  const rs = sets(right);
  const names = [...new Set([...ls.keys(), ...rs.keys()])];
  const vars = names.filter((v) => ls.get(v) !== rs.get(v));
  // Whether Jinja code names variable `v` outside its string literals: `'region'` is a string, not a read of `region`.
  const mentions = (code: string, v: string) => new RegExp(`\\b${v}\\b`).test(code.replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"/g, "''"));
  const tagsIn = (s: string) => s.match(/{{.*?}}|{%.*?%}/gs) ?? [];
  // A set whose value reads a changed variable changes too, as `{% set threshold = base + 1 %}` does when `base` does.
  // `{% set x = ... %}` reads in its expression; a block `{% set x %}...{% endset %}` in the tags of its body.
  const setReads = (v: string, w: string) =>
    [ls.get(v), rs.get(v)].some((t) => {
      if (t === undefined) return false;
      const rest = t.replace(/^{%[-+]?\s*set\s+\w+/, "");
      return (/^\s*=/.test(rest) ? [rest] : tagsIn(rest)).some((code) => mentions(code, w));
    });
  for (let grew = true; grew; ) {
    grew = false;
    for (const v of names) if (!vars.includes(v) && vars.some((w) => setReads(v, w))) grew = vars.push(v) > 0;
  }
  // A variable used in a Jinja tag, or in a tag inside a string, such as `'{{ label }}'`.
  const usesVar = (from: number, to: number) =>
    tokensInRange(right, from, to, true).some(({ token }) => {
      const tags = token.kind === "jinja" ? [token.text] : token.kind === "string" ? tagsIn(token.text) : [];
      return tags.some((tag) => vars.some((v) => mentions(tag, v)));
    });
  // The names a changed Jinja-named CTE can render to: `{{ s }}_orders` matches `paid_orders` and `open_orders`.
  const patterns: RegExp[] = [];
  const statusOf = (dirty: Set<string>, changed: boolean, from: number, to: number): Status =>
    changed ? "changed" : usesVar(from, to) || [...reads(from, to)].some((w) => dirty.has(w) || patterns.some((p) => p.test(w))) ? "affected" : "same";
  const pattern = (written: string) =>
    new RegExp(`^${written.split(/{{.*?}}/s).map((part) => norm(part).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\w*")}$`, "i");
  // A Jinja-named CTE isn't listed, but one that is new, gone or changed, or that reads a dirty name, makes whatever
  // reads a name it can render to affected. They are taken in source order, before the CTEs after them.
  const key = (sql: string, c: Cte) => text(sql, c.start, c.end);
  const leftLoops = lp.templated.filter((c) => !rp.templated.some((x) => key(right, x) === key(left, c)));
  for (const c of leftLoops) patterns.push(pattern(c.name));
  const loops = [...rp.templated];
  const loopsBefore = (at: number, dirty: Set<string>) => {
    while (loops.length && loops[0].start < at) {
      const c = loops.shift()!;
      const old = lp.templated.find((x) => key(left, x) === key(right, c));
      const status = old ? statusOf(dirty, text(left, old.end, old.bodyEnd) !== text(right, c.end, c.bodyEnd), c.end, c.bodyEnd) : "added";
      if (status !== "same") patterns.push(pattern(c.name));
    }
  };
  // `dirty`: names, from outer WITHs too, that are changed, added, removed or affected; whatever reads them is affected.
  const compareList = (l: Cte[], r: Cte[], dirty: Set<string>, top = false): CteStatus[] => {
    const out: CteStatus[] = [];
    const removed = l.filter((c) => !r.some((x) => sameName(x.name, c.name)));
    for (const c of removed) dirty.add(norm(c.name));
    for (const c of r) {
      if (top) loopsBefore(c.start, dirty);
      const old = l.find((x) => sameName(x.name, c.name));
      const status = old ? statusOf(dirty, text(left, old.end, old.bodyEnd) !== text(right, c.end, c.bodyEnd), c.end, c.bodyEnd) : "added";
      // Its own WITH sees the CTEs before it, not itself.
      const nested = compareList(old ? innerCtes(left, old) : [], innerCtes(right, c), new Set(dirty));
      // An inner CTE of the same name hides an outer one, so only its own status counts from here on.
      if (status === "same") dirty.delete(norm(c.name));
      else dirty.add(norm(c.name));
      out.push(nested.length ? { name: c.name, status, nested } : { name: c.name, status });
    }
    for (const c of removed) {
      const nested = compareList(innerCtes(left, c), [], new Set());
      out.push(nested.length ? { name: c.name, status: "removed", nested } : { name: c.name, status: "removed" });
    }
    return out;
  };
  const dirty = new Set<string>();
  const out = compareList(l, r, dirty, true);
  loopsBefore(right.length, dirty);
  const whole: CteStatus = { status: statusOf(dirty, finalText(left, l) !== finalText(right, r), r.at(-1)?.bodyEnd ?? 0, right.length) };
  if (l.length && r.length && text(left, 0, lp.withStart) !== text(right, 0, rp.withStart)) whole.jinjaChanged = true;
  out.push(whole);
  return out;
}
