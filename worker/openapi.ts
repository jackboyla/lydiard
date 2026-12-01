type Schema = Record<string, unknown>;
const string = { type: 'string' },
  number = { type: 'number' },
  nullableNumber = { type: ['number', 'null'] };
const object = (properties: Record<string, Schema>): Schema => ({ type: 'object', properties });
const array = (items: Schema): Schema => ({ type: 'array', items });
const textArray = array(string),
  date = { type: 'string', format: 'date' };
const row = object({});
const cursor = { type: ['string', 'null'] };
const paged = (record: Schema) => object({ records: array(record), nextCursor: cursor });
const lap = object({
  index: number,
  distanceM: number,
  durationSec: number,
  elapsedSec: number,
  movingSec: nullableNumber,
  timerPausedSec: nullableNumber,
  slowMovingSec: nullableNumber,
  minHeartRate: nullableNumber,
  minPower: nullableNumber,
  terrainDirection: { type: ['string', 'null'] },
  peakHeartRate: object({ value: nullableNumber, source: string }),
  peakPower: object({ value: nullableNumber, source: string }),
  averagePower: nullableNumber,
  maxPower: nullableNumber,
  averageHeartRate: nullableNumber,
  maxHeartRate: nullableNumber,
  averageSpeedMps: nullableNumber,
  role: string,
  startSec: nullableNumber,
  endSec: nullableNumber,
  paceSecPerKm: nullableNumber,
  averageGradePct: nullableNumber,
  elevationGainM: nullableNumber,
  elevationLossM: nullableNumber,
  averageCadenceSpm: nullableNumber,
  changeFromFirstPct: nullableNumber,
});
const source = object({ sha256: string, kind: string, byteCount: number, importedAt: string });
const activity = object({
  id: string,
  name: string,
  start_date: string,
  start_date_local: string,
  sport_type: string,
  distance_km: nullableNumber,
  moving_time_s: nullableNumber,
  average_heartrate: nullableNumber,
  average_watts: nullableNumber,
  classification: string,
  chartMethod: {type:['string','null']},
  intent: { type: ['string', 'null'] },
  channels: textArray,
  missingChannels: textArray,
  lapCount: number,
  warnings: textArray,
});
const history = object({
  id: string,
  day: date,
  distanceM: number,
  seconds: number,
  source: string,
  activityId: { type: ['string', 'null'] },
  confirmedAt: string,
});
const checkin = object({
  day: date,
  precedingActivityId: { type: ['string', 'null'] },
  note: string,
  generalFatigue: nullableNumber,
  energy: nullableNumber,
  legFreshness: nullableNumber,
  muscleSoreness: nullableNumber,
  sleepQuality: nullableNumber,
});
const recovery = object({
  day: date,
  source: string,
  restingHrBpm: nullableNumber,
  hrvRmssdMs: nullableNumber,
  sleepDurationMin: nullableNumber,
  quality: row,
  baseline: row,
});
const activityFilters = [
  'type',
  'intent',
  'minDurationSec',
  'maxDurationSec',
  'minDistanceKm',
  'maxDistanceKm',
  'minHr',
  'maxHr',
  'minWatts',
  'maxWatts',
  'sensor',
  'classification',
];
const historyParams = ['from', 'to', 'cursor', 'limit'];
interface Operation {
  path: string;
  id: string;
  summary: string;
  params: string[];
  schema: Schema;
  max?: number;
}
const operations: Operation[] = [
  {
    path: 'forensic-dataset',
    id: 'getForensicDataset',
    summary: 'Count and link evidence in a period (from and to required). Linked pages reflect live reads.',
    params: ['from', 'to'],
    schema: object({
      asOf: string,
      version: string,
      range: row,
      timezone: row,
      collections: array(object({ name: string, count: number, href: string })),
      qualityHref: string,
      archivedSourceCounts: array(object({ kind: string, versionCount: number, activityCount: number })),
      recordedLaps: object({ lapCount: number, activitiesWithLaps: number }),
      consistency: string,
      provenance: string,
    }),
  },
  {
    path: 'activities',
    id: 'getActivities',
    summary: 'Page activities in date/ID order. Stream and structure filters can yield empty intermediate pages.',
    params: [...historyParams, ...activityFilters, 'format'],
    schema: paged(activity),
    max: 50,
  },
  {
    path: 'activities/{id}',
    id: 'getActivityDetail',
    summary: 'Read a run, recorded lap summaries, athlete feedback, linked plans and immutable source references.',
    params: [],
    schema: object({
      id: string,
      name: string,
      startDate: string,
      distanceKm: number,
      movingTimeSec: number,
      laps: array(lap),
      lapDataStatus: string,
      sources: array(source),
      feedback: { anyOf: [row, { type: 'null' }] },
      linkedPlans: array(row),
      warnings: textArray,
      workoutHref: string,
      streamsHref: string,
    }),
  },
  {
    path: 'activities/{id}/streams',
    id: 'getActivityStreams',
    summary:
      'Page aligned archived observations or decimated display samples. Raw channels use original provider names. Time windows use elapsed seconds.',
    params: ['resolution', 'channels', 'startSec', 'endSec', 'sha256', 'cursor', 'limit'],
    max: 500,
    schema: object({
      activityId: string,
      status: string,
      resolution: string,
      chartMethod:{type:['string','null']},
      records: array(
        object({
          timeSec: nullableNumber,
          timestamp: string,
          deltaSec: nullableNumber,
          values: { type: 'object', properties: {}, additionalProperties: nullableNumber },
        }),
      ),
      availableChannels: array({ anyOf: [string, object({ name: string, units: { type: ['string', 'null'] } })] }),
      nextCursor: cursor,
      source,
    }),
  },
  {
    path: 'activities/{id}/sources/{hash}',
    id: 'downloadOriginalActivitySource',
    summary: 'Download an authenticated immutable source object. FIT files may contain precise locations.',
    params: ['Range'],
    schema: { type: 'string', format: 'binary' },
  },
  {
    path: 'activities/{id}/workout',
    id: 'getWorkoutAnalysis',
    summary: 'Examine each recorded lap, inferred role, progression, observed coverage and decoupling eligibility.',
    params: [],
    schema: object({
      activityId: string,
      classification: object({
        classification: string,
        workLapIndices: array(number),
        recoveryLapIndices: array(number),
        roles: textArray,
        limitations: textArray,
        method: string,
      }),
      chartMethod:{type:['string','null']},
      boundarySource: string,
      laps: array(lap),
      decoupling: row,
      limitations: textArray,
    }),
  },
  {
    path: 'comparable-runs',
    id: 'getComparableRuns',
    summary:
      'Match steady five-minute segments by a supplied mean HR or power band, elapsed position and absolute grade.',
    params: [
      ...historyParams,
      'minHr',
      'maxHr',
      'minWatts',
      'maxWatts',
      'maxAbsGrade',
      'routeActivityId',
      'startSec',
      'endSec',
    ],
    max: 8,
    schema: object({
      records: array(
        object({
          activityId: string,
          startDate: string,
          startSec: number,
          endSec: number,
          meanHr: nullableNumber,
          meanWatts: nullableNumber,
          speedMps: number,
          gradePct: nullableNumber,
          coverage: row,
        }),
      ),
      criteria: row,
      method: string,
      nextCursor: cursor,
      limitations: textArray,
    }),
  },
  {
    path: 'weeks',
    id: 'getWeeks',
    summary: 'Read local Monday weeks including volume, duration and individual activity IDs.',
    params: historyParams,
    max: 52,
    schema: paged(
      object({
        weekStart: date,
        distanceKm: nullableNumber,
        durationSec: nullableNumber,
        runCount: number,
        runningDays: number,
        doubleDays: number,
        longestRunSec: nullableNumber,
        activityIds: textArray,
        daysElapsed: number,
      }),
    ),
  },
  {
    path: 'daily-recovery',
    id: 'getDailyRecovery',
    summary: 'Retrieve day/source observations, baseline sample counts and review flags. Page limit counts dates.',
    params: historyParams,
    max: 31,
    schema: paged(recovery),
  },
  {
    path: 'daily-recovery/{day}/versions',
    id: 'getRecoverySourceVersions',
    summary: 'Get original daily recovery provider payloads. Follow the integer cursor.',
    params: ['cursor'],
    schema: object({
      day: date,
      legacy: { anyOf: [row, { type: 'null' }] },
      versions: array(row),
      nextCursor: { type: ['integer', 'null'] },
    }),
  },
  {
    path: 'daily-checkins',
    id: 'getDailyCheckins',
    summary: 'Read dated user reports with notes. No entry means unknown.',
    params: historyParams,
    schema: paged(checkin),
  },
  {
    path: 'activity-feedback',
    id: 'getActivityFeedback',
    summary: 'Read user feedback for runs by activity start date, including subsequent responses where recorded.',
    params: historyParams,
    schema: paged(
      object({
        activityId: string,
        startDate: string,
        note: string,
        declaredWorkoutType: { type: ['string', 'null'] },
        perceivedEffort: nullableNumber,
        painAfter: nullableNumber,
        controlled: { type: ['boolean', 'null'] },
      }),
    ),
  },
  {
    path: 'activities/{id}/feedback',
    id: 'getSingleActivityFeedback',
    summary: 'Get the user report for one run.',
    params: [],
    schema: object({ feedback: { anyOf: [row, { type: 'null' }] } }),
  },
  {
    path: 'gym-sessions',
    id: 'getGymSessions',
    summary: 'Get dated strength sessions and recorded exercises, loads, reps, durations and set notes.',
    params: historyParams,
    max: 30,
    schema: paged(
      object({
        id: string,
        name: string,
        start_date: string,
        duration_s: nullableNumber,
        sets: array(object({ exercise: string, reps: nullableNumber, weight_kg: nullableNumber, note: string })),
      }),
    ),
  },
  {
    path: 'performance/history',
    id: 'getPerformanceHistory',
    summary: 'Read explicitly confirmed performances.',
    params: [...historyParams, 'distanceM'],
    schema: object({ results: array(history), nextCursor: cursor }),
  },
  {
    path: 'performance/power-peaks/{id}',
    id: 'getRecordedPowerPeaks',
    summary:
      'Read peak mean power for consecutive one-second windows from the indexed original source. Device identity can be unknown.',
    params: [],
    schema: object({
      peaks: array(object({ activityId: string, duration: number, watts: number, endSec: number })),
      source: { anyOf: [source, { type: 'null' }] },
      channel: row,
      method: string,
      sensor: string,
      reason: string,
    }),
  },
  {
    path: 'performance/golden-zone',
    id: 'getGoldenZone',
    summary: 'Read the pinned result and derived Bakken duration bands.',
    params: [],
    schema: object({
      candidate: { anyOf: [row, { type: 'null' }] },
      anchor: { anyOf: [history, { type: 'null' }] },
      prescription: { anyOf: [row, { type: 'null' }] },
      formula: string,
      reference: string,
    }),
  },
  {
    path: 'data-quality',
    id: 'getDataQuality',
    summary:
      'Inspect per-run display channel coverage, recorded laps and feed outcomes. Review flagged recovery in getDailyRecovery.',
    params: [...historyParams, ...activityFilters],
    max: 50,
    schema: object({
      records: array(activity),
      nextCursor: cursor,
      sync: row,
      feeds: array(
        object({ source: string, status: string, observed_at: string, run_url: { type: ['string', 'null'] } }),
      ),
      recoveryQualityHref: string,
      channelCounts: row,
    }),
  },
  {
    path: 'fatigue-episodes',
    id: 'getFatigueEpisodes',
    summary: 'Read user-annotated fatigue episodes by onset day.',
    params: ['from', 'to', 'cursor'],
    schema: object({ episodes: array(object({ id: string, onsetDay: date, symptoms: string })), nextCursor: cursor }),
  },
  {
    path: 'critical-power',
    id: 'getCriticalPowerHistory',
    summary: 'Read stored device or user critical-power records with source and effective date.',
    params: historyParams,
    schema: paged(row),
  },
  {
    path: 'plan-days',
    id: 'getPlanDays',
    summary: 'Read original daily training plans and notes.',
    params: historyParams,
    schema: paged(row),
  },
  {
    path: 'planned-sessions',
    id: 'getPlannedSessions',
    summary: 'Read archived or externally authored sessions and training intent.',
    params: historyParams,
    schema: paged(row),
  },
  {
    path: 'archived-decisions',
    id: 'getArchivedDecisions',
    summary: 'Read historical coaching decisions and their provenance.',
    params: historyParams,
    schema: paged(row),
  },
  {
    path: 'goals',
    id: 'getGoals',
    summary: 'Read the stored profile goals and provenance limitations.',
    params: [],
    schema: object({ profile: row, provenance: string }),
  },
];
function paramSchema(name: string, max = 100): Schema {
  if (name === 'from' || name === 'to' || name === 'day') return date;
  if (name === 'format') return { type: 'string', enum: ['json', 'csv'] };
  if (name === 'distanceM') return number;
  if (name === 'limit') return { type: 'integer', minimum: 1, maximum: max };
  if (name === 'resolution') return { type: 'string', enum: ['raw', 'downsampled'], default: 'downsampled' };
  return /^(min|max)|Sec$/.test(name) ? number : string;
}
export function buildOpenApiDocument(origin: string) {
  return {
    openapi: '3.1.0',
    info: {
      title: 'Lydiard running evidence',
      version: '4.0.0',
      description: 'Authenticated, single-athlete, read-only evidence. Follow page cursors until null.',
    },
    servers: [{ url: origin }],
    security: [{ bearer: [] }],
    components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } } },
    paths: Object.fromEntries(
      operations.map((op) => {
        const pathNames = [...op.path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
        return [
          '/api/agent/' + op.path,
          {
            get: {
              operationId: op.id,
              summary: op.summary,
              parameters: [...pathNames, ...op.params].map((name) => ({
                name,
                in: name === 'Range' ? 'header' : pathNames.includes(name) ? 'path' : 'query',
                required: pathNames.includes(name) || op.path === 'forensic-dataset',
                schema:
                  name === 'cursor' && op.id === 'getRecoverySourceVersions'
                    ? { type: 'integer', minimum: 0 }
                    : paramSchema(name, op.max),
              })),
              responses: {
                '200': {
                  description: 'Evidence retrieved',
                  content: {
                    [op.schema.format === 'binary' ? 'application/octet-stream' : 'application/json']: {
                      schema: op.schema,
                    },
                    ...(op.id === 'getActivities' ? { 'text/csv': { schema: string } } : {}),
                  },
                },
                ...(op.id === 'downloadOriginalActivitySource'
                  ? {
                      '206': {
                        description: 'Requested byte range',
                        content: { 'application/octet-stream': { schema: op.schema } },
                      },
                      '416': { description: 'Range exceeds object size' },
                    }
                  : {}),
                '400': { description: 'Invalid query or cursor' },
                '401': { description: 'Missing or incorrect authenticated header' },
                '404': { description: 'Unknown record' },
                '429': { description: 'Read rate limit exceeded' },
              },
            },
          },
        ];
      }),
    ),
  };
}
