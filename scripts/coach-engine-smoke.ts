import {
  calibrateAdaptivePhysiology,
  criticalPowerNeedsReview,
  effectiveCriticalPower,
  buildHrCostBaseline,
  buildLydiardBlock,
  buildLydiardWeek,
  buildPowerDurationCurve,
  estimatePhysiology,
  powerPeakEfforts,
  evaluatePlannedVsActual,
  scoreLydiardSession,
  type PlanningStateInput,
  type AthleteFeedback,
  type CoachActivitySummary,
  type CriticalPowerHistoryRecord,
} from '../src/analysis/coachEngine';
import { buildLoadForecast, estimatePlannedStress } from '../src/analysis/loadForecast';
import type { StoredPlannedSession } from '../src/data/coachTypes';
import { decouplingEvidence, normalizeStreams } from '../worker/streams';
import { buildImportedTrainingFromActivities } from '../src/data/deriveWeekly';

const weeklyRuns = [0, 7, 14, 21, 56, 63, 70, 77, 84].map((day, index) => ({
  id: `weekly-${day}`,
  name: 'Run',
  type: 'running',
  date: new Date(2026, 0, 5 + day),
  distanceKm: 1800 / [180, 185, 190, 195, 300, 305, 310, 315, 320][index],
  movingTimeSec: 1800,
  elapsedTimeSec: 1800,
  elevationGainM: 0,
}));
const derivedWeeks = buildImportedTrainingFromActivities([...weeklyRuns].reverse(), 'garmin', 'fixture').weeks;
assert(derivedWeeks[4].meanRunPaceSecPerKm === 300, 'weekly pace uses only observed moving time and distance');
assert(derivedWeeks[0].hrvMs === null && derivedWeeks[0].hrPaceDecouplingPct === null, 'missing physiology stays unknown');
assert(!('thresholdPaceSecPerKm' in derivedWeeks[0]), 'weekly summaries do not infer physiological thresholds');

const time = Array.from({length: 1201}, (_,i) => i);
const continuous = {timeSec:time,distanceM:time.map(t=>t*3),altitude:time.map(()=>20)};
const stableRun = {...continuous,heartrate:time.map(t=>t<600 ? 155 : 150)};
assert(decouplingEvidence(stableRun).reason === 'chart_gap_handling_unverified', 'legacy chart filling cannot establish drift');
const signedDrift = decouplingEvidence({...stableRun,chartMethod:'observed-decimation-v1'});
assert(signedDrift.value === -3.3, 'a declining HR at constant speed retains negative decoupling');
const sparse = normalizeStreams({
  time: [0, 1, 2, 3], altitude: [null, 0, null, 2], velocity_smooth: [1, null, 0, 1],
});
assert(JSON.stringify(sparse.altitude) === '[null,0,null,2]' &&
  JSON.stringify(sparse.velocity) === '[1,null,0,1]', 'aligned chart samples preserve gaps and measured zeros');
const gapRun = {...stableRun, chartMethod: 'observed-decimation-v1' as const};
assert(decouplingEvidence({...gapRun, altitude: time.map(t=>t===60 ? null : 20)}).value === -3.3,
  'one missing elevation endpoint leaves the other measured terrain windows usable');
assert(decouplingEvidence({...gapRun, altitude: time.map(t=>t%2 ? null : 20)}).reason === 'insufficient_elevation_coverage',
  'sparse elevation cannot establish flat terrain');
assert(decouplingEvidence({...gapRun, heartrate: time.map(t=>t===10 ? null : 150)}).value === null,
  'a missing heart rate cannot establish drift');
const weeksWithDrift = buildImportedTrainingFromActivities([
  {...weeklyRuns[0],decouplingPct:signedDrift.value!},{...weeklyRuns[1],decouplingPct:0},
], 'garmin','fixture').weeks;
assert(weeksWithDrift[0].hrPaceDecouplingPct === -3.3 && weeksWithDrift[1].hrPaceDecouplingPct === 0, 'signed and zero weekly measurements survive aggregation');

const CP = 300;
const CS = 4.5;
const D_PRIME = 200;
const W_PRIME = 15_000;
const asOf = '2026-07-11T00:00:00.000Z';
const cpHistory: CriticalPowerHistoryRecord[] = [{
  effectiveFrom: '2026-01-01T00:00:00.000Z',
  criticalPowerWatts: CP,
  source: 'stryd_auto',
  confidence: 0.9,
  device: 'Stryd',
}];

