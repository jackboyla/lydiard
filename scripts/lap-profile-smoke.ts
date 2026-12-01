// Smoke test for the calendar mini lap-profile pipeline:
//   compactLapProfile (worker feed)  ->  buildLapProfileFromCompact (client zones)
// Run: npm run lap-profile:smoke

import assert from 'node:assert/strict';
import { classifyWorkout, enrichLaps } from '../src/data/workoutEvidence';
import { compactLapProfile } from '../worker/db';
import {
  buildActivityLaps,
  buildKilometreSplitsWithinLap,
  buildLapProfileFromCompact,
  intensitySecondsFromLapProfile,
} from '../src/data/activityLaps';
import type { ActivityDetail, ActivityLap } from '../src/types';

// --- compactLapProfile: steady 1 km auto-lap run (flat profile) ---
const steadyLaps: ActivityLap[] = Array.from({ length: 6 }, (_, i) => ({
  index: i + 1,
  distanceM: 1000,
  durationSec: 300, // 5:00 /km
  averageSpeedMps: 1000 / 300,
}));
const steady = compactLapProfile(JSON.stringify(steadyLaps));
assert.ok(steady, 'steady run should yield a profile');
assert.equal(steady.length, 6);
assert.ok(steady.every((p) => p.paceSecPerKm === 300), 'steady paces all 5:00 /km');
assert.ok(steady.every((p) => p.distanceKm === 1), 'steady lap distances 1.0 km');

// --- compactLapProfile: interval workout (jagged profile) ---
const workoutLaps: ActivityLap[] = [
  { index: 1, distanceM: 2000, durationSec: 660, averageSpeedMps: 2000 / 660 }, // ~5:30 warmup
  { index: 2, distanceM: 400, durationSec: 84, averageSpeedMps: 400 / 84 },     // 3:30 rep
  { index: 3, distanceM: 200, durationSec: 66, averageSpeedMps: 200 / 66 },     // ~5:30 recovery
  { index: 4, distanceM: 400, durationSec: 96, averageSpeedMps: 400 / 96 },     // 4:00 threshold rep
  { index: 5, distanceM: 200, durationSec: 66, averageSpeedMps: 200 / 66 },     // recovery
  { index: 6, distanceM: 100, durationSec: 20, averageSpeedMps: 100 / 20 },     // stride
  { index: 7, distanceM: 1500, durationSec: 495, averageSpeedMps: 1500 / 495 }, // ~5:30 cooldown
];
const workout = compactLapProfile(JSON.stringify(workoutLaps));
assert.ok(workout, 'workout should yield a profile');
assert.equal(workout.length, workoutLaps.length);
const paces = workout.map((p) => p.paceSecPerKm);
assert.ok(Math.max(...paces) - Math.min(...paces) > 90, 'workout should have a clear pace spread');

// --- guards: nothing to draw ---
assert.equal(compactLapProfile(null), undefined, 'null laps -> undefined');
assert.equal(compactLapProfile('[]'), undefined, 'empty laps -> undefined');
assert.equal(compactLapProfile('not json'), undefined, 'malformed json -> undefined');
assert.equal(compactLapProfile(JSON.stringify([steadyLaps[0]])), undefined, 'single lap -> undefined');
// A file where only one lap survives validation is not worth drawing.
const mostlyInvalid: ActivityLap[] = [
  { index: 1, distanceM: 0, durationSec: 300 },
  { index: 2, distanceM: 1000, durationSec: 0 },
  { index: 3, distanceM: 1000, durationSec: 300 },
];
assert.equal(compactLapProfile(JSON.stringify(mostlyInvalid)), undefined, 'only one valid lap -> undefined');

// --- buildLapProfileFromCompact: zones derived from the runner's threshold ---
const thresholdPaceSecPerKm = 240; // 4:00 /km
const views = buildLapProfileFromCompact(workout, thresholdPaceSecPerKm, 330);
assert.equal(views.length, workout.length, 'one view per compact lap');
assert.ok(
  ['threshold', 'high-intensity'].includes(views[1].zone.key),
  `3:30 rep should be a hard zone, got ${views[1].zone.key}`,
);
assert.ok(
  ['recovery', 'easy', 'steady'].includes(views[0].zone.key),
  `5:30 warmup should be an aerobic zone, got ${views[0].zone.key}`,
);
assert.equal(views[5].zone.key, 'strides');
assert.equal(
  intensitySecondsFromLapProfile(workout, thresholdPaceSecPerKm, 330),
  180,
  'intensity time includes the 84-second fast rep and the 96-second threshold rep',
);
assert.equal(intensitySecondsFromLapProfile(undefined, thresholdPaceSecPerKm), 0);

