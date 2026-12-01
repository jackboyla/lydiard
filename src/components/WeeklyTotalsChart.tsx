import { useEffect, useMemo, useRef, useState } from 'react';
import type { EvidenceWeek } from '../data/deriveWeekly';

type ChartWeek = Pick<
  EvidenceWeek,
  'weekStart' | 'distanceKm' | 'durationSec' | 'durationHours' | 'elevationGainM' | 'activityCount'
> & { daysElapsed: number };

export type WeeklyTotalsMetric = 'time' | 'distance';

const FILL_ID = 'weekly-totals-fill';

export function WeeklyTotalsChart({
  weeks,
  metric,
  activeWeekId,
  onSelectWeek,
  onActivateWeek,
}: {
  weeks: ChartWeek[];
  metric: WeeklyTotalsMetric;
  activeWeekId: string | null;
  onSelectWeek: (weekId: string) => void;
  onActivateWeek: (weekId: string) => void;
}) {
  const shellRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const scrubbing = useRef(false);
  const travelled = useRef(0);
  const startX = useRef(0);
  const [width, setWidth] = useState(720);

  useEffect(() => {
    const shell = shellRef.current;
    if (!shell || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => {
      setWidth(Math.max(260, Math.round(entry.contentRect.width)));
    });
    observer.observe(shell);
    return () => observer.disconnect();
  }, [weeks.length]);

  const chart = useMemo(() => buildChart(weeks, metric, width), [weeks, metric, width]);
  const selected = weeks.find((week) => week.weekStart === activeWeekId) ?? weeks[weeks.length - 1];
  const selectedPoint = chart.points.find((point) => point.week.weekStart === selected?.weekStart);

  /** The week nearest a screen x, so a thumb anywhere over the plot tracks the line. */
  const weekAtClientX = (clientX: number): string | null => {
    const svg = svgRef.current;
    if (!svg || chart.points.length === 0) return null;
    const bounds = svg.getBoundingClientRect();
    if (bounds.width === 0) return null;
    const x = ((clientX - bounds.left) / bounds.width) * chart.width;
    let nearest = chart.points[0];
    for (const point of chart.points) {
      if (Math.abs(point.x - x) < Math.abs(nearest.x - x)) nearest = point;
    }
    return nearest.week.weekStart;
  };

  const trackTo = (clientX: number) => {
    const weekId = weekAtClientX(clientX);
    if (weekId && weekId !== selected?.weekStart) onSelectWeek(weekId);
  };

  if (!selected || chart.points.length === 0) {
    return (
      <div className="weekly-totals" role="status">
        <p className="weekly-totals-empty">No weeks in this range yet.</p>
      </div>
    );
  }

  return (
    <div className="weekly-totals">
      <div className="weekly-totals-summary" aria-live="polite">
        <h3>
          {formatWeekRange(selected.weekStart)}
          {selected.daysElapsed < 7 && (
            <small className="weekly-partial"> · {selected.daysElapsed} of 7 days elapsed</small>
          )}
        </h3>
        <div className="weekly-totals-stats">
          <div>
            <span>Distance</span>
            <strong>{selected.distanceKm == null ? '—' : selected.distanceKm.toFixed(2) + ' km'}</strong>
          </div>
          <div>
            <span>Time</span>
            <strong>{formatDuration(selected.durationSec)}</strong>
          </div>
          <div>
            <span>Elev Gain</span>
            <strong>
              {selected.elevationGainM == null
                ? '—'
                : Math.round(selected.elevationGainM).toLocaleString() + ' m'}
            </strong>
          </div>
        </div>
      </div>

      <div ref={shellRef} className="weekly-totals-chart-shell">
        <svg
          ref={svgRef}
          className="weekly-totals-chart"
          viewBox={`0 0 ${chart.width} ${chart.height}`}
          role="group"
          aria-label={`${weeks.length} weekly totals by ${metric === 'time' ? 'training time' : 'distance'}`}
        >
          <defs>
            <linearGradient id={FILL_ID} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" className="weekly-totals-fill-top" />
              <stop offset="100%" className="weekly-totals-fill-bottom" />
            </linearGradient>
          </defs>

          {chart.gridLines.map((line) => (
            <g key={line.ratio} className="weekly-totals-grid">
              <line x1={chart.left} y1={line.y} x2={chart.right} y2={line.y} />
              <text x={chart.right + 8} y={line.y + 4}>
                {line.label}
              </text>
            </g>
          ))}

          <path className="weekly-totals-area" d={chart.areaPath} fill={`url(#${FILL_ID})`} />
          <path className="weekly-totals-line" d={chart.linePath} />

          {selectedPoint && (
            <line
              className="weekly-totals-rule"
              x1={selectedPoint.x}
              y1={chart.top}
              x2={selectedPoint.x}
              y2={chart.bottom}
            />
          )}

          {chart.points.map(
            (point) =>
              point.y != null && (
                <circle
                  key={point.week.weekStart}
                  className="weekly-totals-dot"
                  cx={point.x}
                  cy={point.y}
                  r={4}
                />
              ),
          )}

          {selectedPoint?.y != null && (
            <>
              <circle className="weekly-totals-halo" cx={selectedPoint.x} cy={selectedPoint.y} r={11} />
              <circle
                className="weekly-totals-dot selected"
                cx={selectedPoint.x}
                cy={selectedPoint.y}
                r={5.5}
              />
            </>
          )}

          {chart.monthTicks.map((tick) => (
            <text key={tick.key} className="weekly-totals-month" x={tick.x} y={chart.bottom + 20}>
              {tick.label}
            </text>
          ))}

          {/* Keyboard and screen-reader access to each week. Pointers are handled by
              the scrub surface below so a thumb can slide across the whole plot. */}
          {chart.points.map((point) => (
            <rect
              key={`hit-${point.week.weekStart}`}
              className={`weekly-totals-hit${point.week.weekStart === selected.weekStart ? ' selected' : ''}`}
              x={point.x - chart.columnWidth / 2}
              y={chart.top}
              width={chart.columnWidth}
              height={chart.bottom - chart.top}
              role="button"
              tabIndex={0}
              aria-label={`${formatWeekRange(point.week.weekStart)}, ${formatWeekTotals(point.week)}, show weekly details`}
              onFocus={() => onSelectWeek(point.week.weekStart)}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' && event.key !== ' ') return;
                event.preventDefault();
                onActivateWeek(point.week.weekStart);
              }}
            >
              <title>{`${formatWeekRange(point.week.weekStart)} · ${formatWeekTotals(point.week)}`}</title>
            </rect>
          ))}

          <rect
            className="weekly-totals-surface"
            x={0}
            y={0}
            width={chart.width}
            height={chart.height}
            aria-hidden="true"
            onPointerDown={(event) => {
              scrubbing.current = true;
              travelled.current = 0;
              startX.current = event.clientX;
              event.currentTarget.setPointerCapture(event.pointerId);
              trackTo(event.clientX);
            }}
            onPointerMove={(event) => {
              if (scrubbing.current) {
                travelled.current = Math.max(travelled.current, Math.abs(event.clientX - startX.current));
                trackTo(event.clientX);
              } else if (event.pointerType === 'mouse') {
                trackTo(event.clientX);
              }
            }}
            onPointerUp={(event) => {
              if (!scrubbing.current) return;
              scrubbing.current = false;
              // A slide reads the weeks; only a tap in place opens its detail row.
              if (travelled.current > 8) return;
              const weekId = weekAtClientX(event.clientX);
              if (weekId) onActivateWeek(weekId);
            }}
            onPointerCancel={() => {
              scrubbing.current = false;
            }}
          />
        </svg>
      </div>
    </div>
  );
}

