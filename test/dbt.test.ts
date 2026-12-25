import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { compile, debug, envFor, expandPath, findDbt, parseEnv, show } from "../src/dbt.ts";

test("parseEnv reads the usual .env shapes", () => {
  const env = parseEnv(`# profile values
export DBT_ENV_NAME=dev
SNOWFLAKE_ROLE = "TRANSFORMER"
KEY_PASSPHRASE='a b#c'
WAREHOUSE=WH # trailing comment
EMPTY=
not a line`);
  assert.deepEqual(env, { DBT_ENV_NAME: "dev", SNOWFLAKE_ROLE: "TRANSFORMER", KEY_PASSPHRASE: "a b#c", WAREHOUSE: "WH", EMPTY: "" });
});

test("parseEnv drops a comment after a quoted value and reads a multi-line quoted value whole", () => {
  const env = parseEnv(`SNOWFLAKE_ROLE="analyst" # prod
DBT_USER='mark'  # me
SNOWFLAKE_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----
MIIE
-----END PRIVATE KEY-----"
AFTER=1`);
  assert.deepEqual(env, {
    SNOWFLAKE_ROLE: "analyst",
    DBT_USER: "mark",
    SNOWFLAKE_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----",
    AFTER: "1",
  });
});

test("findDbt: the setting wins, else plain dbt when nothing is installed where it looks", () => {
  assert.equal(findDbt("/x/dbt", []), "/x/dbt");
  const none = path.join(import.meta.dirname, "no-such-home");
  assert.equal(findDbt("", [none], "linux", none).endsWith("dbt"), true);
});

test("expandPath: ~, ${userHome} and ${workspaceFolder} in a path setting expand, as VS Code's own path settings do", () => {
  const home = path.join(path.sep, "home", "ana");
  const folder = path.join(path.sep, "work", "analytics");
  assert.equal(expandPath("~/.local/bin/dbt", folder, home), path.join(home, ".local/bin/dbt"));
  assert.equal(expandPath("~", folder, home), home);
  assert.equal(expandPath("~\\dbt\\dbt.exe", folder, home), path.join(home, "dbt\\dbt.exe"));
  assert.equal(expandPath("${userHome}/venvs/dbt/bin/dbt", folder, home), `${home}/venvs/dbt/bin/dbt`);
  assert.equal(expandPath("${workspaceFolder}/.venv/bin/dbt", folder, home), `${folder}/.venv/bin/dbt`);
  assert.equal(expandPath("${workspaceFolder}/.venv/bin/dbt", undefined, home), "${workspaceFolder}/.venv/bin/dbt", "no folder: left as typed");
  assert.equal(expandPath("/opt/dbt/~/dbt", folder, home), "/opt/dbt/~/dbt", "only a leading ~");
  assert.equal(expandPath("~ana/dbt", folder, home), "~ana/dbt", "another user's ~name is left alone");
  assert.equal(expandPath("", folder, home), "");
});

test("a dbtPath under ~ runs that dbt", async (t) => {
  if (process.platform === "win32") return t.skip("a shell script stands in for dbt");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cte-diff-home-"));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "cte-diff-project-"));
  const dbt = path.join(home, "dbt");
  fs.writeFileSync(dbt, '#!/bin/sh\necho \'{"show": [{"a": 1}]}\'\n', { mode: 0o755 });
  try {
    assert.deepEqual(await show("select 1 as a", { dbt: findDbt(expandPath("~/dbt", project, home), [project]), projectDir: project, limit: 1 }), [{ a: 1 }]);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(project, { recursive: true, force: true });
  }
});

test("envFor never makes a copy's own profiles.yml the profile, unless the user set DBT_PROFILES_DIR", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cte-diff-"));
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), "cte-diff-"));
  const set = process.env.DBT_PROFILES_DIR;
  delete process.env.DBT_PROFILES_DIR;
  try {
    fs.writeFileSync(path.join(copy, "profiles.yml"), "a branch's profile");
    assert.equal(envFor(copy, home).DBT_PROFILES_DIR, path.join(os.homedir(), ".dbt"));
    fs.writeFileSync(path.join(home, "profiles.yml"), "the user's profile");
    assert.equal(envFor(copy, home).DBT_PROFILES_DIR, home);
    assert.equal(envFor(home).DBT_PROFILES_DIR, undefined); // in place, dbt looks as it does in a terminal
    fs.writeFileSync(path.join(home, ".env"), "DBT_PROFILES_DIR=/mine\n");
    assert.equal(envFor(copy, home).DBT_PROFILES_DIR, "/mine");
  } finally {
    if (set !== undefined) process.env.DBT_PROFILES_DIR = set;
    for (const d of [home, copy]) fs.rmSync(d, { recursive: true });
  }
});

