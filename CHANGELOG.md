# Changelog

## Unreleased

## 1.0.0 — 2026-12-04

### Changed

- **DB Deck is no longer a preview.** Setting names, command ids and stored data stay compatible across 1.x: anything renamed keeps working.

## 0.4.1 — 2026-12-01

### Fixed

- **Table Designer** marks a type, default or CHECK condition that ends in `;` as an error, instead of letting the database reject the change.
- **KeyDB:** the Server panel's Settings tab shows every setting instead of failing on one that isn't text (`tls-allowlist`).
- **Oracle before 23ai** (such as 19c): New Table, Design Table, Rename, Truncate, Drop and Compare Structure's Apply no longer fail with *ORA-00922: missing or invalid option*.
- **Oracle:** saving table edits that conflict with someone else's change now offers **Discard Changes and Reload**, as on the other databases, instead of a plain error.

## 0.4.0 — 2026-11-29

### Added

- **Cancel a running query:** **Cancel** in the Results panel while a query runs or a table page loads, or **DB Deck: Cancel Running Query**. The database stops the statement (PostgreSQL, MySQL / MariaDB, SQL Server, Oracle; SQLite between statements), it shows *Cancelled.*, and nothing after it runs. A statement that finished before the cancel reached it keeps its result, with a note.
- **Query timeout:** `dbDeck.query.timeoutSeconds` cancels statements that run longer, in SQL editors and table views (off by default).
- Queries and table pages on the same connection now run one at a time; a second one shows that it's waiting for the first.
- **MongoDB**: browsing, documents, editing, a query editor, Explain and the Server panel.
  - Connect by host or a `mongodb://` / `mongodb+srv://` string, with **Auth database**, TLS, connection **Options** and SSH tunnels. `MONGODB_URI`, `DATABASE_URL`, Laravel's `mongodb` connection and Docker Compose `mongo` images are found automatically.
  - The tree shows databases → **Collections** and **Views** → **Indexes**. A collection opens 100 documents a page, with a **Filter** in mongosh syntax, sort, **Count**, copy and export. Values are exact: `Long`, `Decimal128`, dates and ObjectIds are never rounded or converted.
  - **Open Document**, **Insert Document…** and **Delete Rows** write only after **Apply** in the Results panel, and only if each document is still exactly as it was read.
  - **New Query** on a database opens a mongosh-style editor (`find`, `aggregate`, `insertOne`, `updateMany`, `runCommand`, `use`, `show collections`…), read by DB Deck and never run as JavaScript, with **▶ Run**, **Explain**, completion, history and saved queries.
  - **Explain** / **Explain Analyze** show the plan as a tree. **Server…** shows status, parameters and running operations, with **Kill Op**.
- **Redis** (and Valkey or KeyDB): browsing keys, every value type, editing, a command editor and the Server panel.
  - Connect by host with an optional ACL user, **Database index**, TLS and SSH tunnels, or paste a `redis://` / `rediss://` URL. `REDIS_URL`, Laravel's `REDIS_*` (when the app uses Redis) and Docker Compose `redis` / `valkey` images are found automatically.
  - The tree shows databases with key counts → keys in folders by `:`, read with `SCAN` (**Load More…**, **Filter Keys…**). A key shows its value by type, with its size, TTL and memory; binary values as hex.
  - Strings, hashes, lists, sets and sorted sets are edited in the grid; **Apply** writes everything in one transaction, only if every changed value is still as it was read. **Set TTL…**, **Rename Key…**, **Delete Key…** and **New Key…** in the tree.
  - **New Query** opens a command editor (one command per line, `redis-cli` quoting). Commands such as `FLUSHDB`, `FLUSHALL` and `KEYS` ask first; read-only connections run only commands that read.
  - **Server…** shows `INFO` status, settings (passwords hidden), clients with **Kill Client**, and the **Slow Log**.

## 0.3.0 — 2026-11-29

### Added

