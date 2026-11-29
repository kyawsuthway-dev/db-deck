// MongoDB values as text: mongosh's notation for the grid, the detail pane and Open Document (decision M2a: strings
// quoted, every type visible), and canonical Extended JSON for export (exact types, `mongoimport` reads it).
// Values arrive as the BSON library's classes (the driver reads with promoteValues / promoteLongs / promoteBuffers
// off and bsonRegExp on), recognized by their `_bsontype`, so this file needs no library and no `vscode`.

interface BsonValue {
  _bsontype: string;
}

/** A BSON class instance, by the library's own tag. */
function bsonType(v: unknown): string | undefined {
  return typeof v === 'object' && v !== null && typeof (v as BsonValue)._bsontype === 'string' ? (v as BsonValue)._bsontype : undefined;
}

/** The type name the detail pane shows for a value ("String", "Int32", "Document"…). */
export function typeName(v: unknown): string {
  const bson = bsonType(v);
  if (bson) return bson === 'BSONRegExp' ? 'Regex' : bson === 'Long' ? 'Int64' : bson === 'Binary' && isUuid(v) ? 'UUID' : bson;
  if (v === null) return 'Null';
  if (v === undefined) return 'Undefined';
  if (v instanceof Date) return 'Date';
  if (Array.isArray(v)) return 'Array';
  switch (typeof v) {
    case 'string':
      return 'String';
    case 'boolean':
      return 'Boolean';
    case 'number':
      return 'Double';
    case 'bigint':
      return 'Int64';
    case 'object':
      return 'Document';
    default:
      return typeof v;
  }
}

/**
 * mongosh's text for a value. One line unless `indent` is given (Open Document, the detail pane), then nested
 * documents and arrays are spread over lines with that many spaces per level.
 */
export function shellText(v: unknown, indent?: number, depth = 0): string {
  const bson = bsonType(v);
  if (bson) return bsonShell(v as BsonValue & Record<string, unknown>, bson, indent, depth);
  if (v === null) return 'null';
  if (v === undefined) return 'undefined';
  if (v instanceof Date) return dateShell(v);
  if (typeof v === 'string') return quote(v);
  if (typeof v === 'boolean') return String(v);
  if (typeof v === 'number') return doubleText(v);
  if (typeof v === 'bigint') return `Long('${v}')`;
  if (Array.isArray(v)) return list('[', ']', v.map((x) => shellText(x, indent, depth + 1)), indent, depth);
  if (typeof v === 'object') {
    return list('{', '}', Object.entries(v as Record<string, unknown>).map(([k, x]) => `${key(k)}: ${shellText(x, indent, depth + 1)}`), indent, depth);
  }
  return String(v);
}

function bsonShell(v: BsonValue & Record<string, unknown>, type: string, indent: number | undefined, depth: number): string {
  switch (type) {
    case 'Int32':
      return String(v.value);
    case 'Double':
      return doubleText(v.value as number);
    case 'Long':
      return `Long('${String(v)}')`;
    case 'Decimal128':
      return `Decimal128('${String(v)}')`;
    case 'ObjectId':
      return `ObjectId('${(v as unknown as { toHexString(): string }).toHexString()}')`;
    case 'Binary':
      return isUuid(v) ? `UUID('${uuidText(bytes(v))}')` : `BinData(${subType(v)}, '${base64(bytes(v))}')`;
    case 'BSONRegExp':
      return `/${escapeSlashes(String(v.pattern))}/${String(v.options)}`;
    case 'Timestamp': {
      const { t, i } = timestampParts(v);
      return `Timestamp({ t: ${t}, i: ${i} })`;
    }
    case 'MinKey':
      return 'MinKey()';
    case 'MaxKey':
      return 'MaxKey()';
    case 'Code': {
      const scope = v.scope as Record<string, unknown> | null | undefined;
      return scope ? `Code(${quote(String(v.code))}, ${shellText(scope, indent, depth + 1)})` : `Code(${quote(String(v.code))})`;
    }
    case 'BSONSymbol':
      return `BSONSymbol(${quote(String(v.value))})`;
    case 'DBRef':
      return `DBRef(${quote(String(v.collection))}, ${shellText(v.oid, indent, depth + 1)}${v.db ? `, ${quote(String(v.db))}` : ''})`;
    default:
      return `${type}(${quote(String(v))})`;
  }
}

/** A Double that's whole keeps `.0`, so it isn't mistaken for an integer (Int32 shows without). */
function doubleText(n: number): string {
  if (Number.isNaN(n)) return 'NaN';
  if (n === Infinity) return 'Infinity';
  if (n === -Infinity) return '-Infinity';
  if (Object.is(n, -0)) return '-0.0';
  const s = String(n);
  return /[.e]/.test(s) ? s : `${s}.0`;
}

/** BSON dates beyond JavaScript's range arrive as an invalid Date; say so rather than print a wrong date. */
function dateShell(d: Date): string {
  return Number.isNaN(d.getTime()) ? "ISODate('out of range')" : `ISODate('${d.toISOString()}')`;
}

