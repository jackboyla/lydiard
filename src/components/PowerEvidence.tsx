import { useEffect, useRef, useState } from 'react';
import { getJson } from '../data/api';
import type { ActivitySummary } from '../types';
import type { PowerPeak } from '../analysis/recordedPower';
import { clockTime } from './EvidenceShared';

export function PowerEvidence({
  activities,
  open,
}: {
  activities: ActivitySummary[];
  open: (id: string) => void;
}) {
  const [peaks, setPeaks] = useState<PowerPeak[]>([]),
    [status, setStatus] = useState(''),
    [busy, setBusy] = useState(false);
  const current = useRef(0);
  useEffect(
    () => () => {
      current.current++;
    },
    [],
  );
  async function measure() {
    const run = ++current.current;
    setBusy(true);
    setPeaks([]);
    const best = new Map<number, PowerPeak>();
    let eligible = 0;
    const missing = new Map<string, number>();
    try {
      for (const [index, a] of activities.entries()) {
        if (current.current !== run) return;
        setStatus('Reading indexed power efforts · ' + (index + 1) + ' / ' + activities.length);
        const { peaks: observed, reason } = await getJson<{ peaks: PowerPeak[]; reason?: string }>(
          '/api/performance/power-peaks/' + encodeURIComponent(a.id),
        );
        if (observed.length) eligible++;
        else {
          const label = reason ?? 'No continuous power window';
          missing.set(label, (missing.get(label) ?? 0) + 1);
        }
        for (const point of observed)
          if (point.watts > (best.get(point.duration)?.watts ?? -1)) best.set(point.duration, point);
      }
      if (run === current.current) {
        setPeaks([...best.values()].sort((a, b) => a.duration - b.duration));
        setStatus(
          eligible +
            ' of ' +
            activities.length +
            ' runs had eligible recorded power. ' +
            [...missing.entries()].map(([label, count]) => count + ' · ' + label).join(' '),
        );
      }
    } catch (e) {
      if (run === current.current) setStatus((e as Error).message);
    } finally {
      if (run === current.current) setBusy(false);
    }
  }
  return (
    <section className="ev-card">
      <h2>Recorded power-duration curve</h2>
      <p>
        Best mean watts in continuous one-second samples from this period. Gaps and readings outside 0–2,000 W
        break a window. The source records watts. Device identity remains unknown unless the source confirms
        Stryd.
      </p>
      <button disabled={busy || !activities.length} onClick={measure}>
        Show recorded power curve
      </button>
      {busy && (
        <button
          onClick={() => {
            current.current++;
            setBusy(false);
            setStatus('Calculation stopped.');
          }}
        >
          Stop
        </button>
      )}
      <p role="status">{status}</p>
      {!!peaks.length && (
        <div className="ev-power">
          {peaks.map((p) => (
            <button
              key={p.duration}
              onClick={() => open(p.activityId)}
              title={'Open ' + p.activityId + ' · ending at ' + clockTime(p.endSec)}
            >
              <span>{clockTime(p.duration)}</span>
              <i
                style={{
                  width: Math.max(1, (p.watts / Math.max(...peaks.map((x) => x.watts), 1)) * 100) + '%',
                }}
              />
              <b>{p.watts.toFixed(0)} W</b>
            </button>
          ))}
        </div>
      )}
    </section>
  );
}
