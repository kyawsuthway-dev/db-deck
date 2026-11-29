---
paths:
    - '**/*'
---

# Core rules — apply to every change

These are the project's hard constraints. A change that breaks one is not merged, however useful it is.

1. **No native modules.** `node_modules` is installed in Linux Docker, but the extension runs in VS Code's own Node on Windows, macOS, and Linux. Every runtime dependency must be pure JavaScript or WebAssembly (e.g. `sql.js`, not `better-sqlite3`). See `drivers.md` for the checklist.
2. **Passwords live only in VS Code's SecretStorage.** Saved connections (`globalState`, `workspaceState`) never contain a password. Passwords from a project's `.env` or compose file are read when connecting and kept only in memory. Never log, display, or put a password in an error message or result.
3. **The webview never renders data as HTML.** Strict CSP, no inline script or style, values inserted with `textContent` only. See `webview.md`.
4. **The extension never changes a user's database on its own.** Only SQL the user typed and ran, or an action they explicitly confirmed, may write. Browsing, previews, and metadata queries are read-only. Table edits count as confirmed only when the user clicks **Apply** in the save confirmation; pending edits never write. A read-only connection never offers or applies table edits, and the extension checks that itself, not only the grid. Run SQL File and Import CSV write only from their form's main button, after the form has shown what will happen, and are refused on read-only connections. Import CSV's *Delete existing rows first* runs in the same transaction as the import, so a failed import keeps the old rows. New Table writes only from its form's Create Table button, and Design Table only from Apply N Changes, after re-reading the table and refusing if it changed since the form loaded it; Truncate and Drop only after the object's name is typed in their form (checked again by the extension), and DB Deck never adds `CASCADE`. Compare Structure writes only to the target, only from its form's Apply N Changes, after re-reading every table it creates, alters or drops and refusing if any changed since the comparison; drops (tables, columns) start unticked. Generate Mock Data writes only from its form's Insert N Rows, after the form has shown the first rows, re-reading the table and refusing if it changed since the form loaded it; it only inserts (never deletes), in one transaction. All of these are refused on read-only connections. MongoDB document edits (a document tab's Save, Insert Document…, the collection grid's Delete Rows) write only after Apply in the Results panel's confirmation, each replace and delete matching the document exactly as it was read (`DocumentConflict` otherwise), and are never offered on read-only connections, views or system collections. Redis commands that `dangerousCommand` names (FLUSHDB, FLUSHALL, SHUTDOWN, KEYS, CONFIG SET…) run only after a modal saying what they do, and read-only connections run only commands that read. Explain Analyze runs a statement only if `readOnlyStatement` allows it, inside a read-only transaction on a separate connection that is always rolled back. Cancel Query and End Session (MongoDB: Kill Op) act on other sessions, so they run only after a modal naming the session, only on a session id from the extension's own last list, and never on read-only connections.
5. **Show values faithfully.** Don't convert database values in ways that lose precision or change them (big integers, decimals, timestamps). Drivers return text as the database sends it.
6. **No telemetry, no network calls** other than to the databases (and SSH hosts) the user configured, and, when the user chooses Microsoft Entra ID sign-in for a connection, Microsoft's sign-in service to get that connection's token.
7. **Dependencies must be MIT-compatible** (MIT, BSD, ISC, Apache-2.0), and new ones are discussed in the issue or pull request first.
8. **Don't run Node on the host.** All `npm`/`node`/`tsc` commands run in the Docker `node` service (`task npm -- …`). Installing on the host would put host-platform files into the shared `node_modules`. CI is the exception: `.github/workflows/` runs npm on GitHub's runners.
9. **Never run destructive commands against databases without the maintainer's approval** — `DROP`, `TRUNCATE`, mass `DELETE`/`UPDATE`, `task db:reset`, `docker compose down -v` — not even against the Docker test databases.

## Design for extension

When behavior branches on a finite set (database type, SSL mode, tree node kind), put the branch in one place — the driver registry in `src/drivers/index.ts`, a `Driver` method, a `switch` over a union type — so a new case opts in without hunting down call sites. Heavier abstractions (a new interface, a framework, a UI library) need a trade-off discussion first.

## Follow existing patterns

Before adding something new, find an existing example of the same kind (a driver, a command, a tree node, a webview message) and follow its structure and naming. If there's no precedent, ask in the issue or pull request.
