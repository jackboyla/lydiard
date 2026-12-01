import { useEffect, useState } from 'react';
import { getJson } from '../data/api';

export function useRead<T>(path: string, revision = 0): { data?: T; error?: Error } {
  const [result, setResult] = useState<{ path: string; revision: number; data?: T; error?: Error }>();
  useEffect(() => {
    if (!path) return;
    let current = true;
    getJson<T>(path)
      .then((data) => {
        if (current) setResult({ path, revision, data });
      })
      .catch((error) => {
        if (current) setResult({ path, revision, error });
      });
    return () => {
      current = false;
    };
  }, [path, revision]);
  return result?.path === path && result.revision === revision ? result : {};
}

export function today() {
  const date = new Date();
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}

export function clockTime(seconds: number | null | undefined) {
  if (seconds == null || !Number.isFinite(seconds)) return '—';
  const total = Math.round(seconds);
  const hours = Math.floor(total / 3600);
  return [
    hours || null,
    hours ? String(Math.floor(total / 60) % 60).padStart(2, '0') : Math.floor(total / 60),
    String(total % 60).padStart(2, '0'),
  ]
    .filter((value) => value !== null)
    .join(':');
}

export function monthRange(month: string) {
  const end = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0));
  return 'from=' + month + '-01&to=' + end.toISOString().slice(0, 10);
}

export function ReadState({ error, waiting }: { error?: Error; waiting?: boolean }) {
  return error ? <p role="alert">{error.message}</p> : waiting ? <p role="status">Loading records…</p> : null;
}
