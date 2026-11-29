// mongosh's literal syntax (decision M3): `{ status: 'paid', total: { $gt: 10 }, _id: ObjectId('…') }`, parsed by
// DB Deck into a tree the driver turns into BSON. Never evaluated: there is no JavaScript here, only literals and a
// fixed list of constructors. Pure (no library, no `vscode`), so it's tested in plain Node; the query editor
// (`shellStatement.ts`) reads its arguments with the same parser.

export type ShellValue =
  | { t: 'object'; entries: [string, ShellValue][] }
  | { t: 'array'; items: ShellValue[] }
  | { t: 'string'; v: string }
  /** The number as written, so a big integer keeps every digit (the driver decides Int32 / Long / Double). */
  | { t: 'number'; raw: string }
  | { t: 'bool'; v: boolean }
  | { t: 'null' }
  | { t: 'regex'; pattern: string; flags: string }
  | { t: 'call'; name: ShellConstructor; args: ShellValue[] };

/** The constructors the parser accepts (mongosh's names and their aliases); anything else is refused. */
export const SHELL_CONSTRUCTORS = [
  'ObjectId',
  'ISODate',
  'Date',
  'NumberInt',
  'Int32',
  'NumberLong',
  'Long',
  'NumberDecimal',
  'Decimal128',
  'Double',
  'UUID',
  'Timestamp',
  'MinKey',
  'MaxKey',
  'BinData',
] as const;
export type ShellConstructor = (typeof SHELL_CONSTRUCTORS)[number];

/** Operators that run JavaScript on the server: never sent (DB Deck doesn't run code). */
const SERVER_JAVASCRIPT = new Set(['$where', '$function', '$accumulator']);

export class ShellSyntaxError extends Error {
  constructor(
    message: string,
    /** 0-based offset into the text. */
    readonly offset: number,
  ) {
    super(message);
  }
}

/**
 * A filter typed in the Filter box: one document (`{ … }`), or nothing (all documents). Throws `ShellSyntaxError`
 * naming what's wrong and where.
 */
export function parseFilter(text: string): ShellValue & { t: 'object' } {
  const p = new Parser(text);
  p.space();
  if (p.done()) return { t: 'object', entries: [] };
  if (p.peek() !== '{') throw p.error('A filter is one document in braces, like { status: \'paid\' }.');
  const value = p.value() as ShellValue & { t: 'object' };
  p.space();
  if (!p.done()) throw p.error('Only one document is allowed; remove what follows it.');
  refuseJavaScript(value, p);
  return value;
}

/**
 * One value starting at `start` (the query editor's arguments), with where it ends. Throws `ShellSyntaxError` with
 * offsets into `text`; JavaScript run on the server is refused as in `parseFilter`.
 */
export function readValue(text: string, start: number): { value: ShellValue; end: number } {
  const p = new Parser(text, start);
  const value = p.value();
  refuseJavaScript(value, p);
  return { value, end: p.at() };
}

/** One value (a document typed in a document tab). */
export function parseValue(text: string): ShellValue {
  const p = new Parser(text);
  p.space();
  const value = p.value();
  p.space();
  if (!p.done()) throw p.error('Unexpected text after the value.');
  refuseJavaScript(value, p);
  return value;
}

function refuseJavaScript(v: ShellValue, p: Parser): void {
  if (v.t === 'object') {
    for (const [k, x] of v.entries) {
      if (SERVER_JAVASCRIPT.has(k)) throw new ShellSyntaxError(`${k} runs JavaScript on the server, which DB Deck doesn't send.`, 0);
      refuseJavaScript(x, p);
    }
  } else if (v.t === 'array' || v.t === 'call') {
    for (const x of v.t === 'array' ? v.items : v.args) refuseJavaScript(x, p);
  }
}

class Parser {
  private i: number;
  constructor(
    private readonly s: string,
    start = 0,
  ) {
    this.i = start;
  }

  at(): number {
    return this.i;
  }

  done(): boolean {
    return this.i >= this.s.length;
  }

  peek(): string {
    return this.s[this.i] ?? '';
  }

  error(message: string, at = this.i): ShellSyntaxError {
    return new ShellSyntaxError(`${message} (column ${column(this.s, at)}${line(this.s, at) > 1 ? `, line ${line(this.s, at)}` : ''})`, at);
  }

  /** Whitespace and comments. */
  space(): void {
    for (;;) {
      while (/\s/.test(this.peek())) this.i++;
      if (this.s.startsWith('//', this.i)) {
        const end = this.s.indexOf('\n', this.i);
        this.i = end === -1 ? this.s.length : end;
      } else if (this.s.startsWith('/*', this.i)) {
        const end = this.s.indexOf('*/', this.i + 2);
        if (end === -1) throw this.error('A /* comment isn\'t closed.');
        this.i = end + 2;
      } else {
        return;
      }
    }
  }

  value(): ShellValue {
    this.space();
    const c = this.peek();
    if (c === '{') return this.object();
    if (c === '[') return this.array();
    if (c === "'" || c === '"') return { t: 'string', v: this.string() };
    if (c === '/') return this.regex();
    if (/[-+\d.]/.test(c)) return this.number();
    const word = this.word();
    if (!word) throw this.error(this.done() ? 'A value is missing at the end.' : `Unexpected ${JSON.stringify(c)}.`);
    if (word === 'true' || word === 'false') return { t: 'bool', v: word === 'true' };
    if (word === 'null') return { t: 'null' };
    if (word === 'NaN' || word === 'Infinity') return { t: 'number', raw: word };
    if (word === 'new') {
      this.space();
      const start = this.i;
      const name = this.word();
      if (!name) throw this.error('Expected a constructor after new.');
      return this.call(name, start);
    }
    return this.call(word, this.i - word.length);
  }

