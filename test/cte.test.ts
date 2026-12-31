import assert from "node:assert/strict";
import { test } from "node:test";
import { branches, branchQuery, compareCtes, cteQuery, jinjaClosers, modelName, nestedCtes, parse, subqueries, subqueryQuery, thisAsRef } from "../src/cte.ts";
import { forAdapter } from "../src/query.ts";

const names = (sql: string) => parse(sql).ctes.map((c) => c.name);

/** A preview query as dbt renders it on a warehouse other than DuckDB, where a correlated subquery is cross-joined. */
const crossed = (q: string) => forAdapter(q, "snowflake");

// The new side of a real review: string literals with commas and parentheses, a comment between CTEs.
const REVIEW = `with key_tuples as (
    select distinct
        md5(
            coalesce(cast(o.order_id as varchar), '_dbt_utils_surrogate_key_null_') || '-' ||
            coalesce(cast(c.coupon_id as varchar), '_dbt_utils_surrogate_key_null_')
        ) as __entity_key,
        cast(o.store_id as string) as __store_id
    from analytics.dev.snap_orders o
    where o.order_id = 42
),

-- a comment between CTEs, with parens (7.3) and a comma, too
order_versions as (
    select t.__entity_key, source.*
    from analytics.dev.snap_orders source
    inner join (
        select distinct __entity_key, __order_key from key_tuples
    ) t on source.order_id = t.__order_key
)

select * from order_versions;
`;

test("finds top-level CTEs, not subqueries", () => {
  assert.deepEqual(names(REVIEW), ["key_tuples", "order_versions"]);
});

test("a CTE's query keeps the CTEs before it and selects from it", () => {
  const q = cteQuery(REVIEW, "key_tuples");
  assert.ok(q.startsWith("with key_tuples as ("));
  assert.ok(q.endsWith("where o.order_id = 42\n)\nselect * from key_tuples"));
  assert.ok(!q.includes("order_versions"));
  assert.ok(cteQuery(REVIEW, "ORDER_VERSIONS").endsWith(")\nselect * from order_versions"), "unquoted names match any case");
});

test("a CTE inside a Jinja block closes the block before selecting from it", () => {
  const sql = `with a as (select 1 as x),
{% if var('include_b', true) %}
b as (select * from a),
{% endif %}
c as (select * from a)
select * from c`;
  assert.equal(cteQuery(sql, "b"), "with a as (select 1 as x),\n{% if var('include_b', true) %}\nb as (select * from a)\n{% endif %}\nselect * from b");
  assert.equal(cteQuery(sql, "c"), sql.replace("\nselect * from c", "") + "\nselect * from c", "a closed block adds nothing");
  assert.equal(
    jinjaClosers("{% set n = 1 %}{% set cols %}a{% endset %}{%- for i in r -%}{% if i %}x{% elif j %}{% else %}"),
    "\n{% endif %}\n{% endfor %}",
    "innermost first; set with = and a closed set block open nothing",
  );
});

test("a CTE defined in each branch of an {% if %} block keeps every definition, whichever branch renders", () => {
  const sql = `with a as (select 1 as x),
{% if var('x', false) %}
b as (select x from a),
{% elif var('y', false) %}
c0 as (select 3 as x),
b as (select x from c0),
{% else %}
b as (select 2 as x),
{% endif %}
c as (select * from b)
select * from c`;
  assert.equal(
    cteQuery(sql, "b"),
    "with a as (select 1 as x),\n{% if var('x', false) %}\nb as (select x from a){% elif var('y', false) %}\nc0 as (select 3 as x),\nb as (select x from c0){% else %}\nb as (select 2 as x)\n{% endif %}\nselect * from b",
  );
  assert.equal(cteQuery(sql, "B"), cteQuery(sql, "b"), "either entry in the sidebar runs the same query");
  // A second definition outside the block is not an alternative: only the first counts, as before.
  const twice = "with b as (select 1 as x), {% if y %} z as (select 2) {% else %} b as (select 3 as x) {% endif %} select * from b";
  assert.equal(cteQuery(twice, "b"), "with b as (select 1 as x)\nselect * from b");
  const nested = `with h as (
  with a as (select 1 as x),
  {% if x %} b as (select x from a), {% else %} b as (select 2 as x), {% endif %}
  c as (select * from b) select * from c
) select * from h`;
  assert.equal(
    cteQuery(nested, "b", ["h"]),
    "with h as (\n  with a as (select 1 as x),\n  {% if x %} b as (select x from a){% else %} b as (select 2 as x)\n{% endif %}\nselect * from b)\nselect * from h",
  );
});

test("a CTE of a query wrapped in parentheses closes each wrapper", () => {
  const body = "with orders as (select 7 as id) select * from orders";
  assert.equal(cteQuery(body, "orders"), "with orders as (select 7 as id)\nselect * from orders");
  assert.equal(cteQuery(`(${body})`, "orders"), "(with orders as (select 7 as id)\nselect * from orders)");
  assert.equal(cteQuery(`((${body}))`, "orders"), "((with orders as (select 7 as id)\nselect * from orders))");
  assert.equal(cteQuery(`(with h as (${body}) select * from h)`, "orders", ["h"]), "(with h as (with orders as (select 7 as id)\nselect * from orders)\nselect * from h)");
});

test("the whole query drops the trailing semicolon", () => {
  assert.ok(cteQuery(REVIEW).endsWith("select * from order_versions"));
});

test("the whole query drops a final semicolon followed by comments", () => {
  const q = "with a as (select 1 as x)\nselect * from a";
  assert.equal(cteQuery(`${q}; -- done`), q);
  assert.equal(cteQuery(`${q};;\n/* end */ ;\n{# jinja note #}\n`), q);
  assert.equal(cteQuery(`${q} -- no semicolon`), `${q} -- no semicolon`);
  assert.equal(cteQuery(`${q} -- a comment's ;`), `${q} -- a comment's ;`, "a ; inside a comment isn't the query's");
  assert.equal(cteQuery(`${q} where x = ';'`), `${q} where x = ';'`, "a ; inside a string isn't either");
});

test("a whole query with its own limit goes in a subquery, so dbt show's limit can follow it", () => {
  const ctes = "with a as (select 1 as x)";
  assert.equal(cteQuery(`${ctes}\nselect * from a order by x limit 2`), `${ctes}\nselect * from (\nselect * from a order by x limit 2\n) as __cte_diff_preview`);
  const dev = "select * from a\n{% if target.name == 'dev' %} limit 100 {% endif %}";
  assert.equal(cteQuery(`${ctes}\n${dev};`), `${ctes}\nselect * from (\n${dev}\n) as __cte_diff_preview`);
  assert.equal(cteQuery("select * from t offset 5 fetch first 3 rows only"), "select * from (\nselect * from t offset 5 fetch first 3 rows only\n) as __cte_diff_preview");
  // A limit inside a CTE or a subquery is that one's; a comment or a string isn't a limit.
  for (const q of [`with a as (select 1 as x limit 1)\nselect * from a`, "select * from (select 1 as x limit 1) t", "select 1 as x -- limit 5", "select 'limit 5' as x"])
    assert.equal(cteQuery(q), q);
  // A query in parentheses, or one a Jinja block wraps from before its CTEs, stays as it is.
  for (const q of [`(${ctes}\nselect * from a limit 2)`, `{% call emit() %}${ctes}\nselect * from a limit 2{% endcall %}`]) assert.equal(cteQuery(q), q);
  // A CTE's preview selects from it after the CTEs, so its query needs nothing.
  assert.equal(cteQuery(`${ctes}\nselect * from a limit 2`, "a"), `${ctes}\nselect * from a`);
});

