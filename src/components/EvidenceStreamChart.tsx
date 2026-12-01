import { GAP_PRESERVING_CHART, LEGACY_CHART_WARNING } from '../types';
import { useState } from 'react';
import { ResponsiveContainer, LineChart, Line, XAxis, YAxis, Tooltip, Brush, CartesianGrid } from 'recharts';
import type { ActivityDetail } from '../types';
import { clockTime } from './EvidenceShared';

const channels = {
  heartrate: 'Heart rate (bpm)',
  power: 'Power (W)',
  velocity: 'Pace (s/km)',
  cadence: 'Cadence (recorded units/min)',
  altitude: 'Elevation (m)',
  distanceM: 'Distance (m)',
} as const;
type Channel = keyof typeof channels;
export default function EvidenceStreamChart({ detail }: { detail: ActivityDetail }) {
  const streams = detail.streams;
  const times = streams?.timeSec;
  const keys = (Object.keys(channels) as Channel[]).filter(
    (k) => times?.length && streams?.[k]?.length === times.length && streams[k]?.some(Number.isFinite),
  );
  const [picked, setPicked] = useState<Channel>();
  const channel = picked && keys.includes(picked) ? picked : keys[0];
  if (!channel || !times || !streams) return <p>No time-aligned chart channels available.</p>;
  const points = times.flatMap((time, i) => {
    const value = streams[channel]?.[i];
    return Number.isFinite(time)
      ? [
          {
            time,
            value:
              value == null || !Number.isFinite(value)
                ? null
                : channel === 'velocity'
                  ? value > 0
                    ? 1000 / value
                    : null
                  : value,
          },
        ]
      : [];
  });
  return (
    <section>
      <h3>Workout chart</h3>
      {streams.chartMethod!==GAP_PRESERVING_CHART && <p>{LEGACY_CHART_WARNING}</p>}
      <label>
        Chart channel
        <select value={channel} onChange={(e) => setPicked(e.target.value as Channel)}>
          {keys.map((k) => (
            <option key={k} value={k}>
              {channels[k]}
            </option>
          ))}
        </select>
      </label>
      <div className="ev-chart">
        <ResponsiveContainer width="100%" height="100%">
          <LineChart data={points} margin={{ top: 12, right: 16, left: 0, bottom: 0 }}>
            <CartesianGrid stroke="#484b44" vertical={false} />
            <XAxis
              dataKey="time"
              type="number"
              domain={['dataMin', 'dataMax']}
              tickFormatter={clockTime}
              tick={{ fontSize: 11 }}
            />
            <YAxis domain={['auto', 'auto']} width={48} tick={{ fontSize: 11 }} />
            <Tooltip labelFormatter={(v) => 'Elapsed ' + clockTime(Number(v))} />
            <Line
              type="linear"
              name={channels[channel]}
              dataKey="value"
              stroke="#e0b56d"
              strokeWidth={2}
              dot={false}
              connectNulls={false}
              isAnimationActive={false}
            />
            <Brush dataKey="time" height={24} tickFormatter={clockTime} stroke="#777" fill="#222" />
          </LineChart>
        </ResponsiveContainer>
      </div>
      <small>
        Elapsed time · {points.length} stored display samples. Drag the handles to inspect a shorter interval.
        Original samples are available through the streams API where archived.
      </small>
    </section>
  );
}
