import { difficultyRating } from '../data/checkinScale';
import { GAP_PRESERVING_CHART } from '../types';
import { lazy, Suspense, useState, type FormEvent } from 'react';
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
function ActivityRecord({ id }: { id: string }) {
  const record = useRead<ActivityDetail>('/api/activities/' + encodeURIComponent(id));
  const workout = useRead<Workout>('/api/agent/activities/' + encodeURIComponent(id) + '/workout');
  const feedbackPath = '/api/activities/' + encodeURIComponent(id) + '/feedback';
  const [revision, setRevision] = useState(0);
  const feedback = useRead<{ feedback: SessionFeedback | null }>(feedbackPath, revision);
  const [savedNote, setSavedNote] = useState<string>();
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [mapOpen, setMapOpen] = useState(false);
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
  return (
    <article className="ev-run">
      <p>
        {d.startDateLocal.slice(0, 10)} · {num(d.distanceKm, 2)} km · {clockTime(d.movingTimeSec)} moving ·{' '}
        {clockTime(d.elapsedTimeSec)} elapsed
      </p>
      <p>
        Mean HR {num(d.averageHeartRate)} bpm · Mean power {num(d.averageWatts)} W · Cadence {num(d.averageCadenceSpm)}{' '}
        spm · Ascent {num(d.elevationGainM)} m
      </p>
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
      <h3>Recorded laps</h3>
      <ReadState error={workout.error} waiting={!workout.data} />
      {workout.data && (
        <p>
          {workout.data.classification.classification} · {workout.data.classification.method}
        </p>
      )}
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
      <Suspense fallback={<p>Loading chart…</p>}>
        <StreamChart detail={d} />
      </Suspense>
      {d.summaryPolyline || d.streams?.latlng?.length ? (
        <details onToggle={(e) => setMapOpen(e.currentTarget.open)}>
          <summary>Route map</summary>
          {mapOpen && (
            <Suspense fallback={<p>Loading map…</p>}>
              <RouteMap activity={d} />
            </Suspense>
          )}
        </details>
      ) : null}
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
    </article>
  );
}

export function LogRecords({
  activities,
  query,
  revision,
  selected,
  onSelect,
}: {
  activities: ActivitySummary[];
  query: string;
  revision: number;
  selected: string | null;
  onSelect: (id: string | null) => void;
}) {
  const gym = useRead<{ sessions: GymSession[] }>('/api/gym?' + query);
  const recovery = useRead<{ nights: RecoveryNight[] }>('/api/recovery?' + query);
  const pulse = useRead<{ checkins: DailyCheckin[] }>('/api/checkins?' + query, revision);
  const plan = useRead<{ days: TrainingPlanDay[] }>('/api/plan?' + query, revision);
  const [editing, setEditing] = useState<GymSession | null>(null);
  const days = [
    ...new Set([
      ...activities.map((a) => a.startDateLocal.slice(0, 10)),
      ...(gym.data?.sessions ?? []).map((g) => g.startDateLocal.slice(0, 10)),
      ...(pulse.data?.checkins ?? []).map((p) => p.day),
      ...(recovery.data?.nights ?? []).map((n) => n.day),
      ...(plan.data?.days ?? []).filter((p) => p.notes || p.legacyActualText).map((p) => p.date),
    ]),
  ]
    .sort()
    .reverse();
  return (
    <section className="ev-card">
      <h2>Training diary</h2>
      {[gym, recovery, pulse, plan].map((r, i) => (
        <ReadState key={i} error={r.error} />
      ))}
      {days.map((day) => (
        <div className="ev-day" key={day}>
          <h3>{day}</h3>
          {activities
            .filter((a) => a.startDateLocal.startsWith(day))
            .map((a) => (
              <div key={a.id}>
                <button
                  className="ev-record"
                  aria-expanded={selected === a.id}
                  onClick={() => onSelect(selected === a.id ? null : a.id)}
                >
                  <strong>{a.name}</strong>
                  <span>
                    {num(a.distanceKm, 2)} km · {clockTime(a.movingTimeSec)}
                  </span>
                </button>
                {selected === a.id && <ActivityRecord key={a.id} id={a.id} />}
              </div>
            ))}
          {gym.data?.sessions
            .filter((g) => g.startDateLocal.startsWith(day))
            .map((g) => (
              <button className="ev-record" key={g.id} onClick={() => setEditing(g)}>
                <strong>{g.name}</strong>
                <span>Gym · {clockTime(g.durationSec)}</span>
              </button>
            ))}
          {recovery.data?.nights
            .filter((n) => n.day === day)
            .map((n, i) => (
              <p key={i}>
                Sleep {num(n.sleepMin)} min · HRV {num(n.hrvMs)} ms · {n.source ?? 'Unknown source'}
              </p>
            ))}
          {pulse.data?.checkins
            .filter((p) => p.day === day)
            .map((p) => (
              <p key={p.day}>
                Fatigue {p.generalFatigue == null ? 'unknown' : p.generalFatigue + '/5'}
                {p.note ? ' · ' + p.note : ''}
              </p>
            ))}
          {plan.data && <DayNote date={day} day={plan.data.days.find((p) => p.date === day)} />}
        </div>
      ))}
      {!days.length && <p>No diary entries in this period.</p>}
      {editing && (
        <Suspense fallback={<p>Loading gym session…</p>}>
          <GymSessionEditor session={editing} onClose={() => setEditing(null)} />
        </Suspense>
      )}
      <PushReminderControl />
    </section>
  );
}

function DayNote({ day, date }: { day?: TrainingPlanDay; date: string }) {
  const [record, setRecord] = useState(day),
    [status, setStatus] = useState('');
  return (
    <details>
      <summary>Day notes</summary>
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
