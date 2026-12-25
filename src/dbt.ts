/* Runs `dbt show --inline` in a dbt project. No `vscode` import. */
import { execFile, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { dbtError, parseCompiled, parseShow, type Row } from "./query.ts";

/** The nearest folder at or above `file`'s folder that holds a dbt_project.yml. */
export function projectDirOf(file: string): string | undefined {
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, "dbt_project.yml"))) return dir;
    if (path.dirname(dir) === dir) return undefined;
  }
}

/** A path setting as typed, with a leading `~`, `${userHome}` and `${workspaceFolder}` expanded, as VS Code's own path
 * settings and the Python extension's expand them; the OS would read them as part of the name. `${workspaceFolder}`
 * stays as typed when there is no folder. */
export function expandPath(setting: string, folder?: string, home = os.homedir()): string {
  const m = /^~(?:[/\\]|$)/.exec(setting);
  const out = m ? path.join(home, setting.slice(m[0].length)) : setting;
  return out.replace(/\$\{userHome\}/g, home).replace(/\$\{workspaceFolder\}/g, (v) => folder ?? v);
}

/** `setting`, else the first dbt that exists: the project's or workspace's virtualenv, then where installers put it
 * (VS Code started from the Dock may not have them on PATH), else plain `dbt` from PATH. */
export function findDbt(setting: string, dirs: string[], platform = process.platform, home = os.homedir()): string {
  if (setting) return setting;
  const exe = platform === "win32" ? "dbt.exe" : "dbt";
  const bin = platform === "win32" ? "Scripts" : "bin";
  const candidates = [
    ...dirs.flatMap((d) => [".venv", "venv"].map((v) => path.join(d, v, bin, exe))),
    path.join(home, ".local", "bin", exe),
    "/opt/homebrew/bin/dbt",
    "/usr/local/bin/dbt",
  ];
  return candidates.find((c) => fs.existsSync(c)) ?? "dbt";
}

/** What a backslash and a letter stand for in a double-quoted .env value, as python-dotenv decodes them; `\\`, `\'`
 * and `\"` stand for the character itself. */
const ESCAPES: Record<string, string> = { a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };

/** KEY=VALUE lines of a .env file (`export `, quotes and # comments allowed). dbt projects often keep profile
 * values there, and VS Code doesn't load it. As python-dotenv's load_dotenv does, `${NAME}` and `${NAME:-default}`
 * expand to `environ`'s value, else one set earlier in the file, else the default or nothing. */
export function parseEnv(text: string, environ: Record<string, string | undefined> = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    let v = m[2];
    const q = v[0];
    if (q === '"' || q === "'") {
      // A quoted value runs to its closing quote, over several lines for a PEM key; what follows the quote is a comment.
      // In double quotes a backslash escapes the next character, so `\"` does not close the value; in single quotes
      // only `\'` is escaped, as python-dotenv reads them.
      const closeOf = (b: string) => {
        for (let k = 0; k < b.length; k++) {
          if (b[k] === "\\" && (q === '"' || b[k + 1] === "'")) k++;
          else if (b[k] === q) return k;
        }
        return -1;
      };
      let body = v.slice(1);
      let close = closeOf(body);
      while (close < 0 && i + 1 < lines.length) {
        body += "\n" + lines[++i];
        close = closeOf(body);
      }
      v = close < 0 ? q + body : body.slice(0, close);
      if (close >= 0) v = q === '"' ? v.replace(/\\([\\'"abfnrtv])/g, (_, c: string) => ESCAPES[c] ?? c) : v.replace(/\\([\\'])/g, "$1");
    } else v = v.replace(/\s+#.*$/, "");
    env[m[1]] = v.replace(/\$\{([^}:]*)(?::-([^}]*))?\}/g, (_, name: string, fallback?: string) => environ[name] ?? env[name] ?? fallback ?? "");
  }
  return env;
}

