import type { EvidenceWeek } from '../data/deriveWeekly';
import { difficultyRating } from '../data/checkinScale';
import { useState, type FormEvent } from 'react';
import type { ActivitySummary, DailyCheckin, RecoveryNight } from '../types';
import { GoldenZone } from './GoldenZone';
import { clockTime, ReadState, useRead } from './EvidenceShared';
import { FatigueEpisodes } from './FatigueEpisodes';
import './evidenceSurfaces.css';
import { WeeklyTotalsChart, type WeeklyTotalsMetric } from './WeeklyTotalsChart';
import { PowerEvidence } from './PowerEvidence';
import { SectionTabs, tabFromLocation, replaceTabInLocation } from './SectionTabs';

const sections = [
  { key: 'load', label: 'Weekly' },
  { key: 'bests', label: 'Performance' },
  { key: 'comparisons', label: 'Comparisons' },
  { key: 'recovery', label: 'Recovery' },
] as const;

type Week = EvidenceWeek & { runCount: number; daysElapsed: number };
type Segment = {
  activityId: string;
  startDate: string;
  startSec: number;
  endSec: number;
  meanHr: number | null;
  meanWatts: number | null;
  gradePct: number | null;
  speedMps: number;
  speedPerBpm: number | null;
};
function Comparisons({
  range,
  open,
  activities,
}: {
  range: string;
  open: (id: string) => void;
  activities: ActivitySummary[];
}) {
  const [query, setQuery] = useState(''),
    [cursor, setCursor] = useState('');
  function apply(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const params = new URLSearchParams();
    for (const [k, v] of new FormData(e.currentTarget)) if (v !== '') params.set(k, String(v));
    setQuery(params.toString());
    setCursor('');
  }
  return (
    <section className="ev-card">
      <h2>Comparable steady segments</h2>
      <p>Choose an effort band to compare pace on five-minute stretches of steady movement.</p>
      <form onSubmit={apply}>
        <div className="ev-fields">
          {[
            ['minHr', 'Minimum HR (bpm)'],
            ['maxHr', 'Maximum HR (bpm)'],
            ['minWatts', 'Minimum power (W)'],
            ['maxWatts', 'Maximum power (W)'],
            ['maxAbsGrade', 'Maximum absolute grade (%)'],
            ['startSec', 'Earliest segment start (elapsed seconds)'],
            ['endSec', 'Latest segment end (elapsed seconds)'],
          ].map(([key, label]) => (
            <label key={key}>
              {label}
              <input type="number" step="any" min={0} name={key} />
            </label>
          ))}
        </div>
        <label>
          Reference route
          <select name="routeActivityId" defaultValue="">
            <option value="">All routes</option>
            {activities
              .filter((a) => a.hasRecordedRoute)
              .map((a) => (
                <option key={a.id} value={a.id}>
                  {a.startDateLocal.slice(0, 10)} · {a.name}
                </option>
              ))}
          </select>
        </label>
        <button>Compare segments</button>
      </form>
      {query && (
        <ComparisonPage
          path={
            '/api/agent/comparable-runs?' +
            range +
            '&' +
            query +
            (cursor ? '&cursor=' + encodeURIComponent(cursor) : '')
          }
          open={open}
          next={setCursor}
        />
      )}
    </section>
  );
}
function ComparisonPage({
  path,
  open,
  next,
}: {
  path: string;
  open: (id: string) => void;
  next: (s: string) => void;
}) {
  const res = useRead<{ records: Segment[]; nextCursor: string | null; limitations: string[] }>(path);
  return (
    <>
      <ReadState error={res.error} waiting={!res.data} />
      {res.data && (
        <>
          <div className="ev-table">
            <table>
              <thead>
                <tr>
                  {['Source run', 'Window', 'Pace/km', 'Mean HR', 'Watts', 'Grade', 'Speed / bpm'].map(
                    (t) => (
                      <th key={t}>{t}</th>
                    ),
                  )}
                </tr>
              </thead>
              <tbody>
                {res.data.records.map((s) => (
                  <tr key={s.activityId + '-' + s.startSec}>
                    <td>
                      <button onClick={() => open(s.activityId)}>
                        {s.startDate.slice(0, 10)} · {s.activityId}
                      </button>
                    </td>
                    <td>
                      {clockTime(s.startSec)}–{clockTime(s.endSec)}
                    </td>
                    <td>{clockTime(1000 / s.speedMps)}</td>
                    <td>{s.meanHr?.toFixed(0) ?? '—'}</td>
                    <td>{s.meanWatts?.toFixed(0) ?? '—'}</td>
                    <td>{s.gradePct?.toFixed(1) ?? '—'}</td>
                    <td>{s.speedPerBpm?.toFixed(4) ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {!res.data.records.length && <p>No matching segments on this page.</p>}
          {res.data.nextCursor && (
            <button onClick={() => next(res.data!.nextCursor!)}>Next group of runs</button>
          )}
          {res.data.limitations.map((v) => (
            <small key={v}>{v}</small>
          ))}
        </>
      )}
    </>
  );
}
function Alignment({ range, activities }: { range: string; activities: ActivitySummary[] }) {
  const pulse = useRead<{ checkins: DailyCheckin[] }>('/api/checkins?' + range),
    recovery = useRead<{ nights: RecoveryNight[] }>('/api/recovery?' + range);
  const days = [
    ...new Set([
      ...activities.map((a) => a.startDateLocal.slice(0, 10)),
      ...(pulse.data?.checkins ?? []).map((c) => c.day),
      ...(recovery.data?.nights ?? []).map((n) => n.day),
    ]),
  ]
    .sort()
    .reverse();
  return (
    <section className="ev-card">
      <h2>Training and recovery by day</h2>
      <p>
        Each row aligns what you ran, how you felt and what each device reported on waking. A dash means
        unknown.
      </p>
      <ReadState error={pulse.error ?? recovery.error} waiting={!pulse.data || !recovery.data} />
      <div className="ev-table">
        <table>
          <thead>
            <tr>
              {[
                'Day',
                'Recorded runs',
                'Fatigue / 5',
                'Heavy legs / 5',
                'Sleep (min) · HRV (ms) · source',
                'Notes',
              ].map((t) => (
                <th key={t}>{t}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {days.map((day) => {
              const runs = activities.filter((a) => a.startDateLocal.startsWith(day));
              const p = pulse.data?.checkins.find((c) => c.day === day),
                nights = recovery.data?.nights.filter((n) => n.day === day);
              return (
                <tr key={day}>
                  <td>{day}</td>
                  <td>
                    {runs.map((r) => r.name + ' · ' + (r.distanceKm?.toFixed(1) ?? '—') + ' km').join(', ') ||
                      '—'}
                  </td>
                  <td>{p?.generalFatigue ?? '—'}</td>
                  <td>{p?.legFreshness == null ? '—' : difficultyRating('legFreshness', p.legFreshness)}</td>
                  <td>
                    {nights
                      ?.map((n) =>
                        [n.sleepMin ?? '—', n.hrvMs ?? '—', n.source ?? 'Unknown source'].join(' · '),
                      )
                      .join(' / ') || '—'}
                  </td>
                  <td>{p?.note || '—'}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

export function EvidenceProgress({
  range,
  activities,
  open,
}: {
  range: string;
  activities: ActivitySummary[];
  open: (id: string) => void;
}) {
  const [tab, setTab] = useState(() => tabFromLocation(sections, 'load'));
  const [cursor, setCursor] = useState('');
  const [metric, setMetric] = useState<WeeklyTotalsMetric>('distance');
  const [activeWeek, setActiveWeek] = useState<string | null>(null);
  const weeks = useRead<{ records: Week[]; nextCursor: string | null }>(
    '/api/agent/weeks?' + range + '&limit=16' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''),
  );
  return (
    <>
      <SectionTabs
        tabs={sections}
        active={tab}
        ariaLabel="Progress sections"
        onChange={(next) => {
          setTab(next);
          replaceTabInLocation(next);
          document
            .getElementById('progress-' + tab)
            ?.closest('main')
            ?.scrollTo({ top: 0 });
        }}
      />
      <div role="tabpanel" aria-label="Weekly" id="progress-load" hidden={tab !== 'load'}>
        <section className="ev-card weekly-totals-panel">
          <header className="ev-surface-heading">
            <h2>Weekly running</h2>
            <div className="ev-metric-switch" role="group" aria-label="Weekly progression metric">
              {(['distance', 'time'] as const).map((value) => (
                <button key={value} aria-pressed={metric === value} onClick={() => setMetric(value)}>
                  {value === 'distance' ? 'km' : 'Time'}
                </button>
              ))}
            </div>
          </header>
          <ReadState error={weeks.error} waiting={!weeks.data} />
          {!!weeks.data?.records.length && (
            <WeeklyTotalsChart
              weeks={weeks.data.records}
              metric={metric}
              activeWeekId={activeWeek}
              onSelectWeek={setActiveWeek}
              onActivateWeek={(week) => {
                setActiveWeek(week);
                const row = document.getElementById('week-' + week) as HTMLDetailsElement | null;
                if (row) {
                  row.open = true;
                  row.querySelector('summary')?.focus();
                }
              }}
            />
          )}
          {weeks.data && (
            <div className="ev-weeks">
              {weeks.data.records.map((w) => (
                <details key={w.weekStart} id={'week-' + w.weekStart}>
                  <summary>
                    <span>
                      Week of {w.weekStart}
                      {w.daysElapsed < 7 && <small>{w.daysElapsed} of 7 days elapsed</small>}
                    </span>
                    <strong>{w.distanceKm?.toFixed(1) ?? '—'} km</strong>
                    <span>{clockTime(w.durationSec)}</span>
                  </summary>
                  <p>
                    {w.runCount} runs across {w.runningDays} days · {w.doubleDays} days with at least two runs
                    · Longest run {clockTime(w.longestRunSec)}
                  </p>
                  <p>
                    Ascent {w.elevationGainM == null ? 'unknown' : Math.round(w.elevationGainM) + ' m'} ·{' '}
                    {w.coverage.elevationActivities}/{w.runCount} runs with elevation
                  </p>
                  <p>
                    Inferred interval workouts {w.qualitySessions ?? 'unknown'} ·{' '}
                    {w.coverage.classifiedActivities}/{w.runCount} runs classified
                  </p>
                  {w.roleSeconds && (
                    <dl className="ev-lap-roles">
                      {Object.entries(w.roleSeconds).map(([role, seconds]) => (
                        <div key={role}>
                          <dt>{role}</dt>
                          <dd>{clockTime(seconds)}</dd>
                        </div>
                      ))}
                    </dl>
                  )}
                  <small>
                    {w.coverage.lapActivities}/{w.runCount} runs with recorded lap times.
                  </small>
                </details>
              ))}
              {!weeks.data.records.length && <p>No recorded running in this period.</p>}
            </div>
          )}
          {weeks.data?.nextCursor && (
            <button onClick={() => setCursor(weeks.data!.nextCursor!)}>Next weeks</button>
          )}
          <small>
            Full Monday–Sunday weeks intersecting the selected period. Lap roles are inferred from speed
            contrasts. Elapsed days describe the calendar, not sensor coverage.
          </small>
        </section>
      </div>
      <div role="tabpanel" aria-label="Performance" id="progress-bests" hidden={tab !== 'bests'}>
        <GoldenZone activities={activities} />
        <PowerEvidence activities={activities} open={open} />
      </div>
      <div role="tabpanel" aria-label="Comparisons" id="progress-comparisons" hidden={tab !== 'comparisons'}>
        <Comparisons range={range} open={open} activities={activities} />
      </div>
      <div role="tabpanel" aria-label="Recovery" id="progress-recovery" hidden={tab !== 'recovery'}>
        <Alignment range={range} activities={activities} />
        <FatigueEpisodes range={range} activities={activities} />
      </div>
    </>
  );
}