const forecastSessions = [
  plannedFixture('forecast-a', '2026-07-12', 80),
  plannedFixture('forecast-b', '2026-07-13', 120),
];
const concentratedForecast = buildLoadForecast({
  asOf: '2026-07-11T00:00:00.000Z',
  sevenDayStress: 50,
  fortyTwoDayStress: 45,
  sessions: forecastSessions,
  horizonDays: 14,
});
const spreadForecast = buildLoadForecast({
  asOf: '2026-07-11T00:00:00.000Z',
  sevenDayStress: 50,
  fortyTwoDayStress: 45,
  sessions: [forecastSessions[0], { ...forecastSessions[1], plannedDate: '2026-07-16' }],
  horizonDays: 14,
});
assert(concentratedForecast.sources['stored-power'] === 2, 'forecast should preserve stored planned power stress provenance');
assert(concentratedForecast.peak.ratio > spreadForecast.peak.ratio, 'spreading planned stress should reduce the projected peak ratio');
assert(concentratedForecast.points.every((point) => Number.isFinite(point.ratio)), 'forecast ratios must remain finite');
const estimatedStress = estimatePlannedStress({
  ...plannedFixture('forecast-target', '2026-07-14'),
  plannedPowerStress: undefined,
  plannedDurationSec: 3600,
  targetPowerLowPctCp: 0.75,
  targetPowerHighPctCp: 0.85,
});
assert(estimatedStress.source === 'target-power', 'forecast should identify target-power estimates');
assert(Math.abs(estimatedStress.stress - 64) < 0.1, 'one hour at 80% CP should project 64 stress');

const efforts = [300, 600, 900, 1800, 2400].map((duration, index) => {
  const speed = (CS * duration + D_PRIME) / duration;
  const power = (CP * duration + W_PRIME) / duration;
  return constantRun(`effort-${duration}`, `2026-0${index + 2}-10T08:00:00.000Z`, duration, speed, power, duration >= 900 ? 176 : 170, 'time_trial');
});
const aerobic = [0, 1, 2, 3].map((index) => constantRun(
  `aerobic-${index}`,
  `2026-06-${String(5 + index * 5).padStart(2, '0')}T08:00:00.000Z`,
  2700,
  CS * 0.79,
  CP * 0.75,
  148 + index % 2,
  'training',
));
const history = [...efforts, ...aerobic];
const physiology = estimatePhysiology({ activities: history, criticalPowerHistory: cpHistory, asOf });

assert(physiology.criticalSpeed, 'critical speed should be estimated');
assert(Math.abs(physiology.criticalSpeed.estimate - CS) < 0.2, `critical speed should recover ${CS} m/s`);
assert(physiology.platformCriticalPower, 'platform CP should be estimated');
assert(Math.abs(physiology.platformCriticalPower.estimate - CP) < 15, `platform CP should recover ${CP} W`);
assert(physiology.zones.length === 5, 'five practical zones should be emitted');

const initialCalibration = calibrateAdaptivePhysiology({
  candidate: physiology,
  asOf,
  newActivityCount: history.length,
  strongEvidence: false,
  criticalPowerChanged: false,
});
assert(initialCalibration.calibration?.status === 'initialized', 'first adaptive review should establish a stable baseline');

const collectingCalibration = calibrateAdaptivePhysiology({
  candidate: physiology,
  previous: initialCalibration,
  asOf: '2026-07-17T00:00:00.000Z',
  newActivityCount: 2,
  strongEvidence: false,
  criticalPowerChanged: false,
});
assert(collectingCalibration.calibration?.status === 'collecting', 'ordinary runs inside the review window should accumulate without changing zones');
assert(collectingCalibration.criticalSpeed?.estimate === initialCalibration.criticalSpeed?.estimate, 'collecting evidence must keep the adopted critical speed');

const awaitingCalibration = calibrateAdaptivePhysiology({
  candidate: physiology,
  previous: initialCalibration,
  asOf: '2026-07-18T00:00:00.000Z',
  newActivityCount: 2,
  strongEvidence: false,
  criticalPowerChanged: false,
});
assert(awaitingCalibration.calibration?.status === 'awaiting_evidence', 'a scheduled review should wait for three new runs');

