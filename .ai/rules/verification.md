---
paths:
    - '**/*'
---

# Verification — what "done" means

Tests live in `test/` and run with Node's own test runner (`node:test`, `node:assert/strict`). `scripts/test.mjs` bundles each `*.test.ts` with esbuild the way the extension is built (same externals, `scripts/externals.mjs`) and runs it in the Docker `node` service; no test framework is installed. Test files are type-checked with the code (`task typecheck`, `test/tsconfig.json`) and never packaged (`.vscodeignore`).

- `task test` runs `test/pure/`: code with no database, network or `vscode` (splitters, parsers, change builders, value converters, the registry's helpers). About a second.
- `task test:db` runs `test/db/`: tests against the Docker test databases, one file at a time (run together, the services compete for the machine and timing tests such as Cancel become flaky).
- A pattern after `--` runs the files whose name contains it: `task test -- redis`.
- A test imports from `../../src/…` and reads like the behavior it checks. Fix the code when a test finds a real bug; fix the test when it expected the wrong thing, and say which in the pull request.
- Tests inside a real VS Code (`@vscode/test-electron`) aren't used: the UI is checked by hand (F5, below).

## Every change

1. `task check` — type check plus a full build. Must pass. The pre-commit hook runs it too.
2. `task test` — must pass. A change to a parser, splitter, value converter, change builder or other code in `test/pure`'s reach comes with a test that fails without it.
3. `task logs -- node` — the watcher's last build finished with no `✘ [ERROR]`. After an `esbuild.mjs` change, `task restart` first.

## Driver changes: the database tests

`task test:db` runs `test/db/` against the Docker test databases. Each database's file checks its service first and skips its tests, saying how to start it, when it isn't running: `task up` covers PostgreSQL, MySQL and the SSH server (SQLite uses a file in `/tmp`); `task up:mongo`, `task up:redis`, `task up:sqlserver` and `task up:oracle` add the opt-in ones, and `task up:compat` the compatibility services (`test/db/compat.test.ts`: MongoDB without a replica set, Valkey, KeyDB). Run `task test:db` after any driver change, with that database's service up.

- **One suite for every SQL database** (`test/db/sqlSuite.ts`): browsing the seed, statements until the first error, table pages with filter / sort / count and the one-statement guard, edits with the conflict check, dump → restore, Import CSV naming the failing line, Design Table, Cancel, read-only connections, Explain and the Server panel. Each database's file adds its own: exact values (`value_types`), GO batches, PL/SQL. MongoDB, Redis and SSH tunnels have their own files.
- **Test data.** Seeds end every run as they started: tests only read them. Writes go to the test space only:
  - SQL: tables named `t_<run>_<name>` in the `dbdeck_test` schema (PostgreSQL, SQL Server), database (MySQL) or user (Oracle `DBDECK_TEST`, created through `system`); SQLite a file in `/tmp`.
  - MongoDB: collections `t_<run>_<name>` in the `dbdeck_test` database.
  - Redis: keys under `dbdeck:test:<run>:*` in database 9, each with an expiry.
  - The seeds create the test space on a new volume; on an older volume the tests create it when it's missing (`IF NOT EXISTS`).
  - **Standing approval (maintainer, 2026-11-30):** the tests may create the test space and drop only the tables, collections and keys the same run created there, and Kill Client may end only a client the test itself opened. Nothing else is ever dropped, truncated or deleted by a test, never `CASCADE`, never a seed object (`core.md` rule 9 still applies to everything else).
- **Fixing.** A test that fails because the code is wrong gets the code fixed; one that expected the wrong thing (a database's own semantics, like SQLite storing `1.50` as `1.5`) gets the test fixed, with a comment saying why. Say which in the pull request.
- **Services:** SQL Server needs about 2 GB of RAM and x86-64, Oracle about 2.5 GB and a 6.5 GB image: stop one (`docker compose stop sqlserver`) before starting the other on a small machine. The MongoDB service is a one-member replica set at `mongo:27017` (`directConnection=true` from other containers), users `root` and `reader` (auth database `admin`); Redis has the default user and `reader` (reads only), TLS on 6380, RedisJSON loaded. `task mssql`, `task sqlplus`, `task mongosh`, `task redis-cli` open shells. After editing a file a container mounts, recreate it only with the maintainer's approval (it deletes the container).
- **Throwaway probes** (a quick look at a driver's behavior before writing a test) go in a scratch directory outside the repository and are never kept: write the test.

## CI

`.github/workflows/ci.yml` runs on every pull request and push to `main`: `check` (`npm run typecheck`, `node esbuild.mjs --production`, `node scripts/test.mjs pure`) and `databases` (the compose services with fresh volumes, started with `--wait` on their health checks, which pass only once each seed has loaded; then `scripts/test.mjs db` inside the `node` service with `DBDECK_TEST_REQUIRE` naming the services that must be up, so a database that didn't start fails instead of being skipped). SQL Server and Oracle join only in a manual run (**Run workflow**, *Also SQL Server and Oracle*). Locally, `DBDECK_TEST_REQUIRE=postgres,mysql task test:db` does the same check.

## Bundle loads

After adding or upgrading a dependency, run `task check:bundle` to check the bundle loads outside VS Code. It should print `[ 'activate', 'deactivate' ]`.

## UI changes

Check them in the Extension Development Host (F5). Coding agents that can't drive VS Code must finish with exact manual steps (what to click, what should appear) and say plainly which parts were verified and which weren't. Pull requests that change UI include a screenshot.
