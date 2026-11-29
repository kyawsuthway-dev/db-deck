import { splitSql } from '../query/splitSql';
import type { RowLimit } from './index';
import type { Cell, ChangeStatement, ColumnInfo, ColumnValue, DiagramForeignKey, DiagramTable, DumpCell, FilterOperator, ImportOptions, ImportResult, ImportRow, RowChange, RunOptions, SchemaDiagram, SchemaEntry, ScriptOptions, ScriptResult, SqlDbType, StatementResult, TablePage } from '../types';

/** Rows kept per statement; the grid shows a "truncated" note beyond this. */
export const MAX_ROWS = 10_000;

/**
 * Keeps the first `MAX_ROWS + 1` rows of a result as they arrive and drops the rest, so a huge result never sits
 * in memory. The extra row lets `runEach` mark the result truncated.
 */
export class RowCollector {
  readonly rows: unknown[][] = [];

  add(row: unknown[]): void {
    if (this.rows.length <= MAX_ROWS) this.rows.push(row);
  }
}

/** What a driver returns for one statement, before values are turned into display text. */
export interface RawResult {
  columns: string[];
  rows: unknown[][];
  affectedRows?: number;
  /** Messages the server sent with it (SQL Server PRINT and informational messages). */
  messages?: string[];
}

/**
 * Runs statements one by one, timing each and stopping at the first error. A statement may return several
 * results (a SQL Server batch with two SELECTs): each is shown, with the statement's time on the first. A
 * `PartialResults` error keeps the results that came before it.
 */
/** How a driver lets `runEach` stop the statement in flight (built from the caller's `RunOptions`). */
export interface RunControl extends RunOptions {
  /** Asks the database to stop the statement running now (resolves once asked, not once stopped). */
  cancel: () => Promise<void>;
  /** Whether an error is the database reporting that it cancelled the statement. */
  isCancelError: (err: unknown) => boolean;
}

export const CANCELLED = 'Cancelled.';
const TIMEOUT_SETTING = 'dbDeck.query.timeoutSeconds';

/** What a statement stopped by the timeout shows (every database the same). */
export function cancelledAfter(timeoutMs: number): string {
  return `Cancelled after ${timeoutMs / 1000} s (${TIMEOUT_SETTING}).`;
}

/**
 * Runs statements in order, stopping at the first error. With `run`, a Cancel (`signal`) or the per-statement timeout
 * asks the database to stop the statement in flight, and nothing after it runs. A statement shows "Cancelled." only
 * when the database said it cancelled it (its rows so far are dropped); one that finished anyway keeps its result,
 * with a note, so a write is never reported as cancelled when it was committed.
 */
