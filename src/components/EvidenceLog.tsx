import './logCalendar.css';
import { addDays } from '../analysis/recoveryTrend';
import { localWeekId } from '../data/calendar';
import { MiniLapProfile } from './MiniLapProfile';
import { difficultyRating } from '../data/checkinScale';
import { GAP_PRESERVING_CHART } from '../types';
import './workout-detail.css';
import { lazy, Suspense, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { mutationJson, saveActivityNote, savePlanDay } from '../data/api';
import type {
  ActivitySummary,
  ActivityDetail,
  ActivityLap,
  GymSession,
  DailyCheckin,
  RecoveryNight,
  TrainingPlanDay,
} from '../types';
const GymSessionEditor = lazy(() => import('./GymSessionEditor').then((m) => ({ default: m.GymSessionEditor })));
import { clockTime, today, useRead, ReadState } from './EvidenceShared';
import { PushReminderControl } from './PushReminderControl';
const StreamChart = lazy(() => import('./EvidenceStreamChart'));
const RouteMap = lazy(() => import('./ActivityRouteMap'));

const ratings = [
  ['generalFatigue', 'General fatigue', 'none', 'severe'],
  ['muscleSoreness', 'Muscle soreness', 'none', 'severe'],
  ['legFreshness', 'Heavy legs', 'fresh', 'very heavy'],
  ['stairHeaviness', 'Heavy legs on stairs', 'none', 'severe'],
  ['energy', 'Lack of energy', 'energetic', 'exhausted'],
  ['motivation', 'Lack of motivation', 'motivated', 'no motivation'],
  ['lifeStress', 'Life stress', 'low', 'high'],
  ['sleepQuality', 'Poor sleep', 'restful', 'very poor'],
  ['painLevel', 'Pain', 'none', 'severe'],
] as const;

export function DailyPulse({ onSave }: { onSave: () => void }) {
  const [day, setDay] = useState(today);
  const [revision, setRevision] = useState(0);
  const pulse = useRead<{ checkins: DailyCheckin[] }>(`/api/checkins?from=${day}&to=${day}`, revision);
  const priorFrom = new Date(Date.parse(day) - 3 * 86400000).toISOString().slice(0, 10);
  const recent = useRead<{ activities: ActivitySummary[] }>('/api/activities?from=' + priorFrom + '&to=' + day);
  const previousRuns =
    recent.data?.activities.filter(
      (a) => a.startDateLocal.slice(0, 10) < day && a.startDateLocal.slice(0, 10) >= priorFrom,
    ) ?? [];
  const prior = pulse.data?.checkins.find((c) => c.day === day);
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const patch: Record<string, unknown> = { day };
    for (const [key] of ratings) {
      const value = Number(form.get(key)) || (key === 'painLevel' && form.get(key) === '0' ? 0 : null);
      if (value !== (prior?.[key] ?? null)) patch[key] = value;
    }
    for (const key of ['note', 'painLocation', 'illnessSymptoms'] as const) {
      const value = String(form.get(key) ?? '').trim();
      if (value !== (prior?.[key] ?? '')) patch[key] = value || null;
    }
    if (form.has('precedingActivityId')) {
      const value = String(form.get('precedingActivityId') ?? '') || null;
      if (value !== (prior?.precedingActivityId ?? null)) patch.precedingActivityId = value;
    }
    if (Object.keys(patch).length === 1) {
      setStatus('No changes to save.');
      return;
    }
    setBusy(true);
    try {
      await mutationJson('/api/checkins', 'POST', patch);
      setRevision((n) => n + 1);
      setStatus('Check-in saved for ' + day);
      onSave();
    } catch (e) {
      setStatus((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  function rating(row: (typeof ratings)[number]) {
    const [key, label, low, high] = row;
    const min = key === 'painLevel' ? 0 : 1,
      max = key === 'painLevel' ? 3 : 5;
    return (
      <label key={key}>
        {label}
        <select name={key} defaultValue={prior?.[key] ?? ''}>
          <option value="">Unknown</option>
          {Array.from({ length: max - min + 1 }, (_, i) => i + min).map((v) => (
            <option key={v} value={difficultyRating(key, v)}>
              {v}
              {v === min ? ' · ' + low : v === max ? ' · ' + high : ''}
            </option>
          ))}
        </select>
      </label>
    );
  }
  return (
    <section className="ev-card ev-pulse">
      <h2>Daily check-in</h2>
      <label>
        Check-in date
        <input
          type="date"
          disabled={busy}
          value={day}
          max={today()}
          onChange={(e) => {
            if (e.target.value) {
              setDay(e.target.value);
              setStatus('');
            }
          }}
        />
      </label>
      <ReadState error={pulse.error} waiting={!pulse.data} />
      {pulse.data && (
        <form key={day + '-' + revision} onSubmit={save}>
          {rating(ratings[0])}
          <details>
            <summary>Symptoms and notes</summary>
            <div className="ev-fields">{ratings.slice(1).map(rating)}</div>
            <ReadState error={recent.error} waiting={!recent.data} />
            {recent.data && (
              <label>
                Related prior session
                <select name="precedingActivityId" defaultValue={prior?.precedingActivityId ?? ''}>
                  <option value="">Unknown / no linked session</option>
                  {prior?.precedingActivityId && !previousRuns.some((a) => a.id === prior.precedingActivityId) && (
                    <option value={prior.precedingActivityId}>{prior.precedingActivityId}</option>
                  )}
                  {previousRuns.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.startDateLocal.slice(0, 10)} · {a.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {(['painLocation', 'illnessSymptoms', 'note'] as const).map((field, index) => (
              <label key={field}>
                {['Pain location', 'Illness symptoms', 'Check-in note'][index]}
                <textarea name={field} defaultValue={prior?.[field] ?? ''} />
              </label>
            ))}
          </details>
          <button className="ev-primary" disabled={busy}>
            Save check-in
          </button>
        </form>
      )}
      <span role="status">{status}</span>
    </section>
  );
}

type Workout = {
  limitations: string[];
  classification: { classification: string; method: string; limitations: string[] };
  laps: (ActivityLap & {
    role: string;
    peakHeartRate?: { value: number | null; source: string };
    peakPower?: { value: number | null; source: string };
    timerPausedSec?: number | null;
    terrainDirection?: string | null;
    slowMovingSec?: number | null;
    paceSecPerKm?: number;
    averageGradePct?: number;
    elevationGainM?: number;
    elevationLossM?: number;
    averageCadenceSpm?: number;
    changeFromFirstPct?: number;
    changeFromPreviousPct?: number;
  })[];
};
type SessionFeedback = {
  declaredWorkoutType?: string;
  perceivedEffort?: number;
  controlled?: boolean;
  completed?: boolean;
  shortened?: boolean;
  alteredGait?: boolean;
  modificationReason?: string;
  painLocation?: string;
  note?: string;
  generalFatigue?: number;
  muscleSoreness?: number;
  legHeaviness?: number;
  painAfter?: number;
};
const num = (v: number | null | undefined, digits = 0) => (v == null || !Number.isFinite(v) ? '—' : v.toFixed(digits));
function ActivityRecord({ id, onNoteSaved }: { id: string; onNoteSaved: (note: string) => void }) {
  const record = useRead<ActivityDetail>('/api/activities/' + encodeURIComponent(id));
  const workout = useRead<Workout>('/api/agent/activities/' + encodeURIComponent(id) + '/workout');
  const feedbackPath = '/api/activities/' + encodeURIComponent(id) + '/feedback';
  const [revision, setRevision] = useState(0);
  const feedback = useRead<{ feedback: SessionFeedback | null }>(feedbackPath, revision);
  const [savedNote, setSavedNote] = useState<string>();
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const d = record.data;
  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const note = String(f.get('activityNote') ?? '');
    const patch: Record<string, unknown> = {};
    const prior = feedback.data?.feedback;
    for (const key of ['perceivedEffort', 'painAfter', 'muscleSoreness', 'legHeaviness', 'generalFatigue'] as const) {
      const value = f.get(key) === '' ? null : Number(f.get(key));
      if (value !== (prior?.[key] ?? null)) patch[key] = value;
    }
    for (const key of ['controlled', 'completed', 'shortened', 'alteredGait'] as const) {
      const value = f.get(key) === '' ? null : f.get(key) === 'yes';
      if (value !== (prior?.[key] ?? null)) patch[key] = value;
    }
    for (const key of ['modificationReason', 'painLocation', 'declaredWorkoutType'] as const) {
      const value = String(f.get(key) ?? '').trim();
      if (value !== (prior?.[key] ?? '')) patch[key] = value || null;
    }
    setBusy(true);
    try {
      if (note !== (savedNote ?? d?.activityNote ?? '')) {
        await saveActivityNote(id, note);
        setSavedNote(note);
        onNoteSaved(note);
      }
      if (Object.keys(patch).length) {
        await mutationJson(feedbackPath, 'PATCH', patch);
        setRevision((n) => n + 1);
      }
      setStatus('Workout notes saved.');
    } catch (e) {
      setStatus((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  if (!d) return <ReadState error={record.error} waiting />;
  const laps = workout.data?.laps ?? d.streams?.laps ?? [];
  const metrics = [
    ['Distance', num(d.distanceKm, 2), 'km'],
    ['Moving time', clockTime(d.movingTimeSec), ''],
    ['Moving pace', clockTime(d.distanceKm > 0 && d.movingTimeSec > 0 ? d.movingTimeSec / d.distanceKm : null), '/km'],
    ['Elapsed time', clockTime(d.elapsedTimeSec), ''],
    ['Mean HR', num(d.averageHeartRate), 'bpm'],
    ['Mean power', num(d.averageWatts), 'W'],
    ['Cadence', num(d.averageCadenceSpm), 'spm'],
    ['Ascent', num(d.elevationGainM), 'm'],
  ];
  return (
    <article className="workout-detail">
      <header className="workout-heading">
        <p>{d.startDateLocal.slice(0, 10)} · {d.startDateLocal.slice(11, 16)} · {d.sportType.replaceAll('_', ' ')}</p>
        <h2>{d.name}</h2>
      </header>
      <div className="workout-layout">
        <section className="workout-route" aria-label="Activity route">
          <Suspense fallback={<p>Loading route map…</p>}>
            <RouteMap activity={d} />
          </Suspense>
        </section>
        <aside className="workout-summary" aria-label="Run overview">
          {workout.data && (
            <section className="workout-classification">
              <small>Recorded lap pattern</small>
              <strong>{workout.data.classification.classification.replaceAll('_', ' ')}</strong>
              <small>{workout.data.classification.method}</small>
            </section>
          )}
          <dl className="workout-metrics">
            {metrics.map(([label, value, unit]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>{value}{value !== '—' && unit && <small> {unit}</small>}</dd>
              </div>
            ))}
          </dl>
          {id.startsWith('garmin-') && d.streams?.chartMethod!==GAP_PRESERVING_CHART && <small>Earlier Garmin summaries could substitute defaults for missing measurements. Check the original activity before using its averages.</small>}
          {/^(garmin-)?[0-9]+$/.test(id) && (
            <p>
              <a
                href={
                  id.startsWith('garmin-')
                    ? 'https://connect.garmin.com/modern/activity/' + id.slice(7)
                    : 'https://www.strava.com/activities/' + id
                }
              >
                Open original activity
              </a>
            </p>
          )}
        </aside>
        <div className="workout-chart workout-panel">
          <Suspense fallback={<p>Loading chart…</p>}>
            <StreamChart detail={d} />
          </Suspense>
        </div>
        <section className="workout-feedback workout-panel">
          <h3>Workout feedback</h3>
          <ReadState error={feedback.error} waiting={!feedback.data} />
          {feedback.data && (
            <form onSubmit={save}>
              <label>
                Workout note
                <textarea name="activityNote" defaultValue={savedNote ?? d.activityNote ?? ''} />
              </label>
              <label>
                Intended session (athlete report)
                <select name="declaredWorkoutType" defaultValue={feedback.data.feedback?.declaredWorkoutType ?? ''}>
                  <option value="">Unknown</option>
                  {[
                    'easy_continuous',
                    'recovery_run',
                    'easy_with_strides',
                    'steady_continuous',
                    'threshold_intervals',
                    'high_intensity_intervals',
                    'hill_sprints',
                    'hill_repetitions',
                    'race',
                    'time_trial',
                    'mixed',
                  ].map((v) => (
                    <option key={v} value={v}>
                      {v.replaceAll('_', ' ')}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Perceived effort (1–10)
                <input
                  name="perceivedEffort"
                  type="number"
                  min={1}
                  max={10}
                  defaultValue={feedback.data.feedback?.perceivedEffort ?? ''}
                />
              </label>
              <details>
                <summary>Completion, pain and fatigue</summary>
                <div className="ev-fields">
                  {(['controlled', 'completed', 'shortened', 'alteredGait'] as const).map((key, i) => (
                    <label key={key}>
                      {['Felt controlled', 'Completed as planned', 'Shortened', 'Altered gait'][i]}
                      <select
                        name={key}
                        defaultValue={
                          feedback.data?.feedback?.[key] == null ? '' : feedback.data.feedback[key] ? 'yes' : 'no'
                        }
                      >
                        <option value="">Unknown</option>
                        <option value="yes">Yes</option>
                        <option value="no">No</option>
                      </select>
                    </label>
                  ))}
                  {(['painAfter', 'generalFatigue', 'muscleSoreness', 'legHeaviness'] as const).map((key, i) => (
                    <label key={key}>
                      {['Pain after (0–10)', 'General fatigue (1–5)', 'Muscle soreness (1–5)', 'Heavy legs (1–5)'][i]}
                      <input
                        name={key}
                        type="number"
                        min={i === 0 ? 0 : 1}
                        max={i === 0 ? 10 : 5}
                        defaultValue={feedback.data?.feedback?.[key] ?? ''}
                      />
                    </label>
                  ))}
                </div>
                <label>
                  Reason for change
                  <input name="modificationReason" defaultValue={feedback.data.feedback?.modificationReason ?? ''} />
                </label>
                <label>
                  Pain location
                  <input name="painLocation" defaultValue={feedback.data.feedback?.painLocation ?? ''} />
                </label>
              </details>
              <button disabled={busy}>Save workout feedback</button>
            </form>
          )}
          <p role="status">{status}</p>
        </section>
        <section className="workout-laps workout-panel">
          <h3>Recorded laps</h3>
          <ReadState error={workout.error} waiting={!workout.data} />
          {laps.length ? (
            <div className="ev-table">
              <table>
                <thead>
                  <tr>
                    {[
                      'Lap',
                      'Role',
                      'Metres',
                      'Timer / elapsed',
                      'Moving / timer paused',
                      'Slow movement (0–2 m/s)',
                      'Pace/km',
                      'HR min / mean / peak (bpm)',
                      'Power min / mean / peak (W)',
                      'Cadence',
                      'Gain / loss (m)',
                      'Grade (%) · direction',
                      'Speed vs first work lap (%)',
                      'Speed vs prior work lap (%)',
                    ].map((t) => (
                      <th key={t}>{t}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {laps.map((lap, i) => {
                    const l = workout.data?.laps[i];
                    return (
                      <tr key={lap.index}>
                        <td>{lap.index}</td>
                        <td>{l?.role ?? 'Unknown'}</td>
                        <td>{num(lap.distanceM)}</td>
                        <td>
                          {clockTime(lap.durationSec)} / {clockTime(lap.elapsedSec)}
                        </td>
                        <td>
                          {clockTime(l?.movingSec)} / {clockTime(l?.timerPausedSec)}
                        </td>
                        <td>{clockTime(l?.slowMovingSec)}</td>
                        <td>
                          {lap.distanceM > 0 && lap.durationSec > 0
                            ? clockTime((lap.durationSec * 1000) / lap.distanceM)
                            : '—'}
                        </td>
                        <td>
                          {num(l?.minHeartRate)} / {num(lap.averageHeartRate)} /{' '}
                          {num(l?.peakHeartRate?.value ?? lap.maxHeartRate)}{' '}
                          {l?.peakHeartRate?.source === 'display samples' ? '(sampled)' : ''}
                        </td>
                        <td>
                          {num(l?.minPower)} / {num(lap.averagePower)} / {num(l?.peakPower?.value ?? lap.maxPower)}{' '}
                          {l?.peakPower?.source === 'display samples' ? '(sampled)' : ''}
                        </td>
                        <td>{num(l?.averageCadenceSpm)}</td>
                        <td>
                          {num(l?.elevationGainM)} / {num(l?.elevationLossM)}
                        </td>
                        <td>
                          {num(l?.averageGradePct, 1)} · {l?.terrainDirection ?? '—'}
                        </td>
                        <td>{num(l?.changeFromFirstPct, 1)}</td>
                        <td>{num(l?.changeFromPreviousPct, 1)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <p>No recorded laps available.</p>
          )}
          {[...(workout.data?.classification.limitations ?? []), ...(workout.data?.limitations ?? [])].map((v) => (
            <small key={v}>{v}</small>
          ))}
        </section>
      </div>
    </article>
  );
}

const dayLabel = new Intl.DateTimeFormat('en-GB', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const monthLabel = new Intl.DateTimeFormat('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const weekdays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

function byDate<T>(items: T[], date: (item: T) => string) {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = date(item).slice(0, 10);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(item);
  }
  return groups;
}

function calendarTotal(records: ActivitySummary[], field: 'distanceKm' | 'movingTimeSec') {
  return records.every((record) => Number.isFinite(record[field]))
    ? records.reduce((sum, record) => sum + record[field], 0)
    : null;
}

function CalendarRun({ activity: a, open }: { activity: ActivitySummary; open: (button: HTMLButtonElement) => void }) {
  const pace = a.distanceKm > 0 && a.movingTimeSec > 0 ? clockTime(a.movingTimeSec / a.distanceKm) : null;
  return (
    <button
      type="button"
      className="calendar-run-card ev-record"
      data-activity-id={a.id}
      onClick={(event) => open(event.currentTarget)}
    >
      <span className="calendar-run-title">
        <strong>{a.name}</strong>
        <small>{a.startDateLocal.slice(11, 16)} · {a.sportType.replaceAll('_', ' ')}</small>
      </span>
      {a.lapProfile && <MiniLapProfile laps={a.lapProfile} />}
      {a.activityNote && <span className="calendar-run-note">{a.activityNote}</span>}
      <span className="calendar-run-primary">
        <strong>{num(a.distanceKm, 1)} km</strong>
        {pace && <span>{pace}/km</span>}
      </span>
      <span className="calendar-run-metrics">
        {[
          ['Moving time', clockTime(a.movingTimeSec)],
          ['Elevation', num(a.elevationGainM) + ' m'],
          ['Avg HR', num(a.averageHeartRate) + ' bpm'],
          ['Avg power', num(a.averageWatts) + ' W'],
        ].map(([label, value]) => (
          <span key={label}>
            <small>{label}</small>
            <strong>{value}</strong>
          </span>
        ))}
      </span>
    </button>
  );
}

export function LogRecords({
  activities,
  query,
  revision,
  selected,
  onSelect,
  weekPerRow = false,
}: {
  activities: ActivitySummary[];
  query: string;
  revision: number;
  selected: string | null;
  onSelect: (id: string | null) => void;
  weekPerRow?: boolean;
}) {
  const gym = useRead<{ sessions: GymSession[] }>('/api/gym?' + query);
  const recovery = useRead<{ nights: RecoveryNight[] }>('/api/recovery?' + query);
  const pulse = useRead<{ checkins: DailyCheckin[] }>('/api/checkins?' + query, revision);
  const plan = useRead<{ days: TrainingPlanDay[] }>('/api/plan?' + query, revision);
  const [editing, setEditing] = useState<GymSession | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [visible, setVisible] = useState(12);
  const [savedNotes, setSavedNotes] = useState<Record<string, string>>({});
  const backButton = useRef<HTMLButtonElement>(null);
  const originatingButton = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (selected) {
      backButton.current?.focus({ preventScroll: true });
    } else if (originatingButton.current) {
      originatingButton.current.focus({ preventScroll: true });
    }
  }, [selected]);
  const params = new URLSearchParams(query);
  const from = params.get('from')!;
  const to = params.get('to')!;
  const activitiesByDay = byDate(activities, (a) => a.startDateLocal);
  const gyms = byDate(gym.data?.sessions ?? [], (g) => g.startDateLocal);
  const nights = byDate(recovery.data?.nights ?? [], (n) => n.day);
  const checkins = byDate(pulse.data?.checkins ?? [], (p) => p.day);
  const plans = byDate(plan.data?.days ?? [], (p) => p.date);
  const weeks: string[] = [];
  const todayId = today();
  const currentWeek = localWeekId();
  if ([from, to].every((day) => /^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(Date.parse(day))) && from <= to) {
    const first = localWeekId(new Date(from + 'T12:00:00'));
    for (let week = localWeekId(new Date(to + 'T12:00:00')); week >= first && weeks.length <= visible; week = addDays(week, -7))
      weeks.push(week);
  }
  return (
    <>
      {selected && (
        <section className="activity-detail-page">
          <button type="button" className="activity-page-back" ref={backButton} onClick={() => onSelect(null)}>
            ← Back to log
          </button>
          <ActivityRecord
            key={selected}
            id={selected}
            onNoteSaved={(note) => setSavedNotes((prior) => ({ ...prior, [selected]: note }))}
          />
        </section>
      )}
      <section
        className={'training-log-shell' + (weekPerRow ? ' compact-weeks' : '')}
        aria-label="Training diary"
        hidden={Boolean(selected)}
      >
        {[gym, recovery, pulse, plan].map((r, i) => (
          <ReadState key={i} error={r.error} />
        ))}
        {weeks.slice(0, visible).map((week, index) => {
          const days = weekdays.map((_, i) => addDays(week, i));
          const records = days.flatMap((day) => activitiesByDay.get(day) ?? []);
          const runs = records.filter((a) => /run|jog/i.test(a.sportType));
          const weekMonth = (start: string) => {
            const end = addDays(start, 6);
            return (end < to ? end : to).slice(0, 7);
          };
          const month = weekMonth(week);
          const isCurrent = currentWeek === week;
          const label = (day: string) => dayLabel.format(new Date(day));
          return (
            <div key={week} className="training-week-block-wrap" data-week={week}>
              {(index === 0 || month !== weekMonth(weeks[index - 1])) && (
                <div className="training-month-divider">
                  <span>{monthLabel.format(new Date(month + '-01'))}</span>
                </div>
              )}
              <article className={'training-week-block' + (isCurrent ? ' current-week' : '')}>
                <header className="training-week-head">
                  <div className="training-week-heading-content">
                    <div className="training-week-title-group">
                      <h3>
                        {label(week)} – {label(days[6])}
                      </h3>
                      {isCurrent && <span className="current-week-marker">This week</span>}
                    </div>
                    <div
                      className="week-total-readout"
                      aria-label="Recorded week totals in the selected range"
                    >
                      {[
                        ['Run distance', num(calendarTotal(runs, 'distanceKm'), 1) + ' km'],
                        ['Run time', clockTime(calendarTotal(runs, 'movingTimeSec'))],
                        ['Runs', runs.length],
                        [
                          'Gym',
                          gym.data ? days.reduce((sum, day) => sum + (gyms.get(day)?.length ?? 0), 0) : '—',
                        ],
                      ].map(([key, value]) => (
                        <div key={key}>
                          <span>{key}</span>
                          <strong>{value}</strong>
                        </div>
                      ))}
                    </div>
                  </div>
                </header>
                {weekPerRow && (
                  <div className="log-week-row" role="group" aria-label={'Days of week ' + week}>
                    {days.map((day, i) => {
                      const entries = activitiesByDay.get(day) ?? [];
                      return (
                        <button
                          key={day}
                          type="button"
                          className="log-week-day"
                          disabled={day < from || day > to}
                          aria-expanded={expanded === day}
                          onClick={() => setExpanded(expanded === day ? null : day)}
                        >
                          <span>{weekdays[i]}</span>
                          <time dateTime={day}>{label(day)}</time>
                          {entries.length > 0 && (
                            <strong>{num(calendarTotal(entries, 'distanceKm'), 1)} km</strong>
                          )}
                          {gyms.has(day) && <span>Gym</span>}
                          {(checkins.has(day) || nights.has(day) || plans.get(day)?.[0]?.notes) && (
                            <span>Diary</span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}
                <div className="week-calendar-grid">
                  {days.map((day, i) => {
                    const entries = activitiesByDay.get(day) ?? [];
                    const inRange = day >= from && day <= to;
                    return (
                      <section
                        key={day}
                        className={
                          'ev-day week-day-cell' +
                          (entries.length ? ' has-run' : '') +
                          (gyms.has(day) ? ' has-gym' : '') +
                          (expanded === day ? ' expanded-day' : '') +
                          (day === todayId ? ' is-today' : '')
                        }
                        aria-label={weekdays[i] + ' ' + label(day)}
                        aria-current={day === todayId ? 'date' : undefined}
                      >
                        <header className="week-day-head">
                          <span>{weekdays[i]}</span>
                          <strong>{label(day)}</strong>
                          {day === todayId && <em>Today</em>}
                          <small>
                            {!inRange
                              ? 'Outside range'
                              : entries.length
                                ? num(calendarTotal(entries, 'distanceKm'), 1) + ' km'
                                : 'No run'}
                          </small>
                        </header>
                        {inRange && (
                          <div className="week-day-stack">
                            {entries.map((a) => (
                              <CalendarRun
                                key={a.id}
                                activity={
                                  savedNotes[a.id] === undefined
                                    ? a
                                    : { ...a, activityNote: savedNotes[a.id] }
                                }
                                open={(button) => {
                                  originatingButton.current = button;
                                  onSelect(a.id);
                                }}
                              />
                            ))}
                            {gyms.get(day)?.map((g) => (
                              <button
                                type="button"
                                className="calendar-gym-pill"
                                key={g.id}
                                onClick={() => setEditing(g)}
                              >
                                <strong>{g.name}</strong> · {clockTime(g.durationSec)}
                              </button>
                            ))}
                            {nights.get(day)?.map((n, idx) => (
                              <p key={idx}>
                                Sleep {num(n.sleepMin)} min · HRV {num(n.hrvMs)} ms ·{' '}
                                {n.source ?? 'Unknown source'}
                              </p>
                            ))}
                            {checkins.get(day)?.map((p) => (
                              <p key={p.day}>
                                Fatigue {p.generalFatigue == null ? 'unknown' : p.generalFatigue + '/5'}
                                {p.note ? ' · ' + p.note : ''}
                              </p>
                            ))}
                            {plan.data && <DayNote date={day} day={plans.get(day)?.[0]} />}
                          </div>
                        )}
                      </section>
                    );
                  })}
                </div>
              </article>
            </div>
          );
        })}
        {weeks.length > visible && (
          <button type="button" onClick={() => setVisible((n) => n + 12)}>
            Show earlier weeks
          </button>
        )}
        {editing && (
          <Suspense fallback={<p>Loading gym session…</p>}>
            <GymSessionEditor session={editing} onClose={() => setEditing(null)} />
          </Suspense>
        )}
        <PushReminderControl />
      </section>
    </>
  );
}

function DayNote({ day, date }: { day?: TrainingPlanDay; date: string }) {
  const [record, setRecord] = useState(day),
    [status, setStatus] = useState('');
  return (
    <details className="calendar-day-note-editor">
      <summary className="calendar-day-note-trigger">Day notes</summary>
      {record?.plannedText && <p>{record.plannedText}</p>}
      {record?.legacyActualText && <p>{record.legacyActualText}</p>}
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          const notes = String(new FormData(e.currentTarget).get('notes'));
          try {
            setRecord(await savePlanDay(date, { notes, expectedUpdatedAt: record?.updatedAt ?? null }));
            setStatus('Day note saved.');
          } catch (e) {
            setStatus((e as Error).message);
          }
        }}
      >
        <label>
          Day note
          <textarea name="notes" defaultValue={record?.notes ?? ''} />
        </label>
        <button>Save day note</button>
        <span role="status">{status}</span>
      </form>
    </details>
  );
}