test("a subquery with its own limit goes in a subquery, so dbt show's limit can follow it", () => {
  const sql = "select * from orders where id = (select max(order_id) from payments order by 1 limit 1)";
  const [sub] = subqueries(sql);
  assert.equal(subqueryQuery(sql, sub.start), "select * from (\nselect max(order_id) from payments order by 1 limit 1\n) as __cte_diff_preview");
});

test("a snapshot file previews the query inside its {% snapshot %} block, without the block's tags", () => {
  const body = "{{ config(unique_key='id', strategy='check', check_cols='all') }}\nwith src as (select * from {{ ref('orders') }})\nselect * from src where x in (select id from t)";
  const sql = `{% snapshot orders_snapshot %}\n${body}\n{%- endsnapshot %}\n`;
  assert.deepEqual(names(sql), ["src"]);
  assert.equal(cteQuery(sql), `\n${body}\n`.trim());
  assert.equal(cteQuery(sql, "src"), "\n{{ config(unique_key='id', strategy='check', check_cols='all') }}\nwith src as (select * from {{ ref('orders') }})\nselect * from src");
  const [sub] = subqueries(sql);
  assert.ok(!/snapshot/.test(subqueryQuery(sql, sub.start)));
  assert.equal(cteQuery("select '{% snapshot %}' as x"), "select '{% snapshot %}' as x", "a tag in a string stays");
});

test("{{ this }} reads as a ref() to the model, as it names the model's relation in a run", () => {
  const sql = "select * from {{ ref('stg_orders') }}\n{% if is_incremental() %}\nwhere order_id > (select max(order_id) from {{ this }})\n{% endif %}";
  const [sub] = subqueries(sql);
  assert.equal(thisAsRef(subqueryQuery(sql, sub.start), modelName(sql, "orders.sql")), "select max(order_id) from {{ ref('orders') }}");
  assert.equal(thisAsRef("select {{this}}, {{- this -}}, '{{ this }}'", "m"), "select {{ ref('m') }}, {{ ref('m') }}, '{{ this }}'", "a string's tag stays");
  assert.equal(thisAsRef("select * from {{ this.schema }}.t", "m"), "select * from {{ this.schema }}.t", "only {{ this }} itself");
  assert.equal(thisAsRef("select * from {{ this }}", undefined), "select * from {{ this }}", "no model: as it is");
  assert.equal(modelName("{% snapshot orders_snapshot %}\nselect 1\n{% endsnapshot %}", "snap.sql"), "orders_snapshot");
  assert.equal(modelName("select 1"), undefined);
});

test("dbt Jinja before the WITH is kept, and Jinja inside is skipped", () => {
  const sql = `{{ config(materialized='table', tags=['a)']) }}
{% set cols = ["a", "b"] %}
with src as (select * from {{ ref('orders') }} where x = '{{ var("y)") }}'),
"Quoted CTE" (a, b) as (select 1, 2 /* ) , */ -- )
)
select * from src`;
  assert.deepEqual(names(sql), ["src", '"Quoted CTE"']);
  const q = cteQuery(sql, '"Quoted CTE"');
  assert.ok(q.startsWith("{{ config(materialized='table', tags=['a)']) }}\n{% set cols"));
  assert.ok(q.endsWith('select * from "Quoted CTE"'));
  assert.throws(() => cteQuery(sql, '"quoted cte"'), /No CTE/, "quoted names are case-sensitive");
});

test("strings with escapes, $$ blocks and with recursive", () => {
  const sql = `WITH RECURSIVE a as (select 'it''s (' as s, 'x\\')' as t, $$ ) $$ as u), b as (select * from a) select 1`;
  assert.deepEqual(names(sql), ["a", "b"]);
});

test("a tagged dollar-quoted string, as DuckDB and Postgres take it, keeps the CTEs after it", () => {
  const sql = "with payments as (select regexp_extract(status, $re$^([^']+)$re$, 1) as kind from p), totals as (select * from payments) select * from totals";
  assert.deepEqual(names(sql), ["payments", "totals"]);
  assert.ok(cteQuery(sql, "payments").includes("$re$^([^']+)$re$"));
  // Only the same tag closes it; `$$` and another tag inside are text.
  assert.deepEqual(names("with a as (select $q$ ) $$ $x$ ' $q$ as s), b as (select 2) select * from b"), ["a", "b"]);
  // A Snowflake variable or positional column is not a quote.
  assert.deepEqual(names("with a as (select $1, $v from t), b as (select 2) select * from b"), ["a", "b"]);
});

test("a CTE named in BigQuery backticks, and a backticked table holding a quote", () => {
  assert.deepEqual(names("with `orders` as (select 1) select * from `orders`"), ["`orders`"]);
  assert.deepEqual(names("with a as (select 1), `b` as (select * from a) select * from `b`"), ["a", "`b`"]);
  assert.deepEqual(names("with a as (select * from `my-project.it's.t`), b as (select 2) select * from b"), ["a", "b"]);
  assert.equal(cteQuery("with a as (select 1), `b` as (select * from a) select * from `b`", "`b`"), "with a as (select 1), `b` as (select * from a)\nselect * from `b`");
  const statuses = compareCtes("with `a` as (select 1), b as (select * from `a`) select * from b", "with `a` as (select 2), b as (select * from `a`) select * from b");
  assert.deepEqual(statuses.map((s) => [s.name, s.status]), [["`a`", "changed"], ["b", "affected"], [undefined, "affected"]]);
});

test("a CTE backticked on only its declaration, or only its reference, still marks its readers affected", () => {
  const status = (l: string, r: string) => compareCtes(l, r).map((s) => [s.name, s.status]);
  const declared = (n: number) => `with \`sales\` as (select ${n} as units),\ndaily as (select * from sales)\nselect * from daily`;
  assert.deepEqual(status(declared(1), declared(2)), [["`sales`", "changed"], ["daily", "affected"], [undefined, "affected"]]);
  const referenced = (n: number) => `with sales as (select ${n} as units),\ndaily as (select * from \`sales\`)\nselect * from daily`;
  assert.deepEqual(status(referenced(1), referenced(2)), [["sales", "changed"], ["daily", "affected"], [undefined, "affected"]]);
  assert.ok(cteQuery("with `sales` as (select 1) select * from sales", "sales").startsWith("with `sales` as"), "found by its bare name");
});

test("a MATERIALIZED or NOT MATERIALIZED hint before the body", () => {
  const sql = "with a as materialized (select 1 as id), b as not materialized (select * from a), c as (select * from b) select * from c";
  assert.deepEqual(names(sql), ["a", "b", "c"]);
  assert.equal(cteQuery(sql, "b"), "with a as materialized (select 1 as id), b as not materialized (select * from a)\nselect * from b");
});

test("a nested WITH stays inside its CTE", () => {
  const sql = "with outer_cte as (with inner_cte as (select 1) select * from inner_cte) select * from outer_cte";
  assert.deepEqual(names(sql), ["outer_cte"]);
});

test("no WITH: no CTEs, the whole query still previews", () => {
  assert.deepEqual(parse("select 1").ctes, []);
  assert.equal(parse("select 1").withStart, -1);
  assert.equal(cteQuery("  select 1;\n"), "select 1");
});

test("finds subqueries, not the top-level CTE bodies", () => {
  const sql = `with a as (
    select * from t
    where exists (select 1 from u where u.id = t.id)
), b as (
    select * from (select * from v) x
)
select * from b`;
  assert.deepEqual(
    subqueries(sql).map((s) => [sql.slice(s.start, s.start + 6), s.cte]),
    [
      ["select", 0],
      ["select", 1],
    ],
  );
});

