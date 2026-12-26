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

## One very long turn

`run.mjs --giant <steps>` makes a session with a single turn of that many tool
calls (`giant-provider.mjs` stands in for the model) and reads memory while it
streams, after it ends, after reopening and with all steps expanded.
`.github/workflows/long-turn-study.yml` runs it at several sizes, and
`python3 -I study/turn-sum.py <results.json>...` prints the renderer numbers.