test("show, compile and debug end with --target and cteDiff.dbtArgs", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cte-diff-"));
  try {
    // A fake dbt that prints its arguments where show, compile and debug each read dbt's output.
    const dbt = path.join(dir, "dbt");
    const script = "const a = process.argv.slice(2); console.log(JSON.stringify({ show: a, data: { compiled: JSON.stringify(a) } }));";
    fs.writeFileSync(dbt, `#!${process.execPath}\n${script}\n`, { mode: 0o755 });
    const logged: string[] = [];
    const o = { dbt, projectDir: dir, limit: 5, target: "dev", dbtArgs: ["--vars", "{x: 42}"], log: (l: string) => logged.push(l) };
    const tail = ["--target", "dev", "--vars", "{x: 42}"];
    assert.deepEqual(await show("select 1", o), ["show", "-q", "--inline", "select 1", "--output", "json", "--limit", "5", ...tail]);
    assert.match(logged[0], /&& \S+ show -q --inline <sql> --output json --limit 5 --target dev --vars \{x: 42\}\n/);
    assert.deepEqual(JSON.parse(await compile("select 1", o)), ["compile", "--inline", "select 1", "--log-format", "json", ...tail]);
    assert.deepEqual(JSON.parse((await debug(o)).output).show, ["debug", ...tail]);
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});

