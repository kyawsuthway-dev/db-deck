# DB Deck

A free, open-source database client for VS Code. Browse local and remote databases, edit data, design tables and run SQL, MongoDB queries and Redis commands without leaving the editor.

**SQLite · PostgreSQL · MySQL · MariaDB · SQL Server · Azure SQL · Oracle · MongoDB · Redis** — no native modules, so it runs the same on Windows, macOS, Linux, WSL and remote hosts.

![Browsing a table in DB Deck](media/screenshots/table-view.png)

## Features

### Connections

- **Connections sidebar** — the database icon in the activity bar lists your connections, with each database's logo and a green dot while connected. Group them in **folders** (Move to Folder…).
- **Connection form** — database type, name and folder; host, port, user, password, database and SSL (or the file for SQLite). Paste a connection string such as `postgres://user@host:5432/db`, a SQL Server one from the Azure portal (`Server=tcp:…;Database=…`), or an Oracle one (`host:1521/FREEPDB1`), to fill it in. **Save** tests the connection first and offers **Save Anyway** if that fails, and **Trust Server Certificate** when it failed on a self-signed certificate. Saved passwords are never shown: leave a password field empty to keep it.
- **SQL Server and Azure SQL** — a user and password, or for Azure SQL **Microsoft Entra ID** through the Microsoft account you're signed in to in VS Code, or Azure's default credentials (Azure CLI, environment, managed identity). Named instances (`SQLEXPRESS`) through the **Instance** field. Encrypted by default.
- **Oracle** — Oracle Database 12.1 or newer, by service name or SID, with **Connect as** for SYSDBA and the other administrative privileges, and TCPS encryption. Nothing to install: DB Deck uses node-oracledb's Thin mode, so no Oracle Client is needed.
- **MongoDB** — host and port or a `mongodb://` / `mongodb+srv://` string, user, password and **Auth database**, TLS, and connection **Options** (from a list DB Deck knows). Paste a connection string to fill the form.
- **Redis** (and Valkey or KeyDB) — host and port, an optional ACL user, password, **Database index** and TLS; paste a `redis://` / `rediss://` URL. Single servers and replicas; Redis Cluster and Sentinel aren't supported yet.
- **SSH tunnel** — reach PostgreSQL, MySQL, SQL Server, Oracle, MongoDB or Redis through an SSH host, with a password or a private key file. The first time, DB Deck shows the host key's fingerprint and asks you to trust it, then warns if it changes.
- **Read-only connections** — the database session is read-only and editing is off (SQL Server, Oracle, MongoDB and Redis have no read-only session that stops every write, so DB Deck checks each statement or command and runs only reading ones). The connection shows a 🔒.
- **This workspace only** — set **Available in** to **This workspace** to keep a connection with the current folder, stored privately in VS Code (never in your project files).
- **Connections from `.env`** — DB Deck reads the `.env` at the root of each workspace folder and shows its database with no setup: Laravel's `DB_CONNECTION` (including `sqlsrv`, and `oracle` from laravel-oci8 with `DB_SERVICE_NAME`), `DB_HOST`, `DB_PORT`, `DB_DATABASE`, `DB_USERNAME`, `DB_PASSWORD` (and `DB_URL`), and `DATABASE_URL` (`postgres://`, `mysql://`, `mariadb://`, `sqlserver://`, `oracle://`, `mongodb://`, or SQLite as `file:./dev.db` / `sqlite:///path`), `MONGODB_URI` (and Laravel's `mongodb` connection), and `REDIS_URL` (and Laravel's `REDIS_*`, when the app's cache, session, queue or broadcasting uses Redis). They follow the file live. Right-click for **Open Source File**, **Save as Connection…** or **Toggle Read-only**.
- **Docker projects** (such as Laravel Sail) — when `DB_HOST` is a service in the project's `compose.yaml` / `docker-compose.yml`, DB Deck connects to the port Docker publishes on your machine. Database services that only the compose file describes (a `postgres`, `mysql`, `mariadb`, `mcr.microsoft.com/mssql/server`, `gvenzl/oracle-free` / `-xe`, `mongo`, `redis` or `valkey/valkey` image, or a variant such as `pgvector`, with a published port) show up too, with credentials from the service's `environment`.

