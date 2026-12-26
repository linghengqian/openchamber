# Web UI memory study

Scripted memory measurements of the OpenChamber web page, using a fake model
provider and made-up repositories and sessions. Nothing here reads a real
OpenChamber or OpenCode install.

```bash
bun run build:web
node study/run.mjs --repo "$PWD" --dist "$PWD/packages/web/dist" --out /tmp/mem --scale user
```

Linux, Chrome and the `opencode` CLI are needed. `--scale small` is a quick
check; `--snapshots --sampling` adds heap attribution (the memory totals of
those runs are inflated by the profiler).

- `run.mjs` drives the page, `measure.mjs` reads memory over CDP, `stand.mjs`
  starts an isolated server, `seed.mjs` makes the data.
- `ablations/shared-catalogs.patch` shares identical model and agent catalogs
  between directories.
- `.github/workflows/web-memory-study.yml` is how the numbers were produced:
  https://github.com/linghengqian/openchamber/actions/runs/51926627007
  (artifacts expire after 90 days).

## The server, started in different ways

`--server-cmd` starts the web server some other way than `openchamber serve`.
`.github/workflows/server-aot-study.yml` runs the same session with Node, Node
with memory flags, Bun (the built server, and from source) and a `bun compile`
build.

- `server-entry.ts` is the entry for Bun and `bun compile`; `assets.txt` lists
  the files the server reads by path. A compiled executable is told where the
  package is through `STUDY_WEB_ROOT`, the one change to server code
  (`packages/web/server/lib/web-package-paths.ts`).
- `python3 -I study/server-table.py <artifact directory>` averages the runs of a
  downloaded workflow run.

By hand, with Bun 1.5 (`serve` runs on the built package, so build it first):

```bash
bun run build:web
bun compile study/server-entry.ts $(cat study/assets.txt) --outfile /tmp/server
node study/run.mjs --repo "$PWD" --dist "$PWD/packages/web/dist" --cli "$PWD/packages/web/build/bin/cli.js" \
  --out /tmp/mem --scale small --server-cmd "[\"env\",\"STUDY_WEB_ROOT=$PWD/packages/web\",\"/tmp/server\"]"
```