test("show reads the rows from a dbt-core before 1.9, whose show -q prints nothing", async (t) => {
  if (process.platform === "win32") return t.skip("a script stands in for dbt");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cte-diff-"));
  try {
    // A fake dbt 1.8: with -q it prints nothing; without, the rows come as a log line, after a timestamp.
    const dbt = path.join(dir, "dbt");
    const calls = path.join(dir, "calls");
    const script = `require("fs").appendFileSync(${JSON.stringify(calls)}, process.argv.slice(2).join(" ") + "\\n");
if (!process.argv.includes("-q")) console.log('\\x1b[0m02:11:28  Running with dbt=1.8.8\\n\\x1b[0m02:11:28  {\\n  "show": [\\n    {\\n      "a": 1\\n    }\\n  ]\\n}');`;
    fs.writeFileSync(dbt, `#!${process.execPath}\n${script}\n`, { mode: 0o755 });
    const o = { dbt, projectDir: dir, limit: 5 };
    assert.deepEqual(await show("select 1 as a", o), [{ a: 1 }]);
    assert.deepEqual(await show("select 1 as a", o), [{ a: 1 }]);
    const runs = fs.readFileSync(calls, "utf8").trim().split("\n");
    assert.deepEqual(
      runs.map((r) => r.includes("-q")),
      [true, false, false],
      "tries -q once, then runs this dbt without it",
    );
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});

test("compile runs on a dbt-core before 1.8, which takes --log-format only before the subcommand", async (t) => {
  if (process.platform === "win32") return t.skip("a script stands in for dbt");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cte-diff-"));
  try {
    // A fake dbt 1.7: compile rejects --log-format, and reads DBT_LOG_FORMAT.
    const dbt = path.join(dir, "dbt");
    const calls = path.join(dir, "calls");
    const script = `require("fs").appendFileSync(${JSON.stringify(calls)}, process.argv.slice(2).join(" ") + "\\n");
if (process.argv.includes("--log-format")) {
  console.error("Usage: dbt compile [OPTIONS]\\nTry 'dbt compile --help' for help.\\n\\nError: No such option '--log-format'.");
  process.exit(2);
}
if (process.env.DBT_LOG_FORMAT === "json") console.log(JSON.stringify({ data: { compiled: "select 1" }, info: { level: "info" } }));
else console.log("02:11:28  Compiled inline node is:");`;
    fs.writeFileSync(dbt, `#!${process.execPath}\n${script}\n`, { mode: 0o755 });
    const o = { dbt, projectDir: dir };
    assert.equal(await compile("select 1", o), "select 1");
    assert.equal(await compile("select 1", o), "select 1");
    const runs = fs.readFileSync(calls, "utf8").trim().split("\n");
    assert.deepEqual(
      runs.map((r) => r.includes("--log-format")),
      [true, false, false],
      "tries --log-format once, then runs this dbt with DBT_LOG_FORMAT",
    );
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});

test("debug stops a show still running, and says when dbt isn't found", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cte-diff-"));
  try {
    // A fake dbt whose show takes 10 s and whose debug passes at once.
    const dbt = path.join(dir, "dbt");
    const script = `if (process.argv[2] === "show") setTimeout(() => console.log("[]"), 10000); else console.log("All checks passed!");`;
    fs.writeFileSync(dbt, `#!${process.execPath}\n${script}\n`, { mode: 0o755 });
    const o = { dbt, projectDir: dir, limit: 5 };
    const stopped = assert.rejects(show("select 1", o), /Cancelled/);
    assert.equal((await debug(o)).ok, true);
    await stopped;
    assert.deepEqual(await debug({ ...o, dbt: path.join(dir, "missing") }), { ok: false, output: `dbt not found at "${path.join(dir, "missing")}". Set cteDiff.dbtPath to your dbt executable.` });
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});

test("a missing project folder and a dbtPath that is a folder each get their own message", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cte-diff-"));
  try {
    const dbt = path.join(dir, "dbt");
    fs.writeFileSync(dbt, `#!${process.execPath}\nconsole.log("ok");\n`, { mode: 0o755 });
    const gone = path.join(dir, "no-such-project");
    await assert.rejects(show("select 1", { dbt, projectDir: gone, limit: 1 }), /project folder .*no-such-project does not exist.*cteDiff\.projectDir/);
    const folder = path.join(dir, "bin");
    fs.mkdirSync(folder);
    await assert.rejects(show("select 1", { dbt: folder, projectDir: dir, limit: 1 }), /dbt could not start: .*EACCES.*cteDiff\.dbtPath/);
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});

test("show gives the query's size when it is too long for the command line", async () => {
  // 2 MiB: over Linux's 128 KiB for one argument and macOS's 1 MiB for all of them.
  const sql = "x".repeat(2048 * 1024);
  await assert.rejects(show(sql, { dbt: process.execPath, projectDir: import.meta.dirname, limit: 1 }), /the query is 2048 KiB/);
});

test("parseEnv keeps text after an escaped quote in a double-quoted value", () => {
  const env = parseEnv(`APP_LABEL="order \\"ready\\" today" # display label
MULTI="first \\"a\\"
second \\"b\\" end"
NEXT=after
SINGLE='keep \\ as is'
`);
  assert.equal(env.APP_LABEL, 'order "ready" today');
  assert.equal(env.MULTI, 'first "a"\nsecond "b" end');
  assert.equal(env.NEXT, "after");
  assert.equal(env.SINGLE, "keep \\ as is");
});

test("parseEnv decodes backslash escapes as python-dotenv does", () => {
  // python-dotenv 1.2's dotenv_values gives these values for this file.
  const env = parseEnv(
    `KEY="-----BEGIN-----\\nMIIabc\\n-----END-----"
SQ='it\\'s'
TABS="a\\tb\\\\c\\x"
SINGLE='keep \\ as is'
SN='a\\nb'`,
    {},
  );
  assert.deepEqual(env, { KEY: "-----BEGIN-----\nMIIabc\n-----END-----", SQ: "it's", TABS: "a\tb\\c\\x", SINGLE: "keep \\ as is", SN: "a\\nb" });
});

test("parseEnv expands ${NAME} and ${NAME:-default} as python-dotenv does, the environment's value first", () => {
  const env = parseEnv(
    `BASE=/opt/keys
KEY_PATH=\${BASE}/rsa_key.p8
QUOTED="\${BASE}/q.p8" # key
SINGLE='\${BASE}/s.p8'
HOMEY=\${HOME_DIR}/.ssh/k
DEF=\${NOPE:-fallback}
SET_EMPTY=
KEPT=\${SET_EMPTY:-unused}
LATER=\${AFTER}
AFTER=1
BARE=$BASE/x`,
    { HOME_DIR: "/home/me", BASE: "/from/vscode" },
  );
  assert.deepEqual(env, {
    BASE: "/opt/keys",
    KEY_PATH: "/from/vscode/rsa_key.p8",
    QUOTED: "/from/vscode/q.p8",
    SINGLE: "/from/vscode/s.p8",
    HOMEY: "/home/me/.ssh/k",
    DEF: "fallback",
    SET_EMPTY: "",
    KEPT: "",
    LATER: "",
    AFTER: "1",
    BARE: "$BASE/x",
  });
});