export async function runEach(
  statements: string[],
  exec: (sql: string) => Promise<RawResult | RawResult[]>,
  run?: RunControl,
): Promise<StatementResult[]> {
  const results: StatementResult[] = [];
  for (const [index, sql] of statements.entries()) {
    // Between statements, let a Cancel click (and SQLite, which can't stop mid-statement) be noticed.
    if (run && index > 0) await new Promise((resolve) => setImmediate(resolve));
    if (run?.signal?.aborted) {
      results.push({ sql, columns: [], rows: [], durationMs: 0, error: CANCELLED });
      break;
    }
    const started = performance.now();
    const elapsed = () => Math.round(performance.now() - started);
    const show = (raw: RawResult, first: boolean) =>
      results.push({
        sql,
        columns: raw.columns,
        rows: raw.rows.slice(0, MAX_ROWS).map((row) => row.map(toCell)),
        affectedRows: raw.affectedRows,
        messages: raw.messages?.length ? raw.messages : undefined,
        truncated: raw.rows.length > MAX_ROWS,
        durationMs: first ? elapsed() : 0,
      });
    // Set once a Cancel or the timeout asked the database to stop this statement.
    let requested: 'cancel' | 'timeout' | undefined;
    const request = (why: 'cancel' | 'timeout') => {
      if (requested || !run) return;
      requested = why;
      run.cancel().catch((err: unknown) => run.onCancelFailed?.(err));
    };
    const onAbort = () => request('cancel');
    run?.signal?.addEventListener('abort', onAbort, { once: true });
    const timeoutMs = run?.timeoutMs ?? 0;
    const timer = timeoutMs > 0 ? setTimeout(() => request('timeout'), timeoutMs) : undefined;
    const stopped = () => (requested === 'timeout' ? cancelledAfter(timeoutMs) : CANCELLED);
    try {
      const raw = await exec(sql);
      // SQLite runs a statement without yielding, so its timer can only be checked afterwards.
      if (!requested && timeoutMs > 0 && elapsed() > timeoutMs) requested = 'timeout';
      (Array.isArray(raw) ? raw : [raw]).forEach((r, i) => show(r, i === 0));
      if (requested) {
        const last = results[results.length - 1];
        const note =
          requested === 'timeout'
            ? `The statement ran longer than ${timeoutMs / 1000} s (${TIMEOUT_SETTING}) but finished before it could be cancelled; nothing after it was run.`
            : 'Cancel was requested, but the statement had already finished; nothing after it was run.';
        last.messages = [...(last.messages ?? []), note];
        break;
      }
    } catch (err) {
      const cause = err instanceof PartialResults ? err.cause : err;
      if (requested && run?.isCancelError(cause)) {
        // Rows that arrived before the cancel are dropped: a partial result could be mistaken for the whole one.
        results.push({ sql, columns: [], rows: [], durationMs: elapsed(), error: stopped() });
        break;
      }
      const before = err instanceof PartialResults ? err.results : [];
      before.forEach((r, i) => show(r, i === 0));
      results.push({ sql, columns: [], rows: [], durationMs: before.length ? 0 : elapsed(), error: errorMessage(cause) });
      break;
    } finally {
      clearTimeout(timer);
      run?.signal?.removeEventListener('abort', onAbort);
    }
  }
  return results;
}

/** A statement failed after some of its results arrived (a batch whose second query fails). */
export class PartialResults extends Error {
  constructor(
    readonly results: RawResult[],
    readonly cause: unknown,
  ) {
    super(errorMessage(cause));
  }
}