function projectEnv(dir: string): Record<string, string> {
  try {
    return parseEnv(fs.readFileSync(path.join(dir, ".env"), "utf8"));
  } catch {
    return {}; // no .env
  }
}

/** The environment dbt runs in: the project's .env fills in what VS Code's environment lacks. DBT_STATIC_ANALYSIS: dbt
 * Fusion would otherwise type-check the SQL first, which fails on tables outside the project and adds time; dbt-core
 * ignores it. dbt-core colours its logs unless DBT_USE_COLORS is off, and the panel would show the escape codes. When
 * `dir` is a copy of the open project `home`, home's .env applies, and home's profiles.yml (git often ignores it) or
 * ~/.dbt's, never one the copy's commit holds: that could send the user's credentials to another host. A
 * DBT_PROFILES_DIR the user set still wins. */
export const envFor = (dir: string, home = dir) => ({
  ...(home !== dir ? { DBT_PROFILES_DIR: fs.existsSync(path.join(home, "profiles.yml")) ? home : path.join(os.homedir(), ".dbt") } : {}),
  ...projectEnv(home),
  ...process.env,
  DBT_STATIC_ANALYSIS: "off",
  NO_COLOR: "1",
  DBT_USE_COLORS: "false",
});

const notFound = (dbt: string) => `dbt not found at "${dbt}". Set cteDiff.dbtPath to your dbt executable.`;

/** The arguments every dbt command here ends with: `--target`, then the cteDiff.dbtArgs setting's, such as `--vars`. */
const settingArgs = (o: Omit<ShowOptions, "limit">) => [...(o.target ? ["--target", o.target] : []), ...(o.dbtArgs ?? [])];

/** `dbt debug` in the project: whether dbt finds the project, its profile and the warehouse, and the end of its output.
 * Like any run, it stops the one still running. */
export function debug(o: Omit<ShowOptions, "limit">, signal?: AbortSignal): Promise<{ ok: boolean; output: string }> {
  const args = ["debug", ...settingArgs(o)];
  o.log?.(`$ cd ${o.projectDir} && ${o.dbt} ${args.join(" ")}`);
  return runDbt(args, o, signal).then(
    ({ stdout, stderr, failed }) => ({ ok: !failed, output: dbtError(stdout, stderr) }),
    (e: Error) => {
      if (e.message === "Cancelled") throw e;
      return { ok: false, output: e.message }; // dbt not found
    },
  );
}

export interface ShowOptions {
  dbt: string;
  projectDir: string;
  limit: number;
  target?: string;
  /** Appended to every dbt command, after `--target`. */
  dbtArgs?: string[];
  /** The open project, when projectDir is a copy of it as another commit has it: its .env and profiles.yml apply. */
  profileDir?: string;
  log?: (line: string) => void;
}

let running: ChildProcess | undefined;

/** dbt's output for `args`, run in the project. A new call kills the one still running: dbt runs in one project share
 * target/, and the user has moved on anyway. */
function runDbt(
  args: string[],
  o: Omit<ShowOptions, "limit">,
  signal?: AbortSignal,
  env?: Record<string, string>,
): Promise<{ stdout: string; stderr: string; failed: boolean }> {
  if (signal?.aborted) return Promise.reject(new Error("Cancelled")); // before it kills a newer run's dbt
  running?.kill();
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = execFile(o.dbt, args, { cwd: o.projectDir, env: { ...envFor(o.projectDir, o.profileDir), ...env }, maxBuffer: 256 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (running === child) running = undefined;
        o.log?.(stderr.trim() ? `${stdout}\n${stderr}` : stdout);
        if (signal?.aborted || child.killed) return reject(new Error("Cancelled"));
        const code = (err as NodeJS.ErrnoException | null)?.code;
        // A string code is a spawn error; dbt's own failure sets a numeric exit status. Node reports a missing cwd as ENOENT, too.
        if (code === "ENOENT") return reject(new Error(fs.existsSync(o.projectDir) ? notFound(o.dbt) : `The dbt project folder ${o.projectDir} does not exist. Check cteDiff.projectDir.`));
        if (typeof code === "string") return reject(new Error(`dbt could not start: ${err!.message}. Check that cteDiff.dbtPath is the dbt executable, not a folder.`));
        resolve({ stdout, stderr, failed: err !== null });
      });
    } catch (e) {
      // Spawn throws, rather than calling back, when an argument (the SQL) is over the OS's limit.
      if ((e as NodeJS.ErrnoException).code !== "E2BIG") throw e;
      const kib = Math.round(Math.max(...args.map((a) => Buffer.byteLength(a))) / 1024);
      return reject(new Error(`dbt could not start: the query is ${kib} KiB, over the operating system's limit on one command-line argument (128 KiB on Linux).`));
    }
    running = child;
    signal?.addEventListener("abort", () => child.kill());
  });
}

