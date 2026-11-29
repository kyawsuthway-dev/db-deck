// The MongoDB query editor's language (phase 3b, decisions P7–P9): a fixed subset of mongosh, parsed by DB Deck and
// never run as JavaScript. Statements end at `;` or at the end of a line where they're complete (a line starting with
// `.` continues a chain). Arguments are mongosh literals read by `shellSyntax.ts`. Pure: no library, no `vscode`.
import { readValue, ShellSyntaxError, type ShellValue } from './shellSyntax';

export type ObjectValue = ShellValue & { t: 'object' };

/** Collection methods, with what each takes (checked before anything runs). */
const METHODS = {
  find: { min: 0, max: 3, reads: true },
  findOne: { min: 0, max: 3, reads: true },
  aggregate: { min: 0, max: 2, reads: true },
  countDocuments: { min: 0, max: 2, reads: true },
  estimatedDocumentCount: { min: 0, max: 1, reads: true },
  distinct: { min: 1, max: 3, reads: true },
  insertOne: { min: 1, max: 2, reads: false },
  insertMany: { min: 1, max: 2, reads: false },
  updateOne: { min: 2, max: 3, reads: false },
  updateMany: { min: 2, max: 3, reads: false },
  replaceOne: { min: 2, max: 3, reads: false },
  deleteOne: { min: 1, max: 2, reads: false },
  deleteMany: { min: 1, max: 2, reads: false },
  findOneAndUpdate: { min: 2, max: 3, reads: false },
  findOneAndReplace: { min: 2, max: 3, reads: false },
  findOneAndDelete: { min: 1, max: 2, reads: false },
  createIndex: { min: 1, max: 2, reads: false },
  dropIndex: { min: 1, max: 1, reads: false },
  drop: { min: 0, max: 0, reads: false },
} as const;
export type CollectionMethod = keyof typeof METHODS;
export const COLLECTION_METHODS = Object.keys(METHODS) as CollectionMethod[];

/** Cursor methods after find (and the two harmless ones after aggregate). */
const FIND_CHAIN = ['sort', 'limit', 'skip', 'project', 'projection', 'count', 'toArray', 'pretty'] as const;
export type ChainMethod = (typeof FIND_CHAIN)[number];
export const CURSOR_METHODS: readonly string[] = FIND_CHAIN;

/** `db.` functions besides collections. */
export const DB_FUNCTIONS = ['getCollection', 'runCommand', 'adminCommand', 'getCollectionNames'] as const;

/** Commands a read-only connection may run (decision P9); `aggregate` only without $out / $merge. */
const READING_COMMANDS = new Set([
  'ping', 'buildInfo', 'buildinfo', 'hello', 'isMaster', 'ismaster', 'serverStatus', 'dbStats', 'dbstats', 'collStats', 'collstats',
  'listCollections', 'listDatabases', 'listIndexes', 'count', 'distinct', 'find', 'aggregate', 'explain', 'getParameter',
  'connectionStatus', 'hostInfo', 'currentOp', 'getCmdLineOpts', 'replSetGetStatus', 'dataSize', 'validate',
]);
/** Commands that run JavaScript (server-side code is never sent, decision B). */
const JAVASCRIPT_COMMANDS = new Set(['mapReduce', 'mapreduce', 'eval', '$eval']);

export type ShellStatement =
  | { kind: 'use'; database: string }
  | { kind: 'show'; what: 'databases' | 'collections' }
  | { kind: 'command'; admin: boolean; command: ObjectValue }
  | { kind: 'method'; collection: string; method: CollectionMethod; args: ShellValue[]; chain: { name: ChainMethod; args: ShellValue[] }[] };

export interface StatementRange {
  start: number;
  end: number;
  text: string;
}

/**
 * The statements of an editor's text, with their offsets (CodeLens, run at the cursor). Comments and blank lines
 * between statements belong to none.
 */