const calendarDateCalibration = calibrateAdaptivePhysiology({
  candidate: physiology,
  previous: {
    ...initialCalibration,
    calibration: initialCalibration.calibration && {
      ...initialCalibration.calibration,
      reviewedAt: '2026-07-11T13:48:12.975Z',
      nextReviewAt: '2026-07-18T13:48:12.975Z',
    },
  },
  asOf: '2026-07-18T00:23:00.000Z',
  newActivityCount: 3,
  strongEvidence: false,
  criticalPowerChanged: false,
});
assert(calendarDateCalibration.calibration?.status === 'held', 'the displayed review date should be eligible from the start of that UTC day');

const modestCandidate = {
  ...physiology,
  criticalSpeed: physiology.criticalSpeed && {
    ...physiology.criticalSpeed,
    estimate: physiology.criticalSpeed.estimate * 1.02,
  },
};
const heldCalibration = calibrateAdaptivePhysiology({
  candidate: modestCandidate,
  previous: initialCalibration,
  asOf: '2026-07-18T00:00:00.000Z',
  newActivityCount: 3,
  strongEvidence: false,
  criticalPowerChanged: false,
});
assert(heldCalibration.calibration?.status === 'held', 'a sub-noise critical-speed movement should be reviewed but held');
assert(heldCalibration.criticalSpeed?.estimate === initialCalibration.criticalSpeed?.estimate, 'a two-percent critical-speed movement should not change zones');
const heldReadback = calibrateAdaptivePhysiology({
  candidate: heldCalibration,
  previous: heldCalibration,
  asOf: '2026-07-18T01:00:00.000Z',
  newActivityCount: 0,
  strongEvidence: false,
  criticalPowerChanged: false,
});
assert(heldReadback.calibration?.status === 'held', 'the latest held result should remain visible until new evidence starts accumulating');
assert(heldReadback.calibration?.newActivityCount === 0, 'the readback should reset the post-review new-run count');

const materialCandidate = {
  ...physiology,
  criticalSpeed: physiology.criticalSpeed && {
    ...physiology.criticalSpeed,
    estimate: physiology.criticalSpeed.estimate * 1.04,
  },
};
const strongEvidenceCalibration = calibrateAdaptivePhysiology({
  candidate: materialCandidate,
  previous: initialCalibration,
  asOf: '2026-07-13T00:00:00.000Z',
  newActivityCount: 1,
  strongEvidence: true,
  criticalPowerChanged: false,
});
assert(strongEvidenceCalibration.calibration?.status === 'updated', 'a strong race/test signal should permit an early material update');
assert((strongEvidenceCalibration.criticalSpeed?.estimate ?? 0) > (initialCalibration.criticalSpeed?.estimate ?? 0), 'material supported improvement should raise adopted critical speed');

const legacySpikeCalibration = calibrateAdaptivePhysiology({
  candidate: { ...physiology, maxObservedHeartRate: undefined },
  previous: { ...initialCalibration, maxObservedHeartRate: 225, calibration: { ...initialCalibration.calibration!, policyVersion: 'adaptive-zones-v1' } },
  asOf, newActivityCount: 0, strongEvidence: false, criticalPowerChanged: false,
});
assert(legacySpikeCalibration.maxObservedHeartRate === undefined, 'policy upgrade must remove an unsupported historic HR spike even without new runs');
assert(legacySpikeCalibration.calibration?.policyVersion === 'adaptive-zones-v3', 'supported HR calibration must persist the new policy version');
const samplePeakCalibration = calibrateAdaptivePhysiology({
  candidate: { ...physiology, maxObservedHeartRate: 184 },
  previous: { ...initialCalibration, maxObservedHeartRate: 182, calibration: { ...initialCalibration.calibration!, policyVersion: 'adaptive-zones-v2' } },
  asOf, newActivityCount: 0, strongEvidence: false, criticalPowerChanged: false,
});
assert(samplePeakCalibration.maxObservedHeartRate === 184, 'v3 must adopt a supported sample peak even below the routine 3bpm change gate');
const summaryOnlyHr = estimatePhysiology({ activities: [{ id: 'summary-spike', name: 'Summary-only run', sportType: 'Run', startDate: asOf, movingTimeSec: 1800, distanceKm: 5, maxHeartRate: 225 }], asOf });
assert(summaryOnlyHr.maxObservedHeartRate === undefined, 'summary max HR cannot establish the physiological ceiling');

