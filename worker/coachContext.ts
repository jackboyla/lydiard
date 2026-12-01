import { workoutIntent } from '../src/data/weeklyEvidence';
import { buildHeartRateDurationProfile, type HeartRateDurationProfile } from '../src/analysis/heartRateDuration';
import type { D1Database } from '@cloudflare/workers-types';
import {
  ADAPTIVE_ZONE_MIN_NEW_ACTIVITIES,
  adaptiveZoneReviewDateReached,
  calibrateAdaptivePhysiology,
  criticalPowerNeedsReview,
  buildHrCostBaseline,
  buildPowerDurationCurve,
  powerPeakEfforts,
  estimatePhysiology,
  effectiveCriticalPower,
  isHardTrainingRun,
  scoreLydiardSession,
  type AthleteFeedback,
  type CoachActivitySummary,
  type CoachProfile as EngineCoachProfile,
  type CriticalPowerHistoryRecord,
  type HrCostBaseline,
  type PhysiologyEstimate as EnginePhysiologyEstimate,
  type PlanningStateInput,
  type PowerDurationPoint,
  type RecentTrainingWeek,
  type SessionStressAssessment,
} from '../src/analysis/coachEngine';
import {
  getAdaptiveZoneEstimateAsOf,
  getPhysiologyEstimates,
  getActivityFeedbackBatch,
  getCoachDecisions,
  getCoachProfile,
  getCriticalPowerHistory,
  getDailyCheckins,
  getDailyRecoveries,
  getPlannedActivityLinks,
  getPlannedSessions,
  upsertPhysiologyEstimate,
  type ActivityFeedback,
  type CoachDecision,
  type CoachProfile,
  type DailyCheckin,
  type PlannedActivityLink,
  type PlannedSession,
  type PhysiologyEstimate as StoredPhysiologyEstimate,
} from './db';
import { HRV_LOOKBACK_DAYS, hrvLoadGuidance } from '../src/analysis/recoveryTrend';
import { analyzeRecovery, summarizeRecovery, type RecoveryDaily, type RecoverySummary } from '../src/analysis/recovery';

const DAY_MS = 86_400_000;
const DEFAULT_LOOKBACK_DAYS = 365;
const ADAPTIVE_ZONE_MODEL_VERSION = 'coach-engine-v1';

interface CoachActivityRow {
  id: string;
  name: string;
  sport_type: string;
  start_date: string;
  start_date_local: string;
  distance_km: number;
  moving_time_s: number;
  elapsed_time_s: number;
  average_heartrate: number | null;
  max_heartrate: number | null;
  average_watts: number | null;
  average_speed: number | null;
  elevation_gain_m: number | null;
  decoupling_pct: number | null;
  laps: string | null;
  declared_workout_type: string | null;
  time_s: string | null;
  heartrate: string | null;
  cadence: string | null;
  power: string | null;
  velocity: string | null;
  altitude: string | null;
  distance_m: string | null;
}

export interface CoachBackgroundLoad {
  sevenDayStress: number;
  fortyTwoDayStress: number;
  stressBalance: number;
  sevenToFortyTwoRatio: number | null;
  sevenDayHardStress: number;
  explanation: string;
}

export interface CoachObservedState {
  state: 'green' | 'amber' | 'red' | 'unknown';
  reasons: string[];
  elevatedHeartRateCostRuns: number;
  deterioratingRuns: number;
  maxRecentPain: number | null;
  alteredGait: boolean | null;
  illnessSuspected: boolean | null;
  /** Objective overnight-recovery state (null when no recovery data). */
  recoveryState: RecoverySummary['state'];
  /** Consecutive nights at suppressed+ overnight recovery. */
  recoverySuppressedDays: number;
  /** Objective illness pattern (skin-temp + respiration + autonomic), distinct from subjective illnessSuspected. */
  systemicIllnessSignal: boolean;
  /** Consecutive adjacent daily pulses with leg freshness at 1–2/5. */
  lowFreshnessStreak: number;
  /** True when the last three adjacent pulses show rising general niggles. */
  worseningNiggles: boolean;
}

export interface CoachContextBundle {
  generatedAt: string;
  asOf: string;
  lookbackDays: number;
  policyVersion: string;
  goals: {
    firstMilestone: { distance: '5k'; targetSeconds: number; target: string };
    laterMilestone: { distance: '10k'; targetSeconds: number; target: string };
  };
  profile: CoachProfile;
  physiology: EnginePhysiologyEstimate;
  zoneReviewHistory: AdaptiveZoneReviewHistoryEntry[];
  heartRateCostBaseline: HrCostBaseline;
  backgroundLoad: CoachBackgroundLoad;
  observedState: CoachObservedState;
  currentWeek: {
    weekStart: string;
    weekEnd: string;
    sessions: PlannedSession[];
    activityLinks: PlannedActivityLink[];
    accepted: boolean;
    pendingProposal: boolean;
  };
  upcomingPlan: {
    from: string;
    to: string;
    sessions: PlannedSession[];
    activityLinks: PlannedActivityLink[];
    proposedDecisionIds: string[];
    acceptedDecisionIds: string[];
  };
  recentWeeks: RecentTrainingWeek[];
  recentRuns: Array<{
    id: string;
    name: string;
    startDate: string;
    startDateLocal?: string;
    distanceKm: number;
    movingTimeSec: number;
    averageHeartRate?: number;
    averageWatts?: number;
    assessment: SessionStressAssessment;
    feedback?: ActivityFeedback;
    plannedSessionIds: string[];
    verdict?: string;
  }>;
  recentSessions: SessionStressAssessment[];
  powerDuration: PowerDurationPoint[];
  heartRateDuration: HeartRateDurationProfile;
  recentFeedback: ActivityFeedback[];
  recentCheckins: DailyCheckin[];
  recovery: { summary: RecoverySummary; recent: RecoveryDaily[] };
  recentDecisions: CoachDecision[];
  limitations: string[];
}

export interface AdaptiveZoneReviewHistoryEntry {
  reviewedAt: string;
  status: 'initialized' | 'updated' | 'held';
  trigger: 'initial' | 'scheduled' | 'race_or_time_trial' | 'critical_power';
  changed: boolean;
  changes: string[];
  explanation: string;
  zones: EnginePhysiologyEstimate['zones'];
  supportingRuns: Array<{
    id: string;
    name: string;
    date: string;
    kind?: string;
    note?: string;
  }>;
}

