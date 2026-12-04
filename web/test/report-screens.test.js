import assert from 'node:assert/strict';
import test from 'node:test';
import { bucketLabel, csvFilename, toCents } from '../src/staging/report-values.js';

test('report money input converts to integer cents', () => {
  assert.equal(toCents('29.50'), 2_950);
  assert.equal(toCents('0.01'), 1);
  assert.equal(toCents(''), null);
  assert.equal(toCents('-2'), null);
  assert.equal(toCents('2.345'), null);
});

test('age buckets read as day ranges', () => {
  assert.equal(bucketLabel('0-30'), '0–30 days');
  assert.equal(bucketLabel('31-60'), '31–60 days');
  assert.equal(bucketLabel('90+'), '90+ days');
  assert.equal(bucketLabel(null), '-');
});

test('export filenames are stable and safe', () => {
  assert.equal(csvFilename('station-performance', 30), 'moil-station-performance-30d.csv');
  assert.equal(csvFilename('overview', 7), 'moil-overview-7d.csv');
  assert.equal(csvFilename('../evil', 0), 'moil-evil-30d.csv');
});