const reportedCp: CriticalPowerHistoryRecord = {
  effectiveFrom: '2026-07-10T00:00:00.000Z', criticalPowerWatts: 310,
  source: 'stryd_manual', device: 'Stryd', confidence: 0.9,
};
const updatedCpHistory = [...cpHistory, reportedCp];
assert(criticalPowerNeedsReview(updatedCpHistory, asOf, initialCalibration), 'newly entered CP dated before the last review must trigger immediate review');
assert(!criticalPowerNeedsReview([...cpHistory, { ...reportedCp, effectiveFrom: '2027-01-01T00:00:00.000Z' }], asOf, initialCalibration), 'future CP must not trigger an early review');
assert(effectiveCriticalPower(updatedCpHistory, '2026-07-09T00:00:00.000Z')?.criticalPowerWatts === CP, 'new CP must not rewrite historical activity calibration');
const cpCalibration = calibrateAdaptivePhysiology({
  candidate: estimatePhysiology({ activities: history, criticalPowerHistory: updatedCpHistory, asOf }),
  previous: initialCalibration, asOf, newActivityCount: 0, strongEvidence: false, criticalPowerChanged: true,
});
assert(cpCalibration.canonicalCriticalPower?.watts === 310, 'reported Stryd CP must override the independent platform estimate immediately');
assert(cpCalibration.zones.find((zone) => zone.name === 'threshold')?.powerWatts?.low === 279, 'threshold power zone must use the new CP');
assert(!criticalPowerNeedsReview(updatedCpHistory, asOf, cpCalibration), 'adopted dated CP must not trigger repeated reviews');

const baseline = buildHrCostBaseline({ activities: aerobic, criticalPowerHistory: cpHistory, asOf });
assert(baseline.bins.length > 0, 'HR-cost baseline should have a personal %CP bin');

const cpHour = constantRun('cp-hour', '2026-07-10T08:00:00.000Z', 3600, CS, CP, 176, 'workout');
const stress = scoreLydiardSession({ activity: cpHour, criticalPowerHistory: cpHistory, physiology, hrCostBaseline: baseline });
assert(stress.lydiardPowerStress !== undefined && Math.abs(stress.lydiardPowerStress - 100) < 0.2, 'one hour at CP should equal 100 Lydiard Power Stress');
assert(stress.externalStress.source === 'power', 'valid Stryd power must exclusively anchor external stress');

const periodAssessments = [
  constantRun('power-recent', '2026-07-01T08:00:00.000Z', 3600, CS, 320, 170, 'workout'),
  constantRun('power-building', '2026-05-20T08:00:00.000Z', 3600, CS, 310, 168, 'workout'),
  constantRun('power-historic', '2026-03-01T08:00:00.000Z', 3600, CS, 300, 166, 'workout'),
].map((activity) => scoreLydiardSession({ activity, criticalPowerHistory: cpHistory, physiology, hrCostBaseline: baseline }));
const periodCurve = buildPowerDurationCurve(periodAssessments, asOf);
for (const [freshness, watts] of [['recent', 320], ['building', 310], ['historic', 300]] as const) {
  const series = periodCurve.filter((point) => point.freshness === freshness);
  assert(series.length === 9, `${freshness} power-duration series should include all nine durations`);
  assert(series.every((point) => point.watts === watts), `${freshness} power-duration series should use its own period maximum`);
}

const surgeRun = constantRun('power-surge', '2026-07-02T08:00:00.000Z', 3600, CS, 280, 165, 'workout');
surgeRun.streams!.powerWatts = surgeRun.streams!.powerWatts!.map((watts, second) => second >= 900 && second < 960 ? 450 : watts);
const runPeaks = powerPeakEfforts(surgeRun.streams!);
const sessionPeaks = scoreLydiardSession({ activity: surgeRun, criticalPowerHistory: cpHistory, physiology, hrCostBaseline: baseline }).peaks;
assert(runPeaks.every((peak) => sessionPeaks.find((session) => session.durationSec === peak.durationSec)?.watts === peak.watts), 'run-page power peaks must match the peaks behind the power duration curve');
const minutePeak = runPeaks.find((peak) => peak.durationSec === 60);
assert(minutePeak?.watts === 450 && minutePeak.startSec >= 895 && minutePeak.startSec <= 905, 'the 1-minute peak must locate the surge in the stream');

