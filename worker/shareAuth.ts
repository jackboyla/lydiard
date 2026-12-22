import type { D1Database } from '@cloudflare/workers-types';
import type { Env } from './env';

export type AgentAuthScope = 'full' | 'read';

export interface LlmShareState {
  configured: boolean;
  enabled: boolean;
  token: string | null;
  createdAt: string | null;
  rotatedAt: string | null;
}

interface ShareTokenRow {
  token: string;
  enabled: number;
  created_at: string;
  rotated_at: string;
}

function constantTimeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  const maxLen = Math.max(ab.length, bb.length);
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < maxLen; i += 1) {
    diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

export function generateReadOnlyToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const encoded = btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  return `lyd_ro_${encoded}`;
}

export function extractAgentCredential(c: {
  req: { header: (name: string) => string | undefined; query: (name: string) => string | undefined };
}): string {
  const header = c.req.header('Authorization') ?? '';
  const bearer = /^Bearer\s+(.+)$/i.exec(header)?.[1]?.trim() ?? '';
  const queryKey = c.req.query('key') ?? c.req.query('token') ?? '';
  return bearer || queryKey.trim();
}

async function readShareRow(db: D1Database): Promise<ShareTokenRow | null> {
  try {
    return await db
      .prepare('SELECT token, enabled, created_at, rotated_at FROM llm_share_tokens WHERE id = 1')
      .first<ShareTokenRow>();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/no such table/i.test(message)) return null;
    throw error;
  }
}

export async function authenticateAgentKey(env: Env, provided: string): Promise<AgentAuthScope | null> {
  if (!provided) return null;
  const fullKey = env.AGENT_API_KEY?.trim();
  if (fullKey && constantTimeEqual(provided, fullKey)) {
    return 'full';
  }
  const envReadKey = env.READ_API_KEY?.trim();
  if (envReadKey && constantTimeEqual(provided, envReadKey)) {
    return 'read';
  }
  const stored = await readShareRow(env.lydiard);
  if (stored && stored.enabled === 1 && stored.token && constantTimeEqual(provided, stored.token)) {
    return 'read';
  }
  return null;
}

export async function getLlmShareState(env: Env): Promise<LlmShareState> {
  if (!env.SITE_PASSWORD) {
    return { configured: false, enabled: false, token: null, createdAt: null, rotatedAt: null };
  }
  const row = await readShareRow(env.lydiard);
  if (!row || row.enabled !== 1) {
    return {
      configured: true,
      enabled: false,
      token: null,
      createdAt: row?.created_at ?? null,
      rotatedAt: row?.rotated_at ?? null,
    };
  }
  return {
    configured: true,
    enabled: true,
    token: row.token,
    createdAt: row.created_at,
    rotatedAt: row.rotated_at,
  };
}

export async function enableLlmShare(env: Env): Promise<LlmShareState> {
  if (!env.SITE_PASSWORD) {
    throw new Error('Set SITE_PASSWORD before enabling LLM sharing.');
  }
  const existing = await readShareRow(env.lydiard);
  const now = new Date().toISOString();
  if (existing) {
    await env.lydiard
      .prepare('UPDATE llm_share_tokens SET enabled = 1 WHERE id = 1')
      .run();
    return {
      configured: true,
      enabled: true,
      token: existing.token,
      createdAt: existing.created_at,
      rotatedAt: existing.rotated_at,
    };
  }
  const token = generateReadOnlyToken();
  await env.lydiard
    .prepare(
      'INSERT INTO llm_share_tokens (id, token, enabled, created_at, rotated_at) VALUES (1, ?1, 1, ?2, ?2)',
    )
    .bind(token, now)
    .run();
  return { configured: true, enabled: true, token, createdAt: now, rotatedAt: now };
}

export async function disableLlmShare(env: Env): Promise<LlmShareState> {
  if (!env.SITE_PASSWORD) {
    throw new Error('Set SITE_PASSWORD before managing LLM sharing.');
  }
  const existing = await readShareRow(env.lydiard);
  if (existing) {
    await env.lydiard
      .prepare('UPDATE llm_share_tokens SET enabled = 0 WHERE id = 1')
      .run();
  }
  return {
    configured: true,
    enabled: false,
    token: null,
    createdAt: existing?.created_at ?? null,
    rotatedAt: existing?.rotated_at ?? null,
  };
}

export async function rotateLlmShare(env: Env): Promise<LlmShareState> {
  if (!env.SITE_PASSWORD) {
    throw new Error('Set SITE_PASSWORD before rotating LLM sharing.');
  }
  const existing = await readShareRow(env.lydiard);
  const now = new Date().toISOString();
  const token = generateReadOnlyToken();
  if (existing) {
    await env.lydiard
      .prepare('UPDATE llm_share_tokens SET token = ?1, enabled = 1, rotated_at = ?2 WHERE id = 1')
      .bind(token, now)
      .run();
    return { configured: true, enabled: true, token, createdAt: existing.created_at, rotatedAt: now };
  }
  await env.lydiard
    .prepare(
      'INSERT INTO llm_share_tokens (id, token, enabled, created_at, rotated_at) VALUES (1, ?1, 1, ?2, ?2)',
    )
    .bind(token, now)
    .run();
  return { configured: true, enabled: true, token, createdAt: now, rotatedAt: now };
}