### Browsing

- **Schema tree** — PostgreSQL and SQL Server: database → **Schemas** → each schema; MySQL / MariaDB: each database on the server; Oracle: the pluggable database → **Schemas** → each user's schema, with **Packages** too. Every schema has Tables, Views, Functions, Procedures and Sequences (where the database has them). System schemas (`pg_catalog`, `information_schema`, `mysql`, `sys`, Oracle's own users, …) are listed last and are read-only. Tables expand to columns (type and 🔑 primary key), **Indexes** and **Triggers**.
- **Show DDL** for any object, in a new SQL editor. PostgreSQL and SQL Server table and sequence DDL is rebuilt from the catalog and says what it leaves out; Oracle's comes from `DBMS_METADATA`.
- **Generate SQL** — SELECT, INSERT, UPDATE or DELETE for a table, opened in an editor and never run for you. Run unedited it can't change rows: UPDATE and DELETE start with `WHERE <key> = NULL`.
- **Find Object…** (🔍 in the Connections view) searches your open connections and reveals the object in the tree.
- **Copy Name / Copy Qualified Name**, quoted only when needed. **Switch Database…** reconnects a PostgreSQL, MySQL or SQL Server connection to another database.

### Table data

![Editing rows with the value detail pane](media/screenshots/edit-data.png)

- **Rows** — click a table to see 100 rows per page, ordered by primary key. **Previous** / **Next** page through; click a column header to sort.
- **WHERE filter** — type a SQL condition such as `total > 100 OR status IS NULL` above the rows and press **Enter** (**Escape** clears it). Column names with their types and operators are suggested as you type.
- **Count** runs `SELECT COUNT(*)` with your filter: "Rows 1–100 of 12,345".
- **Edit** — in a table with a primary key, double-click a cell (or **Enter** / **F2**), **Add Row**, **Delete Rows**, **Set to NULL** (**Ctrl+0**). Changes stay marked until **Save…** shows a confirmation (with **Review SQL**) and **Apply** runs them in one transaction. If someone changed one of those rows meanwhile, nothing is saved.
- **Value details** (**Details** or **F4**) — the selected cell's full value beside the grid. JSON can be shown indented without changing a single value; edit long values there in editable tables.
- **Hide columns** from the header's right-click menu or **Columns…**; remembered per table.
- **Copy** — select cells, ranges or rows (**Ctrl+A** for all) and **Ctrl+C** for tab-separated text, or right-click for **Copy with Headers**, **Copy as CSV**, **Copy as JSON**.
- **Export…** a result as CSV, JSON or SQL INSERT statements; for tables, the current page or every row matching the filter.

### SQL editor

- **New Query** opens a SQL editor tied to a connection (shown in the status bar; click it to change). **Ctrl+Enter** (**Cmd+Enter**) runs the selection or the statement at the cursor, **▶ Run** above a statement runs that one, and **Run All** (**Ctrl+Shift+Enter**) runs everything. Each statement gets its own result. On SQL Server each `GO` batch runs as one request (so `DECLARE` variables and temp tables work), `GO 5` runs it five times, and `PRINT` messages show with the results. On Oracle, PL/SQL blocks and `CREATE PROCEDURE` / `PACKAGE` run whole (also with a `/` line after them), and `DBMS_OUTPUT` lines and compilation errors show with the results.
- **Cancel** a query that takes too long: click **Cancel** in the Results panel while it runs (also while a table page loads), or run **DB Deck: Cancel Running Query**. The database stops the statement, which shows *Cancelled.*, and nothing after it runs. Set `dbDeck.query.timeoutSeconds` to cancel statements that run longer automatically.
- **Autocomplete** for tables, columns (also after an alias like `o.`) and keywords, once the connection is open. Typing never connects.
- **Format SQL** (**Shift+Alt+F**) in the editor's database dialect; only spacing and line breaks change.
- **Query History** view — every run from a SQL editor, per workspace and grouped by day, with connection, time, duration and ✓ / ✗. Open, **Run Again**, **Copy SQL**, search or clear.
- **Saved Queries** view — **Save Query…** (or **Ctrl+S** in a New Query editor) keeps a query as a `.sql` file under its connection, available in every workspace.