const planInput: PlanningStateInput = {
  weekStart: '2026-07-13',
  profile: {
    currentPhase: 'aerobic_conditioning',
    goals: [
      { distance: '5k', targetTimeSec: 900, priority: 1 },
      { distance: '10k', targetTimeSec: 1800, priority: 2 },
    ],
    sustainableWeeklyMinutes: 420,
    maximumWeeklyMinutes: 480,
    longRunToleranceMinutes: 105,
    runningDaysPerWeek: 6,
    maxQualitySessions: 2,
    strengthSessionsPerWeek: 2,
    weekInLoadCycle: 2,
    allowControlledSteadyInBase: true,
    kneeHistory: true,
    achillesHistory: true,
  },
  physiology,
  recentWeeks: [
    { weekStart: '2026-06-29', runningMinutes: 400, distanceKm: 75, stress: 390, hardStress: 30, longRunMinutes: 95, absorbed: true },
    { weekStart: '2026-07-06', runningMinutes: 410, distanceKm: 77, stress: 400, hardStress: 32, longRunMinutes: 100, absorbed: true },
  ],
  recentSessions: [],
  recentFeedback: [],
  sevenDayStress: 400,
  fortyTwoDayStress: 380,
};
const plan = buildLydiardWeek(planInput);
assert(plan.currentState === 'green', 'two absorbed weeks without warnings should be green');
assert(plan.longRunMinutes <= 105, 'long run must respect known tolerance');
assert(plan.qualitySessionCount <= 2, 'quality must remain capped at two');
assert(plan.strengthSessionCount === 2, 'durability plan should preserve twice-weekly strength');

for (const hrvTrendStatus of ['below_midpoint', 'below_range'] as const) {
  const held = buildLydiardWeek({ ...planInput, hrvTrendStatus });
  assert(held.totalRunningMinutes === 410 && held.qualitySessionCount === 0, 'low HRV should hold the last dose and avoid introducing quality');
  assert(held.currentState === 'green' && held.phase === plan.phase, 'an HRV hold alone must preserve phase and readiness');
}
const shortWeek = { ...planInput.recentWeeks[1], runningMinutes: 75, longRunMinutes: 25 };
const heldShortWeek = buildLydiardWeek({ ...planInput, hrvTrendStatus: 'below_midpoint', recentWeeks: [shortWeek] });
assert(heldShortWeek.totalRunningMinutes <= 75, 'minimum session durations must not break the HRV load hold');

const idleWeek = { ...shortWeek, runningMinutes: 0, qualitySessionCount: 0, longRunMinutes: 0 };
const idleHold = buildLydiardWeek({ ...planInput, hrvTrendStatus: 'below_midpoint', recentWeeks: [shortWeek, idleWeek] });
assert(idleHold.totalRunningMinutes === 0, 'an older active week must not replace an empty week during a hold');
const heldWorkout = buildLydiardWeek({
  ...planInput, profile: { ...planInput.profile, currentPhase: 'anaerobic_development' },
  hrvTrendStatus: 'below_midpoint', recentWeeks: [{ ...shortWeek, runningMinutes: 30, qualitySessionCount: 1 }],
});
assert(heldWorkout.totalRunningMinutes === 30 && heldWorkout.qualitySessionCount === 0,
  'a short held week cannot fit a threshold session including warmup, recoveries and cooldown');

for (const hrvTrendStatus of ['insufficient', 'at_or_above_midpoint'] as const) {
  const normal = buildLydiardWeek({ ...planInput, hrvTrendStatus });
  assert(normal.totalRunningMinutes === plan.totalRunningMinutes, 'HRV alone cannot justify a larger dose');
  const illness = buildLydiardWeek({ ...planInput, hrvTrendStatus, recentFeedback: [{ date: plan.weekStart, illnessSuspected: true }] });
  assert(illness.currentState === 'red', 'normal or unavailable HRV must never clear illness');
}