/** dbt executables whose `show -q` printed no rows: before dbt-core 1.9, quiet mode drops the rows with the logs. */
const quietHidesRows = new Set<string>();

/** The rows of `sql`. Runs `show -q`, which keeps dbt's logs out of the output; when a run succeeds with no rows to
 * read, as on dbt-core 1.5 to 1.8, it runs again without `-q`, and so does every later run of that dbt. */
export function show(sql: string, o: ShowOptions, signal?: AbortSignal): Promise<Row[]> {
  const quiet = !quietHidesRows.has(o.dbt) ? ["-q"] : [];
  const args = ["show", ...quiet, "--inline", sql, "--output", "json", "--limit", String(o.limit), ...settingArgs(o)];
  o.log?.(`$ cd ${o.projectDir} && ${o.dbt} ${["show", ...quiet, "--inline <sql> --output json --limit", o.limit, ...settingArgs(o)].join(" ")}\n${sql}\n`);
  // shortcut: the SQL is one command-line argument, which Linux caps at 128 KiB and Windows at ~32K characters for the
  // whole command line; run it from a temp model file if models that big are common.
  return runDbt(args, o, signal).then(({ stdout, stderr, failed }) => {
    const rows = failed ? undefined : parseShow(stdout);
    if (rows) return rows;
    if (!failed && quiet.length) {
      quietHidesRows.add(o.dbt);
      return show(sql, o, signal);
    }
    throw new Error(dbtError(stdout, stderr));
  });
}

/** dbt executables that take `--log-format` only before the subcommand, as dbt-core 1.5 to 1.7 do: they get
 * DBT_LOG_FORMAT instead. */
const logFormatGlobal = new Set<string>();

/** The SQL dbt renders for `sql`: Jinja, refs, sources and macros resolved, with nothing run on the warehouse. It
 * parses the whole project, as show does, so the same failures apply. A dbt that rejects `--log-format` after the
 * subcommand runs again with DBT_LOG_FORMAT, as does every later compile with that dbt. */
export function compile(sql: string, o: Omit<ShowOptions, "limit">, signal?: AbortSignal): Promise<string> {
  const global = logFormatGlobal.has(o.dbt);
  const flag = global ? [] : ["--log-format", "json"];
  const args = ["compile", "--inline", sql, ...flag, ...settingArgs(o)];
  o.log?.(`$ cd ${o.projectDir} && ${global ? "DBT_LOG_FORMAT=json " : ""}${o.dbt} ${["compile --inline <sql>", ...flag, ...settingArgs(o)].join(" ")}\n${sql}\n`);
  return runDbt(args, o, signal, global ? { DBT_LOG_FORMAT: "json" } : undefined).then(({ stdout, stderr }) => {
    const compiled = parseCompiled(stdout);
    if (compiled !== undefined) return compiled;
    if (!global && /No such option '--log-format'/.test(stderr)) {
      logFormatGlobal.add(o.dbt);
      return compile(sql, o, signal);
    }
    throw new Error(dbtError(stdout, stderr));
  });
}
