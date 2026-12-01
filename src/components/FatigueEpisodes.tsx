import { useState, type FormEvent } from 'react';
import { mutationJson } from '../data/api';
import type { ActivitySummary } from '../types';
import { ReadState, today, useRead } from './EvidenceShared';

type Episode = {
  id: string;
  onsetDay: string;
  symptoms: string;
  severity?: string;
  priorActivityIds?: string[];
  trainingChanges?: string;
  course?: string;
  normalFunctionDay?: string;
  trainingToleranceDay?: string;
  recurrence?: string;
};
const fields = [
  ['symptoms', 'Symptoms'],
  ['severity', 'Severity in your own words'],
  ['trainingChanges', 'Changes to training'],
  ['course', 'How symptoms changed'],
  ['normalFunctionDay', 'Usual daily function resumed'],
  ['trainingToleranceDay', 'Usual training resumed'],
  ['recurrence', 'Recurrence'],
] as const;
export function FatigueEpisodes({ range, activities }: { range: string; activities: ActivitySummary[] }) {
  const [revision, setRevision] = useState(0),
    [cursor, setCursor] = useState(''),
    [editing, setEditing] = useState<Episode | null>(),
    [status, setStatus] = useState(''),
    [busy, setBusy] = useState(false);
  const records = useRead<{ episodes: Episode[]; nextCursor: string | null }>(
    '/api/fatigue-episodes?' + range + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''),
    revision,
  );
  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const body: Record<string, unknown> = {
      id: editing?.id,
      onsetDay: f.get('onsetDay'),
      priorActivityIds: f.getAll('activities'),
    };
    for (const [key] of fields) {
      const value = String(f.get(key) ?? '').trim();
      if (value) body[key] = value;
      else delete body[key];
    }
    setBusy(true);
    try {
      await mutationJson('/api/fatigue-episodes', 'POST', body);
      setRevision((n) => n + 1);
      setEditing(undefined);
      setStatus('Episode saved.');
    } catch (e) {
      setStatus((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="ev-card">
      <h2>Fatigue episodes</h2>
      <ReadState error={records.error} waiting={!records.data} />
      {records.data?.episodes.map((e) => (
        <div key={e.id} className="ev-day">
          <b>{e.onsetDay}</b>
          <p>{e.symptoms}</p>
          {fields.slice(1).map(
            ([key, label]) =>
              e[key] && (
                <small key={key}>
                  {label} · {e[key]}
                </small>
              ),
          )}
          <button onClick={() => setEditing(e)}>Edit episode</button>
        </div>
      ))}
      {records.data?.nextCursor && (
        <button onClick={() => setCursor(records.data!.nextCursor!)}>Next episodes</button>
      )}
      {editing === undefined ? (
        <button onClick={() => setEditing(null)}>Record an episode</button>
      ) : (
        <form key={editing?.id ?? 'new'} onSubmit={save}>
          <label>
            First day of symptoms
            <input
              type="date"
              name="onsetDay"
              required
              max={today()}
              defaultValue={editing?.onsetDay ?? today()}
            />
          </label>
          {fields.map(([key, label]) => (
            <label key={key}>
              {label}
              {key.endsWith('Day') ? (
                <input type="date" name={key} defaultValue={editing?.[key] ?? ''} />
              ) : (
                <textarea name={key} required={key === 'symptoms'} defaultValue={editing?.[key] ?? ''} />
              )}
            </label>
          ))}
          <label>
            Relevant prior activities
            <select multiple name="activities" defaultValue={editing?.priorActivityIds ?? []}>
              {editing?.priorActivityIds
                ?.filter((id) => !activities.some((a) => a.id === id))
                .map((id) => (
                  <option key={id}>{id}</option>
                ))}
              {activities.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.startDateLocal.slice(0, 10)} · {a.name}
                </option>
              ))}
            </select>
          </label>
          <button disabled={busy}>Save episode</button>{' '}
          <button type="button" disabled={busy} onClick={() => setEditing(undefined)}>
            Cancel
          </button>
        </form>
      )}
      <span role="status">{status}</span>
    </section>
  );
}