const CORRELATED = `with renamed as (
    select * from t_game
),

valid_bets as (
    select renamed.*
    from renamed
    where exists (
        select valid_game.game_id
        from {{ ref('bronze_stg_wdts_reporting__t_game') }} as valid_game
        where
            valid_game.game_id = renamed.game_id
            and valid_game.gaming_day = renamed.gaming_day
    )
)

select * from valid_bets
`;

test("a correlated subquery previews with the outer relation it reads", () => {
  const [sub] = subqueries(CORRELATED);
  const q = subqueryQuery(CORRELATED, sub.start);
  assert.ok(q.startsWith("with renamed as ("), "keeps the CTEs before its own");
  assert.ok(!q.includes("valid_bets as ("), "does not run the CTE that holds it");
  assert.match(q, /from renamed, \{\{ ref\('bronze_stg_wdts_reporting__t_game'\) \}\} as valid_game/);
  assert.match(q, /valid_game\.game_id = renamed\.game_id/);
});

test("on DuckDB a correlated subquery previews in its own scope, so a column its outer table shares isn't ambiguous", () => {
  const sql = `select * from {{ ref('stg_orders') }} as o
where o.order_id in (
    select order_id from {{ ref('stg_payments') }} as p
    where p.status = 'fail' and p.order_id = o.order_id
)`;
  const [sub] = subqueries(sql);
  const q = subqueryQuery(sql, sub.start);
  assert.equal(
    forAdapter(q, "duckdb"),
    "select __cte_diff_sub.* from {{ ref('stg_orders') }} as o,\n    lateral (\nselect order_id from {{ ref('stg_payments') }} as p\n    where p.status = 'fail' and p.order_id = o.order_id\n) as __cte_diff_sub",
  );
  // BigQuery, Redshift and Snowflake keep the cross join: not all of them take a correlated LATERAL subquery.
  for (const adapter of ["bigquery", "redshift", "snowflake", "postgres"]) {
    assert.equal(forAdapter(q, adapter), "select order_id from {{ ref('stg_orders') }} as o, {{ ref('stg_payments') }} as p\n    where p.status = 'fail' and p.order_id = o.order_id");
  }
});

test("a correlated subquery with a Jinja tag in it is cross-joined on every warehouse", () => {
  const sql = "select * from orders o where exists (select 1 from payments p where p.order_id = o.id {% if var('x') %}and p.ok{% endif %})";
  const [sub] = subqueries(sql);
  assert.equal(subqueryQuery(sql, sub.start), "select 1 from orders o, payments p where p.order_id = o.id {% if var('x') %}and p.ok{% endif %}");
});

test("an uncorrelated subquery previews on its own", () => {
  const sql = "select * from orders where id in (select order_id from payments where amount > 0)";
  const [sub] = subqueries(sql);
  assert.equal(subqueryQuery(sql, sub.start), "select order_id from payments where amount > 0");
});

test("a correlated subquery previews with the alias of each outer relation it reads", () => {
  const sql = `with valid_bets as (
    select o.* from orders o join customers c on c.id = o.customer_id
    where exists (select 1 from payments p where p.order_id = o.id and p.customer_id = c.id)
)
select * from valid_bets`;
  const [sub] = subqueries(sql);
  const q = subqueryQuery(sql, sub.start);
  assert.match(q, /from orders o,\s+customers c, payments p/);
  assert.match(q, /p\.order_id = o\.id and p\.customer_id = c\.id/);
});

test("a subquery preview keeps a nested WITH, and a derived table's outer reads", () => {
  const nested = `with outer_cte as (
    with inner_cte as (select * from orders)
    select * from inner_cte i where exists (select 1 from payments p where p.order_id = i.id)
)
select * from outer_cte`;
  const [exists] = subqueries(nested);
  assert.equal(subqueries(nested).length, 1, "a nested CTE's body is not a subquery");
  assert.match(crossed(subqueryQuery(nested, exists.start)), /^with inner_cte as \(select \* from orders\)\nselect 1 from inner_cte i, payments p/);

  const derived = `with x as (
    select * from orders o, (select * from payments p where p.order_id = o.id) pay
    where exists (select 1 from refunds r where r.id = pay.id)
) select * from x`;
  const [table, correlated] = subqueries(derived);
  assert.equal(crossed(subqueryQuery(derived, table.start)), "select * from orders o, payments p where p.order_id = o.id");
  assert.match(crossed(subqueryQuery(derived, correlated.start)), /^select 1 from orders o,\s+\(select \* from payments p where p\.order_id = o\.id\) pay,\s+refunds r/);
});

test("a subquery's own WITH is not hoisted twice", () => {
  const sql = `with x as (
    select * from orders o
    where exists (with q as (select 1 id) select 1 from q where q.id = o.id)
) select * from x`;
  const [sub] = subqueries(sql);
  const q = subqueryQuery(sql, sub.start);
  assert.equal(crossed(q).match(/with q as/g)?.length, 1, "one WITH q");
  assert.equal(crossed(q), "with q as (select 1 id) select 1 from orders o, q where q.id = o.id");

  const derived = "select * from (with q as (select 1 id) select * from q) z";
  const [table] = subqueries(derived);
  assert.equal(subqueryQuery(derived, table.start), "with q as (select 1 id) select * from q");
});

const UNIONED = `with ea_entity_versions as (select * from {{ ref('ea') }}),
eg_entity_versions as (select * from {{ ref('eg') }}),
unified_boundaries as (
    select __entity_key, cast(dbt_valid_from as timestamp_ntz) as valid_from
    from ea_entity_versions
    where dbt_valid_from is not null

    union

    select __entity_key, cast(dbt_valid_to as timestamp_ntz)
    from ea_entity_versions
    where dbt_valid_to is not null

    UNION ALL

    select __entity_key, cast(dbt_valid_from as timestamp_ntz)
    from eg_entity_versions
    where dbt_valid_from is not null
    order by 2
),
later as (select * from unified_boundaries)
select * from later
`;

test("finds each branch of a UNION, without the ORDER BY of the whole set", () => {
  const found = branches(UNIONED);
  assert.equal(found.length, 3);
  assert.ok(found.every((b) => b.cte === 2));
  assert.ok(UNIONED.slice(found[0].start, found[0].end).endsWith("where dbt_valid_from is not null"));
  assert.ok(UNIONED.slice(found[2].start, found[2].end).endsWith("where dbt_valid_from is not null"), "order by 2 left out");
  assert.deepEqual(branches("select 1 from a"), [], "a single select has no branches");
});

test("a branch previews with the CTEs before its own, not the ones after", () => {
  const second = branches(UNIONED)[1];
  const q = branchQuery(UNIONED, second.start);
  assert.ok(q.startsWith("with ea_entity_versions as (select * from {{ ref('ea') }}),\neg_entity_versions as"));
  assert.ok(!q.includes("unified_boundaries as ("), "does not run the CTE that holds it");
  assert.ok(!q.includes("later"));
  assert.ok(q.endsWith("select __entity_key, cast(dbt_valid_to as timestamp_ntz)\n    from ea_entity_versions\n    where dbt_valid_to is not null"));
});