export interface CoachRuntime {
  context: CoachContextBundle;
  activities: CoachActivitySummary[];
  activitiesById: Map<string, CoachActivitySummary>;
  criticalPowerHistory: CriticalPowerHistoryRecord[];
  engineProfile: EngineCoachProfile;
  engineFeedback: AthleteFeedback[];
  physiology: EnginePhysiologyEstimate;
  heartRateCostBaseline: HrCostBaseline;
  sessionAssessments: SessionStressAssessment[];
  assessmentsByActivityId: Map<string, SessionStressAssessment>;
  planningInput: PlanningStateInput;
}

export async function buildCoachContext(
  db: D1Database,
  opts: { asOf?: string; lookbackDays?: number; weekStart?: string; horizonWeeks?: number; excludeActivityFromHrBaseline?: string } = {},
): Promise<CoachContextBundle> {
  return (await loadCoachRuntime(db, opts)).context;
}

export async function loadCoachRuntime(
  db: D1Database,
  opts: { asOf?: string; lookbackDays?: number; weekStart?: string; horizonWeeks?: number; excludeActivityFromHrBaseline?: string } = {},
): Promise<CoachRuntime> {
  const asOf = normalizeAsOf(opts.asOf);
  const lookbackDays = clamp(Math.floor(opts.lookbackDays ?? DEFAULT_LOOKBACK_DAYS), 30, DEFAULT_LOOKBACK_DAYS);
  const from = new Date(Date.parse(asOf) - lookbackDays * DAY_MS).toISOString();
  const weekStart = opts.weekStart ? normalizeDay(opts.weekStart) : mondayOf((asOf || new Date().toISOString()).slice(0, 10));
  const weekEnd = addDays(weekStart, 6);
  // Keep the accepted GPT horizon visible; deterministic blocks remain one to
  // three weeks, while the conversational planner can publish up to twelve.
  const horizonWeeks = clamp(Math.floor(opts.horizonWeeks ?? 4), 1, 12);
  const planningHorizonEnd = addDays(weekStart, horizonWeeks * 7 - 1);

  const [profile, cpRows, activities, plannedSessions, checkins, recoveries, decisions, storedAdaptiveZones, physiologyRecords] = await Promise.all([
    getCoachProfile(db),
    getCriticalPowerHistory(db, { to: asOf }),
    getCoachActivitiesWithStreams(db, from, asOf),
    getPlannedSessions(db, { from: weekStart, to: planningHorizonEnd }),
    getDailyCheckins(db, { from: from.slice(0, 10), to: asOf.slice(0, 10) }),
    getDailyRecoveries(db, { from: addDays(asOf.slice(0, 10), -Math.max(lookbackDays, HRV_LOOKBACK_DAYS)), to: asOf.slice(0, 10) }),
    getCoachDecisions(db, { to: asOf, limit: 30 }),
    getAdaptiveZoneEstimateAsOf(db, asOf),
    getPhysiologyEstimates(db, { to: asOf }),
  ]);
  if (!profile) {
    throw new Error('Coach profile is unavailable. Apply the stateful-coach migration first.');
  }

  const activityIds = activities.map((activity) => activity.id);
  const feedback = await getFeedbackInChunks(db, activityIds);
  const links = await getLinksForSessions(db, plannedSessions);
  const currentWeekSessions = plannedSessions.filter((session) => session.plannedDate <= weekEnd);
  const currentWeekSessionIds = new Set(currentWeekSessions.map((session) => session.id));
  const recentActivities = activities.slice(-28);
  const recentActivityLinks = await getLinksForActivities(db, recentActivities.map((activity) => activity.id));
  const criticalPowerHistory: CriticalPowerHistoryRecord[] = cpRows.map((record) => ({
    effectiveFrom: record.effectiveFrom,
    criticalPowerWatts: record.criticalPowerWatts,
    source: record.source,
    confidence: record.confidence,
    supportingActivityIds: record.supportingActivityIds,
    device: record.device,
  }));
  const previousPhysiology = storedAdaptivePhysiology(storedAdaptiveZones);
  const previousReviewAt = previousPhysiology?.calibration?.reviewedAt ?? previousPhysiology?.asOf;
  const newActivities = previousReviewAt
    ? activities.filter((activity) => Date.parse(activity.startDate) > Date.parse(previousReviewAt))
    : activities;
  const strongEvidence = newActivities.some((activity) =>
    (activity.effortKind === 'race' || activity.effortKind === 'time_trial')
    && (activity.evidenceQuality ?? 0) >= 0.85,
  );
  const criticalPowerChanged = criticalPowerNeedsReview(criticalPowerHistory, asOf, previousPhysiology);
  const scheduledReviewReady = previousReviewAt
    ? adaptiveZoneReviewDateReached(previousReviewAt, asOf)
      && newActivities.length >= ADAPTIVE_ZONE_MIN_NEW_ACTIVITIES
    : true;
  // Fitting CS/CP/LT boundaries is the expensive part of context generation.
  // Between eligible reviews the adopted snapshot is authoritative, so do not
  // repeatedly refit the same evidence on ordinary page loads.
  const needsPolicyReview = previousPhysiology && previousPhysiology.calibration?.policyVersion !== 'adaptive-zones-v3';
  const physiologyCandidate = !previousPhysiology || strongEvidence || criticalPowerChanged || scheduledReviewReady || needsPolicyReview
    ? estimatePhysiology({ activities, criticalPowerHistory, asOf, lookbackDays })
    : previousPhysiology;
  const physiology = calibrateAdaptivePhysiology({
    candidate: physiologyCandidate,
    previous: previousPhysiology,
    asOf,
    newActivityCount: newActivities.length,
    strongEvidence,
    criticalPowerChanged,
  });
  const reviewedNow = physiology.calibration
    && physiology.calibration.reviewedAt !== previousReviewAt
    && ['initialized', 'updated', 'held'].includes(physiology.calibration.status);
  const persistedReviewNow = Boolean(reviewedNow && shouldPersistAdaptiveReview(opts.asOf, asOf));
  if (persistedReviewNow) {
    await persistAdaptiveZoneReview(db, physiology);
  }
  const zoneReviewRecords = persistedReviewNow
    ? await getPhysiologyEstimates(db, { to: asOf })
    : physiologyRecords;
  const zoneReviewHistory = buildAdaptiveZoneReviewHistory(
    zoneReviewRecords.filter((record) => record.source === 'adaptive_zone_review'),
    activities,
  );
  const heartRateCostBaseline = buildHrCostBaseline({
    activities,
    criticalPowerHistory,
    asOf,
    lookbackDays,
    excludeActivityId: opts.excludeActivityFromHrBaseline,
  });
  const sessionAssessments = activities.map((activity) =>
    scoreLydiardSession({ activity, criticalPowerHistory, physiology, hrCostBaseline: heartRateCostBaseline }),
  );
  const assessmentsByActivityId = new Map(sessionAssessments.map((assessment) => [assessment.activityId, assessment]));
  const feedbackByActivity = new Map(feedback.map((item) => [item.activityId, item]));
  const engineFeedback = [
    ...feedback.map((item) => feedbackToEngine(item, activities.find((activity) => activity.id === item.activityId))),
    ...checkins.map(checkinToEngine),
  ];
  const backgroundLoad = buildBackgroundLoad(sessionAssessments, asOf, lookbackDays);
  const recoveryDaily = analyzeRecovery(recoveries);
  const recoverySummary = summarizeRecovery(recoveryDaily, asOf.slice(0, 10));
  const recentWeeks = buildRecentWeeks(activities, sessionAssessments, feedbackByActivity, asOf);
  // An empty completed week has no activity group. During a load hold it still
  // sets the running dose, even if an older week had several long runs.
  const lastCompletedWeek = addDays(mondayOf(asOf.slice(0, 10)), -7);
  if (hrvLoadGuidance(recoverySummary.hrvTrend.status) && recentWeeks.at(-1)?.weekStart !== lastCompletedWeek) {
    recentWeeks.push({ weekStart: lastCompletedWeek, runningMinutes: 0, distanceKm: 0, stress: 0,
      hardStress: 0, qualitySessionCount: 0, longRunMinutes: 0, absorbed: false });
  }
  const observedState = buildObservedState(sessionAssessments, feedback, checkins, recoverySummary, asOf);
  const engineProfile = profileToEngine(profile, activities, recentWeeks, checkins);
  const planningInput: PlanningStateInput = {
    weekStart,
    profile: engineProfile,
    hrvTrendStatus: recoverySummary.hrvTrend.status,
    observedState,
    physiology,
    recentWeeks,
    recentSessions: sessionAssessments.slice(-28),
    recentFeedback: engineFeedback,
    sevenDayStress: backgroundLoad.sevenDayStress,
    fortyTwoDayStress: backgroundLoad.fortyTwoDayStress,
  };
  const recentActivityIds = new Set(activities.slice(-42).map((activity) => activity.id));
  const recentFeedback = feedback.filter((item) => recentActivityIds.has(item.activityId));
  const feedbackMap = new Map(feedback.map((item) => [item.activityId, item]));
  const verdictMap = new Map(
    decisions
      .filter((decision) => decision.triggerActivityId)
      .map((decision) => [decision.triggerActivityId as string, decisionVerdict(decision)]),
  );
  const recentRuns = recentActivities.map((activity) => ({
    id: activity.id,
    name: activity.name,
    startDate: activity.startDate,
    startDateLocal: activity.startDateLocal,
    distanceKm: activity.distanceKm,
    movingTimeSec: activity.movingTimeSec,
    averageHeartRate: activity.averageHeartRate,
    averageWatts: activity.averageWatts,
    assessment: assessmentsByActivityId.get(activity.id) as SessionStressAssessment,
    feedback: feedbackMap.get(activity.id),
    plannedSessionIds: recentActivityLinks
      .filter((link) => link.activityId === activity.id)
      .map((link) => link.plannedSessionId),
    verdict: verdictMap.get(activity.id),
  }));
  const limitations = [...physiology.limitations];
  if (criticalPowerHistory.length === 0) {
    limitations.push('No dated Stryd Critical Power is stored; power load is withheld or clearly falls back to GAP/pace.');
  }
  if (activities.some((activity) => activity.streams?.powerWatts) && !cpRows.some((record) => /stryd/i.test(record.device))) {
    limitations.push('Power streams exist, but the producing device is not confirmed as Stryd in stored metadata.');
  }
  limitations.push('Stored D1 streams are decimated; exact per-second stress should be calculated before import when full FIT data are available.');

  return {
    context: {
      generatedAt: new Date().toISOString(),
      asOf,
      lookbackDays,
      policyVersion: profile.policyVersion,
      goals: {
        firstMilestone: { distance: '5k', targetSeconds: profile.goal5kSeconds, target: formatRaceTime(profile.goal5kSeconds) },
        laterMilestone: { distance: '10k', targetSeconds: profile.goal10kSeconds, target: formatRaceTime(profile.goal10kSeconds) },
      },
      profile,
      physiology,
      zoneReviewHistory,
      heartRateCostBaseline,
      backgroundLoad,
      observedState,
      currentWeek: {
        weekStart,
        weekEnd,
        sessions: currentWeekSessions,
        activityLinks: links.filter((link) => currentWeekSessionIds.has(link.plannedSessionId)),
        accepted: currentWeekSessions.some((session) => session.status === 'accepted' || session.status === 'planned'),
        pendingProposal: currentWeekSessions.some((session) => session.status === 'proposed'),
      },
      upcomingPlan: {
        from: weekStart,
        to: planningHorizonEnd,
        sessions: plannedSessions,
        activityLinks: links,
        proposedDecisionIds: [...new Set(
          plannedSessions
            .filter((session) => session.status === 'proposed' && session.coachDecisionId)
            .map((session) => session.coachDecisionId as string),
        )],
        acceptedDecisionIds: [...new Set(
          plannedSessions
            .filter((session) => (session.status === 'accepted' || session.status === 'planned') && session.coachDecisionId)
            .map((session) => session.coachDecisionId as string),
        )],
      },
      recentWeeks,
      recentRuns,
      recentSessions: sessionAssessments.slice(-28),
      powerDuration: buildPowerDurationCurve(sessionAssessments, asOf),
      heartRateDuration: buildHeartRateDurationProfile(activities, asOf),
      recentFeedback,
      recentCheckins: checkins.slice(-42),
      recovery: { summary: recoverySummary, recent: recoveryDaily.slice(-14) },
      recentDecisions: decisions,
      limitations: [...new Set(limitations)],
    },
    activities,
    activitiesById: new Map(activities.map((activity) => [activity.id, activity])),
    criticalPowerHistory,
    engineProfile,
    engineFeedback,
    physiology,
    heartRateCostBaseline,
    sessionAssessments,
    assessmentsByActivityId,
    planningInput,
  };
}

