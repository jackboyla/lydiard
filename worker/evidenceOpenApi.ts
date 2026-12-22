type Schema = Record<string, unknown>;
const string = { type: 'string' };
const number = { type: 'number' };
const integer = { type: 'integer' };
const nullableNumber = { type: ['number', 'null'] };
const nullableString = { type: ['string', 'null'] };
const object = (properties: Record<string, Schema>) => ({ type: 'object', properties });
const array = (items: Schema) => ({ type: 'array', items });
const ref = (name: string) => ({ $ref: '#/components/schemas/' + name });
const fields = (keys: string, type: Schema) => Object.fromEntries(keys.split(' ').map(key => [key, type]));
const page = (item: Schema) => object({ records: array(item), nextCursor: nullableString });
const source = object({ kind: string, sha256: string, byteCount: integer, importedAt: string });
const report = object({
  ...fields('activityId note createdAt updatedAt', string),
  ...fields('plannedSessionId startDate startDateLocal declaredWorkoutType sessionFeel perceivedCost legCondition breathingCondition painLocation modificationReason sessionVerdict', nullableString),
  ...fields('perceivedEffort energy generalFatigue muscleSoreness painDuring painAfter legHeaviness', nullableNumber),
  version: integer,
  ...fields('alteredGait completed controlled shortened', { type: ['boolean', 'null'] }),
});
const nullableReport = { ...report, type: ['object', 'null'] };
export const activityDetailEvidence = {
  activityNote: nullableString, sources: array(source), feedback: nullableReport,
  provenance: object(fields('summary sportType decouplingPct relativeEffort feedback', string)),
};
const set = object({
  ...fields('id gymSessionId exercise source rawText note createdAt updatedAt', string),
  ...fields('setNumber weightKg reps durationSec distanceM rir', nullableNumber),
});
const recovery = object({
  day: string, source: string,
  ...fields('sleepDurationMin timeInBedMin sleepEfficiency deepSleepMin remSleepMin lightSleepMin awakeMin sleepScore hrvRmssdMs restingHrBpm respiratoryRate skinTempDeltaC spo2Avg spo2Low overnightStress readinessScore', nullableNumber),
  ...fields('sleepStart sleepEnd hrvStatus', nullableString),
  missingFields: array(string),
  provenance: object({ storage: string, version: integer, updatedAt: string, rawPointsAvailable: { type: 'boolean' }, versionsHref: string, metadata: { type: ['object', 'null'], properties: {} } }),
});
const checkin = object({
  day: string, source: string, note: string, precedingActivityId: nullableString,
  ...fields('painLevel energy legFreshness motivation generalFatigue muscleSoreness lifeStress leftKneePain rightKneePain leftAchillesPain rightAchillesPain sleepQuality bodyweightKg stairHeaviness', nullableNumber),
  ...fields('painAlteredGait illnessSuspected', { type: ['boolean', 'null'] }),
  ...fields('painLocation illnessSymptoms', nullableString),
});
const param = (name: string, schema: Schema = string, required = false, where = 'query') => ({ name, in: where, required, schema });
const id = param('id', string, true, 'path');
const date = { type: 'string', format: 'date' };
const cursor = param('cursor');
const limit = (max: number, def: number) => param('limit', { type: 'integer', minimum: 1, maximum: max, default: def });
const history = (max: number) => [param('from', date), param('to', date), limit(max, 30), cursor];
const json = (description: string, schema: Schema) => ({ description, content: { 'application/json': { schema } } });
const errors = { '400': json('Invalid arguments', ref('ErrorResponse')), '401': json('Authentication required', ref('ErrorResponse')) };
function get(operationId: string, summary: string, parameters: ReturnType<typeof param>[], schema: Schema) {
  return { get: { operationId, summary, parameters, responses: { '200': json(summary, schema), ...errors,
    ...(parameters.includes(id) ? { '404': json('Record unavailable', ref('ErrorResponse')) } : {}) } } };
}

function originalBytes(description: string) {
  const binary = { schema: { type: 'string', format: 'binary' } };
  return { description, content: { 'application/octet-stream': binary, 'application/x-ndjson': binary, 'application/json': binary } };
}

