import assert from 'node:assert/strict';
import { describeRecovery } from '../worker/recoveryEvidence';
import { evidenceObservationRow } from '../worker/observations';

const start = Date.UTC(2020, 0, 1);
const day = (offset: number) => new Date(start + offset * 86400000).toISOString().slice(0, 10);
const records = Array.from({ length: 36 }, (_, index) => ({
  source: 'fixture',
  day: day(index),
  restingHrBpm: index === 28 ? 119 : index === 31 ? 131 : 52,
}));
const observed = describeRecovery(records, day(28));
assert.equal(observed[0].restingHrBpm, 119);
assert.equal(observed[3].restingHrBpm, 131);
assert.equal(observed[0].quality.restingHrBpm.status, 'flagged');
assert.equal(observed[3].quality.restingHrBpm.status, 'flagged');
assert.equal(observed[4].baseline.restingHrBpm.value, 52);
assert.equal(observed[4].baseline.restingHrBpm.count, 26);
assert.equal(observed[4].hrvRmssdMs, null);
assert.equal(observed[4].baseline.hrvRmssdMs.value, null);
const alternate = { ...records[27], source: 'different', restingHrBpm: 61 };
const conflict = { ...records[28], raw: { restingHrConflict: true } };
assert.equal(
  describeRecovery([...records.slice(0, 28), alternate, conflict], day(28))[0].quality.restingHrBpm.status,
  'invalid',
);
assert.equal(describeRecovery([alternate], day(0))[0].baseline.restingHrBpm.value, null);
const mixed = describeRecovery([...records.slice(0, 28), {
  ...conflict, raw: { restingHrConflict: true, restingHrCalculationMethods: ['WITH_SLEEP', 'unknown'] },
}], day(28))[0];
assert.equal(mixed.restingHrCalculationMethod, 'mixed');
assert.equal(mixed.baseline.restingHrBpm.count, 0);
assert.deepEqual(evidenceObservationRow({ altered_gait: 0, pain_after: null }), {
  alteredGait: null,
  painAfter: null,
});
assert.deepEqual(evidenceObservationRow({ altered_gait: 0, reported_gait_change: 0, pain_after: 0 }), {
  alteredGait: false,
  painAfter: 0,
});
console.log('Recovery quality, method, coverage and unknown symptoms verified.');
