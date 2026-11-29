---
paths:
    - '**/*'
---

# Verification — what "done" means

There is no automated test suite yet. Adding one (e.g. `@vscode/test-electron`, or plain Node tests for drivers and `splitSql`) is welcome, but discuss the approach first.

## Every change

1. `task check` — type check plus a full build. Must pass. The pre-commit hook runs it too.
2. `task logs -- node` — the watcher's last build finished with no `✘ [ERROR]`. After an `esbuild.mjs` change, `task restart` first.

## Driver, `splitSql`, or value-conversion changes

Drivers don't import `vscode`, so smoke-test them in plain Node against the Docker databases:

- Write the script in a scratch directory **outside the repo** (e.g. `mktemp -d`) and mount it into a one-off container:
  ```bash
  docker compose run --rm -T -v "$SCRATCH":/scratch node sh -c \
    'npx esbuild /scratch/smoke.ts --bundle --platform=node --outfile=/tmp/smoke/smoke.js --external:pg-native \
     && cp node_modules/sql.js/dist/sql-wasm.wasm /tmp/smoke/ && node /tmp/smoke/smoke.js'
  ```
- Import from `/app/src/...`. Inside the container the databases are `postgres:5432` and `mysql:3306`, not `localhost`.
- Cover: `listTables`, `listColumns` (PK flags), `previewSql` + `query`, multi-statement runs including one that errors, and the specific case you changed. For SQLite use a throwaway file under `/tmp`.
- Seed data must end the test as it started: only no-op writes (`UPDATE orders SET status = status`) or writes to throwaway tables/files (`core.md` rule 9).
- SQL Server: the `sqlserver` service is opt-in (`task up:sqlserver`: about 2 GB of RAM, x86-64 only), user `sa` / `DbDeck-sa-2026`, database `sample` with `value_types` (values a driver easily gets wrong). `task mssql` opens sqlcmd. Smoke scripts outside `/app` that import libraries themselves need `-e NODE_PATH=/app/node_modules`.
- Oracle: the `oracle` service is opt-in (`task up:oracle`: about 2.5 GB of RAM, a 6.5 GB image), service `FREEPDB1`, user `sample` / `sample` (system / `DbDeck-ora-2026`), with `value_types`. `task sqlplus` opens SQL*Plus. Bundle smoke scripts with `--external:*.node`, as `esbuild.mjs` does.
- MongoDB: the `mongo` service is opt-in (`task up:mongo`), a one-member replica set at `localhost:27017` (from other containers `mongo:27017` with `directConnection=true`), user `root` / `DbDeck-mongo-2026` (auth database `admin`) or `reader` / `reader` (read on `sample`), database `sample` with `value_types` (every BSON type), TLS on offer with a self-signed certificate. `task mongosh` opens mongosh. Bundle smoke scripts with the MongoDB add-ons `external` (`esbuild.mjs` `MONGODB_OPTIONAL`). A test that needs a slow query uses a throwaway database; dropping it needs the maintainer's approval. Write tests use the throwaway database `dbdeck_edit_smoke` with ids unique per run, so they can run again without dropping anything.
- Redis: the `redis` service is opt-in (`task up:redis`, built from `docker/redis/Dockerfile`: `redis:8` plus openssl), `localhost:6379` (from other containers `redis:6379`), password `DbDeck-redis-2026` for the default user, or `reader` / `reader` (reads only), TLS on 6380 with a self-signed certificate, RedisJSON loaded. Database 0 is seeded on an empty volume (keys of every type, binary and UTF-8 values, a 1.5 MB string, a 12,000-field hash, 2,500 small keys), database 1 has two keys. `task redis-cli` opens redis-cli. Test writes go only under `dbdeck:smoke:<run>:*` in database 9, each with an expiry, so nothing needs deleting; write tests delete only keys the same run created, and Kill Client tests kill only a client the test opened. After editing a file the container mounts, recreate it (`--force-recreate`).

## Bundle loads

After adding or upgrading a dependency, run `task check:bundle` to check the bundle loads outside VS Code. It should print `[ 'activate', 'deactivate' ]`.

## UI changes

Check them in the Extension Development Host (F5). Coding agents that can't drive VS Code must finish with exact manual steps (what to click, what should appear) and say plainly which parts were verified and which weren't. Pull requests that change UI include a screenshot.