const systemic = buildLydiardWeek({
  ...planInput, hrvTrendStatus: 'at_or_above_midpoint',
  observedState: { state: 'red', reasons: ['overnight signals show a systemic illness pattern'] },
});
assert(systemic.currentState === 'red' && systemic.qualitySessionCount === 0, 'the weekly plan must respect the observed illness signal');

const halfMarathonGoalSeconds = 60 * 60;
const goalAwarePlan = buildLydiardWeek({
  weekStart: '2026-07-13',
  profile: {
    currentPhase: 'coordination',
    goals: [{ distance: '5k', targetTimeSec: 900, priority: 1 }],
    goalEvent: { distanceKm: 21.0975, targetTimeSec: halfMarathonGoalSeconds, targetDate: '2026-08-17' },
    sustainableWeeklyMinutes: 420,
    maximumWeeklyMinutes: 480,
    longRunToleranceMinutes: 105,
    runningDaysPerWeek: 6,
    maxQualitySessions: 2,
    strengthSessionsPerWeek: 2,
  },
  physiology,
  recentWeeks: [
    { weekStart: '2026-06-29', runningMinutes: 400, distanceKm: 75, stress: 390, hardStress: 30, longRunMinutes: 95, absorbed: true },
    { weekStart: '2026-07-06', runningMinutes: 410, distanceKm: 77, stress: 400, hardStress: 32, longRunMinutes: 100, absorbed: true },
  ],
  recentSessions: [],
  recentFeedback: [],
  sevenDayStress: 400,
  fortyTwoDayStress: 380,
});
const raceSpecific = goalAwarePlan.days.flatMap((day) => day.sessions).find((session) => session.sessionType === 'race_specific');
assert(raceSpecific?.target.gapPace, 'coordination phase should expose the goal-aware pace range');
assert(raceSpecific.target.gapPace.fastSecPerKm, 'goal-aware range should include a fast pace boundary');
assert(raceSpecific.target.gapPace.slowSecPerKm, 'goal-aware range should include a slow pace boundary');
const prescribedMidpoint = (raceSpecific.target.gapPace.fastSecPerKm + raceSpecific.target.gapPace.slowSecPerKm) / 2;
assert(
  prescribedMidpoint > halfMarathonGoalSeconds / 21.0975,
  'an unsupported goal pace must be capped by current race-equivalent evidence',
);
assert(goalAwarePlan.goalPriority.startsWith('Half marathon in 1:00:00.'), 'arbitrary saved event should steer the generated plan rationale');

const block = buildLydiardBlock({
  weekStart: '2026-07-13',
  weekCount: 3,
  profile: {
    currentPhase: 'aerobic_conditioning',
    goals: [
      { distance: '5k', targetTimeSec: 900, priority: 1 },
      { distance: '10k', targetTimeSec: 1800, priority: 2 },
    ],
    sustainableWeeklyMinutes: 420,
    maximumWeeklyMinutes: 480,
    longRunToleranceMinutes: 105,
    runningDaysPerWeek: 6,
    maxQualitySessions: 2,
    strengthSessionsPerWeek: 2,
    weekInLoadCycle: 1,
    allowControlledSteadyInBase: true,
    kneeHistory: true,
    achillesHistory: true,
  },
  physiology,
  recentWeeks: [
    { weekStart: '2026-06-29', runningMinutes: 400, distanceKm: 75, stress: 390, hardStress: 30, longRunMinutes: 95, absorbed: true },
    { weekStart: '2026-07-06', runningMinutes: 410, distanceKm: 77, stress: 400, hardStress: 32, longRunMinutes: 100, absorbed: true },
  ],
  recentSessions: [],
  recentFeedback: [],
  sevenDayStress: 400,
  fortyTwoDayStress: 380,
});
assert(block.weeks.length === 3, 'future block should contain three sequential weeks');
assert(block.weeks[1].contingent && block.weeks[2].contingent, 'weeks two and three must remain contingent');
assert(block.weeks[2].totalRunningMinutes < block.weeks[1].totalRunningMinutes, 'third load-cycle week should consolidate with lower duration');

const planned = plan.days.flatMap((day) => day.sessions).find((session) => session.sessionType === 'steady')
  ?? plan.days.flatMap((day) => day.sessions).find((session) => session.sessionType === 'aerobic');
