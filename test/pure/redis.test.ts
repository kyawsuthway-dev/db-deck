import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { dangerousStatements, editorStatementAt, editorStatementStarts, SERVER_TOOLS } from '../../src/drivers';
import { clientFields, parseInfo, secretSetting, serverName } from '../../src/drivers/redis';
import { commandFlags } from '../../src/drivers/redisLib';
import { bytesText, replyGrid, streamGrid } from '../../src/drivers/redisValues';
import { buildKeyChanges, cliArg, describeKeyChanges, editLayout, InvalidKeyChanges, keyCommands, reviewKeyCommands } from '../../src/keyvalue/changes';
import { commandAt, dangerousCommand, parseCommandLine, readingCommand, refusedCommand, splitCommandRanges } from '../../src/keyvalue/commandLine';
import { header, keyLevel, ttlText } from '../../src/keyvalue/keyGroups';
import type { KeyContent } from '../../src/types';

const words = (s: string) => parseCommandLine(s).map((b) => Buffer.from(b).toString('latin1'));
const args = (s: string) => parseCommandLine(s);
const B = (s: string) => Buffer.from(s);

describe('the command editor’s lines', () => {
  test('one command per line, // comments skipped, the line at the cursor', () => {
    const text = 'GET a\n\n// note\n  HGETALL b  \n';
    assert.deepEqual(
      splitCommandRanges(text).map((r) => r.text),
      ['GET a', 'HGETALL b'],
    );
    assert.equal(commandAt(text, text.indexOf('HGET') + 2)?.text, 'HGETALL b');
    assert.equal(commandAt(text, text.indexOf('note')), undefined);
    assert.equal(editorStatementAt('redis', 'GET a\nHGETALL b', 8)?.text, 'HGETALL b');
    assert.equal(editorStatementStarts('redis', 'GET a\n\nGET b').length, 2);
  });

  test('redis-cli quoting', () => {
    assert.deepEqual(words(`SET "a b" 'it\\'s' "x\\n\\x41\\x00"`), ['SET', 'a b', "it's", 'x\nA\u0000']);
    assert.equal(Buffer.from(parseCommandLine('SET k "😀 ŝ"')[2]).toString('utf8'), '😀 ŝ');
    assert.throws(() => parseCommandLine('GET "a'), /isn’t closed/);
    assert.throws(() => parseCommandLine('GET "a"b'), /followed by a space/);
  });

  test('refused, reading and dangerous commands', () => {
    for (const c of ['SELECT 1', 'SUBSCRIBE c', 'MONITOR', 'BLPOP q 0', 'XREAD BLOCK 0 STREAMS s $', 'AUTH x']) assert.ok(refusedCommand(args(c), commandFlags), c);
    for (const c of ['XREAD STREAMS s 0', 'PUBLISH c m', 'GET k']) assert.equal(refusedCommand(args(c), commandFlags), undefined, c);
    for (const c of ['GET k', 'HGETALL h', 'SCAN 0', 'INFO', 'CONFIG GET maxmemory', 'JSON.GET d', 'EVAL_RO "return 1" 0', 'ping']) assert.ok(readingCommand(args(c), commandFlags), c);
    for (const c of ['SET k v', 'DEL k', 'EVAL "return 1" 0', 'CONFIG SET maxmemory 1', 'FLUSHDB', 'JSON.SET d $ 1', 'CLIENT KILL ID 1']) assert.equal(readingCommand(args(c), commandFlags), false, c);
    for (const c of ['FLUSHDB', 'KEYS *', 'CONFIG SET x y', 'SHUTDOWN', 'flushall']) assert.ok(dangerousCommand(args(c)), c);
    assert.equal(dangerousCommand(args('CONFIG GET x')), undefined);
    assert.equal(dangerousStatements('redis', 'GET a\nFLUSHDB\nKEYS *').length, 2);
    assert.equal(dangerousStatements('postgres', 'drop table x').length, 0);
  });
});