function buildAdaptiveZoneReviewHistory(
  records: StoredPhysiologyEstimate[],
  activities: CoachActivitySummary[],
): AdaptiveZoneReviewHistoryEntry[] {
  const activitiesById = new Map(activities.map((activity) => [activity.id, activity]));
  return records
    .map((record): AdaptiveZoneReviewHistoryEntry | undefined => {
      const stored = storedAdaptivePhysiology(record);
      const calibration = stored?.calibration;
      if (!stored || !calibration || !['initialized', 'updated', 'held'].includes(calibration.status)) return undefined;

      const evidence = [
        ...(stored.criticalSpeed?.evidence ?? []),
        ...(stored.platformCriticalPower?.evidence ?? []),
        ...(stored.lt1HeartRate?.evidence ?? []),
        ...(stored.lt2HeartRate?.evidence ?? []),
      ];
      const evidenceById = new Map(evidence.map((item) => [item.activityId, item]));
      const storedIds = Array.isArray(record.evidence.activityIds)
        ? record.evidence.activityIds.filter((value): value is string => typeof value === 'string')
        : [];
      const ids = [...new Set([...storedIds, ...evidence.map((item) => item.activityId)])];
      const supportingRuns = ids.map((id) => {
        const item = evidenceById.get(id);
        const activity = activitiesById.get(id);
        return {
          id,
          name: item?.activityName ?? activity?.name ?? 'Supporting run',
          date: item?.date ?? activity?.startDateLocal ?? activity?.startDate ?? '',
          kind: item?.kind,
          note: item?.note,
        };
      });
      return {
        reviewedAt: calibration.reviewedAt,
        status: calibration.status as AdaptiveZoneReviewHistoryEntry['status'],
        trigger: calibration.trigger as AdaptiveZoneReviewHistoryEntry['trigger'],
        changed: calibration.status === 'initialized' || calibration.status === 'updated',
        changes: calibration.changes,
        explanation: calibration.explanation,
        zones: stored.zones,
        supportingRuns,
      };
    })
    .filter((entry): entry is AdaptiveZoneReviewHistoryEntry => entry !== undefined)
    .sort((a, b) => b.reviewedAt.localeCompare(a.reviewedAt));
}