export function splitShellRanges(text: string): StatementRange[] {
  const ranges: StatementRange[] = [];
  let start = -1;
  let last = -1; // the last significant character of the current statement
  let depth = 0;
  const end = () => {
    if (start >= 0) ranges.push({ start, end: last + 1, text: text.slice(start, last + 1) });
    start = -1;
    last = -1;
    depth = 0;
  };
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '/' && text[i + 1] === '/') {
      const nl = text.indexOf('\n', i);
      i = nl === -1 ? text.length : nl;
      continue;
    }
    if (c === '/' && text[i + 1] === '*') {
      const close = text.indexOf('*/', i + 2);
      i = close === -1 ? text.length : close + 2;
      continue;
    }
    if (c === '\n') {
      if (start >= 0 && depth === 0 && nextSignificant(text, i + 1) !== '.') end();
      i++;
      continue;
    }
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === ';' && depth === 0) {
      end();
      i++;
      continue;
    }
    if (start < 0) start = i;
    if (c === "'" || c === '"' || c === '`') {
      i = skipString(text, i);
      last = i - 1;
      continue;
    }
    if (c === '/' && regexAllowed(text, last)) {
      i = skipRegex(text, i);
      last = i - 1;
      continue;
    }
    if (c === '(' || c === '[' || c === '{') depth++;
    else if ((c === ')' || c === ']' || c === '}') && depth > 0) depth--;
    last = i;
    i++;
  }
  end();
  return ranges;
}

/** The statement containing `offset`, or the one ending just before it on the same line (the cursor after `;`). */
export function shellStatementAt(text: string, offset: number): StatementRange | undefined {
  const ranges = splitShellRanges(text);
  return (
    ranges.find((r) => offset >= r.start && offset <= r.end) ??
    [...ranges].reverse().find((r) => r.end <= offset && !text.slice(r.end, offset).includes('\n'))
  );
}

/**
 * What to run for the text from `start` to `end`: prefixed with the database of the last `use` above it, so a
 * statement run on its own (or later from history) runs where the editor said.
 */
export function runText(text: string, start: number, end: number): string {
  const body = text.slice(start, end).trim();
  const ranges = splitShellRanges(text);
  const first = ranges.find((r) => r.end > start && r.start < end);
  if (first && USE.test(first.text)) return body;
  const use = [...ranges].reverse().find((r) => r.end <= start && USE.test(r.text));
  return use ? `${use.text.trim()}\n${body}` : body;
}

const USE = /^use\s+\S+\s*$/;

/** One statement's text → what to run. Throws `ShellSyntaxError` naming what's wrong (columns in this text). */
export function parseStatement(text: string): ShellStatement {
  const c = new Cursor(text);
  c.space();
  const use = /^use\s+([^\s;]+)\s*$/.exec(text.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, '').trim());
  if (use) return { kind: 'use', database: use[1] };
  const word = c.word();
  if (word === 'show') {
    c.space();
    const what = c.word();
    c.done('show dbs or show collections');
    if (what === 'dbs' || what === 'databases') return { kind: 'show', what: 'databases' };
    if (what === 'collections' || what === 'tables') return { kind: 'show', what: 'collections' };
    throw c.error('DB Deck runs show dbs and show collections.');
  }
  if (word === 'use') throw c.error('use needs a database name, like use sample.');
  if (word !== 'db') throw c.error(`DB Deck runs db.<collection>.<method>(…), db.runCommand(…), use and show. ${HELP}`, 0);
  c.expect('.');
  let collection: string;
  if (c.peek() === '[') {
    c.i++;
    collection = c.stringArg('a collection name');
    c.expect(']');
  } else {
    const name = c.word();
    if (!name) throw c.error('Expected a collection name after db.');
    if (name === 'runCommand' || name === 'adminCommand') {
      const args = c.args();
      if (args.length !== 1 || args[0].t !== 'object') throw c.error(`${name} takes one command document, like ${name}({ ping: 1 }).`);
      c.done();
      const first = args[0].entries[0]?.[0];
      if (!first) throw c.error('The command document is empty.');
      if (JAVASCRIPT_COMMANDS.has(first)) throw c.error(`${first} runs JavaScript on the server, which DB Deck doesn't send.`);
      return { kind: 'command', admin: name === 'adminCommand', command: args[0] };
    }
    if (name === 'getCollectionNames') {
      if (c.args().length) throw c.error('getCollectionNames takes no arguments.');
      c.done();
      return { kind: 'show', what: 'collections' };
    }
    if (name === 'getCollection') {
      const args = c.args();
      if (args.length !== 1 || args[0].t !== 'string') throw c.error("getCollection takes the collection's name, like getCollection('orders').");
      collection = args[0].v;
    } else {
      // db.system.views.find(): dotted names until the method.
      const parts = [name];
      while (c.peek() === '.') {
        const save = c.i;
        c.i++;
        const next = c.word();
        if (!next) throw c.error('Expected a name after the dot.');
        c.space();
        if (c.peek() === '(') {
          c.i = save;
          break;
        }
        parts.push(next);
      }
      collection = parts.join('.');
    }
  }
  c.expect('.');
  const methodAt = c.i;
  const method = c.word();
  if (!(method in METHODS)) {
    throw c.error(`${method || 'That'} isn't a method DB Deck runs. Use one of ${COLLECTION_METHODS.join(', ')}.`, methodAt);
  }
  const m = method as CollectionMethod;
  const args = c.args();
  const { min, max } = METHODS[m];
  if (args.length < min || args.length > max) {
    throw c.error(`${m} takes ${min === max ? min : `${min} to ${max}`} argument${max === 1 ? '' : 's'}.`, methodAt);
  }
  checkArgs(m, args, c, methodAt);
  const chain: { name: ChainMethod; args: ShellValue[] }[] = [];
  for (;;) {
    c.space();
    if (c.peek() !== '.') break;
    c.i++;
    const at = c.i;
    const name = c.word();
    const allowed: readonly string[] = m === 'find' ? FIND_CHAIN : m === 'aggregate' ? ['toArray', 'pretty'] : [];
    if (!allowed.includes(name)) {
      throw c.error(allowed.length ? `After ${m}(…) DB Deck runs .${allowed.join('(), .')}().` : `Nothing can follow ${m}(…) here.`, at);
    }
    const chainArgs = c.args();
    checkChain(name as ChainMethod, chainArgs, c, at);
    if (chain.some((x) => x.name === 'count')) throw c.error('.count() ends the statement.', at);
    chain.push({ name: name as ChainMethod, args: chainArgs });
  }
  c.done();
  return { kind: 'method', collection, method: m, args, chain };
}