test("branches in the final query, a nested WITH, a subquery, and other set operations", () => {
  const final = "{{ config(materialized='table') }}\nselect 1 a from x union all by name select 2 a from y;";
  const [a, b] = branches(final);
  assert.equal(branchQuery(final, a.start), "{{ config(materialized='table') }}\nselect 1 a from x");
  assert.equal(branchQuery(final, b.start), "{{ config(materialized='table') }}\nselect 2 a from y");

  const nested = "with c as (with i as (select 1 v) select v from i except select 2) select * from c";
  const [first] = branches(nested);
  assert.equal(branchQuery(nested, first.start), "with i as (select 1 v)\nselect v from i");

  const sub = "select * from t where id in (select id from a intersect select id from b) limit 5";
  assert.deepEqual(branches(sub).map((x) => sub.slice(x.start, x.end)), ["select id from a", "select id from b"]);

  const wrapped = "(select 1) union (select 2)";
  assert.deepEqual(branches(wrapped), [], "a parenthesized branch is a subquery");

  const window = "select row_number() over (order by x) from a union select 1 from b order by 1";
  assert.equal(window.slice(branches(window)[1].start, branches(window)[1].end), "select 1 from b");
});

test("a correlated branch previews with the outer relation it reads", () => {
  const sql = "select * from orders o where exists (select 1 from a where a.id = o.id union all select 1 from b where b.id = o.id)";
  const [, second] = branches(sql);
  assert.equal(crossed(branchQuery(sql, second.start)), "select 1 from orders o, b where b.id = o.id");
});

const NESTED = `{{ config(materialized='table') }}
with snapshots as (select * from {{ ref('snap') }}),
entity_versions as (

    with
    entity_tuples as (
        select * from snapshots
    ),

    ea_entity_versions as (
        select * from entity_tuples where kind = 'ea'
    ),

    unified_boundaries as (
        select * from ea_entity_versions
    )

    select * from unified_boundaries
),
later as (select * from entity_versions)
select * from later
`;

test("finds CTEs inside another CTE's WITH, with the names holding them", () => {
  assert.deepEqual(
    nestedCtes(NESTED).map((c) => [c.path.join("."), c.name, NESTED.slice(c.start, c.end)]),
    [
      ["entity_versions", "entity_tuples", "entity_tuples"],
      ["entity_versions", "ea_entity_versions", "ea_entity_versions"],
      ["entity_versions", "unified_boundaries", "unified_boundaries"],
    ],
  );
  assert.deepEqual(parse(NESTED).ctes.map((c) => c.name), ["snapshots", "entity_versions", "later"], "top level unchanged");
  const deep = "with a as (with b as (with c as (select 1 x) select * from c) select * from b) select * from a";
  assert.deepEqual(nestedCtes(deep).map((c) => [c.path, c.name]), [[["a"], "b"], [["a", "b"], "c"]]);
});

test("a nested CTE previews inside its holder, so names keep their scope", () => {
  const q = cteQuery(NESTED, "EA_ENTITY_VERSIONS", ["entity_versions"]);
  assert.ok(q.startsWith("{{ config(materialized='table') }}\nwith snapshots as"), "keeps the text before the WITH");
  assert.ok(q.endsWith("select * from entity_tuples where kind = 'ea'\n    )\nselect * from ea_entity_versions)\nselect * from entity_versions"));
  assert.ok(!q.includes("unified_boundaries"), "stops at the CTE");
  assert.ok(!q.includes("later"));
  const deep = "with a as (with b as (with c as (select 1 x), d as (select 2) select * from c) select * from b) select * from a";
  assert.equal(cteQuery(deep, "c", ["a", "b"]), "with a as (with b as (with c as (select 1 x)\nselect * from c)\nselect * from b)\nselect * from a");
  assert.throws(() => cteQuery(NESTED, "entity_tuples"), /No CTE named entity_tuples/);
  assert.throws(() => cteQuery(NESTED, "nope", ["entity_versions"]), /No CTE named entity_versions\.nope/);
});

test("compareCtes lists nested CTEs under their holder", () => {
  const right = NESTED.replace("where kind = 'ea'", "where kind = 'EA'");
  const top = compareCtes(NESTED, right);
  assert.deepEqual(top.map((s) => [s.name, s.status]), [
    ["snapshots", "same"],
    ["entity_versions", "changed"],
    ["later", "affected"],
    [undefined, "affected"],
  ]);
  assert.deepEqual(top[1].nested?.map((s) => [s.name, s.status]), [
    ["entity_tuples", "same"],
    ["ea_entity_versions", "changed"],
    ["unified_boundaries", "affected"],
  ]);

  // A change above the holder reaches the inner CTEs that read it.
  const outer = NESTED.replace("ref('snap')", "ref('snap_v2')");
  assert.deepEqual(compareCtes(NESTED, outer)[1].nested?.map((s) => s.status), ["affected", "affected", "affected"]);

  // A new holder's inner CTEs are new; a removed one's are removed.
  const added = compareCtes("with x as (select 1) select * from x", "with x as (select 1), y as (with i as (select 2) select * from i) select * from y");
  assert.deepEqual(added[1], { name: "y", status: "added", nested: [{ name: "i", status: "added" }] });
  const removed = compareCtes("with y as (with i as (select 2) select * from i) select 1", "select 1");
  assert.deepEqual(removed[0], { name: "y", status: "removed", nested: [{ name: "i", status: "removed" }] });
});

test("a union branch and a subquery inside a nested CTE still preview", () => {
  const sql = `with h as (
    with i as (select 1 id union all select 2 id),
    j as (select * from i where exists (select 1 from t where t.id = i.id))
    select * from j
) select * from h`;
  const [, second] = branches(sql);
  assert.equal(branchQuery(sql, second.start), "select 2 id");
  const [sub] = subqueries(sql);
  assert.match(crossed(subqueryQuery(sql, sub.start)), /select 1 from i, t where t\.id = i\.id$/);
});

test("compareCtes: changed, added, removed, and affected downstream", () => {
  const left = `with a as (select 1 x), b as (select * from a), c as (select 2 y), gone as (select 3)
select * from b`;
  const right = `with a as (select   1 x  ), b as (select * from A), c as (select 22 y), d as (select * from c), e as (select 1)
select * from b;`;
  assert.deepEqual(compareCtes(left, right), [
    { name: "a", status: "same" }, // whitespace only
    { name: "b", status: "changed" }, // a -> A is a text change, even though Snowflake reads it the same
    { name: "c", status: "changed" },
    { name: "d", status: "added" },
    { name: "e", status: "added" },
    { name: "gone", status: "removed" },
    { status: "affected" }, // same final select, but it reads b
  ]);
});

test("compareCtes: only a relation in FROM or JOIN reads a CTE, not a column of the same name", () => {
  const status = (body: string) => {
    const sql = (v: number) => `with changed_cte as (select ${v} as value), summary as (${body}) select 1`;
    return compareCtes(sql(1), sql(2))[1].status;
  };
  assert.equal(status("select changed_cte, t.changed_cte from source_rows t where changed_cte is distinct from 0"), "same");
  assert.equal(status("select schema.changed_cte.x from schema.changed_cte"), "same");
  assert.equal(status("select * from changed_cte"), "affected");
  assert.equal(status('select * from t left join "CHANGED_CTE" c on c.id = t.id'), "same", "a quoted name is case-sensitive");
  assert.equal(status("select * from t left outer join CHANGED_CTE c on c.id = t.id"), "affected");
  assert.equal(status("select * from t, changed_cte"), "affected");
  assert.equal(status("select * from t where id in (select id from changed_cte)"), "affected");
  assert.equal(status("select * from (select * from changed_cte) x"), "affected");
  assert.equal(status("with inner_cte as (select * from changed_cte) select * from inner_cte"), "affected");
});