/** The Fitness charts use recorded samples and the saved CP. Opening a chart never runs a zone review. */
export async function getDurationProfiles(db: D1Database, now = new Date()) {
  const asOf = now.toISOString();
  const from = new Date(now.getTime() - DEFAULT_LOOKBACK_DAYS * DAY_MS).toISOString();
  const hrFrom = new Date(now.getTime() - 90 * DAY_MS).toISOString();
  const [rows, savedZones, cpHistory] = await Promise.all([
    db.prepare(`SELECT a.id, a.name, a.sport_type, a.start_date, a.max_heartrate,
        s.time_s, s.power, CASE WHEN a.start_date >= ?3 THEN s.heartrate END AS heartrate
      FROM activities a JOIN activity_streams s ON s.activity_id = a.id
      WHERE a.start_date BETWEEN ?1 AND ?2 AND s.time_s IS NOT NULL
        AND (s.power IS NOT NULL OR (a.start_date >= ?3 AND s.heartrate IS NOT NULL))
      ORDER BY a.start_date`).bind(from, asOf, hrFrom)
      .all<Pick<CoachActivityRow, 'id' | 'name' | 'sport_type' | 'start_date' | 'max_heartrate' | 'time_s' | 'power' | 'heartrate'>>(),
    getAdaptiveZoneEstimateAsOf(db, asOf),
    getCriticalPowerHistory(db, { to: asOf }),
  ]);
  const activities = rows.results.map(row => ({
    id: row.id, name: row.name, sportType: row.sport_type, startDate: row.start_date,
    maxHeartRate: row.max_heartrate ?? undefined,
    streams: { timeSec: parseNumberArray(row.time_s), powerWatts: parseNumberArray(row.power), heartRateBpm: parseNumberArray(row.heartrate) },
  }));
  const peaks = activities.map(activity => ({
    activityId: activity.id, activityDate: activity.startDate, peaks: powerPeakEfforts(activity.streams),
  }));
  const datedCp = effectiveCriticalPower(cpHistory, asOf);
  const savedCp = storedAdaptivePhysiology(savedZones)?.canonicalCriticalPower?.watts;
  return {
    powerDuration: buildPowerDurationCurve(peaks, asOf),
    heartRateDuration: buildHeartRateDurationProfile(activities, asOf),
    criticalPowerWatts: datedCp && datedCp.confidence >= 0.45 ? datedCp.criticalPowerWatts : savedCp,
  };
}

async function getCoachActivitiesWithStreams(
  db: D1Database,
  from: string,
  to: string,
): Promise<CoachActivitySummary[]> {
  const result = await db
    .prepare(
      `SELECT a.id, a.name, a.sport_type, a.start_date, a.start_date_local,
              a.distance_km, a.moving_time_s, a.elapsed_time_s,
              a.average_heartrate, a.max_heartrate, a.average_watts,
              a.average_speed, a.elevation_gain_m, a.decoupling_pct,
              s.time_s, s.heartrate, s.cadence, s.power, s.velocity,
              s.altitude, s.distance_m, s.laps, f.declared_workout_type
       FROM activities a
       LEFT JOIN activity_streams s ON s.activity_id = a.id
       LEFT JOIN activity_feedback f ON f.activity_id = a.id
       WHERE a.start_date >= ?1 AND a.start_date <= ?2
       ORDER BY a.start_date ASC`,
    )
    .bind(from, to)
    .all<CoachActivityRow>();
  return (result.results ?? []).map(rowToCoachActivity);
}

function rowToCoachActivity(row: CoachActivityRow): CoachActivitySummary {
  const evidence = inferEvidence(row.name, row.sport_type);
  return {
    id: row.id,
    name: row.name,
    sportType: row.sport_type,
    startDate: row.start_date,
    startDateLocal: row.start_date_local,
    distanceKm: row.distance_km,
    movingTimeSec: row.moving_time_s,
    elapsedTimeSec: row.elapsed_time_s,
    averageHeartRate: row.average_heartrate ?? undefined,
    maxHeartRate: row.max_heartrate ?? undefined,
    averageWatts: row.average_watts ?? undefined,
    averageSpeed: row.average_speed ?? undefined,
    elevationGainM: row.elevation_gain_m ?? undefined,
    decouplingPct: row.decoupling_pct ?? undefined,
    effortKind: evidence.kind,
    recordedIntent: workoutIntent(row.name, row.laps ? JSON.parse(row.laps) : [], row.declared_workout_type),
    evidenceQuality: evidence.quality,
    streams: {
      timeSec: parseNumberArray(row.time_s),
      distanceM: parseNumberArray(row.distance_m),
      velocityMps: parseNumberArray(row.velocity),
      powerWatts: parseNumberArray(row.power),
      heartRateBpm: parseNumberArray(row.heartrate),
      altitudeM: parseNumberArray(row.altitude),
      cadenceSpm: parseNumberArray(row.cadence),
    },
  };
}