export const evidencePaths = {
  '/api/agent': get('getDatasetIndex', 'Read dataset totals, date span, key scope, and available endpoints.', [
    param('format', { type: 'string', enum: ['json', 'markdown'], default: 'json' }),
  ], object({ generatedAt: string, scope: string, instructions: string })),
  '/api/agent/brief': get('getTrainingBrief', 'Read an all-years rollup, all-time + 30/60/90-day personal bests, last 16 weeks, and recent runs, recovery, check-ins, day notes, and gym sessions.', [
    param('days', { type: 'integer', minimum: 7, maximum: 365, default: 90 }),
    param('format', { type: 'string', enum: ['markdown', 'json'], default: 'markdown' }),
  ], object({ generatedAt: string, mode: string })),
  '/api/agent/full-history': get('getFullHistory', 'Read the entire recorded training history across all years (or an optional date range) in one compact Markdown or JSON response.', [
    param('from', date), param('to', date),
    param('format', { type: 'string', enum: ['markdown', 'json'], default: 'markdown' }),
  ], object({ generatedAt: string, mode: string })),
  '/api/agent/best-efforts': get('getBestEfforts', 'Read all-time personal bests, date-bounded bests, recent 30/60/90-day bests with Bakken paces, or all performances for a single distance.', [
    param('distance'), param('from', date), param('to', date),
  ], object({ from: nullableString, to: nullableString })),
  '/api/agent/data-coverage': get('getDataCoverage', 'Count available observations over 1–31 inclusive dates. Runs and gym sessions use UTC start dates.', [param('from', date, true), param('to', date, true)],
    object({ from: date, to: date, ...fields('days activities withSummaryHeartRate withSummaryPower withStoredChart withArchivedRecords withLaps withFeedback daysWithRecovery daysWithCheckin gymSessions', integer) })),
  '/api/agent/activities/history': get('getActivityHistory', 'Page recorded activities by UTC start time and ID. Both date bounds are inclusive.', history(100), object({ activities: array(ref('Activity')), nextCursor: nullableString, provenance: activityDetailEvidence.provenance })),
  '/api/agent/activities/{id}/laps': get('getActivityLaps', 'Read recorded laps and their cumulative elapsed-time and distance boundaries.', [id], object({
    activityId: string, lapDataStatus: string, boundaryMethod: string,
    laps: array({ allOf: [ref('ActivityLap'), object(fields('startSec endSec startDistanceM endDistanceM', nullableNumber))] }),
  })),
  '/api/agent/activities/{id}/streams': get('getActivityStreams', 'Page stored samples without further sampling. Seconds are inclusive. Use the same filters and source hash on each page. Raw channel keys and units are listed in availableChannels.', [
    id, param('resolution', { type: 'string', enum: ['downsampled', 'raw'], default: 'downsampled' }), param('channels', { type: 'string', description: 'Comma-separated channel keys at the requested resolution.' }),
    param('startSec', number), param('endSec', number), param('sha256'), limit(500, 150), cursor,
  ], object({ activityId: string, status: string, resolution: string, source, chartMethod: nullableString, timestampBasis: string, limitations: array(string), units: { ...object({}), additionalProperties: string },
    availableChannels: array({ anyOf: [string, object({ key: string, name: string, units: nullableString })] }),
    records: array(object({ timestamp: string, timeSec: nullableNumber, values: { ...object({}), additionalProperties: nullableNumber } })), nextCursor: nullableString })),
  '/api/agent/activities/{id}/sources/{hash}': { get: { operationId: 'downloadOriginalActivitySource', summary: 'Download immutable source bytes by activity ID and SHA-256. Supports a single HTTP byte range.',
    parameters: [id, param('hash', string, true, 'path'), param('Range', string, false, 'header')],
    responses: {
      '200': originalBytes('Complete original source'), '206': originalBytes('Requested byte range'),
      '404': json('Unknown activity or source', ref('ErrorResponse')), '416': { description: 'Range unavailable' },
      '503': json('Source object unavailable', ref('ErrorResponse')), ...errors,
    },
  } },
  '/api/agent/recovery-observations': get('getRecoveryObservations', 'Page recorded daily recovery measurements by local day and provider, with provenance and missing fields.', history(30), page(recovery)),
  '/api/agent/recovery-observations/{day}/versions': get('getRecoverySourceVersions', 'Read exact archived observations for one local day, including provider points when stored.', [param('day', date, true, 'path'), limit(5, 5), cursor],
    object({ day: date, legacy: { type: ['object','null'], properties: { day: date, source: string } }, records: array(object({ id: integer, source: string, importedAt: string, observation: object({ day: date, source: string, raw: object({}) }) })), nextCursor: nullableString })),
  '/api/agent/daily-checkins': get('getDailyCheckins', 'Page the runner’s daily check-ins by local day.', history(30), page(checkin)),
  '/api/agent/activity-feedback': get('getActivityFeedback', 'Page activity reports by local start date. Missing reports mean unknown.', history(30), page(report)),
  '/api/agent/activities/{id}/feedback': get('getSingleActivityFeedback', 'Read the runner’s feedback for one activity.', [id], object({ feedback: nullableReport })),
  '/api/agent/gym-sessions': get('getGymSessions', 'Page gym sessions and their recorded sets by local date. Optional exercise name is an exact case-insensitive match.', [...history(30), param('exercise')], page(object({ id: string, name: nullableString, startDate: string, startDateLocal: nullableString, sportType: nullableString, durationSec: nullableNumber, averageHeartRate: nullableNumber, calories: nullableNumber, sets: array(set) }))),
  '/api/agent/gym-sessions/{id}/sets': get('getGymSets', 'Read exercise and set details for one gym session.', [id], object({ sessionId: string, sets: array(set) })),
};