test("compareCtes: whitespace and punctuation inside a string or quoted name count; outside, only formatting", () => {
  const statuses = (a: string, b: string) => compareCtes(`with a as (select ${a} as label) select * from a`, `with a as (select ${b} as label) select * from a`).map((s) => s.status);
  assert.deepEqual(statuses("'a  b'", "'a b'"), ["changed", "affected"]);
  assert.deepEqual(statuses("'a , b'", "'a,b'"), ["changed", "affected"]);
  assert.deepEqual(statuses("'x' || \"my  col\"", "'x' || \"my col\""), ["changed", "affected"]);
  assert.deepEqual(statuses("concat( 'a b' ,  x )", "concat('a b', x)"), ["same", "same"]);
});

test("compareCtes: a {% set %} before WITH that changed marks what uses it affected", () => {
  const sql = (cutoff: number, label = "a") =>
    `{% set cutoff = ${cutoff} %}\n{% set label %}{{ "${label}" }}{% endset %}\n` +
    "with orders as (select {{ cutoff }} as n), totals as (select * from orders), tags as (select {{ label }} as tag)\nselect * from tags";
  const statuses = (l: string, r: string) => compareCtes(l, r).map((s) => s.status);
  assert.deepEqual(statuses(sql(1), sql(2)), ["affected", "affected", "same", "same"]);
  assert.deepEqual(statuses(sql(1), sql(1, "b")), ["same", "same", "affected", "affected"]);
  assert.deepEqual(compareCtes(sql(1), sql(1)).at(-1), { status: "same" });
  assert.equal(compareCtes(sql(1), sql(2)).at(-1)?.jinjaChanged, true);
  // No variable to follow: the summary still says the Jinja changed.
  const config = (v: number) => `{{ config(alias='t${v}') }} with x as (select 1) select * from x`;
  assert.deepEqual(compareCtes(config(1), config(2)), [{ name: "x", status: "same" }, { status: "same", jinjaChanged: true }]);
});

test("compareCtes: SQL moved into or out of a line comment counts; reindenting around a comment doesn't", () => {
  const sql = (body: string) => `with sales as (\n${body}\n), report as (select * from sales)\nselect * from report`;
  const statuses = (a: string, b: string) => compareCtes(sql(a), sql(b)).map((s) => s.status);
  // `+ 5` on its own line runs; on the comment's line it doesn't: 15 rows become 10.
  assert.deepEqual(statuses("  select 10 -- adjustment\n   + 5", "  select 10 -- adjustment + 5"), ["changed", "affected", "affected"]);
  assert.deepEqual(statuses("  select 10\n  # BigQuery note\n  + 5", "  select 10\n  # BigQuery note + 5"), ["changed", "affected", "affected"]);
  assert.deepEqual(statuses("  select 10 -- adjustment\n   + 5", "      select 10    -- adjustment   \n + 5"), ["same", "same", "same"]);
});

test("compareCtes: spacing inside a string in a {% set %} before WITH counts; around the tag's words, it doesn't", () => {
  const sql = (set: string) => `${set}\nwith labeled as (select '{{ label }}' as label) select * from labeled`;
  assert.deepEqual(compareCtes(sql("{% set label = 'a b' %}"), sql("{% set label = 'a  b' %}")), [
    { name: "labeled", status: "affected" },
    { status: "affected", jinjaChanged: true },
  ]);
  assert.deepEqual(compareCtes(sql("{% set label = 'a b' %}"), sql("{%  set  label =  'a b'  %}")), [
    { name: "labeled", status: "same" },
    { status: "same" },
  ]);
});

test("compareCtes: a {% set %} computed from a changed one changes too, so whatever uses it is affected", () => {
  const sql = (base: number) =>
    `{% set base = ${base} %}\n{%- set threshold = base + 1 -%}\n{% set label %}x{{ threshold }}{% endset %}\n` +
    "with totals as (select {{ threshold }} as amount), tagged as (select '{{ label }}' as l), other as (select 2 as x)\nselect * from totals";
  assert.deepEqual(compareCtes(sql(1), sql(5)), [
    { name: "totals", status: "affected" },
    { name: "tagged", status: "affected" },
    { name: "other", status: "same" },
    { status: "affected", jinjaChanged: true },
  ]);
  assert.deepEqual(compareCtes(sql(1), sql(1)).map((s) => s.status), ["same", "same", "same", "same"]);
  // A name that only contains the changed one's name doesn't read it.
  const own = (base: number) => `{% set base = ${base} %}{% set baseline = 3 %}\nwith t as (select {{ baseline }} as b) select * from t`;
  assert.deepEqual(compareCtes(own(1), own(2)).map((s) => s.status), ["same", "same"]);
});

test("compareCtes: a quoted name in a Jinja expression is a string, not a read of that variable", () => {
  const statuses = (a: string, b: string) => compareCtes(a, b).map((s) => s.status);
  const sql = (region: number, label: string) =>
    `{% set region = ${region} %}\n{% set label = ${label} %}\nwith report as (select '{{ label }}' as v) select * from report`;
  assert.deepEqual(compareCtes(sql(1, "'region'"), sql(2, "'region'")), [
    { name: "report", status: "same" },
    { status: "same", jinjaChanged: true },
  ]);
  assert.deepEqual(statuses(sql(1, '"region"'), sql(2, '"region"')), ["same", "same"]);
  // Unquoted, it reads the variable, and so does a multi-step chain.
  assert.deepEqual(statuses(sql(1, "region"), sql(2, "region")), ["affected", "affected"]);
  assert.deepEqual(statuses(sql(1, "'x' ~ region ~ 'region'"), sql(2, "'x' ~ region ~ 'region'")), ["affected", "affected"]);
  // A tag in the CTE itself that quotes the name doesn't read it either.
  const own = (region: number) => `{% set region = ${region} %}\nwith report as (select {{ 'region' }} as v) select * from report`;
  assert.deepEqual(statuses(own(1), own(2)), ["same", "same"]);
});

test("compareCtes: a CTE named like a clause word (sample, model, start, sort) is read where a relation goes", () => {
  const statuses = (a: string, b: string) => compareCtes(a, b).map((s) => s.status);
  for (const name of ["sample", "model", "start", "sort", "cluster", "pivot"]) {
    const sql = (v: number) => `with ${name} as (select ${v} as id), report as (select * from ${name}) select * from report`;
    assert.deepEqual(statuses(sql(1), sql(3)), ["changed", "affected", "affected"], name);
  }
  const joined = (v: number) => `with sample as (select ${v} as id), o as (select 1 as id), r as (select * from o join sample s on s.id = o.id) select * from r`;
  assert.deepEqual(statuses(joined(1), joined(2)), ["changed", "same", "affected", "affected"]);
  // After a relation, SAMPLE is still Snowflake's clause, not an alias or a table.
  const sampled = (v: number) => `with t as (select ${v} as a), sample as (select 9), r as (select * from t sample (10)) select * from r`;
  assert.deepEqual(statuses(sampled(1), sampled(2)), ["changed", "same", "affected", "affected"]);
});

test("compareCtes: an unchanged CTE reading a removed one is affected; no CTEs compares the whole text", () => {
  assert.deepEqual(compareCtes("with a as (select 1), b as (select * from a) select * from b", "with b as (select * from a) select * from b"), [
    { name: "b", status: "affected" },
    { name: "a", status: "removed" },
    { status: "affected" },
  ]);
  assert.deepEqual(compareCtes("select 1", "select  1;"), [{ status: "same" }]);
  assert.deepEqual(compareCtes("select 1", "select 2"), [{ status: "changed" }]);
});