// --- selected recorded lap: derive split-relative kilometres, not run-wide kilometres ---
const detail: ActivityDetail = {
  id: 'lap-drill-down',
  name: 'Lap drill-down fixture',
  sportType: 'Run',
  startDate: '2026-08-18T08:00:00Z',
  startDateLocal: '2026-08-18T08:00:00Z',
  distanceKm: 3,
  movingTimeSec: 900,
  elapsedTimeSec: 900,
  elevationGainM: 6,
  hasStreams: true,
  streams: {
    distanceM: [0, 500, 1000, 1500, 2000, 2500, 3000],
    timeSec: [0, 150, 300, 450, 600, 750, 900],
    heartrate: [130, 132, 134, 136, 138, 140, 142],
    altitude: [10, 11, 12, 13, 14, 15, 16],
    laps: [
      { index: 1, distanceM: 500, durationSec: 150 },
      { index: 2, distanceM: 2500, durationSec: 750 },
    ],
  },
};
const recordedViews = buildActivityLaps(detail, thresholdPaceSecPerKm);
const innerKilometres = buildKilometreSplitsWithinLap(detail, recordedViews[1], thresholdPaceSecPerKm);
assert.deepEqual(innerKilometres.map((split) => split.distanceKm), [1, 1, 0.5]);
assert.deepEqual(innerKilometres.map((split) => split.durationSec), [300, 300, 150]);
assert.deepEqual(innerKilometres.map((split) => split.startDistanceM), [500, 1500, 2500]);
assert.deepEqual(innerKilometres.map((split) => split.endDistanceM), [1500, 2500, 3000]);

const [measured] = enrichLaps([{index:1,durationSec:8,elapsedSec:10,distanceM:12,maxPower:303}], {
  timeSec:[-1,0,5,10],power:[999,202,210,198],heartrate:[220,130,142,137],velocity:[9,1,3,2],altitude:[49,20,19,18]
});
assert.deepEqual(measured.peakPower,{value:303,source:'recorded lap'});
assert.deepEqual(measured.peakHeartRate,{value:142,source:'display samples'});
assert.equal(measured.terrainDirection,'net descent');
assert.equal(measured.timerPausedSec,2);
assert.equal(measured.slowMovingSec,5);
const [gap] = enrichLaps([{index:1,durationSec:10,elapsedSec:10,distanceM:12}],{timeSec:[7,10],heartrate:[120,125]});
assert.equal(gap.peakHeartRate.value,null);
assert.equal(gap.slowMovingSec,null);

// Rounded duration/distance pairs from recorded November laps. This retains
// the warm-up strides and recovery laps that make a whole-run average misleading.
const historicalLaps: [string, number, string][] = [
  [
    '2026-11-11',
    8,
    '980/2806 14/64 20/44 14/69 13/43 182/800 60/157 181/800 60/160 181/805 61/170 181/784 61/181 181/825 60/170 180/783 61/176 182/798 60/167 182/844 696/1922',
  ],
  [
    '2026-11-14',
    4,
    '1386/3657 14/71 45/62 13/64 22/57 421/1747 61/165 422/1791 61/158 421/1807 61/154 422/1812 805/2149',
  ],
  [
    '2026-11-17',
    9,
    '1061/2785 14/65 31/60 15/85 28/66 183/807 60/149 183/793 61/149 181/815 60/142 181/804 60/130 181/784 60/166 181/823 61/164 181/781 65/163 183/783 60/149 181/818 707/1723',
  ],
  [
    '2026-11-19',
    4,
    '985/2482 13/60 14/43 13/67 13/39 12/60 44/117 422/1838 60/157 422/1871 61/147 420/1841 61/149 421/1857 1259/3317',
  ],
  [
    '2026-11-21',
    10,
    '918/2337 44/249 133/299 44/240 126/290 44/238 125/279 45/237 126/283 44/241 133/282 43/238 127/283 44/236 128/281 43/237 132/280 45/240 129/285 46/237 353/754',
  ],
  [
    '2026-11-25',
    7,
    '976/2531 17/79 22/53 18/93 57/147 181/793 61/151 182/795 61/153 182/816 60/148 182/790 60/165 181/784 61/151 180/784 61/155 182/763 1705/4320',
  ],
  [
    '2026-11-28',
    4,
    '1021/2765 18/82 13/37 19/99 17/44 421/1816 63/169 422/1801 122/305 428/1849 91/238 422/1752 788/2109',
  ],
];
for (const [day, expected, pairs] of historicalLaps) {
  const laps = pairs.split(' ').map((pair, i) => {
    const [durationSec, distanceM] = pair.split('/').map(Number);
    return { index: i + 1, durationSec, distanceM };
  });
  const workout = classifyWorkout(laps);
  assert.equal(workout.workLapIndices.length, expected, day);
  const work = workout.workLapIndices.map((index) => laps[index - 1]);
  if (day === '2026-11-21') {
    assert.ok(work.every((l) => l.durationSec >= 43 && l.durationSec <= 46));
    assert.equal(
      workout.classification,
      'structured_intervals',
      'missing grade must leave uphill direction unconfirmed',
    );
  }
  if (day === '2026-11-25') assert.ok(work.at(-1)!.distanceM < Math.min(...work.slice(0, -1).map((l) => l.distanceM)));
}
assert.equal(classifyWorkout(steadyLaps).classification, 'unclassified');

console.log('lap-profile smoke: OK');
console.log('  steady paces :', steady.map((p) => p.paceSecPerKm).join(', '));
console.log('  workout      :', workout.map((p) => `${p.paceSecPerKm}s/${p.distanceKm}km`).join('  '));
console.log('  workout zones:', views.map((v) => v.zone.key).join(', '));