async function getFeedbackInChunks(db: D1Database, activityIds: string[]): Promise<ActivityFeedback[]> {
  const chunks: string[][] = [];
  for (let index = 0; index < activityIds.length; index += 80) {
    chunks.push(activityIds.slice(index, index + 80));
  }
  const results = await Promise.all(chunks.map((chunk) => getActivityFeedbackBatch(db, chunk)));
  return results.flat();
}

async function getLinksForSessions(db: D1Database, sessions: PlannedSession[]): Promise<PlannedActivityLink[]> {
  const results = await Promise.all(
    sessions.map((session) => getPlannedActivityLinks(db, { plannedSessionId: session.id })),
  );
  return results.flat();
}

async function getLinksForActivities(db: D1Database, activityIds: string[]): Promise<PlannedActivityLink[]> {
  const results = await Promise.all(
    activityIds.map((activityId) => getPlannedActivityLinks(db, { activityId })),
  );
  return results.flat();
}

function decisionVerdict(decision: CoachDecision): string | undefined {
  const evaluation = decision.evidence.evaluation;
  return evaluation && typeof evaluation === 'object' && 'verdict' in evaluation && typeof evaluation.verdict === 'string'
    ? evaluation.verdict
    : undefined;
}

function profileToEngine(
  profile: CoachProfile,
  activities: CoachActivitySummary[],
  weeks: RecentTrainingWeek[],
  checkins: DailyCheckin[],
): EngineCoachProfile {
  const constraints = profile.constraints;
  const recentMinutes = weeks.slice(-4).filter((week) => week.runningMinutes > 0).map((week) => week.runningMinutes);
  const sustainable = profile.sustainableWeeklyDurationMin ?? Math.round(median(recentMinutes) || 300);
  const paces = activities
    .slice(-28)
    .map((activity) => activity.distanceKm > 0 ? activity.movingTimeSec / activity.distanceKm : 0)
    .filter((pace) => pace > 0);
  const goalEvent = goalEventFromConstraints(constraints);
  return {
    currentPhase: profile.currentPhase,
    goals: [
      { distance: '5k', targetTimeSec: profile.goal5kSeconds, priority: 1, targetDate: profile.targetRaceDate },
      { distance: '10k', targetTimeSec: profile.goal10kSeconds, priority: 2 },
    ],
    goalEvent,
    sustainableWeeklyMinutes: sustainable,
    maximumWeeklyMinutes: numberValue(constraints.maximumWeeklyMinutes),
    longRunToleranceMinutes: profile.longRunToleranceMin ?? inferLongRunTolerance(activities),
    runningDaysPerWeek: numberValue(constraints.runningDaysPerWeek) ?? inferRunningDays(activities),
    maxQualitySessions: profile.maxQualitySessions,
    strengthSessionsPerWeek: profile.strengthSessionsTarget,
    recentEasyPaceSecPerKm: median(paces) || undefined,
    weekInLoadCycle: loadCycleValue(constraints.weekInLoadCycle),
    allowControlledSteadyInBase: constraints.allowControlledSteadyInBase === true,
    kneeHistory: constraints.kneeHistory !== false || checkins.some((checkin) => (checkin.leftKneePain ?? 0) > 0 || (checkin.rightKneePain ?? 0) > 0),
    achillesHistory: constraints.achillesHistory !== false || checkins.some((checkin) => (checkin.leftAchillesPain ?? 0) > 0 || (checkin.rightAchillesPain ?? 0) > 0),
  };
}

function goalEventFromConstraints(constraints: Record<string, unknown>): EngineCoachProfile['goalEvent'] {
  const raw = constraints.scullionGoal;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const goal = raw as Record<string, unknown>;
  const distanceKm = numberValue(goal.distanceKm);
  const targetTimeSec = numberValue(goal.timeSeconds);
  if (!distanceKm || !targetTimeSec || distanceKm < 1 || distanceKm > 100 || targetTimeSec < 180) return undefined;
  return {
    distanceKm,
    targetTimeSec,
    targetDate: typeof goal.targetDate === 'string' && goal.targetDate ? goal.targetDate : undefined,
  };
}

function buildRecentWeeks(
  activities: CoachActivitySummary[],
  assessments: SessionStressAssessment[],
  feedbackByActivity: Map<string, ActivityFeedback>,
  asOf: string,
): RecentTrainingWeek[] {
  const assessmentById = new Map(assessments.map((assessment) => [assessment.activityId, assessment]));
  const groups = new Map<string, CoachActivitySummary[]>();
  for (const activity of activities) {
    const week = mondayOf((activity.startDateLocal || activity.startDate).slice(0, 10));
    const bucket = groups.get(week) ?? [];
    bucket.push(activity);
    groups.set(week, bucket);
  }
  const currentWeek = mondayOf(asOf.slice(0, 10));
  return [...groups.entries()]
    .filter(([week]) => week < currentWeek)
    .sort(([a], [b]) => a.localeCompare(b))
    .slice(-12)
    .map(([weekStart, weekActivities]) => {
      const weekAssessments = weekActivities.map((activity) => assessmentById.get(activity.id)).filter(isDefined);
      const weekFeedback = weekActivities.map((activity) => feedbackByActivity.get(activity.id)).filter(isDefined);
      const maxPain = weekFeedback.reduce((max, item) => Math.max(max, item.painDuring ?? 0, item.painAfter ?? 0), 0);
      const adverseResponses = weekAssessments.filter((assessment) =>
        assessment.heartRateCost.status === 'very_elevated' ||
        (assessment.latePowerChangePct ?? 0) <= -8 ||
        (assessment.powerHrDecouplingPct ?? 0) >= 8,
      ).length;
      return {
        weekStart,
        runningMinutes: Math.round(sum(weekActivities.map((activity) => activity.movingTimeSec)) / 60),
        distanceKm: round(sum(weekActivities.map((activity) => activity.distanceKm)), 1),
        stress: round(sum(weekAssessments.map((assessment) => assessment.externalStress.totalStress ?? 0)), 1),
        hardStress: round(sum(weekAssessments.map((assessment) => assessment.externalStress.hardStress ?? 0)), 1),
        qualitySessionCount: weekAssessments.some(item => item.recordedIntent === 'unclassified')
          ? undefined : weekAssessments.filter(isHardTrainingRun).length,
        longRunMinutes: Math.round(Math.max(0, ...weekActivities.map((activity) => activity.movingTimeSec)) / 60),
        absorbed: !weekFeedback.some(item => item.painDuring !== undefined || item.painAfter !== undefined || item.legCondition || item.energy !== undefined)
          ? null : maxPain < 3 && !weekFeedback.some((item) => item.alteredGait) && adverseResponses < 2,
        emergencyReduction: weekFeedback.some((item) => /emergency|cut short|aborted/i.test(item.note)),
      };
    });
}