  private call(name: string, start: number): ShellValue {
    if (!(SHELL_CONSTRUCTORS as readonly string[]).includes(name)) {
      throw this.error(`${name} isn't something DB Deck can read here. Use a value or one of ${SHELL_CONSTRUCTORS.join(', ')}.`, start);
    }
    this.space();
    if (this.peek() !== '(') throw this.error(`Expected ( after ${name}.`);
    this.i++;
    const args: ShellValue[] = [];
    this.space();
    while (this.peek() !== ')') {
      args.push(this.value());
      this.space();
      if (this.peek() === ',') {
        this.i++;
        this.space();
      } else if (this.peek() !== ')') {
        throw this.error(`Expected , or ) in ${name}(…).`);
      }
    }
    this.i++;
    return { t: 'call', name: name as ShellConstructor, args };
  }

  private object(): ShellValue {
    this.i++;
    const entries: [string, ShellValue][] = [];
    for (;;) {
      this.space();
      if (this.peek() === '}') {
        this.i++;
        return { t: 'object', entries };
      }
      const c = this.peek();
      const keyAt = this.i;
      const key = c === "'" || c === '"' ? this.string() : this.word(true);
      if (!key) throw this.error('Expected a field name (quote names with dots or spaces).');
      if (entries.some(([k]) => k === key)) throw this.error(`${key} appears twice in the same document.`, keyAt);
      this.space();
      if (this.peek() !== ':') throw this.error(`Expected : after ${key}.`);
      this.i++;
      entries.push([key, this.value()]);
      this.space();
      if (this.peek() === ',') this.i++;
      else if (this.peek() !== '}') throw this.error('Expected , or } in the document.');
    }
  }

  private array(): ShellValue {
    this.i++;
    const items: ShellValue[] = [];
    for (;;) {
      this.space();
      if (this.peek() === ']') {
        this.i++;
        return { t: 'array', items };
      }
      items.push(this.value());
      this.space();
      if (this.peek() === ',') this.i++;
      else if (this.peek() !== ']') throw this.error('Expected , or ] in the array.');
    }
  }

  private string(): string {
    const q = this.s[this.i];
    const start = this.i;
    this.i++;
    let out = '';
    for (;;) {
      if (this.done()) throw this.error('A string isn\'t closed.', start);
      const c = this.s[this.i++];
      if (c === q) return out;
      if (c === '\n') throw this.error('A string can\'t run over a line end; use \\n.', start);
      if (c !== '\\') {
        out += c;
        continue;
      }
      const e = this.s[this.i++];
      const simple: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', 0: '\0', "'": "'", '"': '"', '\\': '\\', '/': '/' };
      if (e in simple) out += simple[e];
      else if (e === 'u') {
        const hex = /^[0-9a-fA-F]{4}/.exec(this.s.slice(this.i))?.[0];
        if (!hex) throw this.error('\\u needs four hex digits.');
        out += String.fromCharCode(parseInt(hex, 16));
        this.i += 4;
      } else if (e === 'x') {
        const hex = /^[0-9a-fA-F]{2}/.exec(this.s.slice(this.i))?.[0];
        if (!hex) throw this.error('\\x needs two hex digits.');
        out += String.fromCharCode(parseInt(hex, 16));
        this.i += 2;
      } else {
        out += e ?? '';
      }
    }
  }

  private number(): ShellValue {
    const m = /^[-+]?(?:Infinity|NaN|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?)/.exec(this.s.slice(this.i));
    if (!m) throw this.error('Not a number.');
    this.i += m[0].length;
    return { t: 'number', raw: m[0].replace(/^\+/, '') };
  }

  private regex(): ShellValue {
    const start = this.i;
    this.i++;
    let pattern = '';
    let inClass = false;
    for (;;) {
      if (this.done() || this.peek() === '\n') throw this.error('A /regex/ isn\'t closed.', start);
      const c = this.s[this.i++];
      if (c === '\\') {
        pattern += c + (this.s[this.i++] ?? '');
        continue;
      }
      if (c === '[') inClass = true;
      else if (c === ']') inClass = false;
      else if (c === '/' && !inClass) break;
      pattern += c;
    }
    const flags = /^[a-z]*/.exec(this.s.slice(this.i))![0];
    this.i += flags.length;
    if (/[^imsxu]/.test(flags)) throw this.error(`MongoDB regex flags are i, m, s, x and u, not ${flags}.`);
    return { t: 'regex', pattern: pattern.replace(/\\\//g, '/'), flags };
  }

  /** An identifier. Unquoted field names may start with `$` and, unlike JavaScript, contain dots (`items.sku`). */
  private word(isKey = false): string {
    const m = (isKey ? /^[A-Za-z_$][\w$.]*/ : /^[A-Za-z_$][\w$]*/).exec(this.s.slice(this.i));
    if (!m) return '';
    this.i += m[0].length;
    return m[0];
  }
}

function line(s: string, at: number): number {
  return s.slice(0, at).split('\n').length;
}

function column(s: string, at: number): number {
  return at - s.lastIndexOf('\n', at - 1);
}