function list(open: string, close: string, items: string[], indent: number | undefined, depth: number): string {
  if (!items.length) return `${open}${close}`;
  if (indent === undefined) return `${open} ${items.join(', ')} ${close}`;
  const pad = ' '.repeat(indent * (depth + 1));
  return `${open}\n${items.map((x) => pad + x).join(',\n')}\n${' '.repeat(indent * depth)}${close}`;
}

/** A field name bare when it's a plain identifier, quoted otherwise (`'dotted.key'`). */
function key(k: string): string {
  return /^[A-Za-z_$][\w$]*$/.test(k) ? k : quote(k);
}

/** A string in single quotes, as mongosh prints it: backslash escapes for quotes, backslashes and control characters. */
export function quote(s: string): string {
  let out = "'";
  for (const ch of s) {
    const code = ch.codePointAt(0)!;
    if (ch === "'" || ch === '\\') out += `\\${ch}`;
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (code < 0x20 || code === 0x7f) out += `\\u${code.toString(16).padStart(4, '0')}`;
    else out += ch;
  }
  return `${out}'`;
}

/** A regex pattern between slashes: a `/` not already escaped gets a backslash. */
function escapeSlashes(pattern: string): string {
  return pattern.replace(/(\\.)|\//g, (_match, escaped?: string) => escaped ?? '\\/');
}

function bytes(v: unknown): Uint8Array {
  const b = (v as { buffer: Uint8Array }).buffer;
  return b instanceof Uint8Array ? b : new Uint8Array(0);
}

function subType(v: unknown): number {
  return Number((v as { sub_type?: number }).sub_type ?? 0);
}

function isUuid(v: unknown): boolean {
  return subType(v) === 4 && bytes(v).length === 16;
}

function uuidText(b: Uint8Array): string {
  const hex = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Base64 without Node's Buffer, so this file stays plain (the webview never needs it, but tests run it anywhere). */
function base64(b: Uint8Array): string {
  let out = '';
  for (let i = 0; i < b.length; i += 3) {
    const n = (b[i] << 16) | ((b[i + 1] ?? 0) << 8) | (b[i + 2] ?? 0);
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + (i + 1 < b.length ? B64[(n >> 6) & 63] : '=') + (i + 2 < b.length ? B64[n & 63] : '=');
  }
  return out;
}

function timestampParts(v: Record<string, unknown>): { t: number; i: number } {
  // bson 6 has `t` / `i`; the high / low words are the same numbers.
  const t = typeof v.t === 'number' ? v.t : Number(v.high ?? 0) >>> 0;
  const i = typeof v.i === 'number' ? v.i : Number(v.low ?? 0) >>> 0;
  return { t, i };
}

/**
 * Canonical Extended JSON (v2) for a value: every type explicit (`{"$numberInt": "42"}`), so an export restores the
 * same types. JSON text, ready to join into an array.
 */
export function canonicalJson(v: unknown): string {
  return JSON.stringify(canonical(v));
}

function canonical(v: unknown): unknown {
  const bson = bsonType(v);
  if (bson) {
    const b = v as BsonValue & Record<string, unknown>;
    switch (bson) {
      case 'Int32':
        return { $numberInt: String(b.value) };
      case 'Double':
        return { $numberDouble: canonicalDouble(b.value as number) };
      case 'Long':
        return { $numberLong: String(b) };
      case 'Decimal128':
        return { $numberDecimal: String(b) };
      case 'ObjectId':
        return { $oid: (b as unknown as { toHexString(): string }).toHexString() };
      case 'Binary':
        return { $binary: { base64: base64(bytes(b)), subType: subType(b).toString(16).padStart(2, '0') } };
      case 'BSONRegExp':
        return { $regularExpression: { pattern: String(b.pattern), options: String(b.options) } };
      case 'Timestamp':
        return { $timestamp: timestampParts(b) };
      case 'MinKey':
        return { $minKey: 1 };
      case 'MaxKey':
        return { $maxKey: 1 };
      case 'Code':
        return b.scope ? { $code: String(b.code), $scope: canonical(b.scope) } : { $code: String(b.code) };
      case 'BSONSymbol':
        return { $symbol: String(b.value) };
      case 'DBRef':
        return { $ref: String(b.collection), $id: canonical(b.oid), ...(b.db ? { $db: String(b.db) } : {}) };
      default:
        return String(b);
    }
  }
  if (v instanceof Date) return { $date: { $numberLong: String(v.getTime()) } };
  if (typeof v === 'number') return { $numberDouble: canonicalDouble(v) };
  if (typeof v === 'bigint') return { $numberLong: String(v) };
  if (v === undefined) return { $undefined: true };
  if (Array.isArray(v)) return v.map(canonical);
  if (typeof v === 'object' && v !== null) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, canonical(x)]));
  return v;
}

function canonicalDouble(n: number): string {
  if (Number.isNaN(n)) return 'NaN';
  if (n === Infinity) return 'Infinity';
  if (n === -Infinity) return '-Infinity';
  if (Object.is(n, -0)) return '-0.0';
  return Number.isInteger(n) && Math.abs(n) < 1e21 ? n.toFixed(1) : String(n);
}