function buildBackgroundLoad(
  assessments: SessionStressAssessment[],
  asOf: string,
  lookbackDays: number,
): CoachBackgroundLoad {
  const byDay = new Map<string, { stress: number; hard: number }>();
  for (const assessment of assessments) {
    const day = assessment.activityDate.slice(0, 10);
    const current = byDay.get(day) ?? { stress: 0, hard: 0 };
    current.stress += assessment.externalStress.totalStress ?? 0;
    current.hard += assessment.externalStress.hardStress ?? 0;
    byDay.set(day, current);
  }
  let sevenDayStress = 0;
  let fortyTwoDayStress = 0;
  let sevenDayHardStress = 0;
  const asOfDay = Date.parse(`${asOf.slice(0, 10)}T00:00:00Z`);
  const start = asOfDay - (lookbackDays - 1) * DAY_MS;
  for (let ms = start; ms <= asOfDay; ms += DAY_MS) {
    const day = new Date(ms).toISOString().slice(0, 10);
    const load = byDay.get(day) ?? { stress: 0, hard: 0 };
    sevenDayStress += (load.stress - sevenDayStress) / 7;
    fortyTwoDayStress += (load.stress - fortyTwoDayStress) / 42;
    sevenDayHardStress += (load.hard - sevenDayHardStress) / 7;
  }
  const ratio = fortyTwoDayStress > 0 ? sevenDayStress / fortyTwoDayStress : null;
  return {
    sevenDayStress: round(sevenDayStress, 1),
    fortyTwoDayStress: round(fortyTwoDayStress, 1),
    stressBalance: round(fortyTwoDayStress - sevenDayStress, 1),
    sevenToFortyTwoRatio: ratio === null ? null : round(ratio, 2),
    sevenDayHardStress: round(sevenDayHardStress, 1),
    explanation: 'Seven-day and 42-day values are exponentially weighted power-first stress backgrounds. They describe accumulated load, not complete fitness or readiness.',
  };
}

function buildObservedState(
  assessments: SessionStressAssessment[],
  feedback: ActivityFeedback[],
  checkins: DailyCheckin[],
  recovery: RecoverySummary,
  asOf: string,
): CoachObservedState {
  const cutoff = Date.parse(asOf) - 10 * DAY_MS;
  const recentAssessments = assessments.filter((assessment) => Date.parse(assessment.activityDate) >= cutoff);
  const recentFeedback = feedback.filter((item) => {
    const assessment = assessments.find((candidate) => candidate.activityId === item.activityId);
    return assessment ? Date.parse(assessment.activityDate) >= cutoff : false;
  });
  const recentCheckins = checkins.filter((checkin) => Date.parse(`${checkin.day}T00:00:00Z`) >= cutoff);
  const elevated = recentAssessments.filter((assessment) =>
    assessment.heartRateCost.status === 'elevated' || assessment.heartRateCost.status === 'very_elevated',
  ).length;
  const deteriorating = recentAssessments.filter((assessment) =>
    (assessment.latePowerChangePct ?? 0) <= -6 || (assessment.powerHrDecouplingPct ?? 0) >= 7,
  ).length;
  const painReadings = [
    ...recentFeedback.flatMap(item => [item.painDuring, item.painAfter]),
    ...recentCheckins.flatMap(item => [
      item.painLevel === undefined ? undefined : painLevelToTen(item.painLevel),
      item.leftKneePain, item.rightKneePain, item.leftAchillesPain, item.rightAchillesPain,
    ]),
  ].filter((value): value is number => value !== undefined);
  const maxPain = painReadings.length ? Math.max(...painReadings) : null;
  // The legacy form wrote zero for unanswered flags. Only affirmative flags survive that ambiguity.
  const alteredGait = recentFeedback.some(item => item.alteredGait) || recentCheckins.some(item => item.painAlteredGait) || null;
  const illnessSuspected = recentCheckins.some(item => item.illnessSuspected) || null;
  const hasSubjective = painReadings.length > 0 || recentCheckins.some(item =>
    item.energy !== undefined || item.legFreshness !== undefined || item.motivation !== undefined ||
    item.generalFatigue !== undefined || item.illnessSuspected || item.painAlteredGait) ||
    recentFeedback.some(item => item.energy !== undefined || item.legCondition || item.alteredGait);
  const lowFreshnessStreak = consecutiveLowCheckins(recentCheckins, 'legFreshness', 2, asOf);
  const lowMotivationStreak = consecutiveLowCheckins(recentCheckins, 'motivation', 2, asOf);
  const worseningNiggles = hasWorseningNiggles(recentCheckins, asOf);
  const freshnessFallingWithDeterioration = lowFreshnessStreak >= 2 && deteriorating >= 1;

  const currentNight = recovery.asOf !== null && recovery.asOf >= addDays(asOf.slice(0, 10), -1);
  const recoveryActionable = currentNight && recovery.confidence !== null && recovery.confidence !== 'low' && recovery.state !== null;
  const recoveryRed =
    recoveryActionable &&
    (recovery.systemicIllnessSignal ||
      recovery.state === 'high_stress' ||
      (recovery.state === 'suppressed' && recovery.suppressedStreak >= 3));
  const recoveryAmber = recoveryActionable && recovery.state === 'suppressed';

  const reasons: string[] = [];
  if (!hasSubjective) reasons.push('No recent symptom or recovery check-in answers.');
  if (alteredGait) reasons.push('pain altered gait');
  if ((maxPain ?? 0) >= 5) reasons.push(`pain reached ${maxPain}/10`);
  if (illnessSuspected) reasons.push('illness is suspected');
  if (recoveryActionable && recovery.systemicIllnessSignal) {
    reasons.push('overnight signals show a systemic illness pattern (skin temp + respiration + autonomic)');
  }
  if (recoveryActionable && (recovery.state === 'suppressed' || recovery.state === 'high_stress')) {
    reasons.push(
      `overnight recovery ${recovery.state.replace('_', ' ')} for ${Math.max(1, recovery.suppressedStreak)} night(s)`,
    );
  }
  const hrvGuidance = hrvLoadGuidance(recovery.hrvTrend.status);
  if (hrvGuidance) reasons.push(hrvGuidance);
  if (elevated >= 2) reasons.push(`${elevated} recent runs had elevated HR cost for power`);
  if (deteriorating >= 2) reasons.push(`${deteriorating} recent runs showed late deterioration`);
  if (lowFreshnessStreak >= 3) reasons.push(`leg freshness has been 2/5 or lower for ${lowFreshnessStreak} days`);
  if (lowMotivationStreak >= 3) reasons.push(`motivation has been 2/5 or lower for ${lowMotivationStreak} days`);
  if (worseningNiggles) reasons.push('niggles have worsened across three daily check-ins');
  if (freshnessFallingWithDeterioration) reasons.push('low leg freshness now overlaps with late-run deterioration');

  const state =
    alteredGait || (maxPain ?? 0) >= 5 || illnessSuspected || recoveryRed
      ? 'red'
      : (maxPain ?? 0) >= 3 || elevated >= 2 || deteriorating >= 2 || recoveryAmber || lowFreshnessStreak >= 3 ||
          lowMotivationStreak >= 3 || worseningNiggles || freshnessFallingWithDeterioration
        ? 'amber'
        : hasSubjective ? 'green' : 'unknown';

  return {
    state,
    reasons,
    elevatedHeartRateCostRuns: elevated,
    deterioratingRuns: deteriorating,
    maxRecentPain: maxPain,
    alteredGait,
    illnessSuspected,
    recoveryState: currentNight ? recovery.state : null,
    recoverySuppressedDays: currentNight ? recovery.suppressedStreak : 0,
    systemicIllnessSignal: Boolean(currentNight && recovery.systemicIllnessSignal),
    lowFreshnessStreak,
    worseningNiggles,
  };
}

