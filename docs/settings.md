# Settings

| Setting | Default | |
|---|---|---|
| `cteDiff.dbtPath` | empty | Path to `dbt`; `~` and `${workspaceFolder}` expand. Empty: the project's `.venv`, `~/.local/bin`, Homebrew, else `PATH`. |
| `cteDiff.projectDir` | empty | The dbt project to run in; `~` and `${workspaceFolder}` expand. Empty: the project holding the file, else the one in the workspace. |
| `cteDiff.target` | empty | The dbt target (`--target`). |
| `cteDiff.dbtArgs` | empty | Extra arguments for every dbt run, such as `--vars`. |
| `cteDiff.limit` | `100` | The most rows a preview fetches, and the most differing rows a comparison lists. |

## dbt variables

A model that reads `var()` gets its default value unless the run passes `--vars`, and dbt has no environment variable for it. When the default selects nothing, a preview is empty and a comparison reports no differences, with no error. Pass the value with `cteDiff.dbtArgs`, one argument per item:

```json
"cteDiff.dbtArgs": [
  "--vars",
  "{cob_date: 20271015}"
]
```

The arguments follow every dbt command CTE Diff runs. The results heading and **Check Setup** show them. Set it in a workspace folder's settings to give each project its own.

## Buttons above a CTE in a diff

**▶ Preview** and **⇄ Compare sides** sit above each CTE. They are VS Code CodeLens, and a diff editor hides CodeLens unless your settings include:

```json
"diffEditor.codeLens": true
```

That line only shows those buttons. Hover a CTE in the **CTE Diff** sidebar, or use **⇄ Compare a CTE…** in the editor's title bar. Both work in any diff.
