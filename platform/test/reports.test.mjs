import assert from 'node:assert/strict';
import test from 'node:test';
import { ageBucket, csvCell, toCsv } from '../dist/report-csv.js';

test('spreadsheet formula prefixes are neutralised', () => {
  assert.equal(csvCell('=SUM(A1)'), "'=SUM(A1)");
  assert.equal(csvCell('+1'), "'+1");
  assert.equal(csvCell('-1'), "'-1");
  assert.equal(csvCell('@cmd'), "'@cmd");
  assert.equal(csvCell('\tx'), "'\tx");
  assert.equal(csvCell('\rx'), "\"'\rx\"");
});

test('cells are quoted only when needed and inner quotes are doubled', () => {
  assert.equal(csvCell('plain'), 'plain');
  assert.equal(csvCell('a,b'), '"a,b"');
  assert.equal(csvCell('a"b'), '"a""b"');
  assert.equal(csvCell('line\nbreak'), '"line\nbreak"');
  assert.equal(csvCell(null), '');
  assert.equal(csvCell(42), '42');
});

test('CSV output uses CRLF, a header row and a trailing newline', () => {
  assert.equal(toCsv(['a', 'b'], [[1, 2], [3, 4]]), 'a,b\r\n1,2\r\n3,4\r\n');
});

test('age buckets use the documented boundaries', () => {
  assert.equal(ageBucket(0), '0-30');
  assert.equal(ageBucket(30), '0-30');
  assert.equal(ageBucket(31), '31-60');
  assert.equal(ageBucket(60), '31-60');
  assert.equal(ageBucket(61), '61-90');
  assert.equal(ageBucket(90), '61-90');
  assert.equal(ageBucket(91), '90+');
});
