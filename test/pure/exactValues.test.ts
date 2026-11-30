// The value converters that keep SQL Server's and Oracle's values exact (the drivers wrap their libraries' parsers
// with these). The full round trip against real servers is in the database tests.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { float32Text, intervalDsText, intervalYmText, numberText, offsetText as oracleOffset, sessionOffsetFor } from '../../src/drivers/oracleValues';
import { dateText, decimalText, legacyDateTimeText, moneyText, offsetText, timeText } from '../../src/drivers/sqlserverValues';

describe('SQL Server values', () => {
  test('decimal and money keep every digit and trailing zero', () => {
    assert.equal(decimalText(true, 1234500n, 4), '-123.4500');
    assert.equal(decimalText(false, 5n, 3), '0.005');
    assert.equal(decimalText(true, 0n, 2), '0.00');
    assert.equal(decimalText(false, 12345678901234567890123456789012345678n, 10), '1234567890123456789012345678.9012345678');
    const money = Buffer.alloc(8);
    money.writeInt32LE(0, 0);
    money.writeUInt32LE(123456, 4);
    assert.equal(moneyText(money), '12.3456');
    const small = Buffer.alloc(4);
    small.writeInt32LE(-10000, 0);
    assert.equal(moneyText(small), '-1.0000');
  });

  test('dates and times from days and ticks (years 1 and 9999 too)', () => {
    assert.equal(dateText(0), '0001-01-01');
    assert.equal(dateText(693_595), '1900-01-01');
    assert.equal(dateText(3_652_058), '9999-12-31');
    assert.equal(timeText(863_999_999_999n, 7), '23:59:59.9999999');
    assert.equal(timeText(0n, 0), '00:00:00');
  });

  test('datetime rounds to SQL Server’s .000 / .003 / .007; smalldatetime has minutes', () => {
    const dt = Buffer.alloc(8);
    dt.writeInt32LE(0, 0);
    dt.writeUInt32LE(1, 4); // one 1/300 s
    assert.equal(legacyDateTimeText(dt), '1900-01-01 00:00:00.003');
    const sdt = Buffer.alloc(4);
    sdt.writeUInt16LE(1, 0);
    sdt.writeUInt16LE(61, 2);
    assert.equal(legacyDateTimeText(sdt), '1900-01-02 01:01:00');
  });

  test('datetimeoffset in its own offset, across midnight', () => {
    // 2026-01-01 23:30 UTC at +05:30 is the next day.
    const days = 739_616; // 2026-01-01
    assert.equal(dateText(days), '2026-01-01');
    assert.equal(offsetText(days, (23n * 3600n + 30n * 60n) * 10n ** 7n, 7, 330), '2026-01-02 05:00:00.0000000 +05:30');
    assert.equal(offsetText(days, 0n, 0, -180), '2025-12-31 21:00:00 -03:00');
  });
});

describe('Oracle values', () => {
  test('NUMBER text, intervals and BINARY_FLOAT', () => {
    assert.equal(numberText('.1'), '0.1');
    assert.equal(numberText('-.5'), '-0.5');
    assert.equal(numberText('123456789012345678901234567890.123'), '123456789012345678901234567890.123');
    assert.equal(intervalDsText({ days: 2, hours: 3, minutes: 4, seconds: 5, fseconds: 120000000 }), '+02 03:04:05.120000');
    assert.equal(intervalDsText({ days: -1, fseconds: 123456789 }), '-01 00:00:00.123456789');
    assert.equal(intervalYmText({ years: 2, months: 3 }), '+02-03');
    assert.equal(intervalYmText({ years: -1, months: 0 }), '-01-00');
    assert.equal(float32Text(Math.fround(3.4028234663852886e38)), '3.4028235e+38');
    assert.equal(float32Text(Math.fround(0.1)), '0.1');
  });

  test('offsets and session time zones', () => {
    assert.equal(oracleOffset(330), '+05:30');
    assert.equal(oracleOffset(-180), '-03:00');
    assert.equal(sessionOffsetFor('+06:30')(0), 390);
    assert.equal(sessionOffsetFor('Asia/Yangon')(Date.UTC(2026, 0, 1)), 390);
    assert.equal(sessionOffsetFor('Europe/Paris')(Date.UTC(2026, 6, 1)), 120);
    assert.equal(sessionOffsetFor('Not/AZone')(0), 0);
  });
});
