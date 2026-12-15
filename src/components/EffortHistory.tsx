import { useEffect, useRef, useState, type ReactNode } from 'react';
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { getEffortHistory } from '../data/api';
import type { BestEffortEntry } from '../types';
import { duration } from './RecentBestEfforts';

const pageSize = 50;
const runDate = (effort: BestEffortEntry) => effort.startDateLocal || effort.startDate;
const yearOf = (effort: BestEffortEntry) => runDate(effort).slice(0, 4);

export default function EffortHistory({ distance, refreshKey, onClose, renderEffort }: {
  distance: string;
  refreshKey?: string;
  onClose: () => void;
  renderEffort: (effort: BestEffortEntry) => ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [efforts, setEfforts] = useState<BestEffortEntry[]>();
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [year, setYear] = useState('');
  const [monthly, setMonthly] = useState(true);
  const [order, setOrder] = useState('fastest');
  const [limit, setLimit] = useState(pageSize);

  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  useEffect(() => {
    let cancelled = false;
    setError('');
    getEffortHistory(distance).then(({ efforts }) => {
      if (!cancelled) setEfforts(efforts);
    }).catch((reason: unknown) => {
      if (!cancelled) setError(reason instanceof Error ? reason.message : 'Could not load history.');
    });
    return () => { cancelled = true; };
  }, [distance, refreshKey, retry]);

  const years = [...new Set(efforts?.map(yearOf))].sort().reverse();
  const selected = years.includes(year) ? year : '';
  const months = new Set<string>();
  const ranked = (efforts ?? []).filter(e => !selected || yearOf(e) === selected)
    .map((effort, i) => {
      const month = runDate(effort).slice(0, 7);
      const monthBest = !months.has(month);
      months.add(month);
      return { ...effort, rank: i + 1, date: Date.parse(runDate(effort)), monthBest };
    });
  const chronological = [...ranked].sort((a, b) => a.date - b.date);
  const chartEfforts = monthly ? chronological.filter(e => e.monthBest) : chronological;
  let best = Infinity;
  const points = chartEfforts.map(({ date, seconds }) => {
    best = Math.min(best, seconds);
    return { date, seconds, best };
  });
  const rows = order === 'fastest' ? ranked : chronological.reverse();
  const tick = new Intl.DateTimeFormat('en-GB', selected || years.length === 1 ? { month: 'short', day: 'numeric' } : { month: 'short', year: '2-digit' });

  return (
    <dialog ref={dialog} className="effort-history best-effort-group" aria-labelledby="history-title" onCancel={onClose}>
      <div className="history-bar">
        <h2 id="history-title">{distance} progression</h2>
        <button type="button" onClick={onClose}>Close</button>
      </div>
      {error ? <p role="alert">{error} <button type="button" onClick={() => setRetry(retry + 1)}>Retry</button></p>
        : !efforts ? <p role="status">Loading history…</p>
        : !rows.length ? <p>No qualifying runs.</p>
        : <>
          <div className="history-bar">
            <strong>Best {duration(best)}</strong>
            <select aria-label="Performance year" value={selected} onChange={event => { setYear(event.target.value); setLimit(pageSize); }}>
              <option value="">All years</option>
              {years.map(value => <option key={value}>{value}</option>)}
            </select>
          </div>
          <div className="recent-efforts-tabs" role="group" aria-label="Chart detail">
            <button type="button" aria-pressed={monthly} onClick={() => setMonthly(true)}>Monthly bests</button>
            <button type="button" aria-pressed={!monthly} onClick={() => setMonthly(false)}>Every run</button>
          </div>
          <p>Each dot shows the fastest {distance} {monthly ? 'that month' : 'in one run'}. The line tracks your best in this period.</p>
          <ResponsiveContainer width="100%" height={220}>
            <LineChart data={points} margin={{ top: 14, right: 18, bottom: 4 }}>
              <CartesianGrid vertical={false} stroke="var(--border-soft)" />
              <XAxis dataKey="date" type="number" domain={['dataMin', 'dataMax']} tickFormatter={date => tick.format(date)} minTickGap={24} fontSize={11} stroke="var(--muted)" />
              <YAxis reversed domain={['auto', 'auto']} tickFormatter={duration} fontSize={11} stroke="var(--muted)" />
              <Tooltip labelFormatter={date => new Date(Number(date)).toLocaleDateString('en-GB')} formatter={value => duration(Number(value))} contentStyle={{ background: 'var(--surface)' }} />
              <Line dataKey="seconds" name="Time" stroke="#88cfbc" strokeWidth={0} dot={{ r: 3, fill: '#88cfbc', fillOpacity: 0.65 }} isAnimationActive={false} />
              <Line dataKey="best" name="Best" type="stepAfter" stroke="#f4c679" strokeWidth={2} dot={false} isAnimationActive={false} />
            </LineChart>
          </ResponsiveContainer>
          <div className="history-bar">
            <strong>{rows.length} {rows.length === 1 ? 'performance' : 'performances'}</strong>
            <select aria-label="Performance order" value={order} onChange={event => { setOrder(event.target.value); setLimit(pageSize); }}>
              <option value="fastest">Fastest first</option>
              <option value="newest">Newest first</option>
            </select>
          </div>
          <ol>{rows.slice(0, limit).map(effort => <li key={effort.activityId}>{renderEffort(effort)}</li>)}</ol>
          {rows.length > limit && <button type="button" onClick={() => setLimit(limit + pageSize)}>Show more</button>}
        </>}
    </dialog>
  );
}