describe('Redis values and replies', () => {
  test('bytes: UTF-8 as text, anything else as hex, long values shortened', () => {
    assert.deepEqual(bytesText(Buffer.from([0x89, 0x50, 0xff])), { text: '0x8950ff', binary: true, shortened: false });
    assert.equal(bytesText(Buffer.from('ŝ')).text, 'ŝ');
    // Cut inside a character: the text ends before it, still UTF-8.
    const cut = bytesText(Buffer.from('ŝŝŝ'), 3);
    assert.deepEqual([cut.text, cut.binary, cut.shortened], ['ŝ', false, true]);
  });

  test('replies as grids: scalars, pairs, nested, streams', () => {
    assert.deepEqual(replyGrid(B('OK'), ['SET']), { columns: ['value'], rows: [['OK']] });
    assert.deepEqual(replyGrid([B('f'), B('v')], ['HGETALL']).columns, ['field', 'value']);
    assert.deepEqual(replyGrid([B('m'), B('1.5')], ['ZRANGE', 'K', '0', '-1', 'WITHSCORES']).rows, [['m', '1.5']]);
    assert.deepEqual(replyGrid([B('a'), [B('b'), null]], ['LRANGE']).rows, [['1', 'a'], ['2', '[ "b", nil ]']]);
    assert.deepEqual(replyGrid([], ['KEYS']).messages, ['(empty array)']);
    const s = streamGrid([[B('1-0'), [B('a'), B('1'), B('id'), B('x')]]]);
    assert.deepEqual(s, { columns: ['id', 'a', 'id (field)'], rows: [['1-0', '1', 'x']] });
  });

  test('server status helpers: INFO, which server, client lines, hidden settings', () => {
    assert.equal(parseInfo('# Server\r\nredis_version:8\r\nexecutable:/a:b\r\n').get('executable'), '/a:b');
    assert.equal(serverName(new Map([['redis_version', '8.0.1']])), 'Redis 8.0.1');
    assert.equal(serverName(new Map([['server_name', 'valkey'], ['valkey_version', '8.1.0'], ['redis_version', '7.2.4']])), 'Valkey 8.1.0');
    assert.equal(serverName(new Map([['redis_version', '6.3.4'], ['mvcc_depth', '0']])), 'KeyDB 6.3.4');
    assert.equal(clientFields('id=7 addr=1.2.3.4:5 name=DB-Deck db=9 cmd=client|list').get('cmd'), 'client|list');
    for (const n of ['requirepass', 'masterauth', 'tls-key-file-pass', 'tls-client-key-file-pass']) assert.equal(secretSetting(n), true, n);
    for (const n of ['tls-auth-clients', 'masteruser', 'appendonly']) assert.equal(secretSetting(n), false, n);
    assert.ok(SERVER_TOOLS.redis.endSession && !SERVER_TOOLS.redis.cancelQuery && SERVER_TOOLS.redis.endLabel === 'Kill Client' && SERVER_TOOLS.redis.slowLog);
  });
});

describe('the key tree', () => {
  const names = ['app:user:1', 'app:user:2', 'app:config', 'counter', 'a::b', ':lead', 'app:user:1:tags'];

  test('folders by separator', () => {
    const top = keyLevel(names, '', ':');
    assert.deepEqual(top.folders, [
      { name: 'a', prefix: 'a:', count: 1 },
      { name: 'app', prefix: 'app:', count: 4 },
    ]);
    assert.deepEqual(
      top.keys.map((i) => names[i]),
      [':lead', 'counter'],
    );
    assert.deepEqual(
      keyLevel(names, 'app:', ':').folders.map((f) => `${f.name}=${f.count}`),
      ['user=3'],
    );
    assert.deepEqual(
      keyLevel(names, 'a:', ':').keys.map((i) => names[i]),
      ['a::b'],
    );
    assert.equal(keyLevel(names, '', '').keys.length, 7);
  });

  test('TTL text and the key view’s header line', () => {
    assert.equal(ttlText(-1), '');
    assert.equal(ttlText(45000), 'TTL 45s');
    assert.equal(ttlText(90_061_000), 'TTL 1d 1h');
    assert.equal(
      header({ type: 'hash', ttlMs: -1, length: 12000, memory: 1258291, columns: [], rows: Array(10000).fill([]), truncated: true }),
      'hash · 12,000 fields, first 10,000 shown · no TTL · 1.2 MB in memory',
    );
  });
});

