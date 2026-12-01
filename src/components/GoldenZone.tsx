import { useState, type FormEvent } from 'react';
import { mutationJson } from '../data/api';
import { raceDistances, type PerformanceResult, type prescriptionFromVDOT } from '../analysis/bakken';
import type { ActivitySummary } from '../types';
import { clockTime, today, useRead, ReadState } from './EvidenceShared';

type Zone = {
  candidate: { distanceM: number; seconds: number } | null;
  anchor: PerformanceResult | null;
  prescription: ReturnType<typeof prescriptionFromVDOT> | null;
  formula: string;
  reference: string;
};
const names = ['5K', '10K', 'Half marathon', 'Marathon'];
const distanceName = (distance: number) => names[raceDistances.findIndex((d) => d === distance)];

export function GoldenZone({ activities }: { activities: ActivitySummary[] }) {
  const [revision, setRevision] = useState(0);
  const zone = useRead<Zone>('/api/performance/golden-zone', revision);

  const [kind, setKind] = useState('manual');
  const [distance, setDistance] = useState(5000);
  const [cursor, setCursor] = useState('');
  const history = useRead<{ results: PerformanceResult[]; nextCursor: string | null }>(
    '/api/performance/history?distanceM=' +
      distance +
      (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''),
    revision,
  );
  const [activityId, setActivityId] = useState('');
  const preview = useRead<{
    candidate: { day: string; name: string; seconds: number; startSec: number; endSec: number } | null;
  }>(
    activityId
      ? '/api/performance/candidate?activityId=' + encodeURIComponent(activityId) + '&distanceM=' + distance
      : '',
  );
  const [finish, setFinish] = useState('');
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const { anchor, prescription } = zone.data ?? {};
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = Object.fromEntries(new FormData(form));
    setBusy(true);
    try {
      const seconds = finish.split(':').reduce((n, v) => n * 60 + Number(v), 0);
      await mutationJson('/api/performance/results', 'POST', {
        distanceM: distance,
        confirmed: data.confirmed === 'on',
        ...(kind === 'manual'
          ? { seconds, day: data.day, source: data.source }
          : {
              activityId,
              seconds: preview.data?.candidate?.seconds,
              startSec: preview.data?.candidate?.startSec,
              endSec: preview.data?.candidate?.endSec,
            }),
      });
      form.reset();
      setFinish('');
      setActivityId('');
      setCursor('');
      setStatus('Result saved. Select Pin to use it for training paces.');
      setRevision((n) => n + 1);
    } catch (e) {
      setStatus((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function pin(id: string) {
    setBusy(true);
    try {
      await mutationJson('/api/performance/anchor', 'PUT', { id });
      setRevision((n) => n + 1);
      setStatus('Performance pinned.');
    } catch (e) {
      setStatus((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="ev-card">
      <h2>Bakken Golden Zone</h2>
      <ReadState error={zone.error} waiting={!zone.data} />
      {zone.data &&
        (anchor && prescription ? (
          <>
            <p>
              <strong>
                {distanceName(anchor.distanceM)} · {clockTime(anchor.seconds)}
              </strong>{' '}
              on {anchor.day} · {anchor.source}
            </p>
            <p>
              VDOT-derived training prescription · VDOT {prescription.vdot.toFixed(2)} · 88% reference pace{' '}
              {clockTime(prescription.thresholdPaceSecPerKm)}/km
            </p>
            <div className="ev-table">
              <table>
                <thead>
                  <tr>
                    <th>Interval duration</th>
                    <th>Prescribed pace / km</th>
                  </tr>
                </thead>
                <tbody>
                  {prescription.intervals.map((row) => (
                    <tr key={row.label}>
                      <td>{row.label}</td>
                      <td>
                        {clockTime(row.fastPaceSecPerKm)}–{clockTime(row.slowPaceSecPerKm)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p>
              {zone.data.formula} <a href={zone.data.reference}>Bakken’s calculator</a>
            </p>
          </>
        ) : (
          <p>Pin a verified performance to calculate interval paces.</p>
        ))}
      <h3>Performance history</h3>
      <label>
        Race distance
        <select
          value={distance}
          onChange={(e) => {
            setDistance(Number(e.target.value));
            setCursor('');
            setActivityId('');
          }}
        >
          {raceDistances.map((d) => (
            <option key={d} value={d}>
              {distanceName(d)}
            </option>
          ))}
        </select>
      </label>
      <ReadState error={history.error} waiting={!history.data} />
      {history.data && (
        <ul className="ev-list">
          {history.data.results
            .filter((r) => r.distanceM === distance)
            .map((r) => (
              <li key={r.id}>
                <span>
                  {r.day} · <strong>{clockTime(r.seconds)}</strong>
                  <small>{r.source}</small>
                </span>
                <button disabled={busy || r.id === anchor?.id} onClick={() => pin(r.id)}>
                  {r.id === anchor?.id ? 'Pinned' : 'Pin'}
                </button>
              </li>
            ))}
          {!history.data.results.some((r) => r.distanceM === distance) && (
            <li>No verified result at this distance.</li>
          )}
        </ul>
      )}
      {history.data?.nextCursor && (
        <button onClick={() => setCursor(history.data!.nextCursor!)}>More performances</button>
      )}
      <details>
        <summary>Add a verified result</summary>
        <form onSubmit={submit}>
          <label>
            Result source
            <select value={kind} onChange={(e) => setKind(e.target.value)}>
              <option value="manual">Official race result</option>
              <option value="activity">Recorded Garmin effort</option>
            </select>
          </label>
          {kind === 'manual' ? (
            <>
              {zone.data?.candidate?.distanceM === distance && (
                <button type="button" onClick={() => setFinish(clockTime(zone.data!.candidate!.seconds))}>
                  Use unverified {clockTime(zone.data.candidate.seconds)} candidate
                </button>
              )}
              <label>
                Race date
                <input type="date" name="day" required max={today()} />
              </label>
              <label>
                Finish time
                <input
                  required
                  placeholder="mm:ss or h:mm:ss"
                  pattern="([0-9]+:)?[0-9]+:[0-5][0-9]"
                  value={finish}
                  onChange={(e) => setFinish(e.target.value)}
                />
              </label>
              <label>
                Result source
                <input
                  name="source"
                  placeholder="Race name, results page or timing provider"
                  maxLength={500}
                  required
                />
              </label>
            </>
          ) : (
            <label>
              Garmin activity in selected period
              <select
                required
                name="activityId"
                value={activityId}
                onChange={(e) => setActivityId(e.target.value)}
              >
                <option value="">Select an activity</option>
                {activities
                  .filter((a) => a.id.startsWith('garmin-') && a.distanceKm >= (distance / 1000) * 0.98)
                  .map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.startDateLocal.slice(0, 10)} · {a.name}
                    </option>
                  ))}
              </select>
            </label>
          )}
          {kind === 'activity' && activityId && (
            <>
              <ReadState error={preview.error} waiting={!preview.data} />
              {preview.data && (
                <p>
                  {preview.data.candidate
                    ? preview.data.candidate.day +
                      ' · ' +
                      clockTime(preview.data.candidate.seconds) +
                      ' · measured segment ' +
                      clockTime(preview.data.candidate.startSec) +
                      '–' +
                      clockTime(preview.data.candidate.endSec)
                    : 'No eligible recorded effort at this distance.'}
                </p>
              )}
            </>
          )}
          <label className="ev-inline">
            <input type="checkbox" name="confirmed" required />I verified this result and its source.
          </label>
          <button disabled={busy || (kind === 'activity' && !preview.data?.candidate)}>
            Save verified result
          </button>
        </form>
      </details>
      <p role="status">{status}</p>
    </section>
  );
}