/** Whether a statement only reads (read-only connections run nothing else, decision P9). */
export function readingStatement(st: ShellStatement): boolean {
  switch (st.kind) {
    case 'use':
    case 'show':
      return true;
    case 'method':
      return METHODS[st.method].reads && !(st.method === 'aggregate' && writesOut(st.args[0]));
    case 'command': {
      const [name, value] = st.command.entries[0];
      if (!READING_COMMANDS.has(name)) return false;
      if (name === 'aggregate') return !writesOut(st.command.entries.find(([k]) => k === 'pipeline')?.[1]);
      // explain of anything is a plan, never a write (MongoDB runs no writes for explain).
      if (name === 'explain') return value?.t === 'object';
      return true;
    }
  }
}

/** Whether a statement can be explained (Explain / Explain Analyze, decision P11). */
export function explainable(st: ShellStatement): boolean {
  return st.kind === 'method' && ['find', 'findOne', 'aggregate', 'countDocuments', 'distinct'].includes(st.method) && !st.chain.some((x) => x.name === 'count');
}

const HELP = 'For example: db.orders.find({ status: \'paid\' }).sort({ total: -1 }).limit(10)';

/** A pipeline ending in $out or $merge writes a collection. */
function writesOut(pipeline: ShellValue | undefined): boolean {
  return pipeline?.t === 'array' && pipeline.items.some((stage) => stage.t === 'object' && stage.entries.some(([k]) => k === '$out' || k === '$merge'));
}