export function toCell(value: unknown): Cell {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean') return String(value);
  if (value instanceof Date) return isNaN(value.getTime()) ? String(value) : value.toISOString();
  if (value instanceof Uint8Array) return bytesToHex(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function bytesToHex(bytes: Uint8Array): string {
  const shown = 64;
  const hex = Array.from(bytes.subarray(0, shown), (b) => b.toString(16).padStart(2, '0')).join('');
  return bytes.length > shown ? `0x${hex}… (${bytes.length} bytes)` : `0x${hex}`;
}

/** Readable message for driver errors, including Node's empty-message network errors. */
export function errorMessage(err: unknown): string {
  if (err instanceof AggregateError && err.errors.length) {
    return [...new Set(err.errors.map(errorMessage))].join('; ');
  }
  if (err instanceof Error) {
    const { code, detail, hint } = err as Error & { code?: string; detail?: string; hint?: string };
    const parts = [err.message || code || err.name];
    if (detail) parts.push(`Detail: ${detail}`);
    if (hint) parts.push(`Hint: ${hint}`);
    return parts.join('\n');
  }
  return String(err);
}

/** How a database quotes identifiers: `"name"` (standard), `` `name` `` (MySQL) or `[name]` (SQL Server). */
export type IdentQuote = '"' | '`' | '[';

export function quoteIdent(name: string, quote: IdentQuote): string {
  if (quote === '[') return `[${name.split(']').join(']]')}]`;
  return quote + name.split(quote).join(quote + quote) + quote;
}


/**
 * `SELECT * … WHERE (…) ORDER BY … LIMIT … OFFSET …` for a table view. `from` is the already-quoted table name;
 * `condition` comes from `filterCondition()`. LIMIT/OFFSET is the same in every supported database;
 * a database that differs would build its own.
 */
export function buildPageQuery(from: string, quote: IdentQuote, page: TablePage, condition?: string): string {
  const limit = Math.max(0, Math.trunc(page.limit));
  const offset = Math.max(0, Math.trunc(page.offset));
  // On its own lines, so a trailing `-- comment` in the condition ends before ORDER BY / LIMIT.
  const where = condition ? ` WHERE (\n${condition}\n)` : '';
  const orderBy = page.orderBy.length
    ? ` ORDER BY ${page.orderBy.map((k) => `${quoteIdent(k.column, quote)} ${k.direction === 'desc' ? 'DESC' : 'ASC'}`).join(', ')}`
    : '';
  return `SELECT * FROM ${from}${where}${orderBy} LIMIT ${limit}${offset ? ` OFFSET ${offset}` : ''};`;
}

/** `SELECT COUNT(*)` for a table view's Count button, with the filter wrapped exactly as buildPageQuery does. */
export function buildCountQuery(from: string, condition?: string): string {
  const where = condition ? ` WHERE (\n${condition}\n)` : '';
  return `SELECT COUNT(*) FROM ${from}${where};`;
}

/** The count from a COUNT(*) result, as text (very large counts stay exact). Throws the statement's error. */
export function countFrom(result: StatementResult | undefined): string {
  if (!result) throw new Error('The count returned nothing.');
  if (result.error) throw new Error(result.error);
  const value = result.rows[0]?.[0];
  if (value === null || value === undefined) throw new Error('The count returned nothing.');
  return value;
}

/**
 * The filter box's condition, checked to be a single statement so `1=1; DROP TABLE t` never runs.
 * A trailing `;` is dropped. Returns undefined when nothing but whitespace or comments was typed.
 */
export function filterCondition(where: string | undefined, dialect: SqlDbType): string | undefined {
  if (!where?.trim()) return undefined;
  const parts = splitSql(where, dialect);
  if (parts.length > 1) throw new Error('The filter must be a single condition. Remove the ";" that ends it early.');
  return parts[0];
}

/** Operators the WHERE box suggests in every database. A driver may add its own (PostgreSQL: ILIKE). */
export const FILTER_OPERATORS: FilterOperator[] = [
  { label: '=', insert: '= ' },
  { label: '<>', insert: '<> ' },
  { label: '<', insert: '< ' },
  { label: '<=', insert: '<= ' },
  { label: '>', insert: '> ' },
  { label: '>=', insert: '>= ' },
  { label: 'LIKE', insert: 'LIKE ' },
  { label: 'NOT LIKE', insert: 'NOT LIKE ' },
  { label: 'IN (…)', insert: 'IN ()', caret: 4 },
  { label: 'NOT IN (…)', insert: 'NOT IN ()', caret: 8 },
  { label: 'IS NULL', insert: 'IS NULL ' },
  { label: 'IS NOT NULL', insert: 'IS NOT NULL ' },
  { label: 'BETWEEN … AND …', insert: 'BETWEEN  AND ', caret: 8 },
];

/**
 * Reserved words that are also common column names. A column with one of these names is quoted when
 * suggested, so `order = 1` doesn't become a syntax error. Not exhaustive: anything missing is still
 * valid SQL once the user quotes it.
 */
const RESERVED = new Set(
  ('all and any as asc between by case cast check collate column constraint create cross current_date ' +
    'current_time current_timestamp current_user default desc distinct do else end except false fetch for ' +
    'foreign from full grant group having in index inner insert intersect interval into is join key left ' +
    'like limit natural not null offset on or order outer primary range rank references right row rows ' +
    'select session_user set some table then to true union unique update user using values when where window with')
    .split(' '),
);

/** `name` bare when it matches `safe` and isn't a reserved word, otherwise quoted. */
export function identifierFor(name: string, quote: IdentQuote, safe: RegExp): string {
  return safe.test(name) && !RESERVED.has(name.toLowerCase()) ? name : quoteIdent(name, quote);
}

/**
 * `INSERT INTO … (…) VALUES (…);` per row, for export. Every value is a string literal, which each
 * database converts to the column's type; NULL stays NULL. `literal` quotes a value for the database.
 */
export function insertStatements(from: string, quote: IdentQuote, columns: string[], rows: Cell[][], literal: (value: string) => string): string {
  const cols = columns.map((c) => quoteIdent(c, quote)).join(', ');
  return rows
    .map((row) => `INSERT INTO ${from} (${cols}) VALUES (${row.map((v) => (v === null ? 'NULL' : literal(v))).join(', ')});\n`)
    .join('');
}

/** A standard SQL string literal: quotes doubled. Right for PostgreSQL (standard_conforming_strings) and SQLite. */
export function standardLiteral(value: string): string {
  return `'${value.split("'").join("''")}'`;
}

/** What `buildChangeStatements` needs to know about a database's SQL. Each driver defines one. */
export interface WriteDialect {
  quote: IdentQuote;
  /** Placeholder for the n-th parameter (1-based): `$1` or `?`. */
  placeholder(n: number): string;
  /**
   * NULL-safe equality of a column and a value (a placeholder, or a literal for review): `IS NOT DISTINCT FROM`,
   * `<=>`, `IS`, or SQL Server's `(c = @p OR (c IS NULL AND @p IS NULL))`. A plain `=` never matches NULL.
   */
  nullSafeEquals(column: string, value: string): string;
  /** An INSERT with every column at its default: `DEFAULT VALUES` or `() VALUES ()`. */
  allDefaults: string;
  /** A value as a SQL literal, for the review text only. */
  literal(value: string): string;
  /** A column's value as text, for conflict checks on types with no equality against text (json). */
  asText(column: string): string;
}

/**
 * UPDATE / INSERT / DELETE for pending table edits, with values as parameters.
 * UPDATE and DELETE match the primary key with `=` (so indexes are used), and UPDATE also checks the
 * original value of each edited cell with NULL-safe equality, so a row changed by someone else matches nothing.
 */
export function buildChangeStatements(from: string, dialect: WriteDialect, changes: RowChange[]): ChangeStatement[] {
  return changes.map((change) => {
    const params: Cell[] = [];
    const shown: string[] = [];
    const q = (column: string) => quoteIdent(column, dialect.quote);
    // Each value goes in twice: as a parameter for running, as a literal for review.
    const sql: string[] = [];
    const add = (text: string, display = text) => {
      sql.push(text);
      shown.push(display);
    };
    const value = (v: Cell) => {
      add(dialect.placeholder(params.push(v)), v === null ? 'NULL' : dialect.literal(v));
    };
    const keyMatch = (key: ColumnValue[]) =>
      key.forEach((k, i) => {
        add(`${i ? ' AND ' : ''}${q(k.column)} = `);
        value(k.value);
      });

    switch (change.kind) {
      case 'update':
        add(`UPDATE ${from} SET `);
        change.set.forEach((s, i) => {
          add(`${i ? ', ' : ''}${q(s.column)} = `);
          value(s.value);
        });
        add(' WHERE ');
        keyMatch(change.key);
        for (const s of change.set.filter((s) => s.check)) {
          const column = s.asText ? dialect.asText(q(s.column)) : q(s.column);
          const placeholder = dialect.placeholder(params.push(s.original));
          const literal = s.original === null ? 'NULL' : dialect.literal(s.original);
          add(` AND ${dialect.nullSafeEquals(column, placeholder)}`, ` AND ${dialect.nullSafeEquals(column, literal)}`);
        }
        break;
      case 'insert':
        if (!change.values.length) {
          add(`INSERT INTO ${from} ${dialect.allDefaults}`);
          break;
        }
        add(`INSERT INTO ${from} (${change.values.map((v) => q(v.column)).join(', ')}) VALUES (`);
        change.values.forEach((v, i) => {
          if (i) add(', ');
          value(v.value);
        });
        add(')');
        break;
      case 'delete':
        add(`DELETE FROM ${from} WHERE `);
        keyMatch(change.key);
        break;
    }
    return { kind: change.kind, sql: sql.join(''), params, display: `${shown.join('')};` };
  });
}

/** Thrown by `applyChanges` when a statement doesn't affect exactly one row; the transaction was rolled back. */
export class ChangeConflict extends Error {
  constructor(
    readonly index: number,
    readonly affected: number,
  ) {
    super(
      affected === 0
        ? `Change ${index + 1} matched no row: it was changed or deleted since the page was loaded. Nothing was saved.`
        : `Change ${index + 1} matched ${affected} rows instead of one. Nothing was saved.`,
    );
    this.name = 'ChangeConflict';
  }
}

export type TemplateKind = 'select' | 'insert' | 'update' | 'delete';

/**
 * Starting SQL for a table (Generate SQL). It's opened in an editor, never run by DB Deck. Run unedited,
 * INSERT inserts NULLs and UPDATE / DELETE match no row (`WHERE <key> = NULL`, or `WHERE 1 = 0` without a
 * key), so a forgotten edit can't change existing rows. `name` is the table as it should be written;
 * `ident` writes a column name (quoted only when needed).
 */
export function buildTemplate(
  kind: TemplateKind,
  name: string,
  columns: ColumnInfo[],
  ident: (name: string) => string,
  rowLimit: RowLimit = 'limit',
): string {
  // Column names and types go into `--` comments; a line break in a quoted name must not end the comment.
  const note = (c: ColumnInfo) => `${c.name} ${c.type}${c.nullable ? '' : ' NOT NULL'}`.replace(/[\r\n]+/g, ' ');
  const key = columns.filter((c) => c.primaryKey);
  const where = key.length
    ? `WHERE ${key.map((c) => `${ident(c.name)} = NULL`).join(' AND ')}; -- matches no row until you fill in the key`
    : 'WHERE 1 = 0; -- no primary key: replace with a condition';
  const list = (items: string[], comments: string[]) =>
    items.map((item, i) => `  ${item}${i < items.length - 1 ? ',' : ''} -- ${comments[i]}`).join('\n');
  switch (kind) {
    case 'select': {
      const list = columns.map((c, i) => `  ${ident(c.name)}${i < columns.length - 1 ? ',' : ''}`).join('\n');
      const head = rowLimit === 'top' ? 'SELECT TOP (100)' : 'SELECT';
      const tail = rowLimit === 'top' ? '' : rowLimit === 'fetch' ? '\nFETCH FIRST 100 ROWS ONLY' : '\nLIMIT 100';
      return `${head}\n${list}\nFROM ${name}${tail};\n`;
    }
    case 'insert':
      return `INSERT INTO ${name} (\n${columns.map((c, i) => `  ${ident(c.name)}${i < columns.length - 1 ? ',' : ''}`).join('\n')}\n) VALUES (\n${list(
        columns.map(() => 'NULL'),
        columns.map(note),
      )}\n);\n`;
    case 'update': {
      const set = columns.filter((c) => !c.primaryKey);
      const targets = set.length ? set : columns;
      return `UPDATE ${name}\nSET\n${list(
        targets.map((c) => `${ident(c.name)} = NULL`),
        targets.map(note),
      )}\n${where}\n`;
    }
    case 'delete':
      return `DELETE FROM ${name}\n${where}\n`;
  }
}

/** Rows per INSERT statement in dumps; small enough for every database's statement limits. */
export const DUMP_INSERT_ROWS = 250;

/** Like toCell, but binary values stay complete (as hex): a dump must restore every byte. */
export function toDumpCell(value: unknown): DumpCell {
  if (value instanceof Uint8Array) return { hex: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('hex') };
  return toCell(value);
}

/** SELECT of some columns, one page, for dumps. Identifiers are quoted; nothing comes from the user. */
export function buildDumpQuery(from: string, quote: IdentQuote, columns: string[], page: TablePage): string {
  const cols = columns.map((c) => quoteIdent(c, quote)).join(', ');
  return buildPageQuery(from, quote, page).replace(/^SELECT \* FROM /, `SELECT ${cols} FROM `);
}

/**
 * Multi-row INSERTs (DUMP_INSERT_ROWS rows each) for dumps. `literal` writes a text value; `hex` a binary one.
 * `between` goes between the column list and VALUES (PostgreSQL's OVERRIDING SYSTEM VALUE).
 */
export function dumpInserts(
  from: string,
  quote: IdentQuote,
  columns: string[],
  rows: DumpCell[][],
  literal: (value: string) => string,
  hex: (hex: string) => string,
  between = '',
): string {
  if (!rows.length) return '';
  const head = `INSERT INTO ${from} (${columns.map((c) => quoteIdent(c, quote)).join(', ')})${between ? ` ${between}` : ''} VALUES\n`;
  const value = (v: DumpCell) => (v === null ? 'NULL' : typeof v === 'object' ? hex(v.hex) : literal(v));
  let out = '';
  for (let i = 0; i < rows.length; i += DUMP_INSERT_ROWS) {
    const chunk = rows.slice(i, i + DUMP_INSERT_ROWS);
    out += head + chunk.map((row) => `(${row.map(value).join(', ')})`).join(',\n') + ';\n';
  }
  return out;
}

/** A script statement failed. `index` is the statement's position (0-based) in the script. */
export class ScriptError extends Error {
  constructor(
    readonly index: number,
    readonly failure: unknown,
  ) {
    super(errorMessage(failure));
  }
}

/** The user cancelled a running script. */
export class ScriptCancelled extends Error {
  constructor(readonly done: number) {
    super('Cancelled.');
  }
}

/**
 * The shared loop of `Driver.runScript`: runs statements one by one through `exec` (returning rows affected
 * by DML, or undefined), inside `tx` when asked, and rolls back on error or cancel. The driver opens and
 * closes its own connection around this.
 */
export async function runScriptStatements(
  statements: string[],
  options: ScriptOptions,
  exec: (sql: string) => Promise<number | undefined>,
  tx: { begin(): Promise<void>; commit(): Promise<void>; rollback(): Promise<void> },
): Promise<ScriptResult> {
  let affectedRows = 0;
  if (options.transaction) await tx.begin();
  try {
    for (const [i, sql] of statements.entries()) {
      if (options.cancelled?.()) throw new ScriptCancelled(i);
      try {
        affectedRows += (await exec(sql)) ?? 0;
      } catch (err) {
        throw new ScriptError(i, err);
      }
      options.onProgress?.(i + 1);
    }
    if (options.transaction) await tx.commit();
  } catch (err) {
    if (options.transaction) await tx.rollback().catch(() => {});
    throw err;
  }
  return { statements: statements.length, affectedRows };
}

/** A row of an import failed; `line` is its line in the file. Everything was rolled back. */
export class ImportError extends Error {
  constructor(
    readonly line: number,
    readonly failure: unknown,
  ) {
    const column = (failure as { column?: string })?.column;
    super(`${errorMessage(failure)}${column ? ` (column ${column})` : ''}`);
  }
}

/** The user cancelled an import. Everything was rolled back. */
export class ImportCancelled extends Error {
  constructor(readonly inserted: number) {
    super('Cancelled.');
  }
}

/** `INSERT INTO t (a, b) VALUES (?, ?), (?, ?)` for `rows` rows, with the database's placeholders. */
export function buildInsertBatch(from: string, quote: IdentQuote, columns: string[], rows: number, placeholder: (n: number) => string): string {
  let n = 0;
  const one = () => `(${columns.map(() => placeholder(++n)).join(', ')})`;
  const values = Array.from({ length: rows }, one).join(', ');
  return `INSERT INTO ${from} (${columns.map((c) => quoteIdent(c, quote)).join(', ')}) VALUES ${values}`;
}

/** What a driver gives `importRowsWith`: its own connection's statements. */
export interface ImportOps {
  begin(): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
  /** SAVEPOINT / ROLLBACK TO / RELEASE with this fixed name. */
  savepoint(): Promise<void>;
  rollbackToSavepoint(): Promise<void>;
  releaseSavepoint(): Promise<void>;
  /** DELETE FROM the table; returns the rows removed. */
  deleteAll(): Promise<number>;
  /** One multi-row INSERT of these rows' values. */
  insert(rows: ImportRow[]): Promise<void>;
  /** Rows per INSERT, from the database's limit on parameters per statement. */
  batchRows: number;
}

/**
 * The shared loop of `Driver.importRows`: one transaction, batches under a savepoint. When a batch fails,
 * its rows are tried one by one to name the failing line; then everything is rolled back.
 */
export async function importRowsWith(rows: AsyncIterable<ImportRow>, options: ImportOptions, ops: ImportOps): Promise<ImportResult> {
  let inserted = 0;
  let deleted = 0;
  await ops.begin();
  const flush = async (batch: ImportRow[]) => {
    if (!batch.length) return;
    if (options.cancelled?.()) throw new ImportCancelled(inserted);
    await ops.savepoint();
    try {
      await ops.insert(batch);
      await ops.releaseSavepoint();
    } catch (err) {
      await ops.rollbackToSavepoint();
      for (const row of batch) {
        try {
          await ops.savepoint();
          await ops.insert([row]);
          await ops.releaseSavepoint();
        } catch (rowErr) {
          throw new ImportError(row.line, rowErr);
        }
      }
      // Every row worked on its own (a batch-only limit?): report the batch's first line.
      throw new ImportError(batch[0].line, err);
    }
    inserted += batch.length;
    options.onProgress?.(inserted);
  };
  try {
    if (options.deleteFirst) deleted = await ops.deleteAll();
    let batch: ImportRow[] = [];
    for await (const row of rows) {
      batch.push(row);
      if (batch.length >= ops.batchRows) {
        await flush(batch);
        batch = [];
      }
    }
    await flush(batch);
    await ops.commit();
  } catch (err) {
    await ops.rollback().catch(() => {});
    throw err;
  }
  return { inserted, deleted };
}

/** Rows per INSERT: the database's parameter limit divided by the columns, at most 1,000. */
export function importBatchRows(maxParameters: number, columns: number): number {
  return Math.max(1, Math.min(1_000, Math.floor(maxParameters / Math.max(1, columns))));
}

/** "12.3 MB" for the Server panel. */
export function formatBytes(bytes: number): string {
  const units = ['bytes', 'KB', 'MB', 'GB', 'TB'];
  let n = bytes;
  let u = 0;
  while (n >= 1024 && u < units.length - 1) {
    n /= 1024;
    u++;
  }
  return u ? `${n.toFixed(1)} ${units[u]}` : `${n} bytes`;
}

/** "3d 4h 12m" for the Server panel. */
export function formatDuration(seconds: number): string {
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return d ? `${d}d ${h}h ${m}m` : h ? `${h}h ${m}m` : `${m}m ${Math.floor(seconds % 60)}s`;
}

/** Catalog rows, in column / key / FK order, as a `SchemaDiagram` (shared by the drivers' `schemaDiagram`). */
export function assembleDiagram(
  columns: { table: string; name: string; type: string; nullable: boolean }[],
  keys: { table: string; key: string; primary: boolean; column: string }[],
  fks: { table: string; name: string; column: string; refSchema?: string; refTable: string; refColumn: string }[],
): SchemaDiagram {
  const tables = new Map<string, DiagramTable>();
  for (const c of columns) {
    const t = tables.get(c.table) ?? { name: c.table, columns: [], uniques: [] };
    t.columns.push({ name: c.name, type: c.type, nullable: c.nullable, primaryKey: false });
    tables.set(c.table, t);
  }
  const byKey = new Map<string, { table: string; primary: boolean; columns: string[] }>();
  for (const k of keys) {
    const id = `${k.table}\u0000${k.key}`;
    const entry = byKey.get(id) ?? { table: k.table, primary: k.primary, columns: [] };
    entry.columns.push(k.column);
    byKey.set(id, entry);
  }
  for (const k of byKey.values()) {
    const t = tables.get(k.table);
    if (!t) continue;
    if (k.primary) for (const c of t.columns) c.primaryKey ||= k.columns.includes(c.name);
    else t.uniques.push(k.columns);
  }
  const byFk = new Map<string, DiagramForeignKey>();
  for (const f of fks) {
    if (!tables.has(f.table)) continue;
    const id = `${f.table}\u0000${f.name}`;
    const entry = byFk.get(id) ?? { name: f.name, table: f.table, columns: [], ...(f.refSchema !== undefined ? { refSchema: f.refSchema } : {}), refTable: f.refTable, refColumns: [] };
    entry.columns.push(f.column);
    entry.refColumns.push(f.refColumn);
    byFk.set(id, entry);
  }
  return { tables: [...tables.values()].sort((a, b) => a.name.localeCompare(b.name)), foreignKeys: [...byFk.values()] };
}

/** Schemas in tree order: the default one first, then user ones, then system ones, each by name. */
export function treeSchemas(names: string[], defaultName: string | undefined, isSystem: (name: string) => boolean): SchemaEntry[] {
  const entries = names.map((name): SchemaEntry => ({ name, isDefault: name === defaultName, system: isSystem(name) }));
  const rank = (e: SchemaEntry) => (e.isDefault ? 0 : e.system ? 2 : 1);
  return entries.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}