test("a string ending in a backslash, as DuckDB and Postgres allow, does not hide the CTEs", () => {
  const sql = "with files as (select split_part(path, '\\', -1) as file_name from raw_files),\nfinal as (select * from files)\nselect * from final";
  assert.deepEqual(names(sql), ["files", "final"]);
  // Another string later in the model: the escaping reading would close the first string at that one's quote.
  const later = "with files as (\n  select split_part(path, '\\', -1) as file_name from raw_files\n),\nfinal as (select * from files where file_name <> 'README.md')\nselect * from final";
  assert.deepEqual(names(later), ["files", "final"]);
  assert.equal(cteQuery(later, "files"), "with files as (\n  select split_part(path, '\\', -1) as file_name from raw_files\n)\nselect * from files");
  assert.deepEqual(names("with a as (select '\\' as sep, 'x' as y from t), b as (select * from a) select * from b"), ["a", "b"]);
});

test("a backslash escape inside a string still works", () => {
  assert.deepEqual(names("with a as (select 'it\\'s' as x), b as (select 'y' as y) select * from b"), ["a", "b"]);
  assert.deepEqual(names("with a as (select '\\'' as q, 'y' as y), b as (select 1) select * from b"), ["a", "b"], "an escaped quote alone");
});

test("`//` between numbers or columns is integer division, not a comment", () => {
  const sql = "with p as (select (amount // 100) as dollars from payments), final as (select * from p) select * from final";
  assert.deepEqual(names(sql), ["p", "final"]);
});

test("`//` before a column is DuckDB integer division", () => {
  const sql = "with sales as (select 9 as units, 2 as pack), boxes as (select units // pack as n from sales) select * from boxes";
  assert.deepEqual(names(sql), ["sales", "boxes"]);
  assert.match(cteQuery(sql, "boxes"), /select units \/\/ pack as n from sales/);
});

test("`//` after a call's or an expression's `)` is DuckDB integer division", () => {
  const sql = "with a as (select sum(x) // count(*) as h from t), b as (select * from a) select * from b";
  assert.deepEqual(names(sql), ["a", "b"]);
  assert.equal(cteQuery(sql, "a"), "with a as (select sum(x) // count(*) as h from t)\nselect * from a");
  assert.deepEqual(names("with a as (select (x + y) // z as h from t), b as (select * from a) select * from b"), ["a", "b"]);
  assert.deepEqual(names("with a as materialized (select max(x) // n as h from t), b as (select * from a) select * from b"), ["a", "b"]);
  // A comment after a CTE's body stays a comment, column list or not, materialized or not.
  assert.deepEqual(names("with a (x) as (select 1) // first CTE\n, b as not materialized (select 2) // second\nselect * from b"), ["a", "b"]);
});

test("a `//` comment still hides what follows it", () => {
  assert.deepEqual(names("with a as (select 1 // it's (one)\n), b as (select 2) select * from b"), ["a", "b"]);
  // Starts with a number but leaves a ( open: a comment.
  assert.deepEqual(names("with prices as (\n  select 42 as amount // 2026 migration (temporary\n), final as (select * from prices)\nselect * from final"), ["prices", "final"]);
  // A word after a CTE's closing ) is a comment, not a divisor.
  assert.deepEqual(names("with a as (select 1) // first CTE\n, b as (select 2) select * from b"), ["a", "b"]);
});

test("a BigQuery # comment holding a quote does not open a string", () => {
  const sql = "with a as (\n  select id, # don't (keep)\n  name\n  from t\n), b as (select * from a) select * from b";
  assert.deepEqual(names(sql), ["a", "b"]);
  // After an expression, where `#` could be Postgres XOR: a quote or `(` left open on the rest of the line makes it a comment.
  const trailing = "with orders as (\n  select * from {{ ref('stg_orders') }}\n  where status != 'cancelled'  # don't count cancelled orders\n),\npaid as (select * from orders where status = 'paid'),\nfinal as (select * from paid)\nselect * from final";
  assert.deepEqual(names(trailing), ["orders", "paid", "final"]);
  assert.deepEqual(
    compareCtes(trailing, trailing.replace("'paid'", "'settled'")).map((c) => c.status),
    ["same", "changed", "affected", "affected"],
  );
  assert.deepEqual(names("with a as (select amount  # customer's amount (pre-tax\n  from t), b as (select 1) select * from b"), ["a", "b"]);
  assert.deepEqual(names("with a as (select x # y as z from t), b as (select 1) select * from b"), ["a", "b"], "XOR stays an operator");
});

test("a branch ending in a string literal keeps it", () => {
  const sql = "select 'old' union all select 'new'";
  const [a, b] = branches(sql);
  assert.equal(branchQuery(sql, a.start), "select 'old'");
  assert.equal(branchQuery(sql, b.start), "select 'new'");

  const filtered = "select a from t where k = 'x' union all select a from u where k = 'y' order by 1";
  const [c, d] = branches(filtered);
  assert.equal(branchQuery(filtered, c.start), "select a from t where k = 'x'");
  assert.equal(branchQuery(filtered, d.start), "select a from u where k = 'y'", "the set-wide ORDER BY stays out");
});

test("BigQuery SELECT * EXCEPT (cols) is a projection, not a set operation", () => {
  const star = "select * except (internal_id) from sales";
  assert.deepEqual(branches(star), []);

  const both = "select * except (internal_id) from a union all select * except (internal_id) from b";
  const [x, y] = branches(both);
  assert.equal(branches(both).length, 2);
  assert.equal(branchQuery(both, x.start), "select * except (internal_id) from a");
  assert.equal(branchQuery(both, y.start), "select * except (internal_id) from b");

  const real = "select a from x except distinct select a from y";
  assert.equal(branches(real).length, 2, "a genuine EXCEPT DISTINCT still splits");
});

test("a branch ending in a dollar-quoted string keeps it", () => {
  const sql = "select $$old$$ union all select $$new$$";
  const [a, b] = branches(sql);
  assert.equal(branchQuery(sql, a.start), "select $$old$$");
  assert.equal(branchQuery(sql, b.start), "select $$new$$");

  const tricky = "select $$a union all (b$$ union all select $$c)$$";
  const [c, d] = branches(tricky);
  assert.equal(branchQuery(tricky, c.start), "select $$a union all (b$$");
  assert.equal(branchQuery(tricky, d.start), "select $$c)$$");
});

test("parse: a {% set %}, {% call %} or {% macro %} block before WITH is Jinja, not the model's SQL", () => {
  const body = "with payments as (select * from {{ ref('stg_payments') }}), pivoted as (select * from payments)\nselect * from pivoted";
  const heads = [
    "{% set q %}\nselect distinct method from {{ ref('raw') }} order by 1\n{% endset %}\n{% set results = run_query(q) %}\n",
    "{%- set q -%}select count(*) from {{ ref('raw') }} where x = '{{ var(\"x\") }}'{%- endset -%}\n",
    "{% call statement('m', fetch_result=True) %}select (1){% endcall %}\n",
    "{% macro cols() %}{% set inner %}select 1{% endset %}a, b{% endmacro %}\n",
  ];
  for (const head of heads) {
    const sql = head + body;
    assert.deepEqual(parse(sql).ctes.map((c) => c.name), ["payments", "pivoted"], head);
    assert.equal(cteQuery(sql, "payments"), `${head}with payments as (select * from {{ ref('stg_payments') }})\nselect * from payments`);
    assert.deepEqual(subqueries(sql), [], head);
  }
  // An open set block stays open: the CTE cut inside it still gets its closer.
  assert.equal(jinjaClosers("{% set q %}select 1"), "\n{% endset %}");
});