function checkArgs(m: CollectionMethod, args: ShellValue[], c: Cursor, at: number): void {
  const need = (i: number, ok: (v: ShellValue) => boolean, what: string) => {
    if (args[i] !== undefined && !ok(args[i])) throw c.error(`${m}: argument ${i + 1} should be ${what}.`, at);
  };
  const doc = (v: ShellValue) => v.t === 'object';
  const docOrNull = (v: ShellValue) => v.t === 'object' || v.t === 'null';
  switch (m) {
    case 'find':
    case 'findOne':
      need(0, docOrNull, 'a filter document');
      need(1, docOrNull, 'a projection document');
      need(2, doc, 'an options document');
      break;
    case 'aggregate':
      need(0, (v) => v.t === 'array', 'a pipeline: an array of stages');
      need(1, doc, 'an options document');
      break;
    case 'distinct':
      need(0, (v) => v.t === 'string', "a field name, like 'status'");
      need(1, doc, 'a filter document');
      need(2, doc, 'an options document');
      break;
    case 'insertMany':
      need(0, (v) => v.t === 'array' && v.items.every(doc), 'an array of documents');
      need(1, doc, 'an options document');
      break;
    case 'updateOne':
    case 'updateMany':
    case 'findOneAndUpdate':
      need(0, doc, 'a filter document');
      need(1, (v) => (v.t === 'object' && v.entries.length > 0 && v.entries.every(([k]) => k.startsWith('$'))) || v.t === 'array', 'update operators ({ $set: { … } }) or a pipeline');
      need(2, doc, 'an options document');
      break;
    case 'replaceOne':
    case 'findOneAndReplace':
      need(0, doc, 'a filter document');
      need(1, (v) => v.t === 'object' && !v.entries.some(([k]) => k.startsWith('$')), 'a whole document (no $ operators)');
      need(2, doc, 'an options document');
      break;
    case 'dropIndex':
      need(0, (v) => v.t === 'string' || v.t === 'object', 'an index name or its keys');
      break;
    default:
      args.forEach((_, i) => need(i, doc, 'a document'));
  }
}

function checkChain(name: ChainMethod, args: ShellValue[], c: Cursor, at: number): void {
  const one = (ok: (v: ShellValue) => boolean, what: string) => {
    if (args.length !== 1 || !ok(args[0])) throw c.error(`.${name}() takes ${what}.`, at);
  };
  if (name === 'sort' || name === 'project' || name === 'projection') one((v) => v.t === 'object', 'a document');
  else if (name === 'limit' || name === 'skip') one((v) => v.t === 'number' && /^\d+$/.test(v.raw), 'a whole number');
  else if (args.length) throw c.error(`.${name}() takes no arguments.`, at);
}

class Cursor {
  i = 0;
  constructor(private readonly s: string) {}

  peek(): string {
    return this.s[this.i] ?? '';
  }

  error(message: string, at = this.i): ShellSyntaxError {
    const line = this.s.slice(0, at).split('\n').length;
    const column = at - this.s.lastIndexOf('\n', at - 1);
    return new ShellSyntaxError(`${message} (column ${column}${line > 1 ? `, line ${line}` : ''})`, at);
  }

  space(): void {
    for (;;) {
      while (/\s/.test(this.peek())) this.i++;
      if (this.s.startsWith('//', this.i)) {
        const nl = this.s.indexOf('\n', this.i);
        this.i = nl === -1 ? this.s.length : nl;
      } else if (this.s.startsWith('/*', this.i)) {
        const close = this.s.indexOf('*/', this.i + 2);
        this.i = close === -1 ? this.s.length : close + 2;
      } else {
        return;
      }
    }
  }

  word(): string {
    this.space();
    const m = /^[A-Za-z_$][\w$]*/.exec(this.s.slice(this.i));
    if (!m) return '';
    this.i += m[0].length;
    return m[0];
  }

  expect(ch: string): void {
    this.space();
    if (this.peek() !== ch) throw this.error(`Expected ${ch} here.`);
    this.i++;
  }

  stringArg(what: string): string {
    this.space();
    const { value, end } = this.value();
    if (value.t !== 'string') throw this.error(`Expected ${what} in quotes.`);
    this.i = end;
    return value.v;
  }

  /** `(a, b, …)`: mongosh literals. */
  args(): ShellValue[] {
    this.expect('(');
    const out: ShellValue[] = [];
    this.space();
    while (this.peek() !== ')') {
      const { value, end } = this.value();
      out.push(value);
      this.i = end;
      this.space();
      if (this.peek() === ',') {
        this.i++;
        this.space();
      } else if (this.peek() !== ')') {
        throw this.error(this.i >= this.s.length ? 'A ) is missing at the end.' : 'Expected , or ) between arguments.');
      }
    }
    this.i++;
    return out;
  }

  /** Nothing but comments, `;` and space may follow. */
  done(expected?: string): void {
    this.space();
    if (this.peek() === ';') this.i++;
    this.space();
    if (this.i < this.s.length) throw this.error(expected ? `Expected ${expected}.` : 'Unexpected text after the statement (one statement at a time; end it with ; or a new line).');
  }