function buildChart(weeks: ChartWeek[], metric: WeeklyTotalsMetric, width: number) {
  const compact = width < 520;
  const height = compact ? 200 : 240;
  const left = 12;
  const right = width - (compact ? 54 : 64);
  const top = 16;
  const bottom = height - 30;
  const values = weeks.map((week) => (metric === 'distance' ? week.distanceKm : week.durationHours));
  const yMax = niceMax(Math.max(0, ...values.filter((value): value is number => value != null)));
  const start = Date.parse(weeks[0]?.weekStart ?? '');
  const weekOffset = (week: ChartWeek) => (Date.parse(week.weekStart) - start) / (7 * 86400000);
  const span = weeks.length ? weekOffset(weeks[weeks.length - 1]) : 0;
  const step = (right - left) / (span || 1);
  const y = (value: number) => bottom - (value / yMax) * (bottom - top);
  const points = weeks.map((week, index) => {
    const offset = weekOffset(week);
    const value = values[index];
    return {
      week,
      offset,
      x: round(span ? left + offset * step : (left + right) / 2),
      y: value == null ? null : round(y(value)),
    };
  });
  const lines: string[] = [];
  const areas: string[] = [];
  let firstX = 0;
  points.forEach((point, index) => {
    if (point.y == null) return;
    const previous = points[index - 1];
    if (
      previous?.y == null ||
      previous.offset !== point.offset - 1 ||
      previous.week.daysElapsed < 7 ||
      point.week.daysElapsed < 7
    ) {
      firstX = point.x;
      lines.push(`M ${point.x} ${point.y}`);
    } else {
      lines[lines.length - 1] += ` L ${point.x} ${point.y}`;
    }
    const next = points[index + 1];
    if (
      next?.y == null ||
      next.offset !== point.offset + 1 ||
      next.week.daysElapsed < 7 ||
      point.week.daysElapsed < 7
    )
      areas.push(`${lines[lines.length - 1]} L ${point.x} ${bottom} L ${firstX} ${bottom} Z`);
  });
  const linePath = lines.join(' ');
  const areaPath = areas.join(' ');

  return {
    width,
    height,
    left,
    right,
    top,
    bottom,
    points,
    linePath,
    areaPath,
    columnWidth: step,
    gridLines: [1, 0.5, 0].map((ratio) => ({
      ratio,
      y: round(y(yMax * ratio)),
      label: formatAxisValue(yMax * ratio, metric),
    })),
    monthTicks: buildMonthTicks(points, compact, left, right),
  };
}

