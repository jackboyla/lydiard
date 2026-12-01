import './evidenceSurfaces.css';
import { useState } from 'react';
import { getJson, mutationJson, triggerGarminSync } from '../data/api';
import type { SyncStatus } from '../types';
import { ReadState, useRead } from './EvidenceShared';

type Quality = {
  feeds: { source: string; status: string; observed_at: string; run_url: string | null }[];
  records: {
    id: string;
    start_date: string;
    name: string;
    channels: string[];
    missingChannels: string[];
    warnings: string[];
    lapCount: number;
  }[];
  nextCursor: string | null;
};
export function EvidenceAccess({
  range,
  status,
  open,
}: {
  range: string;
  status: SyncStatus;
  open: (id: string) => void;
}) {
  const [cursor, setCursor] = useState(''),
    [message, setMessage] = useState(''),
    [busy, setBusy] = useState(false);
  const quality = useRead<Quality>(
    '/api/agent/data-quality?' + range + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''),
  );
  const [recCursor, setRecCursor] = useState('');
  const recovery = useRead<{
    records: {
      day: string;
      source: string;
      restingHrBpm: number | null;
      restingHrCalculationMethod: string;
      quality: { restingHrBpm: { status: string; reason: string | null } };
    }[];
    nextCursor: string | null;
  }>('/api/agent/daily-recovery?' + range + (recCursor ? '&cursor=' + encodeURIComponent(recCursor) : ''));
  const manifest = useRead<{
    collections: { name: string; count: number }[];
    archivedSourceCounts: { kind: string; activityCount: number; versionCount: number }[];
  }>('/api/agent/forensic-dataset?' + range);
  async function download() {
    setBusy(true);
    try {
      const records: unknown[] = [];
      let next: string | null = null;
      do {
        const page: { records: unknown[]; nextCursor: string | null } = await getJson(
          '/api/agent/activities?' + range + (next ? '&cursor=' + encodeURIComponent(next) : ''),
        );
        records.push(...page.records);
        next = page.nextCursor;
      } while (next);
      const url = URL.createObjectURL(
        new Blob([JSON.stringify({ range, records }, null, 2)], { type: 'application/json' }),
      );
      const link = document.createElement('a');
      link.href = url;
      link.download = 'lydiard-activities-' + new URLSearchParams(range).get('from') + '.json';
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setMessage(records.length + ' activity summaries exported.');
    } catch (e) {
      setMessage((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <section className="ev-card">
        <h2>Coverage and ingestion</h2>
        <dl className="ev-data-summary">
          {[
            ['Recorded activities', status.activityCount],
            ['With stored streams', status.streamedCount],
            ['First record', status.dateRange.first?.slice(0, 10) ?? 'Unknown'],
            ['Last record', status.dateRange.last?.slice(0, 10) ?? 'Unknown'],
          ].map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
        <p>
          Last sync {status.lastSyncAt ?? 'unknown'} · Source {status.source ?? 'unknown'}
        </p>
        {status.lastError && <p role="alert">Last sync error · {status.lastError}</p>}
        <button
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              const result = await triggerGarminSync();
              setMessage(result.message ?? 'Garmin sync requested.');
            } catch (e) {
              setMessage((e as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        >
          Sync Garmin
        </button>
        {!status.connected && (
          <button
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                const result = await mutationJson<{ url: string }>('/auth/strava/login', 'POST');
                window.location.assign(result.url);
              } catch (e) {
                setMessage((e as Error).message);
                setBusy(false);
              }
            }}
          >
            Connect Strava
          </button>
        )}
        {quality.data?.feeds?.map((f) => (
          <p key={f.source}>
            {f.source} · {f.status} · {f.observed_at}
            {f.run_url && /^https:\/\/github\.com\//.test(f.run_url) && (
              <>
                {' '}
                · <a href={f.run_url}>Sync run</a>
              </>
            )}
          </p>
        ))}
      </section>
      <section className="ev-card">
        <h2>Exports and agent access</h2>
        <p>
          Use a bearer token in the Authorization header. Agents can page through history, inspect source laps
          and request original streams and their provenance.
        </p>
        <a href="/openapi.json">OpenAPI specification</a>{' '}
        <button disabled={busy} onClick={download}>
          Export selected activity summaries
        </button>
      </section>
      <p role="status">{message}</p>
      <section className="ev-card">
        <h2>Coverage in selected period</h2>
        <ReadState error={manifest.error} waiting={!manifest.data} />
        {manifest.data && (
          <dl className="ev-data-counts">
            {manifest.data.collections.map((c) => (
              <div key={c.name}>
                <dt>{c.name}</dt>
                <dd>{c.count}</dd>
              </div>
            ))}
          </dl>
        )}
        {manifest.data && (
          <p>
            Original archive coverage ·{' '}
            {manifest.data.archivedSourceCounts
              .filter((r) => ['garmin-metrics', 'fit', 'strava-streams'].includes(r.kind))
              .map((r) => r.kind + ' on ' + r.activityCount + ' activities')
              .join(' / ') || 'No original files recorded for this period.'}
          </p>
        )}
        <ReadState error={quality.error} waiting={!quality.data} />
        {quality.data && (
          <>
            <ul className="ev-list">
              {quality.data.records.map((r) => (
                <li key={r.id}>
                  <div>
                    <button onClick={() => open(r.id)}>
                      {r.start_date.slice(0, 10)} · {r.name}
                    </button>
                    <small>
                      {r.lapCount} laps · Channels: {r.channels.join(', ') || 'none'} · Missing:{' '}
                      {r.missingChannels.join(', ') || 'none reported'}
                    </small>
                    {r.warnings.map((x) => (
                      <small key={x}>{x}</small>
                    ))}
                  </div>
                </li>
              ))}
            </ul>
            {!quality.data.records.length && <p>No records on this page.</p>}
            {quality.data.nextCursor && (
              <button onClick={() => setCursor(quality.data!.nextCursor!)}>Next records</button>
            )}
          </>
        )}
      </section>
      <section className="ev-card">
        <h2>Resting HR quality by source</h2>
        <ReadState error={recovery.error} waiting={!recovery.data} />
        {recovery.data && (
          <>
            <div className="ev-table">
              <table>
                <thead>
                  <tr>
                    {['Wake date', 'Provider', 'Resting HR', 'Method', 'Quality'].map((k) => (
                      <th key={k}>{k}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {recovery.data.records.map((r) => (
                    <tr key={r.day + r.source}>
                      <td>{r.day}</td>
                      <td>{r.source}</td>
                      <td>{r.restingHrBpm ?? '—'}</td>
                      <td>{r.restingHrCalculationMethod}</td>
                      <td>
                        {r.quality.restingHrBpm.status} {r.quality.restingHrBpm.reason?.replaceAll('_', ' ')}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {recovery.data.nextCursor && (
              <button onClick={() => setRecCursor(recovery.data!.nextCursor!)}>Next recovery dates</button>
            )}
          </>
        )}
      </section>
    </>
  );
}
