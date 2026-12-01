import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { CalendarDays, Clock, Database, Link2, Menu, RefreshCw, TrendingUp, X } from 'lucide-react';
import { setSiteKey, SiteUnauthorizedError, triggerGarminSync, triggerSync } from './data/api';
import { addDays } from './analysis/recoveryTrend';
import { localWeekId } from './data/calendar';
import type { ActivitySummary, SyncStatus } from './types';
import { DailyPulse, LogRecords } from './components/EvidenceLog';
import { OvernightLog } from './components/RecoveryTrends';
import { monthRange, today, useRead, ReadState } from './components/EvidenceShared';
import './evidence.css';

const Progress = lazy(() =>
  import('./components/EvidenceProgress').then((m) => ({ default: m.EvidenceProgress })),
);
const Access = lazy(() => import('./components/EvidenceAccess').then((m) => ({ default: m.EvidenceAccess })));
const sections = [
  { id: 'log', label: 'Log', title: 'Training Log', icon: CalendarDays },
  { id: 'progress', label: 'Progress', title: 'Progress & Analysis', icon: TrendingUp },
  { id: 'data', label: 'Data', title: 'Data & Agent Access', icon: Database },
] as const;
type View = (typeof sections)[number]['id'];
const weekLayoutKey = 'lydiard.log.weekPerRow';

function calendarDate(value: string | null) {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const stamp = Date.parse(value + 'T00:00:00Z');
  return Number.isFinite(stamp) && new Date(stamp).toISOString().slice(0, 10) === value ? value : null;
}

function locationState() {
  const params = new URLSearchParams(location.search);
  const preset = params.get('month');
  const month = preset && /^\d{4}-(0[1-9]|1[012])$/.test(preset) ? preset : '';
  const period = new URLSearchParams(monthRange(month || today().slice(0, 7)));
  const to = calendarDate(params.get('to')) || (month ? period.get('to')! : today());
  const requestedFrom =
    calendarDate(params.get('from')) || (month ? period.get('from')! : addDays(localWeekId(), -35));
  const from = requestedFrom <= to ? requestedFrom : to;
  return {
    view: sections.find((s) => s.id === params.get('view'))?.id ?? 'log',
    month,
    from,
    to,
    selected: params.get('activity'),
  };
}

function Brand() {
  return (
    <div className="brand">
      <img className="brand-logo" alt="" src="/lydiard-mark.svg" />
      <h1>Lydiard</h1>
    </div>
  );
}

