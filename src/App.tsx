import { lazy, Suspense, useState } from 'react';
import { BookOpen, ChartNoAxesCombined, Database } from 'lucide-react';
import { setSiteKey, SiteUnauthorizedError } from './data/api';
import type { ActivitySummary, SyncStatus } from './types';
import { DailyPulse, LogRecords } from './components/EvidenceLog';
import { monthRange, today, useRead, ReadState } from './components/EvidenceShared';
import './evidence.css';

const Progress = lazy(() =>
  import('./components/EvidenceProgress').then((m) => ({ default: m.EvidenceProgress })),
);
const Access = lazy(() => import('./components/EvidenceAccess').then((m) => ({ default: m.EvidenceAccess })));
const sections = [
  { id: 'log', title: 'Training Log', icon: BookOpen },
  { id: 'progress', title: 'Progress & Analysis', icon: ChartNoAxesCombined },
  { id: 'data', title: 'Data & Agent Access', icon: Database },
] as const;
type View = (typeof sections)[number]['id'];
const initial = new URLSearchParams(window.location.search);
export default function App() {
  const [view, setView] = useState<View>(sections.find((s) => s.id === initial.get('view'))?.id ?? 'log');
  const [month, setMonth] = useState(() =>
    /^\d{4}-(0[1-9]|1[012])$/.test(initial.get('month') ?? '') ? initial.get('month')! : today().slice(0, 7),
  );
  const defaultRange = new URLSearchParams(monthRange(month));
  const [from, setFrom] = useState(initial.get('from') || defaultRange.get('from')!);
  const [to, setTo] = useState(initial.get('to') || defaultRange.get('to')!);
  const [selected, setSelected] = useState<string | null>(initial.get('activity'));
  const [revision, setRevision] = useState(0),
    [login, setLogin] = useState(0);
  const [password, setPassword] = useState('');
  const status = useRead<SyncStatus>('/api/status', login);
  const range = new URLSearchParams({ from, to }).toString();
  function navigate(next: View, period = month, id: string | null = null, start = from, end = to) {
    setView(next);
    setMonth(period);
    setSelected(id);
    setFrom(start);
    setTo(end);
    const query = new URLSearchParams({ view: next, month: period, from: start, to: end });
    if (id) query.set('activity', id);
    window.history.replaceState(null, '', '?' + query);
  }
  return (
    <div className="ev-shell">
      <header className="ev-mast">
        <img alt="" src="/lydiard-mark.svg" />
        <span>Lydiard</span>
      </header>
      {status.error instanceof SiteUnauthorizedError ? (
        <main>
          <section className="ev-card">
            <h1>Training log sign in</h1>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                setSiteKey(password);
                setPassword('');
                setLogin((n) => n + 1);
              }}
            >
              <label>
                Site password
                <input
                  type="password"
                  autoComplete="current-password"
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
              </label>
              <button className="ev-primary">Sign in</button>
              {login > 0 && <p role="alert">Check your password and try again.</p>}
            </form>
          </section>
        </main>
      ) : status.data ? (
        <>
          <nav aria-label="Main navigation">
            {sections.map((s) => (
              <button
                key={s.id}
                aria-current={s.id === view ? 'page' : undefined}
                onClick={() => navigate(s.id)}
              >
                <s.icon size={18} />
                {s.title}
              </button>
            ))}
          </nav>
          <main>
            <div className="ev-heading">
              <h1>{sections.find((s) => s.id === view)?.title}</h1>
            </div>
            {view === 'log' && <DailyPulse onSave={() => setRevision((n) => n + 1)} />}
            <div className="ev-ranges">
              <label className="ev-period">
                Jump to month
                <input
                  type="month"
                  value={month}
                  onChange={(e) => {
                    if (e.target.value) {
                      const m = new URLSearchParams(monthRange(e.target.value));
                      navigate(view, e.target.value, null, m.get('from')!, m.get('to')!);
                    }
                  }}
                />
              </label>
              <label className="ev-period">
                From
                <input
                  type="date"
                  value={from}
                  max={to}
                  onChange={(e) => {
                    if (e.target.value && e.target.value <= to)
                      navigate(view, month, null, e.target.value, to);
                  }}
                />
              </label>
              <label className="ev-period">
                Through
                <input
                  type="date"
                  value={to}
                  min={from}
                  onChange={(e) => {
                    if (e.target.value && e.target.value >= from)
                      navigate(view, month, null, from, e.target.value);
                  }}
                />
              </label>
            </div>
            <Records
              key={range}
              range={range}
              view={view}
              status={status.data}
              revision={revision}
              selected={selected}
              select={(id) => navigate('log', month, id)}
            />
          </main>
        </>
      ) : (
        <main>
          <ReadState error={status.error} waiting />
          {status.error && <button onClick={() => setLogin((n) => n + 1)}>Retry</button>}
        </main>
      )}
    </div>
  );
}
function Records({
  range,
  view,
  status,
  revision,
  selected,
  select,
}: {
  range: string;
  view: View;
  status: SyncStatus;
  revision: number;
  selected: string | null;
  select: (id: string | null) => void;
}) {
  const activities = useRead<{ activities: ActivitySummary[] }>('/api/activities?' + range);
  if (view === 'data')
    return (
      <Suspense fallback={<p>Loading data access…</p>}>
        <Access range={range} status={status} open={select} />
      </Suspense>
    );
  if (!activities.data) return <ReadState error={activities.error} waiting />;
  return view === 'log' ? (
    <LogRecords
      activities={activities.data.activities}
      query={range}
      revision={revision}
      selected={selected}
      onSelect={select}
    />
  ) : (
    <Suspense fallback={<p>Loading progress…</p>}>
      <Progress activities={activities.data.activities} range={range} open={select} />
    </Suspense>
  );
}