test("parse: a {% call %} block that outputs its body keeps the model's CTEs; statement and set_sql_header stay silent", () => {
  const sql = "{% call emit() %}\nwith orders as (select 1 as id)\nselect * from orders\n{% endcall %}\n";
  assert.deepEqual(parse(sql).ctes.map((c) => c.name), ["orders"]);
  assert.equal(cteQuery(sql, "orders"), "{% call emit() %}\nwith orders as (select 1 as id)\nselect * from orders\n{% endcall %}");
  // A macro that wraps its caller in SQL gets the whole preview query as its caller, so the SELECT stays in the CTE's scope.
  const wrapped = "{% macro wrap() %}select * from ({{ caller() }}) as wrapped{% endmacro %}\n{% call wrap() %}with orders as (select 1 as id) select * from orders{% endcall %}";
  assert.equal(
    cteQuery(wrapped, "orders"),
    "{% macro wrap() %}select * from ({{ caller() }}) as wrapped{% endmacro %}\n{% call wrap() %}with orders as (select 1 as id)\nselect * from orders\n{% endcall %}",
  );
  // A block opened inside the call still closes before the SELECT.
  assert.equal(
    cteQuery("{% call emit() %}{% if x %}with a as (select 1){% endif %} select * from a{% endcall %}", "a"),
    "{% call emit() %}{% if x %}with a as (select 1)\n{% endif %}\nselect * from a\n{% endcall %}",
  );
  const body = "\nwith a as (select 1) select * from a";
  for (const head of [
    "{% call statement('m', fetch_result=True) %}with x as (select 1) select * from x{% endcall %}",
    "{%- call set_sql_header(config) -%}create temp function f() as (1);{%- endcall %}",
    "{% call adapter.dispatch('x')() %}{% endcall %}{% call noop_statement('main', 'ok') %}select 1{% endcall %}",
  ]) {
    assert.deepEqual(parse(head + body).ctes.map((c) => c.name), ["a"], head);
  }
});

test("parse: a Jinja tag ends at its own }} or %}, not at a nested dict's closing braces or one inside a string", () => {
  const body = "\nwith orders as (select * from {{ ref('stg_orders') }})\nselect * from orders";
  const heads = [
    "{{ config(materialized='table', meta={'owner': {'team': 'finance'}}) }}",
    "{{ config(partition_by={'field': 'id', 'data_type': 'int64', 'range': {'start': 0, 'end': 100, 'interval': 10}}) }}",
    "{{ config(alias='a}}b', tags=[\"x%}\"]) }}",
    "{% set m = {'a': {'b': 1}} %}",
  ];
  for (const head of heads) {
    const sql = head + body;
    assert.deepEqual(parse(sql).ctes.map((c) => c.name), ["orders"], head);
    assert.equal(cteQuery(sql, "orders"), `${head}\nwith orders as (select * from {{ ref('stg_orders') }})\nselect * from orders`);
  }
});

test("parse leaves out a CTE whose name a Jinja expression writes, and keeps the CTEs after it", () => {
  const loop = (name: string) =>
    `with orders as (select * from {{ ref('stg_orders') }}),\n{% for status in ['placed', 'shipped'] %}\n${name} as (select * from orders where status = '{{ status }}'),\n{% endfor %}\nfinal as (select * from placed_orders)\nselect * from final`;
  for (const name of ["{{ status }}_orders", "orders_{{ status }}", "{{ status }}", "{{- status -}}_orders", "pre_{{ status }}_post"]) {
    assert.deepEqual(names(loop(name)), ["orders", "final"], name);
  }
  // A macro that writes CTEs, then a CTE of the model's own: only the expression touching a name makes it Jinja's.
  assert.deepEqual(names("with\n{{ my_ctes() }}\nfinal as (select 1)\nselect * from final"), ["final"]);
});

test("a long model's sidebar and CodeLens take time in step with its length, not its square", () => {
  // 80 CTEs of 100 columns each, about 8,500 lines, each reading the one before; the right side changes CTE 3.
  const model = (changed: number) =>
    "with " +
    Array.from({ length: 80 }, (_, i) => {
      const cols = Array.from({ length: 100 }, (_, j) => `        coalesce(a.col_${j}, 'n/a')${i === changed && !j ? " || 'x'" : ""} as col_${j}`).join(",\n");
      return `c${i} as (\n    select\n${cols}\n    from ${i ? `c${i - 1}` : "{{ ref('stg_orders') }}"} a\n    where a.col_1 is not null\n)`;
    }).join(",\n\n") +
    "\nselect * from c79";
  const [left, right] = [model(-1), model(3)];
  const start = performance.now();
  const statuses = compareCtes(left, right);
  parse(right);
  nestedCtes(right);
  subqueries(right);
  branches(right);
  const ms = performance.now() - start;
  assert.equal(statuses.filter((s) => s.status === "changed").length, 1);
  assert.equal(statuses.filter((s) => s.status === "affected").length, 77);
  // Re-read once per CTE, subquery and branch, this took over 4 s on a laptop; read once, about 0.5 s (1.1 s on CI).
  assert.ok(ms < 3000, `took ${Math.round(ms)} ms`);
});

test("a branch of a UNION in a {% if %} block previews without half of the block", () => {
  const sql = "select a from t where k = 1\n{% if var('more', true) %}\nunion all\nselect a from u where k = 2\n{% endif %}";
  const [a, b] = branches(sql);
  assert.equal(branchQuery(sql, a.start), "select a from t where k = 1");
  assert.equal(branchQuery(sql, b.start), "select a from u where k = 2");
  const inCte = "with p as (\n  select a from t\n  {%- if x %}\n  union all\n  select a from u\n  {% else %}\n  union all\n  select a from v\n  {% endif -%}\n)\nselect * from p";
  assert.deepEqual(branches(inCte).map((x) => inCte.slice(x.start, x.end)), ["select a from t", "select a from u", "select a from v"]);
  const whole = "select a from t union all select a from u {% if x %} where k = 1 {% endif %}";
  assert.equal(branchQuery(whole, branches(whole)[1].start), "select a from u {% if x %} where k = 1 {% endif %}", "a block within the branch stays whole");
});

test("a subquery or branch after a CTE in a {% if %} block closes the block before its query", () => {
  const sql = "with a as (select 1 as x),\n{% if true %}\nb as (select * from a),\n{% endif %}\nc as (select x from (select * from a) s union all select 2)\nselect * from c";
  const [sub] = subqueries(sql);
  assert.equal(subqueryQuery(sql, sub.start), "with a as (select 1 as x),\n{% if true %}\nb as (select * from a)\n{% endif %}\nselect * from a");
  const [, second] = branches(sql);
  assert.equal(branchQuery(sql, second.start), "with a as (select 1 as x),\n{% if true %}\nb as (select * from a)\n{% endif %}\nselect 2");
});

test("compareCtes: a {% set %} between CTEs that changed marks what uses it affected", () => {
  const sql = (v: number) => `with a as (select 0),\n{% set v = ${v} %}\nb as (select {{ v }} as x), c as (select 1)\nselect * from b`;
  assert.deepEqual(compareCtes(sql(1), sql(2)), [
    { name: "a", status: "same" },
    { name: "b", status: "affected" },
    { name: "c", status: "same" },
    { status: "affected" },
  ]);
  assert.deepEqual(compareCtes(sql(1), sql(1)).map((s) => s.status), ["same", "same", "same", "same"]);
  // Set in one CTE, used in another: the one that sets it changed, the one that uses it is affected.
  const inBody = (v: number) => `with a as ({% set v = ${v} %}select 0), b as (select {{ v }} as x)\nselect * from b`;
  assert.deepEqual(compareCtes(inBody(1), inBody(2)).map((s) => s.status), ["changed", "affected", "affected"]);
});

