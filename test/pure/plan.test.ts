import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { codeOnly, parseMongoPlan, parseMysqlTable, parseMysqlTree, parsePostgresPlan, parseSqlitePlan, readingStatement, readOnlyStatement, type PlanNode } from '../../src/tools/plan';

/** A plan as indented labels, so tests read like the panel's tree. */
const outline = (n: PlanNode, depth = 0): string[] => [`${'  '.repeat(depth)}${n.label}`, ...n.children.flatMap((c) => outline(c, depth + 1))];

describe('EXPLAIN parsers', () => {
  test('PostgreSQL JSON: tree, costs, actual times, details', () => {
    const plan = parsePostgresPlan(
      JSON.stringify([
        {
          Plan: {
            'Node Type': 'Hash Join',
            'Join Type': 'Inner',
            'Total Cost': 42.96,
            'Plan Rows': 5,
            'Hash Cond': '(c.id = o.customer_id)',
            'Actual Total Time': 0.1,
            'Actual Rows': 400,
            'Actual Loops': 1,
            Plans: [
              { 'Node Type': 'Seq Scan', 'Relation Name': 'customers', Alias: 'c', 'Total Cost': 17.8, 'Plan Rows': 7800 },
              { 'Node Type': 'Index Scan', 'Relation Name': 'orders', Alias: 'o', 'Index Name': 'orders_pkey', 'Total Cost': 8, 'Plan Rows': 1, 'Index Cond': '(id = 1)' },
            ],
          },
        },
      ]),
    );
    assert.equal(plan.cost, 42.96);
    assert.equal(plan.actualRows, 400);
    assert.ok(plan.details.some((d) => d.includes('c.id = o.customer_id')));
    assert.equal(plan.children.length, 2);
    assert.match(plan.children[0].label, /Seq Scan.*customers/);
    // A full scan of many rows gets a hint; an index scan doesn't.
    assert.ok(plan.children[0].hint);
    assert.equal(plan.children[1].hint, undefined);
  });

  test('MySQL TREE with actual times', () => {
    const tree =
      "-> Sort: `sum(o.total)` DESC  (actual time=3.66..3.66 rows=1 loops=1)\n" +
      '    -> Nested loop inner join  (cost=2.4 rows=1) (actual time=2.6..2.65 rows=1 loops=1)\n' +
      "        -> Filter: (o.`status` = 'paid')  (cost=1.3 rows=1) (actual time=1.4..1.45 rows=1 loops=1)\n" +
      '            -> Table scan on o  (cost=1.3 rows=3000) (actual time=1.37..1.38 rows=3 loops=1)\n' +
      '        -> Single-row index lookup on c using PRIMARY (id=o.customer_id)  (cost=1.1 rows=1) (actual time=1.05..1.05 rows=1 loops=1)\n';
    const plan = parseMysqlTree(tree);
    assert.deepEqual(outline(plan).map((l) => l.replace(/  \(.*$/, '')), [
      'Sort: `sum(o.total)` DESC',
      '  Nested loop inner join',
      '    Filter',
      '      Table scan on o',
      '    Single-row index lookup on c using PRIMARY (id=o.customer_id)',
    ]);
    assert.equal(plan.children[0].cost, 2.4);
    // The condition is the Filter step's detail.
    assert.ok(plan.children[0].children[0].details.some((d) => d.includes("o.`status` = 'paid'")));
    assert.equal(plan.actualMs, 3.66);
  });

  test('MySQL tabular EXPLAIN and SQLite EXPLAIN QUERY PLAN', () => {
    const table = parseMysqlTable(
      ['id', 'select_type', 'table', 'partitions', 'type', 'possible_keys', 'key', 'key_len', 'ref', 'rows', 'filtered', 'Extra'],
      [
        ['1', 'SIMPLE', 'o', null, 'ALL', 'customer_id', null, null, null, '3', '33.33', 'Using where; Using temporary; Using filesort'],
        ['1', 'SIMPLE', 'c', null, 'eq_ref', 'PRIMARY', 'PRIMARY', '4', 'sample.o.customer_id', '1', '100', null],
      ],
    );
    assert.equal(table.children.length, 2);
    const sqlite = parseSqlitePlan([
      ['2', '0', '0', 'SCAN o'],
      ['4', '2', '0', 'SEARCH c USING INTEGER PRIMARY KEY (rowid=?)'],
      ['8', '0', '0', 'USE TEMP B-TREE FOR GROUP BY'],
    ]);
    assert.deepEqual(outline(sqlite).slice(1).map((l) => l.trim()), ['SCAN o', 'SEARCH c USING INTEGER PRIMARY KEY (rowid=?)', 'USE TEMP B-TREE FOR GROUP BY']);
  });

  test('MongoDB queryPlanner: stages nested, a collection scan with a filter hinted', () => {
    const plan = parseMongoPlan(
      {
        queryPlanner: {
          namespace: 'sample.orders',
          winningPlan: { stage: 'SORT', sortPattern: { total: -1 }, inputStage: { stage: 'COLLSCAN', filter: { status: { $eq: 'paid' } }, direction: 'forward' } },
        },
      },
      (v) => JSON.stringify(v),
    );
    const lines = outline(plan).map((l) => l.trim());
    assert.ok(lines.some((l) => /SORT/.test(l)));
    assert.ok(lines.some((l) => /COLLSCAN/.test(l)));
    const find = (n: PlanNode): PlanNode | undefined => (/COLLSCAN/.test(n.label) ? n : n.children.map(find).find(Boolean));
    assert.ok(find(plan)?.hint);
  });
});

describe('statements that only read', () => {
  const ok = (sql: string, d: Parameters<typeof readOnlyStatement>[1] = 'postgres') => readOnlyStatement(sql, d).ok;

  test('Explain Analyze runs only reading statements', () => {
    assert.equal(ok('SELECT * FROM t'), true);
    assert.equal(ok('  -- note\n(SELECT 1)'), true);
    assert.equal(ok('WITH x AS (SELECT 1) SELECT * FROM x'), true);
    assert.equal(ok('VALUES (1)', 'sqlite'), true);
    assert.equal(ok("SELECT 'delete me' AS a, \"update\" FROM t"), true);
    assert.equal(ok('SELECT $$ DELETE $$'), true);
    assert.equal(ok("SELECT 'it\\'s' # DELETE\n FROM t", 'mysql'), true);
    assert.equal(ok('WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x'), false);
    assert.equal(ok('SELECT * INTO newt FROM t'), false);
    assert.equal(ok('UPDATE t SET a = 1', 'mysql'), false);
    assert.equal(ok('EXPLAIN SELECT 1'), false);
  });

  test('read-only SQL Server and Oracle connections', () => {
    const ss = (sql: string) => readingStatement(sql, 'sqlserver').ok;
    assert.equal(ss("DECLARE @a int = 1; IF @a = 1 BEGIN PRINT 'x' END; SELECT @a"), true);
    assert.equal(ss('EXEC sp_who'), false);
    assert.equal(ss('SELECT * FROM [delete]'), true);
    assert.equal(ss('SELECT 1; DROP TABLE t'), false);
    const ora = (sql: string) => readingStatement(sql, 'oracle', ['SELECT', 'WITH']).ok;
    assert.equal(ora("SELECT q'[DELETE]' FROM dual"), true);
    assert.equal(ora('BEGIN p; END;'), false);
  });

  test('codeOnly blanks strings and comments', () => {
    assert.doesNotMatch(codeOnly("SELECT 'DROP' -- DELETE\n/* UPDATE */ FROM t", 'postgres'), /DROP|DELETE|UPDATE/);
    assert.doesNotMatch(codeOnly('SELECT [drop table] FROM t', 'sqlserver'), /drop/);
  });
});