function feedbackToEngine(feedback: ActivityFeedback, activity?: CoachActivitySummary): AthleteFeedback {
  return {
    activityId: feedback.activityId,
    date: (activity?.startDateLocal || activity?.startDate || feedback.updatedAt).slice(0, 10),
    energy: energyLabel(feedback.energy),
    legs: legLabel(feedback.legCondition),
    sessionFeel: feedback.sessionFeel,
    perceivedCost: costLabel(feedback.perceivedCost),
    rpe: feedback.perceivedEffort,
    breathing: breathingLabel(feedback.breathingCondition),
    painDuring: feedback.painDuring,
    painAfter: feedback.painAfter,
    painLocation: feedback.painLocation,
    alteredGait: feedback.alteredGait,
    note: feedback.note,
  };
}

function checkinToEngine(checkin: DailyCheckin): AthleteFeedback {
  const painValues = [checkin.leftKneePain, checkin.rightKneePain, checkin.leftAchillesPain, checkin.rightAchillesPain]
    .filter((value): value is number => value !== undefined);
  return {
    date: checkin.day,
    energy: energyLabel(checkin.energy),
    legs: freshnessLabel(checkin.legFreshness),
    painAfter: Math.max(painLevelToTen(checkin.painLevel), ...(painValues.length > 0 ? painValues : [0])) || undefined,
    painLocation: painLocation(checkin) ?? (checkin.painLevel ? 'general niggles' : undefined),
    alteredGait: checkin.painAlteredGait,
    illnessSuspected: checkin.illnessSuspected,
    sleepQuality: checkin.sleepQuality,
    motivation: checkin.motivation,
    note: checkin.note,
  };
}

function painLevelToTen(value: number | undefined): number {
  return value === 1 ? 3 : value === 2 ? 6 : value === 3 ? 8 : 0;
}

function consecutiveLowCheckins(
  checkins: DailyCheckin[],
  key: 'legFreshness' | 'motivation',
  ceiling: number,
  asOf: string,
): number {
  const sorted = [...checkins].sort((a, b) => a.day.localeCompare(b.day));
  const latest = sorted[sorted.length - 1];
  if (!latest || Date.parse(`${asOf.slice(0, 10)}T00:00:00Z`) - Date.parse(`${latest.day}T00:00:00Z`) > DAY_MS) return 0;
  let streak = 0;
  let nextDay = latest.day;
  for (let index = sorted.length - 1; index >= 0; index -= 1) {
    const item = sorted[index];
    if (item.day !== nextDay || item[key] === undefined || item[key]! > ceiling) break;
    streak += 1;
    nextDay = new Date(Date.parse(`${item.day}T00:00:00Z`) - DAY_MS).toISOString().slice(0, 10);
  }
  return streak;
}

function hasWorseningNiggles(checkins: DailyCheckin[], asOf: string): boolean {
  const withPain = [...checkins]
    .filter((item) => item.painLevel !== undefined)
    .sort((a, b) => a.day.localeCompare(b.day))
    .slice(-3);
  if (withPain.length < 3) return false;
  const latestGap = Date.parse(`${asOf.slice(0, 10)}T00:00:00Z`) - Date.parse(`${withPain[2].day}T00:00:00Z`);
  const adjacent = withPain.slice(1).every((item, index) =>
    Date.parse(`${item.day}T00:00:00Z`) - Date.parse(`${withPain[index].day}T00:00:00Z`) === DAY_MS,
  );
  const values = withPain.map((item) => item.painLevel!);
  return latestGap <= DAY_MS && adjacent && values[2] >= 1 && values[0] < values[2] && values[0] <= values[1] && values[1] <= values[2];
}

function inferEvidence(name: string, sportType: string): { kind: CoachActivitySummary['effortKind']; quality: number } {
  const text = `${name} ${sportType}`.toLowerCase();
  if (/race|parkrun|championship/.test(text)) return { kind: 'race', quality: 0.95 };
  if (/time trial|\btt\b|test/.test(text)) return { kind: 'time_trial', quality: 0.9 };
  if (/interval|threshold|tempo|repetition|vo2|track|session/.test(text)) return { kind: 'workout', quality: 0.72 };
  return { kind: 'training', quality: 0.45 };
}

function storedAdaptivePhysiology(record: StoredPhysiologyEstimate | null): EnginePhysiologyEstimate | undefined {
  const physiology = record?.confidenceDetail.physiology;
  if (!physiology || typeof physiology !== 'object' || Array.isArray(physiology)) return undefined;
  const value = physiology as Partial<EnginePhysiologyEstimate>;
  if (typeof value.asOf !== 'string' || !Array.isArray(value.zones) || !Array.isArray(value.raceEquivalents) || !Array.isArray(value.limitations)) {
    return undefined;
  }
  return value as EnginePhysiologyEstimate;
}