  private value(): { value: ShellValue; end: number } {
    try {
      return readValue(this.s, this.i);
    } catch (err) {
      if (err instanceof ShellSyntaxError) throw err;
      throw this.error(String(err));
    }
  }
}

function nextSignificant(text: string, from: number): string {
  let i = from;
  for (;;) {
    while (i < text.length && /\s/.test(text[i])) i++;
    if (text.startsWith('//', i)) {
      const nl = text.indexOf('\n', i);
      if (nl === -1) return '';
      i = nl;
    } else if (text.startsWith('/*', i)) {
      const close = text.indexOf('*/', i + 2);
      if (close === -1) return '';
      i = close + 2;
    } else {
      return text[i] ?? '';
    }
  }
}

function skipString(text: string, i: number): number {
  const q = text[i];
  for (let j = i + 1; j < text.length; j++) {
    if (text[j] === '\\') j++;
    else if (text[j] === q) return j + 1;
    else if (text[j] === '\n' && q !== '`') return j;
  }
  return text.length;
}

function skipRegex(text: string, i: number): number {
  let inClass = false;
  for (let j = i + 1; j < text.length; j++) {
    const c = text[j];
    if (c === '\\') j++;
    else if (c === '\n') return j;
    else if (c === '[') inClass = true;
    else if (c === ']') inClass = false;
    else if (c === '/' && !inClass) {
      let k = j + 1;
      while (/[a-z]/.test(text[k] ?? '')) k++;
      return k;
    }
  }
  return text.length;
}

/** A `/` starts a regex after an opening bracket, a comma, a colon or nothing. */
function regexAllowed(text: string, last: number): boolean {
  return last < 0 || '([{,:=!&|?'.includes(text[last]);
}

/** `$` names the editor suggests: query and update operators, then aggregation stages. */
export const SHELL_OPERATORS = [
  '$eq', '$ne', '$gt', '$gte', '$lt', '$lte', '$in', '$nin', '$exists', '$type', '$regex', '$and', '$or', '$nor', '$not',
  '$elemMatch', '$size', '$all', '$expr', '$mod', '$set', '$unset', '$inc', '$mul', '$min', '$max', '$rename', '$push',
  '$pull', '$addToSet', '$pop', '$currentDate', '$setOnInsert', '$match', '$group', '$project', '$sort', '$limit', '$skip',
  '$lookup', '$unwind', '$count', '$addFields', '$replaceWith', '$facet', '$sum', '$avg', '$first', '$last',
];

/** What the editor should suggest at the end of `before` (the text up to the cursor in the current statement). */
export type ShellCompletion =
  | { kind: 'db' }
  | { kind: 'method' }
  | { kind: 'cursor' }
  | { kind: 'operator' }
  | { kind: 'field'; collection: string }
  | undefined;

export function shellCompletion(before: string): ShellCompletion {
  if (/(^|[^\w$.])db\.[A-Za-z_$]?[\w$]*$/.test(before)) return { kind: 'db' };
  if (/(^|[^\w$.])db\.(getCollection\(\s*(['"]).*?\3\s*\)|[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*)\.[A-Za-z_$]?[\w$]*$/.test(before)) return { kind: 'method' };
  if (/\)\s*\.[A-Za-z_$]?[\w$]*$/.test(before)) return { kind: 'cursor' };
  if (/\$[\w]*$/.test(before)) return { kind: 'operator' };
  if (/[{,]\s*[A-Za-z_][\w.]*$/.test(before)) {
    const collection = statementCollection(before);
    if (collection) return { kind: 'field', collection };
  }
  return undefined;
}

/** The collection a statement is about, from its start (`db.orders.` or `db.getCollection('orders').`). */
export function statementCollection(text: string): string | undefined {
  const m = /(?:^|[^\w$.])db\.(?:getCollection\(\s*(['"])(.+?)\1\s*\)|([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*?))\.[A-Za-z_$][\w$]*\s*\(/.exec(text);
  return m ? (m[2] ?? m[3]) : undefined;
}

/** The database of the last `use` before `offset`, if any. */
export function databaseAt(text: string, offset: number): string | undefined {
  const use = splitShellRanges(text)
    .filter((r) => r.end <= offset)
    .reverse()
    .find((r) => /^use\s+\S+\s*$/.test(r.text));
  return use && /^use\s+(\S+)/.exec(use.text)![1];
}