describe('key edits from the grid (untrusted input)', () => {
  const hash: KeyContent = {
    type: 'hash',
    ttlMs: -1,
    length: 3,
    columns: ['field', 'value'],
    rows: [
      ['a', '1'],
      ['b', '0x89ff'],
      ['c', '3'],
    ],
    raw: [
      [B('a'), B('1')],
      [B('b'), Buffer.from([0x89, 0xff])],
      [B('c'), B('3')],
    ],
    truncated: false,
  };

  test('layout: field fixed, value editable, hex cells locked', () => {
    const l = editLayout(hash);
    assert.deepEqual([l.key, l.readOnly, l.rows, l.locked], [['field'], [], true, ['1:1']]);
  });

  test('changes carry the bytes they were read as', () => {
    const changes = buildKeyChanges({ updates: [{ row: 0, col: 1, value: '10' }], deletes: [2], inserts: [[{ col: 0, value: 'd' }, { col: 1, value: '4' }]] }, hash);
    assert.equal(describeKeyChanges('hash', changes), '1 changed value, 1 new field, 1 deleted field');
    assert.deepEqual(reviewKeyCommands(B('k'), changes), ['WATCH k', 'MULTI', 'HDEL k c', 'HSET k a 10', 'HSET k d 4', 'EXEC']);
  });

  test('deleting a name and adding it again becomes an edit', () => {
    const changes = buildKeyChanges({ deletes: [0], inserts: [[{ col: 0, value: 'a' }, { col: 1, value: 'new' }]] }, hash);
    const text = (b: Uint8Array | undefined) => (b ? Buffer.from(b).toString() : undefined);
    assert.equal(changes.length, 1);
    const c = changes[0];
    assert.ok(c.kind === 'hset');
    assert.deepEqual([text(c.field), text(c.value), text(c.original)], ['a', 'new', '1']);
  });

  test('refusals: names in place, NULL, hex cells, taken names, bad rows', () => {
    const bad = (input: unknown, re: RegExp) => assert.throws(() => buildKeyChanges(input, hash), (e: unknown) => e instanceof InvalidKeyChanges && re.test(e.message));
    bad({ updates: [{ row: 0, col: 0, value: 'z' }] }, /only the value/);
    bad({ updates: [{ row: 0, col: 1, value: null }] }, /no NULL/);
    bad({ updates: [{ row: 1, col: 1, value: 'x' }] }, /hex or shortened/);
    bad({ inserts: [[{ col: 0, value: 'c' }]] }, /already in the key/);
    bad({ inserts: [[{ col: 1, value: 'v' }]] }, /needs a field/);
    bad({ deletes: [9] }, /isn’t on screen/);
  });

  test('lists delete by index through a marker; strings keep their TTL', () => {
    const list: KeyContent = { type: 'list', ttlMs: -1, length: 2, columns: ['index', 'value'], rows: [['0', 'x'], ['1', 'y']], raw: [[undefined, B('x')], [undefined, B('y')]], truncated: false };
    const cmds = keyCommands(B('l'), buildKeyChanges({ deletes: [0], inserts: [[{ col: 1, value: 'z' }]] }, list), B('M'));
    assert.deepEqual(
      cmds.map((a) => a.map((x) => Buffer.from(x).toString()).join(' ')),
      ['LSET l 0 M', 'RPUSH l z', 'LREM l 0 M'],
    );
    const str: KeyContent = { type: 'string', ttlMs: 5000, columns: ['value'], rows: [['v']], raw: [[B('v')]], truncated: false };
    assert.deepEqual(reviewKeyCommands(B('s'), buildKeyChanges({ updates: [{ row: 0, col: 0, value: 'a b' }] }, str)), ['WATCH s', 'MULTI', 'SET s "a b" KEEPTTL', 'EXEC']);
    assert.throws(() => buildKeyChanges({ deletes: [0] }, str), /one value/);
  });

  test('scores are checked; streams are read-only; arguments quoted for review', () => {
    const z: KeyContent = { type: 'zset', ttlMs: -1, columns: ['member', 'score'], rows: [['m', '1']], raw: [[B('m'), B('1')]], truncated: false };
    assert.throws(() => buildKeyChanges({ updates: [{ row: 0, col: 1, value: 'NaN' }] }, z), /isn’t a score/);
    assert.ok(buildKeyChanges({ updates: [{ row: 0, col: 1, value: '-inf' }] }, z).length);
    assert.throws(() => buildKeyChanges({}, { ...z, type: 'stream' }), /Streams are read-only/);
    assert.equal(cliArg(Buffer.from([0x89, 0x22, 0x41])), '"\\x89\\x22A"');
    assert.equal(cliArg(B('a"b')), '"a\\"b"');
  });
});