async function persistAdaptiveZoneReview(db: D1Database, physiology: EnginePhysiologyEstimate): Promise<void> {
  const calibration = physiology.calibration;
  if (!calibration) return;
  const evidenceActivityIds = [...new Set([
    ...(physiology.criticalSpeed?.evidence ?? []),
    ...(physiology.platformCriticalPower?.evidence ?? []),
    ...(physiology.lt1HeartRate?.evidence ?? []),
    ...(physiology.lt2HeartRate?.evidence ?? []),
  ].map((item) => item.activityId))];
  await upsertPhysiologyEstimate(db, {
    id: `adaptive-zone-${calibration.reviewedAt.slice(0, 10)}`,
    effectiveFrom: calibration.reviewedAt,
    criticalSpeedMps: physiology.criticalSpeed?.estimate,
    criticalSpeedLowMps: physiology.criticalSpeed?.low,
    criticalSpeedHighMps: physiology.criticalSpeed?.high,
    dPrimeM: physiology.criticalSpeed?.finiteCapacity,
    lt1HrLow: physiology.lt1HeartRate?.low,
    lt1HrHigh: physiology.lt1HeartRate?.high,
    lt2HrLow: physiology.lt2HeartRate?.low,
    lt2HrHigh: physiology.lt2HeartRate?.high,
    confidence: Math.max(
      physiology.criticalSpeed?.confidenceScore ?? 0,
      physiology.canonicalCriticalPower?.confidenceScore ?? 0,
      physiology.lt1HeartRate?.confidenceScore ?? 0,
      physiology.lt2HeartRate?.confidenceScore ?? 0,
    ),
    confidenceDetail: { physiology },
    evidence: { calibration, activityIds: evidenceActivityIds },
    source: 'adaptive_zone_review',
    modelVersion: ADAPTIVE_ZONE_MODEL_VERSION,
  });
}

function shouldPersistAdaptiveReview(requestedAsOf: string | undefined, normalizedAsOf: string): boolean {
  if (!requestedAsOf) return true;
  return Math.abs(Date.now() - Date.parse(normalizedAsOf)) <= 36 * 60 * 60 * 1000;
}

function parseNumberArray(value: string | null): number[] | undefined {
  if (!value) return undefined;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed) || parsed.length === 0) return undefined;
    const values = parsed.map((item) => typeof item === 'number' ? item : Number.NaN);
    return values.every(Number.isFinite) ? values : undefined;
  } catch {
    return undefined;
  }
}

function normalizeAsOf(value?: string): string {
  if (!value) return new Date().toISOString();
  const parsed = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T23:59:59.999Z` : value);
  if (!Number.isFinite(parsed)) throw new Error('asOf must be an ISO date or timestamp.');
  return new Date(parsed).toISOString();
}

function normalizeDay(value: string): string {
  const day = value.slice(0, 10);
  const parsed = new Date(`${day}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== day) {
    throw new Error('Date must use YYYY-MM-DD.');
  }
  return day;
}

function mondayOf(day: string): string {
  const date = new Date(`${normalizeDay(day)}T00:00:00Z`);
  const offset = (date.getUTCDay() + 6) % 7;
  date.setUTCDate(date.getUTCDate() - offset);
  return date.toISOString().slice(0, 10);
}

function addDays(day: string, amount: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + amount * DAY_MS).toISOString().slice(0, 10);
}

function inferLongRunTolerance(activities: CoachActivitySummary[]): number {
  const recent = activities.slice(-84).map((activity) => activity.movingTimeSec / 60).filter((value) => value > 0);
  return Math.max(60, Math.min(180, Math.round(percentile(recent, 0.9) || 90)));
}

function inferRunningDays(activities: CoachActivitySummary[]): number {
  const recent = activities.slice(-84);
  if (recent.length === 0) return 5;
  const first = Date.parse(recent[0].startDate);
  const last = Date.parse(recent[recent.length - 1].startDate);
  const weeks = Math.max(1, (last - first) / (7 * DAY_MS));
  return clamp(Math.round(recent.length / weeks), 3, 7);
}

function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function loadCycleValue(value: unknown): 1 | 2 | 3 | undefined {
  return value === 1 || value === 2 || value === 3 ? value : undefined;
}

function energyLabel(value?: number): AthleteFeedback['energy'] {
  return value === undefined ? undefined : value >= 4 ? 'good' : value >= 3 ? 'okay' : 'poor';
}

function freshnessLabel(value?: number): AthleteFeedback['legs'] {
  return value === undefined ? undefined : value >= 5 ? 'fresh' : value >= 3 ? 'normal' : value >= 2 ? 'heavy' : 'dead';
}

function legLabel(value?: string): AthleteFeedback['legs'] {
  const normalized = value?.toLowerCase().replace(/\s+/g, '_');
  return normalized === 'fresh' || normalized === 'normal' || normalized === 'heavy' || normalized === 'dead'
    ? normalized
    : undefined;
}

function costLabel(value?: string): AthleteFeedback['perceivedCost'] {
  const normalized = value?.toLowerCase().replace(/\s+/g, '_');
  return normalized === 'low' || normalized === 'expected' || normalized === 'high' || normalized === 'extreme'
    ? normalized
    : undefined;
}

function breathingLabel(value?: string): AthleteFeedback['breathing'] {
  const normalized = value?.toLowerCase().replace(/\s+/g, '_');
  return normalized === 'controlled' || normalized === 'labored' || normalized === 'abnormal'
    ? normalized
    : undefined;
}

function painLocation(checkin: DailyCheckin): string | undefined {
  const locations: string[] = [];
  if ((checkin.leftKneePain ?? 0) > 0) locations.push('left knee');
  if ((checkin.rightKneePain ?? 0) > 0) locations.push('right knee');
  if ((checkin.leftAchillesPain ?? 0) > 0) locations.push('left Achilles');
  if ((checkin.rightAchillesPain ?? 0) > 0) locations.push('right Achilles');
  return locations.length > 0 ? locations.join(', ') : undefined;
}

function formatRaceTime(seconds: number): string {
  const whole = Math.round(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

function percentile(values: number[], ratio: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * ratio)));
  return sorted[index];
}

function median(values: number[]): number {
  return percentile(values, 0.5);
}

function sum(values: number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

function round(value: number, places: number): number {
  const scale = 10 ** places;
  return Math.round(value * scale) / scale;
}

function clamp(value: number, low: number, high: number): number {
  return Math.max(low, Math.min(high, value));
}

function isDefined<T>(value: T | undefined): value is T {
  return value !== undefined;
}
