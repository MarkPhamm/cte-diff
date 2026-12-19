import assert from "node:assert/strict";
import { test } from "node:test";
import { comparisonHtml, errorHtml, rowsHtml, setupHtml, unsupportedHtml } from "../src/results.ts";
import { parseShow } from "../src/query.ts";
import { readComparison } from "../src/query.ts";

test("rowsHtml shows the run's files, target and time under the heading", () => {
  assert.match(rowsHtml("x", [], 100, "orders.sql · target dev · 1.2 s"), /<h2>x<\/h2><p class="meta muted">orders.sql · target dev · 1.2 s<\/p>/);
  assert.doesNotMatch(rowsHtml("x", [], 100), /meta/, "the site's demo passes no meta");
});

test("errorHtml says whether dbt failed or the run never started", () => {
  assert.match(errorHtml("boom"), /<h2 class="bad">dbt failed<\/h2>/);
  assert.match(errorHtml("No dbt_project.yml", "Couldn't run"), /<h2 class="bad">Couldn&#39;t run<\/h2>/);
});

test("unsupportedHtml says what works and links an issue asking for the warehouse", () => {
  const html = unsupportedHtml("postgres", ["BigQuery", "DuckDB", "Redshift", "Snowflake"]);
  assert.match(html, /Comparisons run on BigQuery, DuckDB, Redshift and Snowflake\. <b>▶ Preview<\/b> works on postgres\./);
  assert.match(html, /href="https:\/\/github\.com\/MarkPhamm\/cte-diff\/issues\/new\?title=Compare%20on%20postgres"/);
});

test("comparisonHtml without counts (Redshift) still says whether the sides match", () => {
  assert.match(comparisonHtml("a", { rows: [] }, 100), /Row counts unavailable[\s\S]*No differing rows/);
  assert.match(
    comparisonHtml("a", { rows: [{ side: "left", row: { id: 1 } }] }, 100),
    /Row counts unavailable[\s\S]*The sides differ/,
  );
});

test("comparisonHtml without counts (Redshift) says column names aren't checked, as when one is renamed", () => {
  // `select 7 as old_name` against `select 7 as new_name`: Redshift's EXCEPT matches by position and returns no rows.
  const renamed = comparisonHtml("a", readComparison([]), 100);
  assert.match(renamed, /matched by position, not by name: a renamed column isn't caught[\s\S]*No differing rows/);
  // With 8 on the right, both rows come back under the left side's name, and the sides still differ.
  const changed = comparisonHtml(
    "a",
    readComparison([
      { __cte_diff_side: "left", old_name: 7 },
      { __cte_diff_side: "right", old_name: 8 },
    ]),
    100,
  );
  assert.match(changed, /matched by position[\s\S]*The sides differ/);
  const counted = { counts: { left: 1, right: 1, only_left: 0, only_right: 0 }, rows: [] };
  assert.doesNotMatch(comparisonHtml("a", counted, 100), /matched by position/);
});

test("setupHtml shows dbt debug's output only when it failed", () => {
  assert.match(setupHtml([["Project", "/p"]], true, "noise"), /<th>Project<\/th><td>\/p<\/td>[\s\S]*passed/);
  assert.doesNotMatch(setupHtml([], true, "noise"), /noise/);
  assert.match(setupHtml([], false, "Could not find profile"), /failed[\s\S]*Could not find profile/);
});

test("comparisonHtml lists a changed row as a pair with its changed cell marked", () => {
  const html = comparisonHtml(
    "revenue",
    {
      counts: { left: 4, right: 4, only_left: 1, only_right: 1 },
      rows: [
        { side: "left", row: { customer_id: 1, revenue: 120 } },
        { side: "right", row: { customer_id: 1, revenue: 160 } },
      ],
    },
    100,
  );
  assert.match(html, /The sides differ: 1 changed row\./);
  // The key that pairs the rows starts pinned.
  assert.match(html, /data-pin value="1" checked>pin/);
  assert.doesNotMatch(html, /data-pin value="2" checked/);
  assert.match(html, /matched on customer_id/);
  // data-pair keeps the two versions together when the view is sorted.
  assert.match(html, /<tr class="l" data-pair="0"><td class="side">−<\/td><td class="num">1<\/td><td class="chg num">120<\/td><\/tr>/);
  assert.match(html, /<tr class="r" data-pair="0"><td class="side">\+<\/td><td class="num">1<\/td><td class="chg num">160<\/td><\/tr>/);
});

test("comparisonHtml marks a decimal that differs past a double's 17 digits", () => {
  const html = comparisonHtml(
    "rates",
    readComparison([
      { __side: "counts", __row: '{"left":1,"right":1,"only_left":1,"only_right":1}' },
      { __side: "left", __row: '{"fx_rate":0.123456789012345678,"order_id":1}' },
      { __side: "right", __row: '{"fx_rate":0.123456789012345679,"order_id":1}' },
    ]),
    100,
  );
  assert.match(html, /<td class="chg num">0\.123456789012345678<\/td>/);
  assert.match(html, /<td class="chg num">0\.123456789012345679<\/td>/);
});

test("rowsHtml right-aligns an integer past 2^53 and shows its digits", () => {
  const html = rowsHtml("big", [{ id: "9007199254740993" }, { id: 7 }], 100);
  assert.match(html, /<th tabindex="0" title="Sort" class="num">id<\/th>/);
  assert.match(html, /<td class="num">9007199254740993<\/td>/);
});

test("comparisonHtml says when both sides match", () => {
  const html = comparisonHtml("a", { counts: { left: 2, right: 2, only_left: 0, only_right: 0 }, rows: [] }, 100);
  assert.match(html, /Same distinct rows and the same row count/);
  assert.doesNotMatch(html, /<table/);
});

test("comparisonHtml doesn't claim the same rows when only how often rows repeat may differ", () => {
  // ids (1, 1, 2) against (1, 2, 2): EXCEPT finds nothing either way, and both sides have 3 rows.
  const html = comparisonHtml("ids", { counts: { left: 3, right: 3, only_left: 0, only_right: 0 }, rows: [] }, 100);
  assert.doesNotMatch(html, /return the same rows/);
  assert.match(html, /How often each row repeats isn't compared/);
});

test("a table comes with its toolbar; no rows, no toolbar", () => {
  assert.match(rowsHtml("x", [{ id: 1 }], 100), /<input class="filter" type="search"[^>]*>[\s\S]*Copy Markdown[\s\S]*Save CSV[\s\S]*Save JSON[\s\S]*<div class="scroll" tabindex="0" role="region" aria-label="Rows\. Up and Down select a row; Enter opens it in full\.">/);
  assert.doesNotMatch(rowsHtml("x", [], 100), /filter/);
  // Columns lists each column with its cell index; cell 0 is the row number.
  assert.match(rowsHtml("x", [{ id: 1, name: "a" }], 100), /<summary>Columns<\/summary><div class="menu"><label><input type="checkbox" checked value="1">id<\/label><label[^>]*><input type="checkbox" data-pin value="1">pin<\/label><label><input type="checkbox" checked value="2">name<\/label>/);
});

test("a column header sorts; the row-number column doesn't", () => {
  const html = rowsHtml("x", [{ id: 1, name: "a" }], 100);
  assert.match(html, /<th class="idx"><\/th><th tabindex="0" title="Sort" class="num">id<\/th><th tabindex="0" title="Sort">name<\/th>/);
  assert.match(rowsHtml("x", [{ id: 1 }, { id: 2 }, { id: 3 }], 2), /The first 2 rows; sorting and filtering act on these\./, "dbt returned one more row than the limit");
  assert.doesNotMatch(rowsHtml("x", [{ id: 1 }, { id: 2 }], 2), /The first/, "exactly the limit is every row");
  const cut = rowsHtml("x", [{ id: 1 }, { id: 2 }, { id: 3 }], 2);
  assert.match(cut, /2 rows<\/span>/);
  assert.doesNotMatch(cut, /<td class="idx">3<\/td>/, "the extra row isn't shown");
});

test("rowsHtml escapes values and marks NULLs", () => {
  const html = rowsHtml("x", [{ a: "<b>", b: null }], 100);
  assert.match(html, /&#60;b&#62;/);
  assert.match(html, /<td class="null">NULL<\/td>/);
});

test("rowsHtml tags boolean and nested cells so a saved JSON can restore them", () => {
  const html = rowsHtml("x", [{ b: true, s: "true", o: { k: 1 } }], 100, "");
  assert.match(html, /<td data-t="bool">true<\/td>/);
  assert.match(html, /<td>true<\/td>/);
  assert.match(html, /<td data-t="json">/);
});

test("comparisonHtml cut by the limit doesn't call a row with no partner among the rows shown only left", () => {
  const c = {
    counts: { left: 3, right: 3, only_left: 3, only_right: 3 },
    rows: [
      { side: "left" as const, row: { order_id: 1, amount: 10 } },
      { side: "right" as const, row: { order_id: 1, amount: 17 } },
      { side: "left" as const, row: { order_id: 2, amount: 20 } },
    ],
  };
  const html = comparisonHtml("x", c, 3);
  assert.match(html, /The sides differ: 1 changed row, 1 left row with no match among these\./);
  assert.match(html, /No match among these rows, left \(old\): 1\. A row's new version may be past the limit\./);
  assert.doesNotMatch(html, /only left|Only on the left/);
  const whole = comparisonHtml("x", { counts: { left: 2, right: 1, only_left: 2, only_right: 1 }, rows: c.rows }, 3);
  assert.match(whole, /The sides differ: 1 changed row, 1 only left\./, "every differing row is there");
  assert.match(whole, /Only on the left \(old\): 1/);
});

test("a preview shows the columns in the query's order, a column named 2023 included", () => {
  const rows = parseShow('{"show": [{"region": "EU", "2023": 10, "2024": 12}]}')!;
  const html = rowsHtml("p", rows, 100);
  assert.ok(html.indexOf(">region</th>") < html.indexOf(">2023</th>"));
  assert.ok(html.indexOf(">2023</th>") < html.indexOf(">2024</th>"));
});
