import assert from 'node:assert/strict';
import test from 'node:test';
import {
  axisLitres, axisMoney, dayLabel, deltaPct, rangeLabel, sharePct, sparkValues, sumRows, windowSplit, ranked,
} from '../src/staging/dashboard-values.js';

const series = (count, build) => Array.from({ length: count }, (_, index) => build(index));

test('the selected window compares against the equally long window before it', () => {
  const rows = series(60, (index) => ({ day: `d${index}`, grossCents: index }));
  const { current, previous } = windowSplit(rows, 30);
  assert.equal(current.length, 30);
  assert.equal(previous.length, 30);
  assert.equal(current[0].day, 'd30');
  assert.equal(previous[0].day, 'd0');
  assert.equal(current.at(-1).day, 'd59');
  assert.equal(previous.at(-1).day, 'd29');
});

test('a short history still yields a full current window and no comparison', () => {
  const rows = series(12, (index) => ({ day: `d${index}` }));
  const { current, previous } = windowSplit(rows, 30);
  assert.equal(current.length, 12);
  assert.equal(previous.length, 0);
  const empty = windowSplit([], 30);
  assert.equal(empty.current.length, 0);
  assert.equal(empty.previous.length, 0);
});

test('totals read numeric strings coming back from the API', () => {
  assert.equal(sumRows([{ a: '10' }, { a: 5 }, { a: null }, { a: 'x' }], 'a'), 15);
  assert.equal(sumRows([], 'a'), 0);
});

test('a delta needs a previous value before it can claim a direction', () => {
  assert.equal(deltaPct(150, 100), 50);
  assert.equal(deltaPct(90, 100), -10);
  assert.equal(deltaPct(0, 0), 0);
  assert.equal(deltaPct(10, 0), null);
});

test('chart axis labels stay short at every magnitude', () => {
  assert.equal(axisMoney(0), '$0');
  assert.equal(axisMoney(9_999), '$100');
  assert.equal(axisMoney(1_500_00), '$1.5k');
  assert.equal(axisMoney(12_000_00), '$12k');
  assert.equal(axisMoney(2_500_000_00), '$2.5M');
  assert.equal(axisLitres(0), '0 L');
  assert.equal(axisLitres(12_000_000), '12k L');
  assert.equal(axisLitres(4_500_000_000), '4.5M L');
});

test('window labels and shares are derived from the same rows', () => {
  const rows = [{ day: '2026-11-04' }, { day: '2026-12-03' }];
  assert.equal(dayLabel('2026-12-03'), '03 Dec');
  assert.equal(rangeLabel(rows), '04 Nov – 03 Dec');
  assert.equal(rangeLabel([]), '');
  assert.equal(sharePct(25, 100), 25);
  assert.equal(sharePct(25, 0), 0);
  assert.deepEqual(sparkValues([{ a: '3' }, { a: 7 }], 'a'), [3, 7]);
});

test('the rail ranks by value and keeps a share of the whole', () => {
  const rows = [
    { code: 'A', volumeMl: '1000' },
    { code: 'B', volumeMl: '3000' },
    { code: 'C', volumeMl: '2000' },
  ];
  const top = ranked(rows, 'volumeMl', 2);
  assert.deepEqual(top.map((row) => row.code), ['B', 'C']);
  assert.equal(top[0].value, 3000);
  assert.equal(top[0].share, 50);
});