### Table design

![The Table Designer](media/screenshots/table-designer.png)

- **New Table…** and **Design Table…** open the Table Designer: columns (types suggested for your database, nullable, primary key, auto-increment, default, comment), indexes, foreign keys and checks. The exact SQL is shown as you edit, with warnings for what can lose data. **Design Table** checks the table hasn't changed since you opened it, then applies everything in one transaction (SQLite rebuilds the table when ALTER TABLE can't, keeping its rows, indexes and triggers).
- **Rename Table…**, **Truncate Table…** and **Drop…** — Truncate and Drop say what will happen and ask you to type the name first. DB Deck never adds `CASCADE`.

### Data transfer

- **Dump to SQL File…** — structure and/or data for the tables and views you tick, restorable with Run SQL File (foreign keys, sequences and auto-increment counters handled per database; binary data in full).
- **Run SQL File…** — right-click a `.sql` file: the form shows what will happen, then runs it in one transaction on its own connection with progress and Cancel. If a statement fails nothing is kept, and **Show Line** takes you there.
- **Import CSV…** — from a table, or a `.csv` / `.tsv` file in the Explorer. Pick the delimiter and header row, map columns (matched by name) in a preview, and import in one transaction. A failing row names its CSV line and nothing is kept. **Delete existing rows first** replaces the table's rows in the same transaction.

### Tools

![An ER diagram](media/screenshots/er-diagram.png)

- **ER Diagram** — a schema's tables as cards joined by curved lines from each foreign-key column to the column it references, with crow's-foot ends. Laid out automatically, then drag to arrange: the layout is saved per connection and schema. Color table headers, group tables, highlight a table's relationships, and export as SVG or PNG.
- **Compare Structure…** — compare a schema's tables with another schema of the same database type (another server, database or schema). Tick the changes to sync (drops start unticked), pair renamed columns so data is kept, see the SQL, then **Open in Editor** or **Apply** on the target after a re-check.
- **Generate Mock Data…** — a generator per column, picked from its name and type (names, emails, addresses, UUIDs, numbers and dates in a range, enum and `CHECK … IN` values…). Foreign keys use existing parent rows, unique columns stay unique, and a seed makes rows repeatable. The preview shows the first rows exactly as they'll be inserted; up to 10,000 rows in one transaction.
- **Explain** — right-click in a SQL editor, or **Explain** above a statement: the plan as a tree with cost bars, row estimates and hints, without running it. **Explain Analyze** (PostgreSQL, MySQL 8; SQL Server and Oracle show the estimated plan only) measures real times for reading statements only, in a read-only transaction that is rolled back.
- **Server…** — status (version, uptime, size, connections, cache hit ratio…), processes with **Cancel Query** / **End Session** (each asks first; off on read-only connections; SQL Server has End Session only) and searchable server settings. MongoDB and Redis have their own (above).

### MongoDB