export default function App() {
  const [route, setRoute] = useState(locationState);
  const { view, month, from, to, selected } = route;
  const [menuOpen, setMenuOpen] = useState(false);
  const menuButton = useRef<HTMLButtonElement>(null);
  const main = useRef<HTMLElement>(null);
  const logPosition = useRef(0);
  const [weekPerRow, setWeekPerRow] = useState(() => {
    try {
      return localStorage.getItem(weekLayoutKey) === 'true';
    } catch {
      return false;
    }
  });
  const [revision, setRevision] = useState(0);
  const [login, setLogin] = useState(0);
  const [password, setPassword] = useState('');
  const [syncing, setSyncing] = useState(false);
  const [syncMessage, setSyncMessage] = useState('');
  const status = useRead<SyncStatus>('/api/status', login);
  const range = new URLSearchParams({ from, to }).toString();
  useEffect(() => {
    const back = () => {
      setRoute(locationState());
      setMenuOpen(false);
    };
    window.addEventListener('popstate', back);
    return () => window.removeEventListener('popstate', back);
  }, []);
  useEffect(() => {
    if (main.current) main.current.scrollTop = view === 'log' && !selected ? logPosition.current : 0;
  }, [view, selected, range]);
  function navigate(next: Partial<typeof route>) {
    if (main.current && view === 'log' && !selected) logPosition.current = main.current.scrollTop;
    if (next.from || next.to) logPosition.current = 0;
    const updated = { ...route, selected: null, ...next };
    const query = new URLSearchParams({ view: updated.view, from: updated.from, to: updated.to });
    const tab = new URLSearchParams(location.search).get('tab');
    if (view === 'progress' && updated.view === 'progress' && tab) query.set('tab', tab);
    if (updated.month) query.set('month', updated.month);
    if (updated.selected) query.set('activity', updated.selected);
    if (location.search !== '?' + query) history.pushState(null, '', '?' + query);
    setRoute(updated);
    setMenuOpen(false);
  }
  function navigation(className: string) {
    return (
      <nav className={className} aria-label="Primary">
        {sections.map((s) => (
          <button
            key={s.id}
            type="button"
            aria-label={s.title}
            aria-current={view === s.id ? 'page' : undefined}
            onClick={() => navigate({ view: s.id })}
          >
            <s.icon aria-hidden="true" size={16} />
            <span>{s.label}</span>
          </button>
        ))}
      </nav>
    );
  }
  async function sync() {
    setSyncing(true);
    try {
      if (status.data?.source === 'garmin-health-data' || !status.data?.connected) {
        setSyncMessage((await triggerGarminSync()).message);
      } else {
        await triggerSync();
        setSyncMessage('Sync requested.');
      }
    } catch (error) {
      setSyncMessage((error as Error).message);
    } finally {
      setSyncing(false);
    }
  }
  if (status.error instanceof SiteUnauthorizedError)
    return (
      <main className="password-gate">
        <form
          className="password-card"
          onSubmit={(event) => {
            event.preventDefault();
            setSiteKey(password.trim());
            setPassword('');
            setLogin((n) => n + 1);
          }}
        >
          <Brand />
          <p>This training log is private. Enter the site password to continue.</p>
          <input
            type="password"
            aria-label="Site password"
            placeholder="Site password"
            autoFocus
            autoComplete="current-password"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          {login > 0 && <p role="alert">Check your password and try again.</p>}
          <button className="ev-primary" type="submit">
            Unlock
          </button>
        </form>
      </main>
    );
  return (
    <div className="app-shell map-first">
      <header
        className="topbar"
        onKeyDown={(e) => {
          if (menuOpen && e.key === 'Escape') {
            setMenuOpen(false);
            menuButton.current?.focus();
          }
        }}
      >
        <Brand />
        {status.data && (
          <>
            {navigation('desktop-primary-nav view-toggle')}
            <button
              className="topbar-action sync-button"
              type="button"
              aria-label="Sync now"
              title="Sync now"
              disabled={syncing}
              onClick={sync}
            >
              {syncing ? <Clock size={17} /> : <RefreshCw size={17} />}
            </button>
            <button
              className="topbar-action"
              type="button"
              aria-label={menuOpen ? 'Close settings' : 'Open settings'}
              aria-expanded={menuOpen}
              aria-controls="topbar-controls"
              ref={menuButton}
              onClick={() => setMenuOpen(!menuOpen)}
            >
              {menuOpen ? <X size={20} /> : <Menu size={20} />}
            </button>
            <div className="topbar-controls" id="topbar-controls" hidden={!menuOpen}>
              <div className="connection-chip">
                <Link2 size={15} />
                {status.data.source === 'garmin-health-data'
                  ? 'Garmin Health'
                  : status.data.source || 'Training log'}{' '}
                · {status.data.activityCount.toLocaleString()} activities
              </div>
              {view === 'log' && (
                <button
                  className="layout-switch"
                  type="button"
                  onClick={() => {
                    const next = !weekPerRow;
                    setWeekPerRow(next);
                    try {
                      localStorage.setItem(weekLayoutKey, String(next));
                    } catch {
                      /* The preference still applies to this visit. */
                    }
                    setMenuOpen(false);
                    menuButton.current?.focus();
                  }}
                >
                  <CalendarDays size={15} />
                  Switch to {weekPerRow ? 'day-by-day' : 'week per row'}
                </button>
              )}
              <label>
                Jump to month
                <input
                  type="month"
                  value={month}
                  onChange={(e) => {
                    if (!e.target.value) return;
                    const period = new URLSearchParams(monthRange(e.target.value));
                    navigate({ month: e.target.value, from: period.get('from')!, to: period.get('to')! });
                  }}
                />
              </label>
              <form
                className="range-form"
                key={range}
                onSubmit={(e) => {
                  e.preventDefault();
                  const values = new FormData(e.currentTarget);
                  const start = String(values.get('from')),
                    end = String(values.get('to'));
                  if (start > end) {
                    const field = e.currentTarget.elements.namedItem('to') as HTMLInputElement;
                    field.setCustomValidity('Choose an end date on or after the start.');
                    field.reportValidity();
                    return;
                  }
                  navigate({ from: start, to: end, month: '' });
                }}
                onChange={(e) =>
                  (e.currentTarget.elements.namedItem('to') as HTMLInputElement).setCustomValidity('')
                }
              >
                <label>
                  From
                  <input type="date" name="from" required defaultValue={from} />
                </label>
                <label>
                  Through
                  <input type="date" name="to" required defaultValue={to} />
                </label>
                <button type="submit">Apply dates</button>
              </form>
            </div>
          </>
        )}
      </header>
      {syncMessage && (
        <div className="sync-message" role="status">
          {syncMessage}
          <button aria-label="Dismiss sync message" onClick={() => setSyncMessage('')}>
            <X size={16} />
          </button>
        </div>
      )}
      <main
        className="ev-shell log-scroll"
        ref={main}
        aria-label={selected ? 'Activity detail' : sections.find((s) => s.id === view)?.title}
      >
        {status.data ? (
          <>
            {view === 'log' && !selected && (
              <>
                <DailyPulse onSave={() => setRevision((n) => n + 1)} />
                <OvernightLog end={to < today() ? to : today()} />
              </>
            )}
            <Records
              key={range}
              range={range}
              view={view}
              status={status.data}
              revision={revision}
              weekPerRow={weekPerRow}
              selected={selected}
              select={(id) => navigate({ view: 'log', selected: id })}
            />
            {view === 'log' &&
              !selected &&
              status.data.dateRange.first &&
              from > status.data.dateRange.first.slice(0, 10) && (
                <button
                  className="earlier-weeks"
                  type="button"
                  onClick={() =>
                    navigate({
                      month: '',
                      from: addDays(from, -42),
                      to: addDays(from, -1),
                    })
                  }
                >
                  Previous six weeks
                </button>
              )}
          </>
        ) : (
          <>
            <ReadState error={status.error} waiting />
            {status.error && <button onClick={() => setLogin((n) => n + 1)}>Retry</button>}
          </>
        )}
      </main>
      {status.data && navigation('mobile-bottom-nav')}
    </div>
  );
}
function Records({
  range,
  view,
  status,
  revision,
  weekPerRow,
  selected,
  select,
}: {
  range: string;
  view: View;
  status: SyncStatus;
  revision: number;
  weekPerRow: boolean;
  selected: string | null;
  select: (id: string | null) => void;
}) {
  const activityPath =
    view === 'data' ? '' : '/api/activities?' + range + (view === 'log' ? '&lapProfiles=1' : '');
  const activities = useRead<{ activities: ActivitySummary[] }>(activityPath);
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
      weekPerRow={weekPerRow}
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