/** One label per month, thinned on narrow screens so the ticks never collide. */
function buildMonthTicks(
  points: Array<{ week: ChartWeek; x: number }>,
  compact: boolean,
  left: number,
  right: number,
): Array<{ key: string; x: number; label: string }> {
  const starts = points.filter((point, index) => {
    if (index === 0) return true;
    return monthKey(point.week.weekStart) !== monthKey(points[index - 1].week.weekStart);
  });
  const interval = starts.length > (compact ? 5 : 9) ? Math.ceil(starts.length / (compact ? 5 : 9)) : 1;
  return starts
    .filter((_, index) => index % interval === 0)
    .map((point) => ({
      key: monthKey(point.week.weekStart),
      // Centred labels at either end would run off the plot, so hold them inside it.
      x: Math.min(Math.max(point.x, left + 14), right - 14),
      label: new Intl.DateTimeFormat('en-GB', { month: 'short', timeZone: 'UTC' })
        .format(weekDate(point.week.weekStart))
        .toUpperCase(),
    }));
}

function formatWeekTotals(week: ChartWeek): string {
  return `${week.distanceKm == null ? '—' : week.distanceKm.toFixed(1) + ' km'} · ${formatDuration(week.durationSec)} · ${week.activityCount} runs${week.daysElapsed < 7 ? ` · ${week.daysElapsed} of 7 days elapsed` : ''}`;
}

function formatDuration(seconds: number | null): string {
  if (seconds == null) return '—';
  const minutes = Math.round(seconds / 60);
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;
}

/** "6 – 12 Jul 2026", collapsing the repeated month or year where it reads cleanly. */
function formatWeekRange(weekId: string): string {
  const start = weekDate(weekId);
  const end = new Date(start.getTime() + 6 * 86_400_000);
  const day = (date: Date) => date.getUTCDate();
  const month = (date: Date) =>
    new Intl.DateTimeFormat('en-GB', { month: 'short', timeZone: 'UTC' }).format(date);
  const year = (date: Date) => date.getUTCFullYear();
  if (year(start) !== year(end)) {
    return `${day(start)} ${month(start)} ${year(start)} – ${day(end)} ${month(end)} ${year(end)}`;
  }
  if (month(start) !== month(end)) {
    return `${day(start)} ${month(start)} – ${day(end)} ${month(end)} ${year(end)}`;
  }
  return `${day(start)} – ${day(end)} ${month(end)} ${year(end)}`;
}

function formatAxisValue(value: number, metric: WeeklyTotalsMetric): string {
  if (metric === 'time') {
    return Number.isInteger(value) || value >= 10 ? `${Math.round(value)}h` : `${value.toFixed(1)}h`;
  }
  return `${Number(value.toPrecision(3))} km`;
}

function niceMax(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 1;
  const magnitude = 10 ** Math.floor(Math.log10(value));
  const scaled = value / magnitude;
  const nice = scaled <= 1 ? 1 : scaled <= 2 ? 2 : scaled <= 2.5 ? 2.5 : scaled <= 5 ? 5 : 10;
  return nice * magnitude;
}

function weekDate(weekId: string): Date {
  return new Date(`${weekId}T00:00:00Z`);
}

function monthKey(weekId: string): string {
  return weekId.slice(0, 7);
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}