test("a BigQuery double-quoted string with an escaped quote does not hide the CTEs", () => {
  const sql = 'with events as (select replace(name, "\\"", "") as clean from {{ source(\'app\', \'events\') }}),\nfinal as (select * from events)\nselect * from final';
  assert.deepEqual(names(sql), ["events", "final"]);
  assert.equal(cteQuery(sql, "events"), 'with events as (select replace(name, "\\"", "") as clean from {{ source(\'app\', \'events\') }})\nselect * from events');
  const regex = 'with a as (select regexp_extract(payload, "\\"user_id\\":\\"([^\\"]+)\\"") as id from t), b as (select * from a)\nselect * from b';
  assert.deepEqual(names(regex), ["a", "b"]);
  // A Snowflake or DuckDB name ending in a backslash, followed by SQL, still closes at its quote.
  assert.deepEqual(names('with "dir\\" as (select 1), b as (select * from "dir\\") select * from b'), ['"dir\\"', "b"]);
});

test("a CTE named with a non-ASCII letter is found, with the CTEs after it", () => {
  const sql = "with commandes as (select 1 as id),\nmontant_é as (select id from commandes),\nπ as (select * from montant_é),\nfinal as (select * from π)\nselect * from final";
  assert.deepEqual(names(sql), ["commandes", "montant_é", "π", "final"]);
  assert.equal(cteQuery(sql, "MONTANT_É"), "with commandes as (select 1 as id),\nmontant_é as (select id from commandes)\nselect * from montant_é");
  assert.deepEqual(subqueries(sql), []);
  // A changed CTE with such a name marks the CTEs that read it.
  const v2 = sql.replace("select 1 as id", "select 2 as id");
  assert.deepEqual(compareCtes(sql, v2).map((s) => s.status), ["changed", "affected", "affected", "affected", "affected"]);
});

test("a BigQuery triple-quoted string with a lone quote does not hide the CTEs", () => {
  const sql = "with orders as (\n    select order_id, '''Customer's first order''' as label from {{ ref('stg_orders') }}\n),\nfinal as (\n    select * from orders\n)\nselect * from final";
  assert.deepEqual(names(sql), ["orders", "final"]);
  assert.equal(cteQuery(sql, "orders"), "with orders as (\n    select order_id, '''Customer's first order''' as label from {{ ref('stg_orders') }}\n)\nselect * from orders");
  assert.deepEqual(names("with a as (select regexp_extract(x, r'''don't (\\w+)''') as w from t), b as (select * from a) select * from b"), ["a", "b"]);
  assert.deepEqual(names('with a as (select """say "hi (now""" as s), b as (select * from a) select * from b'), ["a", "b"]);
  // A doubled quote in standard SQL still reads as one: '''' is a string holding a quote.
  assert.deepEqual(names("with a as (select '''' || name || '''' as q, '''x''' as y from t), b as (select * from a) select * from b"), ["a", "b"]);
  assert.deepEqual(names("with a as (select replace(name, '''', '') as n from t), b as (select * from a) select * from b"), ["a", "b"]);
});

test("a branch or subquery keeps the {% set %} and the {% for %} CTEs between the CTEs before it", () => {
  const set = "with p as (select * from t),\n{% set wanted = 'fail' %}\nf as (select a from p where s = '{{ wanted }}' union all select a from p)\nselect * from f";
  assert.equal(branchQuery(set, branches(set)[0].start), "with p as (select * from t)\n{% set wanted = 'fail' %}\nselect a from p where s = '{{ wanted }}'");
  const loop =
    "with b as (select * from t),\n{% for s in ['x', 'y'] %}\n{{ s }}_b as (select a from b where s = '{{ s }}'),\n{% endfor %}\nu as (select a from x_b union all select a from y_b)\nselect * from u";
  assert.equal(
    branchQuery(loop, branches(loop)[1].start),
    "with b as (select * from t),\n{% for s in ['x', 'y'] %}\n{{ s }}_b as (select a from b where s = '{{ s }}'),\n{% endfor %}\n__cte_diff_end as (select 1)\nselect a from y_b",
    "the loop's own comma can't be cut, so a placeholder CTE ends the WITH",
  );
  const first = "with {% set n = 2 %}\na as (select x from (select {{ n }} as x) s)\nselect * from a";
  assert.equal(subqueryQuery(first, subqueries(first)[0].start), "{% set n = 2 %}\nselect {{ n }} as x");
  const last = "with a as (select 1 v),\n{% for s in ['x', 'y'] %}\n{{ s }}_a as (select v from a){% if not loop.last %},{% endif %}\n{% endfor %}\nselect * from t where v in (select v from x_a)";
  assert.equal(
    subqueryQuery(last, subqueries(last).at(-1)!.start),
    "with a as (select 1 v),\n{% for s in ['x', 'y'] %}\n{{ s }}_a as (select v from a){% if not loop.last %},{% endif %}\n{% endfor %}\nselect v from x_a",
  );
});

test("compareCtes: a change in a CTE a {% for %} loop writes marks the CTEs that read it affected", () => {
  const sql = (where: string, base = "select * from t") =>
    `with base as (${base}),\n{% for s in ['paid', 'open'] %}\n{{ s }}_orders as (select id from base where s = '{{ s }}'${where}),\n{% endfor %}\n` +
    "other as (select 1 from base_orders_x),\nu as (select id from paid_orders union all select id from open_orders)\nselect * from u";
  const names = (l: string, r: string) => compareCtes(l, r).map((c) => `${c.name ?? "query"}:${c.status}`);
  assert.deepEqual(names(sql(""), sql("")), ["base:same", "other:same", "u:same", "query:same"]);
  assert.deepEqual(names(sql(""), sql(" and id > 0")), ["base:same", "other:same", "u:affected", "query:affected"], "a name the loop can't write isn't affected");
  assert.deepEqual(names(sql(""), sql("", "select * from t2")), ["base:changed", "other:same", "u:affected", "query:affected"], "the loop reads base");
  const gone = "with base as (select * from t),\nother as (select 1 from base_orders_x),\nu as (select id from paid_orders union all select id from open_orders)\nselect * from u";
  assert.deepEqual(names(sql(""), gone), ["base:same", "other:same", "u:affected", "query:affected"], "the loop is gone");
});

test("a recursive CTE's branch that reads the CTE itself has no branch preview", () => {
  const sql = "with recursive nums(n) as (\n  select 1\n  union all\n  select n + 1 from nums where n < 3\n)\nselect * from nums";
  assert.deepEqual(branches(sql).map((b) => sql.slice(b.start, b.end)), ["select 1"]);
  const joined = "with recursive tree as (select id from t where parent is null union all select t.id from t join tree on t.parent = tree.id) select * from tree";
  assert.deepEqual(branches(joined).map((b) => joined.slice(b.start, b.end)), ["select id from t where parent is null"]);
  const nested = "with c as (with recursive r as (select 1 n union all select n + 1 from r where n < 3) select * from r) select * from c";
  assert.deepEqual(branches(nested).map((b) => nested.slice(b.start, b.end)), ["select 1 n"]);
  const plain = "with nums as (select 1 n union all select 2 from other) select * from nums";
  assert.equal(branches(plain).length, 2, "a WITH that isn't recursive keeps both");
});