- **Tree** — databases (`admin`, `config` and `local` last, read-only) → **Collections** and **Views** → each collection's **Indexes**.
- **Documents** — click a collection to see 100 documents per page, one column per top-level field, values in mongosh notation (`ObjectId('…')`, `ISODate('…')`, `Long('…')`, `Decimal128('…')`) and never rounded. Type a **Filter** such as `{ status: 'paid', total: { $gt: 100 } }` (field names and operators are suggested; it's read, never run as JavaScript), sort by a column, **Count**, hide columns, copy and export (JSON as Extended JSON).
- **Edit documents** — **Open Document** (right-click a row) opens it in an editor tab; **Ctrl+S** shows a confirmation in the Results panel, and **Apply** replaces the document only if it's still exactly as it was read. **Insert Document…** and **Delete Rows** work the same way; several changes run in one transaction on a replica set.
- **Query editor** — **New Query** on a database opens an editor for mongosh-style statements: `db.orders.find({ … }).sort({ … }).limit(10)`, `aggregate`, `countDocuments`, `distinct`, `insertOne` / `insertMany`, `updateOne` / `updateMany`, `replaceOne`, `deleteOne` / `deleteMany`, `createIndex`, `runCommand`, `use`, `show dbs` / `show collections`. DB Deck reads each statement itself and never runs it as JavaScript. **▶ Run** and **Explain** above each statement, completion for collections, methods, operators and fields, Query History and Saved Queries (`.js`).
- **Explain** a find or aggregate as a plan tree (**Explain Analyze** for statements that read), and **Server…** for status, parameters and running operations with **Kill Op**.

### Redis

- **Tree** — databases with their key counts (**Show All Databases** for the empty ones) → keys grouped into folders by `:` (setting `dbDeck.redis.keySeparator`), each with its type and TTL. Keys are read with `SCAN`, 1,000 at a time with **Load More…**, never with `KEYS`; **Filter Keys…** takes a pattern such as `app:user:*`.
- **Values** — click a key to see it by type: string, hash, list, set, sorted set, stream or RedisJSON, with its size, TTL and memory. Text shows as text and binary as `0x…` hex; big keys show their first 10,000 elements.
- **Edit values** — strings, hashes, lists, sets and sorted sets are edited in the grid (edit a value or score, **Add Row**, **Delete Rows**); **Save…** shows the commands, and **Apply** writes them in one transaction only if every value you changed is still as it was read. A string keeps its TTL. Right-click a key for **Set TTL…**, **Rename Key…** (never replaces another key) and **Delete Key…**, or a database for **New Key…**.
- **Command editor** — **New Query** on the connection's database: one command per line, quoted as `redis-cli` does, with **▶ Run**, **Run All**, Query History and Saved Queries (`.redis`). `FLUSHDB`, `FLUSHALL`, `KEYS`, `CONFIG SET`, `SHUTDOWN` and other commands that need care ask first.
- **Server…** — status from `INFO` (which server and version, memory, clients, keys, persistence, replication), settings (passwords never shown), connected clients with **Kill Client**, and the **Slow Log**.

## Getting started

1. Install **DB Deck** from the Extensions view (search for "DB Deck"), or a `.vsix` with **Extensions: Install from VSIX…**.
2. Click the **database icon** in the activity bar, then **Add Connection**.
3. Choose the database type, fill in the details and **Save**.
4. Expand the connection to browse; click a table to see its rows.
5. Expand a connection and click **New Query** on its database (on a SQLite connection: the connection itself), write SQL, and press **Ctrl+Enter** (**Cmd+Enter** on macOS).

| Command | Where |
| --- | --- |
| Add Connection | Connections view toolbar, Command Palette |
| New Query | Connections toolbar; hover a database (a SQLite connection); right-click a connection, database or table |
| Open Query… (a saved query) | Hover or right-click a database |
| Run Query (selection or statement at cursor) | `Ctrl+Enter` / `Cmd+Enter` in a SQL editor, **▶ Run** above a statement |
| Run All | `Ctrl+Shift+Enter` / `Cmd+Shift+Enter`, ▶ in the editor title |
| Select Connection for This Editor | Status bar, Command Palette |
| Save Query… | Bookmark icon in a SQL editor's title bar, right-click in a SQL editor, `Ctrl+S` / `Cmd+S` in a New Query editor |
| Find Object… | Connections view toolbar, Command Palette |
| Edit Connection… / Move to Folder… / Switch Database… / Server… / Remove Connection | Right-click a connection |
| Design Table… / Import CSV… / Generate Mock Data… / Dump to SQL File… / Show DDL / Generate SQL | Right-click a table |
| Insert Document… | Right-click a MongoDB collection |
| Set TTL… / Rename Key… / Delete Key… | Right-click a Redis key |
| New Key… / Filter Keys… | Right-click a Redis database |
| ER Diagram / Compare Structure… / New Table… | Right-click a connection or schema |

All commands are in the Command Palette under **DB Deck**.

## Settings

| Setting | Default | |
| --- | --- | --- |
| `dbDeck.history.enabled` | `true` | Record queries run from SQL editors in the Query History view (per workspace, the 1,000 newest). Turning it off stops recording; **Clear Query History** removes what's there. |
| `dbDeck.query.timeoutSeconds` | `0` | Cancel a statement that runs longer than this many seconds, in SQL editors and table views. `0` turns it off. |
| `dbDeck.redis.keySeparator` | `":"` | Groups Redis keys into folders in the Connections tree by this separator. Empty shows every key on one level. |
| `dbDeck.envFiles` | `[".env"]` | Files at the root of each workspace folder read for database connections, for example `[".env", ".env.local"]`. An empty list turns this off. |

## Privacy and security

- **No telemetry.** DB Deck only talks to the databases (and SSH hosts) you configure, and, for an Azure SQL connection set to Microsoft Entra ID sign-in, Microsoft's sign-in service to get its token (through VS Code's Microsoft account or Azure's credentials). DB Deck doesn't store that token.
- **Passwords** — database passwords, SSH passwords and key passphrases are stored only in VS Code's SecretStorage (your OS keychain), never in settings files. `.env` and compose passwords are read when connecting and kept only in memory. Private key files are read when connecting and never copied.
- **Writes happen only when you ask.** Browsing, previews and metadata only read. DB Deck writes when you run SQL that does, or when you confirm in a form: **Apply** for table edits and designs, **Run** for a SQL file, **Import**, **Insert** for mock data, **Create Table**, **Apply** in Compare Structure, or after typing a table's name for Truncate and Drop; MongoDB document edits and Redis value edits after **Apply** in the Results panel, and Redis key actions after their last step (Delete Key… asks first). Redis commands that need care (`FLUSHDB`, `FLUSHALL`, `KEYS`…) ask before anything is sent. Read-only connections refuse all of these.
- **Query history** stores the SQL you run exactly as typed, in VS Code's local workspace storage, so it can include values you typed. It never leaves your machine; turn it off with `dbDeck.history.enabled`.
- **Read-only** is a guard against mistakes, not a security boundary (see below). For a real guarantee, connect as a database user that can't write.
- **Found a security problem?** Please report it privately, as [SECURITY.md](SECURITY.md) describes, not in a public issue.

## Known limitations

### General

- Results keep up to 10,000 rows per statement. A larger result is still read to the end (the rows past the limit are dropped as they arrive), so it takes as long as the whole query.
- **SQLite** runs in WebAssembly on an in-memory copy of the file. The file is reloaded when it changes on disk and written back after each run that might change it. A transaction left open at the end of a run is not kept open.
- **PostgreSQL and MySQL** keep one connection open per saved connection, so `BEGIN` … `COMMIT` across several runs works. **PostgreSQL** objects need PostgreSQL 12 or newer; functions that belong to an extension (such as `pgcrypto`) aren't listed.
- **Read-only:** PostgreSQL and MySQL start each session read-only, but SQL can turn that off again (`SET`, `BEGIN READ WRITE`, `START TRANSACTION READ WRITE`), and the database decides what functions with side effects may do. SQLite runs with `PRAGMA query_only` and never writes the file back.
- **Oracle** needs Oracle Database 12.1 or newer. node-oracledb's Thin mode doesn't support Native Network Encryption, Kerberos or old 10G password verifiers (use TCPS, and a password set on 11g or later). Values are shown exactly as Oracle stores them (`NUMBER` with every digit, `TIMESTAMP(9)`, intervals), except timestamps stored with a region name (`Europe/Paris`), which show in UTC, and large numbers inside `JSON` values, which the grid rounds (dumps keep them). Oracle stores an empty string as NULL. Tested on Oracle 23ai and 18c; 12c, and TCPS against a real wallet-configured server, haven't been tested yet. **Read-only** Oracle connections run only SELECT and WITH: a PL/SQL block could call a procedure that writes.
- **SQL Server** needs SQL Server 2017 or newer, or Azure SQL Database (Azure SQL Managed Instance should work but isn't tested). Values are shown exactly as SQL Server stores them, including `decimal(38,…)`, `money`, `datetime2(7)` and `datetimeoffset` with its offset. **Read-only** SQL Server connections run only statements DB Deck recognizes as reading (SELECT, WITH, DECLARE, SET, PRINT, IF / WHILE blocks): `EXEC` and anything that may write is refused before it's sent. A function can't write in SQL Server, but this is still a guard against mistakes, not a security boundary.
- **Microsoft Entra ID** sign-in (Azure SQL) hasn't been tested yet: please [report](https://github.com/kyawsuthway-dev/db-deck/issues) what doesn't work. Windows (NTLM) and Kerberos sign-in aren't supported yet.
- **Switch Database…** reconnects, so it asks first when the connection is open: an open transaction ends.

### Connections

- Encrypted connections: **SSL** verifies the certificate; **SSL, allow self-signed** doesn't.
- **SSH tunnels** use one SSH session per connection and a channel per database connection; no local port is opened (except for Oracle, whose library opens its own sockets: DB Deck listens on a random `127.0.0.1` port for them while the connection is open). SSL still checks the certificate against the database host you entered. SSH agents, jump hosts and `~/.ssh/config` aren't supported yet. A SQL Server **named instance** is found through SQL Browser, which doesn't work through an SSH tunnel: use the instance's port instead. An Oracle server's self-signed TLS certificate can't be trusted from the connection form yet (Thin mode always verifies certificates).
- **`.env` connections** — only the root of each workspace folder is read, and only in trusted workspaces. If an open connection's settings change, DB Deck disconnects it and tells you. SQLite paths are relative to the `.env` folder (for `file:` URLs, the `prisma/` folder first). `${VAR}` references are expanded; a bare `$` is kept as written.
- **Docker** — the compose file must publish the database port (`ports:`); its variables are filled from the same `.env`, not your shell. DB Deck only reads the compose file and never runs `docker`: if a container isn't running, connecting fails with a hint to start it. Docker secrets (`*_FILE`), `env_file:` and images with their own variable names (such as Bitnami's) aren't read.

### SQL editor

- **Cancel** stops the statement on the server: PostgreSQL and MySQL through a short second connection (`pg_cancel_backend`, `KILL QUERY`), SQL Server and Oracle on the same connection. DB Deck runs one query or table page at a time per connection, so a second one waits for the first ("Waiting for another DB Deck query…"). A statement shows *Cancelled.* only when the database stopped it; if it finished first, its result is kept with a note. After a cancel inside an open transaction, PostgreSQL rejects further statements until `ROLLBACK`; MySQL and SQL Server keep the transaction open. MySQL's `SLEEP()` returns 1 when cancelled instead of failing, and some Oracle calls, such as `DBMS_SESSION.SLEEP`, only stop when they finish. **SQLite** can't stop a statement once it has started: Cancel and the timeout stop the statements after it.
- MySQL `DELIMITER` scripts aren't supported yet, for running or formatting (Run SQL File says so instead of running them). MySQL function, procedure and trigger DDL is shown for reading; running it needs a client that supports `DELIMITER`.
- **Keyboard shortcuts** (**Ctrl+Enter**, **Ctrl+Shift+Enter**, and **Ctrl+S** in a New Query editor) apply only in SQL editors linked to a DB Deck connection. If another extension also uses **Ctrl+Enter** in the same editor, change one in **Keyboard Shortcuts** (search for `dbDeck.runQuery`), or use the ▶ buttons.
- **Autocomplete** reads the tables in the current statement without running anything. After changing the schema outside DB Deck, **Refresh** the connection to update the suggestions.
- **Query history** keeps the 1,000 newest runs per workspace (fewer when queries are very long). SQL over 100,000 characters is kept shortened and can't be run again from history. Table views, paging and filters aren't recorded.
- **Saved queries** live in DB Deck's own storage folder, not in your project, so they aren't committed or synced by Settings Sync. Removing a connection keeps its saved queries and history, marked as belonging to a removed connection.

### Table data

- The **WHERE** filter is plain SQL for your database, with its rules (for example, `LIKE` is case-sensitive in PostgreSQL; use `ILIKE`). It must be a single condition: anything after a `;` is rejected, not run.
- **Editing** needs a primary key; views, tables without one and binary columns are read-only, and so are Oracle LOB, XML and JSON columns (the grid shortens values over 1 MB). Values are typed as text and the database converts them; an empty cell is an empty string (use **Set to NULL** for NULL). Saving uses its own short connection, so a transaction left open in a query editor isn't affected. Unsaved edits are lost if you close the Results tab.
- The save conflict check compares the cells you edited with what was loaded, except `float` / `double` / `real` columns (still matched by primary key); `json` columns are compared by their text. MySQL normalises `JSON` when storing it (`1.10` becomes `1.1`), so that's what DB Deck shows. MyISAM tables have no transactions, so a failed save there may be partly applied.
- **Export and copy** write values exactly as shown. NULL is an empty field in CSV and copied text (an empty string is `""`), and `null` in JSON. JSON values stay text, so large numbers keep every digit. CSV files start with a UTF-8 byte order mark for Excel. Binary columns export as the shortened hex the grid shows. MySQL INSERT statements escape backslashes, which is wrong with `NO_BACKSLASH_ESCAPES`. Values starting with `=`, `+`, `-` or `@` are kept as they are: be careful opening exports of untrusted data in a spreadsheet. Exporting all rows of a table with no primary key and no sort may repeat or skip rows. Hidden columns aren't exported.

### Table design and data transfer

- **Table design** sends defaults, types and CHECK conditions as you typed them (each must be one SQL fragment, no `;`). PostgreSQL type changes use `USING column::type`, and PostgreSQL can't reorder columns (new ones go at the end). Indexes on expressions and partial indexes aren't shown in the designer and are left as they are (SQLite keeps them through a rebuild). SQLite can't rebuild tables with generated columns yet, has no TRUNCATE (DB Deck runs `DELETE FROM`) and doesn't enforce foreign keys unless the database turns them on.
- **MySQL** and **Oracle** commit each CREATE / ALTER / DROP / TRUNCATE on their own, so those can't be rolled back: a failing script or sync keeps everything up to its last schema change (the forms say so). PostgreSQL, SQL Server and SQLite roll everything back.
- **SQL Server table design** names new default constraints `DF_<table>_<column>` and drops and re-adds a column's default around type or nullability changes. SQL Server can't turn IDENTITY on or off for an existing column (the designer says so), and refuses to change a column that's in an index or the primary key. Descending, filtered, columnstore and included-column indexes aren't shown in the designer and are left as they are. Table and column comments aren't supported for SQL Server yet.
- **Oracle table design** has no ON UPDATE for foreign keys (Oracle doesn't), and can turn IDENTITY off for a column but not on.
- **Dumps** are portable SQL for moving data, not a full backup: functions, procedures, triggers, users, permissions and server settings aren't included (the file says so). Restore into an empty database. MySQL views lose their `DEFINER` and source-database prefix; views that depend on other views may need reordering.
- **Run SQL File** runs the file as saved; a file with its own `BEGIN` / `COMMIT` runs as written, without DB Deck's transaction. SQL Server files run one `GO` batch at a time (the form counts batches as statements). SQL Server dumps use `GO` between batches, so they also run in `sqlcmd` and SSMS. Oracle files may use `/` lines and `EXEC`; other SQL*Plus commands (`SET`, `PROMPT`, `SPOOL`…) are skipped and listed, `&` variables aren't replaced, and `@file` is refused. Oracle dumps also run in SQL*Plus and SQLcl.
- **Import CSV** reads UTF-8 files only. Values are sent as text for the database to convert, so dates and numbers must be in formats it accepts. Rows with a different number of fields than the header stop the import before anything is written. Binary and generated columns can't be filled. **Delete existing rows first** uses `DELETE`, so `ON DELETE CASCADE` foreign keys delete rows in other tables too. On SQL Server, mapping a column to an IDENTITY column inserts the file's values (`IDENTITY_INSERT`); skip it to let the server number the rows.

### Tools

- **ER diagram** layouts are kept in VS Code's own storage per connection, database and schema, never in your project; removing a connection removes them. Views aren't drawn, and foreign keys to another schema end in a label.
- **Compare Structure** compares tables only (columns, primary keys, indexes, foreign keys, checks, comments), not views, functions, triggers, table options or data. Server-generated index, foreign key and check names count as the same when the definitions match. Type spellings must match exactly (`int(11)` and `int` differ). Generated columns, expression or partial indexes and triggers aren't compared.
- **Generate Mock Data** fills one table at a time (add parent rows first), in English only. Binary, array and spatial columns aren't generated, and CHECK constraints other than simple `IN` lists aren't evaluated. Foreign keys pick from the first 10,000 parent rows; unique columns are checked against the first 100,000 existing values.
- **Explain Analyze** runs on its own connection, so temporary tables and `SET` from your editor's session aren't there. It isn't available for SQLite or MariaDB, and older MySQL / MariaDB show the tabular EXPLAIN as a flat list. Cancel Query and End Session need the database's permission (PostgreSQL: your own sessions or `pg_signal_backend`; MySQL: your own or `CONNECTION_ADMIN`; SQL Server: `ALTER ANY CONNECTION` to end other sessions; Oracle: `ALTER SYSTEM`). SQL Server can't cancel another session's query, only end the session; Oracle's Cancel Query needs Oracle 18c or newer. Oracle's Explain runs on its own connection, so `ALTER SESSION` settings from your editor aren't there. Some SQL Server status values and the processes' running statements need `VIEW SERVER STATE` (Azure SQL: `VIEW DATABASE STATE`), and Oracle's need `SELECT_CATALOG_ROLE`; without it they show "n/a" with the reason.

### MongoDB

- The query editor understands a set of mongosh statements, not JavaScript: no variables, loops, `forEach` or functions. `$where`, `$function` and `$accumulator` are refused, and `mapReduce` / `eval` aren't supported. A statement runs on the database of the last `use` line above it.
- DB Deck uses the MongoDB Node.js driver without its optional add-ons, so Kerberos, AWS IAM and GCP sign-in, snappy / zstd compression (zlib works), client-side field-level encryption and SOCKS proxies aren't available. SCRAM, X.509 and LDAP (PLAIN) sign-in work.
- Through an **SSH tunnel** DB Deck connects to one server directly (`mongodb+srv://` and replica-set discovery don't go through SSH), and the TLS certificate is checked without matching its host name.
- **Editing** replaces whole documents. Documents with numeric field names, or with values whose mongosh text doesn't write back the same (`Code`, `DBRef`, `Symbol`, `undefined`), are read-only, and so are views and system collections. Without a replica set, several changes run one by one and stop at the first conflict (the ones before it stay saved).
- **Read-only** MongoDB connections run only statements that read (`$out` and `$merge` count as writes). This is DB Deck's own check, not a security boundary: for a real guarantee, sign in as a user with the `read` role.
- Kill Op and some status values need the `clusterMonitor` role (without it they show "n/a"); a user without `inprog` sees only their own operations.

### Redis

- Single servers and replicas only: Redis Cluster and Sentinel connections are refused. Pub/Sub, `MONITOR` and blocking commands (`BLPOP`, `XREAD BLOCK`…) aren't available in the command editor, and `SELECT` is refused there: a connection's commands run on its **Database index**.
- **Cancel** and the timeout stop waiting at once and drop the editor's connection, but Redis finishes the command it's running.
- **Editing:** streams and RedisJSON values are read-only (use the command editor), and so are values shown as hex or shortened (over 1 MB). A field or member name can't be edited in place: delete the row and add a new one. List rows are edited by index, so a list that changed since it was read conflicts. Keeping a string's TTL needs Redis 6.0 or newer. Big keys show and edit only their first 10,000 elements.
- **Read-only** Redis connections run only commands Redis marks as reading (plus `INFO`, `CONFIG GET` and the RedisJSON reads); `EVAL` is refused, `EVAL_RO` allowed. This is DB Deck's own check, not a security boundary: for a real guarantee, sign in as an ACL user limited to `+@read`.
- The Server panel's settings need `CONFIG GET`, the clients list `CLIENT LIST`, Kill Client `CLIENT KILL` and the slow log `SLOWLOG`; managed services often refuse some of them, and the panel says so. Tested with Redis 8, Valkey 8 and KeyDB 6.3.

## Contributing

Contributions are welcome. You only need Docker, [Task](https://taskfile.dev) and VS Code — no local Node.js. See [CONTRIBUTING.md](CONTRIBUTING.md) to get set up in one command (`task setup`).

## Trademarks

PostgreSQL, MySQL, MariaDB, SQL Server, Azure SQL, Oracle, MongoDB, Redis, Valkey, KeyDB and SQLite are trademarks of their respective owners. DB Deck is an independent project, not affiliated with or endorsed by any of them.

## License

[MIT](LICENSE). DB Deck bundles open-source libraries listed with their licenses in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