assert(planned, 'plan should contain a runnable session');
const feedback: AthleteFeedback = {
  activityId: cpHour.id,
  date: '2026-07-10',
  energy: 'poor',
  legs: 'dead',
  sessionFeel: 'harder',
  perceivedCost: 'extreme',
  painDuring: 2,
  painAfter: 3,
  alteredGait: false,
  rpe: 9,
};
const evaluation = evaluatePlannedVsActual({
  planned,
  actual: stress,
  activity: cpHour,
  feedback,
  futureSessions: plan.days.flatMap((day) => day.sessions).filter((session) => session.id !== planned.id),
});
assert(evaluation.verdict === 'excessive', 'extreme cost plus a major dose/intensity overrun should be excessive');
assert(evaluation.proposedPatches.every((patch) => patch.requiresApproval), 'all adaptations must remain explicit approval-gated proposals');
assert(evaluation.approval.status === 'awaiting_approval', 'evaluation must not silently mutate the week');

console.log(JSON.stringify({
  criticalSpeed: physiology.criticalSpeed.estimate,
  platformCriticalPower: physiology.platformCriticalPower.estimate,
  zones: physiology.zones.map((zone) => zone.name),
  cpHourStress: stress.lydiardPowerStress,
  plan: {
    state: plan.currentState,
    phase: plan.phase,
    runningMinutes: plan.totalRunningMinutes,
    qualitySessions: plan.qualitySessionCount,
    longRunMinutes: plan.longRunMinutes,
  },
  goalAwarePlan: {
    goalPriority: goalAwarePlan.goalPriority,
    prescribedRacePaceSecPerKm: prescribedMidpoint,
    requestedRacePaceSecPerKm: halfMarathonGoalSeconds / 21.0975,
  },
  futureBlock: block.weeks.map((week) => ({
    weekStart: week.weekStart,
    minutes: week.totalRunningMinutes,
    contingent: week.contingent,
  })),
  loadForecast: {
    currentRatio: concentratedForecast.currentRatio,
    peakRatio: concentratedForecast.peak.ratio,
    spreadPeakRatio: spreadForecast.peak.ratio,
    peakZone: concentratedForecast.peak.zone,
  },
  postRun: {
    verdict: evaluation.verdict,
    proposedPatches: evaluation.proposedPatches.length,
    approval: evaluation.approval.status,
  },
}, null, 2));

function constantRun(
  id: string,
  startDate: string,
  durationSec: number,
  speedMps: number,
  powerWatts: number,
  heartRate: number,
  effortKind: CoachActivitySummary['effortKind'],
): CoachActivitySummary {
  const timeSec = Array.from({ length: durationSec + 1 }, (_, index) => index);
  return {
    id,
    name: id,
    sportType: 'running',
    startDate,
    startDateLocal: startDate,
    distanceKm: speedMps * durationSec / 1000,
    movingTimeSec: durationSec,
    elapsedTimeSec: durationSec,
    averageHeartRate: heartRate,
    maxHeartRate: heartRate + 4,
    averageWatts: powerWatts,
    averageSpeed: speedMps,
    effortKind,
    evidenceQuality: 0.95,
    powerDevice: 'Stryd',
    heartRateDevice: 'Chest strap',
    streams: {
      timeSec,
      distanceM: timeSec.map((time) => speedMps * time),
      velocityMps: timeSec.map(() => speedMps),
      gradeAdjustedSpeedMps: timeSec.map(() => speedMps),
      powerWatts: timeSec.map(() => powerWatts),
      heartRateBpm: timeSec.map(() => heartRate),
      altitudeM: timeSec.map(() => 20),
    },
  };
}

function plannedFixture(
  id: string,
  plannedDate: string,
  plannedPowerStress?: number,
): StoredPlannedSession {
  return {
    id,
    plannedDate,
    sequence: 1,
    title: 'Forecast run',
    sessionType: 'aerobic',
    trainingPhase: 'aerobic_conditioning',
    priority: 'supporting',
    plannedDurationSec: 3600,
    plannedPowerStress,
    workoutStructure: {},
    purpose: 'Forecast fixture',
    fallbackPlan: '',
    coachReasoning: '',
    status: 'planned',
    source: 'smoke',
    revision: 1,
    createdAt: asOf,
    updatedAt: asOf,
  };
}

function assert<T>(value: T, message: string): asserts value is NonNullable<T> {
  if (!value) throw new Error(`Coach engine smoke failed: ${message}`);
}