- **Oracle** (Oracle Database 12.1 or newer): browsing, the schema tree, the SQL editor, table views, editing, export, table design, dump, Run SQL File, Import CSV, Compare Structure, Generate Mock Data, ER diagram, Explain (estimated plan) and the Server panel. Nothing to install: no Oracle Client is needed.
  - Connect by service name or SID, with **Connect as** SYSDBA and the other administrative privileges, over TCP or TCPS, also through an SSH tunnel. Paste an Easy Connect string (`host:1521/FREEPDB1`), an `oracle://` URL or a connect descriptor to fill in the form.
  - The tree shows the pluggable database, its **Schemas** (Oracle's own users last, as system schemas) and a new **Packages** folder.
  - PL/SQL blocks, procedures, packages and triggers run whole, also with a `/` line after them; `DBMS_OUTPUT` lines and compilation errors show with the results. SQL*Plus commands are skipped with a note, and `EXEC` runs as a block.
  - Values are shown exactly: `NUMBER` keeps every digit, timestamps keep their full precision and offset, intervals are shown as Oracle writes them.
  - Explain shows Oracle's estimated plan (its default plan for adaptive plans) and the `DBMS_XPLAN` text; the Server panel lists sessions with **Cancel Query** (Oracle 18c or newer) and **End Session**.
  - Laravel `oracle` (laravel-oci8) in `.env` and `gvenzl/oracle-free` / `-xe` images in Docker Compose are found automatically.

### Fixed

- **Generate SQL → SELECT** on SQL Server writes `SELECT TOP (100)` instead of `LIMIT 100`, which SQL Server doesn't have.
- **Drop…** on a PostgreSQL materialized view runs `DROP MATERIALIZED VIEW`; it used to try `DROP VIEW`, which PostgreSQL refuses.

## 0.2.0 — 2026-11-28

### Added

- **SQL Server and Azure SQL** (SQL Server 2017 or newer, Azure SQL Database): browsing, the schema tree, the SQL editor, table views, editing, export, table design, dump, Run SQL File, Import CSV, Compare Structure, Generate Mock Data, ER diagram, Explain (estimated plan) and the Server panel.
  - Sign in with a user and password, or for Azure SQL with Microsoft Entra ID (your VS Code Microsoft account, or Azure's default credentials). Named instances through the **Instance** field. Paste the connection string from the Azure portal to fill in the form.
  - `GO` batches run as SQL Server runs them, so `DECLARE` variables and temp tables work; `PRINT` messages show with the results.
  - Values are shown exactly: `decimal` and `money` keep every digit, dates and times keep their full precision, and `datetimeoffset` keeps its offset.
  - Laravel `sqlsrv` in `.env` and `mcr.microsoft.com/mssql/server` in Docker Compose are found automatically.

### Changed

- The Connections tree shows the server's structure. PostgreSQL: the database, then **Schemas**, then each schema. MySQL / MariaDB: every database on the server, also when the connection has one set. The connection's own schema or database comes first, marked *default*.
- System schemas are listed too (PostgreSQL `pg_catalog`, `information_schema`; MySQL `information_schema`, `mysql`, `performance_schema`, `sys`), last and marked *system*. Their tables and views open read-only, with only the reading actions (Show Rows, Show DDL, Generate SQL → SELECT, Copy Name).
- Tables, Views, Functions, Procedures and Sequences folders always show for the databases that have them, with a count, even when empty. A schema's objects are read when it's expanded.
- New colored icons in the Connections tree for databases, schemas, tables, views, functions, procedures, sequences, indexes, triggers and columns ([Tabler Icons](https://tabler.io/icons), MIT). Each folder shows the icon of what it holds.
- Hovering a connection shows **Disconnect** (while connected), **Edit Connection…** and **Refresh**. **New Query** moved to the database: hover the PostgreSQL database or a MySQL / MariaDB database for **New Query** and the new **Open Query…**. SQLite connections keep New Query on hover, and the connection's right-click menu still has it.
- **Open Query…** picks one of the connection's saved queries and opens it. New Query from a MySQL database other than the connection's default starts with a comment naming it; DB Deck doesn't switch the session's database.
- When a connection fails because the server's certificate can't be verified (often a local server's self-signed one), the connection form offers **Trust Server Certificate**, which switches Encryption to "SSL, allow self-signed" and tries again.
- Explain Analyze also refuses statements that contain EXEC, USE, GRANT, DBCC and similar keywords, not only INSERT / UPDATE / DELETE and schema changes.
- DB Deck starts faster: each database library (and the SSH, YAML and SQL formatting libraries) is now its own file, read only the first time it's needed, so VS Code loads about 0.3 MB at startup instead of about 2 MB (about 14 ms instead of 42 ms in our measurements).

## 0.1.1 — 2026-11-28

### Changed

- Queries that return more than 10,000 rows no longer hold every row in memory (PostgreSQL, MySQL, MariaDB): a 1,000,000-row result now uses about 17 MB instead of about 190 MB. The grid still shows the first 10,000 rows with the truncated note.
- DB Deck starts about twice as fast: the database, SSH, YAML and SQL-formatting libraries load the first time they're needed instead of when the extension starts.

## 0.1.0 — 2026-11-26

The first public version: a database client for SQLite, PostgreSQL, MySQL and MariaDB (`sql.js`, `pg`, `mysql2`; no native modules).

### Connections

- Connections sidebar with database logos (a green dot while connected), Refresh, Disconnect, Remove, and one-level folders (Move to Folder…, Rename Folder…).
- Connection form in an editor tab (Add Connection, Edit Connection…): database type, name and folder; Connection, SSH Tunnel and Options tabs; paste a connection string to fill in the fields. Save tests the connection first and offers Save Anyway. Passwords are stored in SecretStorage and never sent back to the form.
- SSH tunnel for PostgreSQL and MySQL (`ssh2`): password or private key file with an optional passphrase, no local port opened, host key trusted on first use and checked afterwards.
- Read-only connections: a read-only database session (SQLite with `query_only` and no write-back), and no editing or writing forms.
- Connections for this workspace only, stored privately in VS Code's workspace storage.
- Connections from the project's `.env`: Laravel `DB_*` keys, `DB_URL` and `DATABASE_URL`, read live; a `DB_HOST` that names a Docker Compose service connects to the port Docker publishes (`yaml`), and compose-only database services are listed too. Open Source File, Save as Connection…, Toggle Read-only; setting `dbDeck.envFiles`.
- Switch Database… for PostgreSQL and MySQL connections.

### Browsing

- Tree of schemas (when there's more than one), tables, views, functions, procedures and sequences; tables expand to columns (type, primary key), indexes and triggers.
- Show DDL for every object (PostgreSQL tables and sequences rebuilt from the catalog); Generate SQL (SELECT, INSERT, UPDATE, DELETE), safe if run unedited; Copy Name / Copy Qualified Name.
- Find Object… searches the open connections and reveals the object in the tree.

### Table data

- Table rows 100 per page with Previous / Next, ordered by primary key; click a header to sort in the database. Query results sort the loaded rows.
- WHERE filter above table rows: one SQL condition, with column and operator suggestions as you type.
- Count rows with the filter (`SELECT COUNT(*)`).
- Edit tables with a primary key: cells, new and deleted rows, Set to NULL. Save… confirms in the grid (with Review SQL) and applies everything in one transaction on a separate connection, refusing if any row changed since it was loaded (`json` cells compared by their text).
- Value detail pane (Details / F4): the full value, JSON indented without changing any value, Copy, and editing long values as pending changes.
- Hide columns (remembered per table); copy and export leave them out.
- Select cells, ranges and rows; copy as tab-separated text, with headers, as CSV or as JSON.
- Export a result as CSV, JSON or SQL INSERT; for tables, the current page or all matching rows, with progress and Cancel.
- Values are shown exactly as the database sends them, including MySQL `JSON` and large numbers.

### SQL editor

- New Query editor linked to a connection (status bar to change it). Ctrl/Cmd+Enter runs the selection or the statement at the cursor, ▶ Run above each statement runs that one, Run All (Ctrl/Cmd+Shift+Enter) runs everything; each statement gets its own result. The shortcuts apply only in editors linked to DB Deck, so other SQL extensions keep theirs.
- Autocomplete for tables, columns (including aliases) and keywords, once the connection is open.
- Format SQL in the connection's dialect (`sql-formatter`).
- Query History view (per workspace, grouped by day; Run Again, Copy SQL, Delete, Search, Clear; setting `dbDeck.history.enabled`).
- Saved Queries view: Save Query… keeps a query as a `.sql` file under its connection; open, run, rename, delete.

### Table design

- New Table and Design Table in the Table Designer: columns, indexes, foreign keys, checks and comments, with live SQL and data-loss warnings. Design Table keeps renames as renames and applies in one transaction after checking the table didn't change (MySQL: one ALTER TABLE; PostgreSQL: type changes with USING; SQLite: ALTER where possible, otherwise a rebuild keeping rows, indexes and triggers). PostgreSQL `serial` columns show as auto-increment.
- Rename Table…, Truncate Table… and Drop…: Truncate and Drop show the row count, referencing tables and the SQL, and ask you to type the name. Never CASCADE.

### Data transfer

- Dump to SQL File (connection or table): tables and views, structure and / or data, in a restorable order per database, binary columns in full.
- Run SQL File (Explorer, SQL editor, Command Palette): see what will happen, then run on its own connection in one transaction with progress and Cancel; a failure rolls back and shows the line. Warns about MySQL's DDL commits.
- Import CSV (table or Explorer): UTF-8 check, delimiter detection, header row, empty fields as NULL, preview with column mapping, optional Delete existing rows first; one transaction, a failing row named by its CSV line.

### Tools

- ER Diagram (connection, schema or Tables folder): table cards with curved crow's-foot lines between the actual columns, automatic layout (`@dagrejs/dagre`) then drag with saved positions, pan / zoom / Fit, highlight, header colors, named groups, Re-arrange with Undo, export as SVG or PNG.
- Compare Structure (connection or schema): compare two schemas of the same database type, tick what to sync (drops unticked), link renamed columns, see the SQL, Open in Editor or Apply on the target after a re-check. Server-generated index / FK / check names aren't differences. MySQL CHECK constraints with text values and foreign keys to other databases are read as valid SQL.
- Generate Mock Data (table): a generator per column picked from its name and type, foreign keys from existing parent rows, unique columns kept unique against existing rows, a seed and an exact preview; up to 10,000 rows in one transaction.
- Explain and Explain Analyze: the plan as a tree with cost / time bars, estimates and hints, plus the raw output. Analyze only for reading statements, in a rolled-back read-only transaction (PostgreSQL, MySQL 8).
- Server panel: Status, Processes (Cancel Query / End Session with confirmation, off on read-only connections) and Settings.

### Project

- Contributor setup: Docker and Task (`task setup`), pre-commit check, `CONTRIBUTING.md`, shared rules in `.ai/rules/` and `AGENTS.md`.
- Extension icon, Marketplace metadata, and `THIRD_PARTY_NOTICES.md` (`task notices`).

## 0.0.1

- Project scaffold with Docker dev container and test databases.
