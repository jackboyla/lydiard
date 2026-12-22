import { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, Copy, Download, Eye, EyeOff, KeyRound, RefreshCw, Share2, ShieldOff, X } from 'lucide-react';
import {
  disableLlmShare,
  downloadLlmHistory,
  enableLlmShare,
  getLlmShare,
  rotateLlmShare,
  type LlmShareState,
} from '../data/api';

interface LlmShareControlProps {
  onOpen?: () => void;
}

function shareOrigin(): string {
  const configured = ((import.meta.env.VITE_API_BASE as string | undefined) ?? '').trim().replace(/\/$/, '');
  return configured || window.location.origin;
}

function buildLlmPrompt(origin: string, token: string): string {
  return [
    'Please inspect my complete running and training history in Lydiard and give grounded coaching advice.',
    '',
    `Base URL: ${origin}`,
    `Read-only API key: ${token}`,
    'Auth: send `Authorization: Bearer <API key>` (preferred) or append `?key=<API key>` on GET requests.',
    '',
    'Start here:',
    `- Full training history (all years, runs, weekly totals, personal bests, recovery, check-ins, day notes, gym): ${origin}/api/agent/full-history?key=${token}`,
    `- Compact recent brief + all-year rollups: ${origin}/api/agent/brief?key=${token}`,
    `- Full API & MCP guide: ${origin}/llms.txt`,
    `- MCP endpoint (Streamable HTTP, Bearer auth): ${origin}/mcp`,
    '',
    'For specific workouts, inspect `/api/agent/activities/{id}`, `/api/agent/activities/{id}/laps`, and `/api/agent/activities/{id}/streams` before drawing conclusions about reps or pacing drift. Cite dates and activity IDs, and treat missing fields as unknown.',
    '',
    'My question: ',
  ].join('\n');
}

async function copyText(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to legacy selection copy.
    }
  }
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  const ok = document.execCommand('copy');
  area.remove();
  return ok;
}

export function LlmShareControl({ onOpen }: LlmShareControlProps) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [state, setState] = useState<LlmShareState | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [copiedField, setCopiedField] = useState<string | null>(null);

  const loadState = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      setState(await getLlmShare());
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load LLM sharing settings.');
    } finally {
      setLoading(false);
    }
  }, []);

  const openModal = () => {
    onOpen?.();
    setOpen(true);
    setNotice('');
    setShowKey(false);
    void loadState();
  };

  const closeModal = useCallback(() => {
    setOpen(false);
    setShowKey(false);
  }, []);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closeModal();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, closeModal]);

  const handleCopy = async (field: string, value: string, label: string) => {
    const ok = await copyText(value);
    if (!ok) {
      setError('Could not copy to clipboard.');
      return;
    }
    setCopiedField(field);
    setNotice(`${label} copied.`);
    window.setTimeout(() => {
      setCopiedField((current) => (current === field ? null : current));
    }, 2200);
  };

  const handleEnable = async () => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const next = await enableLlmShare();
      setState(next);
      setNotice('Read-only sharing enabled.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not enable sharing.');
    } finally {
      setBusy(false);
    }
  };

  const handleDisable = async () => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const next = await disableLlmShare();
      setState(next);
      setShowKey(false);
      setNotice('Sharing turned off. The previous key no longer works.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not turn off sharing.');
    } finally {
      setBusy(false);
    }
  };

  const handleRotate = async () => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const next = await rotateLlmShare();
      setState(next);
      setNotice('New read-only key created. The old key has been revoked.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not rotate the key.');
    } finally {
      setBusy(false);
    }
  };

  const handleDownload = async () => {
    setDownloading(true);
    setError('');
    setNotice('');
    try {
      const result = await downloadLlmHistory();
      setNotice(`Downloaded ${result.filename} (${Math.round(result.bytes / 1024)} KB).`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not download history.');
    } finally {
      setDownloading(false);
    }
  };

  const origin = shareOrigin();
  const mcpUrl = `${origin}/mcp`;
  const fullHistoryUrl = `${origin}/api/agent/full-history`;
  const openApiUrl = `${origin}/openapi.json`;
  const token = state?.token ?? '';

  return (
    <>
      <button className="utility-menu-button" type="button" onClick={openModal}>
        <Share2 size={16} aria-hidden="true" /> Share with an LLM
      </button>

      {open && createPortal(
        <div
          className="llm-share-backdrop"
          role="presentation"
          onClick={(event) => {
            if (event.target === event.currentTarget) closeModal();
          }}
        >
          <div
            className="llm-share-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="llm-share-title"
          >
            <header className="llm-share-header">
              <div>
                <h2 id="llm-share-title">Share with an LLM</h2>
                <p>Give any LLM read-only access to your entire training history via URL, MCP, or a Markdown export.</p>
              </div>
              <button type="button" className="icon-button" aria-label="Close" onClick={closeModal}>
                <X size={18} aria-hidden="true" />
              </button>
            </header>

            {error && (
              <div className="llm-share-alert error" role="alert">
                {error}
              </div>
            )}
            {notice && !error && (
              <div className="llm-share-alert ok" role="status">
                {notice}
              </div>
            )}

            {loading ? (
              <p className="llm-share-muted">Loading sharing settings…</p>
            ) : !state?.configured ? (
              <p className="llm-share-muted">
                Set <code>SITE_PASSWORD</code> on your Worker before enabling remote API-key sharing. You can still download your full history below.
              </p>
            ) : !state.enabled ? (
              <div className="llm-share-off">
                <p>
                  Turning this on creates a revocable <strong>read-only</strong> API key. It lets Claude, ChatGPT, Gemini, Codex, or any tool-using LLM read all runs, laps, streams, recovery, check-ins, notes, and gym sessions — without permission to edit anything.
                </p>
                <button
                  type="button"
                  className="llm-share-primary"
                  disabled={busy}
                  onClick={() => void handleEnable()}
                >
                  <KeyRound size={16} aria-hidden="true" />
                  {busy ? 'Enabling…' : 'Enable read-only sharing'}
                </button>
              </div>
            ) : (
              <div className="llm-share-on">
                <div className="llm-share-status-row">
                  <span className="llm-share-pill">
                    <Check size={14} aria-hidden="true" /> Read-only sharing on
                  </span>
                  {state.rotatedAt && (
                    <small>Key updated {state.rotatedAt.slice(0, 10)}</small>
                  )}
                </div>

                <button
                  type="button"
                  className="llm-share-primary"
                  onClick={() => void handleCopy('prompt', buildLlmPrompt(origin, token), 'LLM prompt')}
                >
                  {copiedField === 'prompt' ? <Check size={16} aria-hidden="true" /> : <Copy size={16} aria-hidden="true" />}
                  {copiedField === 'prompt' ? 'Prompt copied' : 'Copy prompt for any LLM (URL + key)'}
                </button>

                <div className="llm-share-fields">
                  <div className="llm-share-field">
                    <label htmlFor="llm-share-key">Read-only API key</label>
                    <div className="llm-share-input-row">
                      <input
                        id="llm-share-key"
                        type={showKey ? 'text' : 'password'}
                        readOnly
                        value={token}
                        aria-label="Read-only API key"
                      />
                      <button
                        type="button"
                        className="llm-share-mini"
                        aria-label={showKey ? 'Hide API key' : 'Show API key'}
                        onClick={() => setShowKey((v) => !v)}
                      >
                        {showKey ? <EyeOff size={15} aria-hidden="true" /> : <Eye size={15} aria-hidden="true" />}
                      </button>
                      <button
                        type="button"
                        className="llm-share-mini"
                        onClick={() => void handleCopy('key', token, 'API key')}
                      >
                        {copiedField === 'key' ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}
                        <span>Copy</span>
                      </button>
                    </div>
                  </div>

                  <div className="llm-share-field">
                    <label htmlFor="llm-share-mcp">MCP URL (Claude, ChatGPT, Codex, Cursor)</label>
                    <div className="llm-share-input-row">
                      <input id="llm-share-mcp" type="text" readOnly value={mcpUrl} />
                      <button
                        type="button"
                        className="llm-share-mini"
                        onClick={() => void handleCopy('mcp', mcpUrl, 'MCP URL')}
                      >
                        {copiedField === 'mcp' ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}
                        <span>Copy</span>
                      </button>
                    </div>
                  </div>

                  <div className="llm-share-field">
                    <label htmlFor="llm-share-history">Full history URL (REST, Bearer or ?key=)</label>
                    <div className="llm-share-input-row">
                      <input id="llm-share-history" type="text" readOnly value={fullHistoryUrl} />
                      <button
                        type="button"
                        className="llm-share-mini"
                        onClick={() => void handleCopy('history', fullHistoryUrl, 'Full history URL')}
                      >
                        {copiedField === 'history' ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}
                        <span>Copy</span>
                      </button>
                    </div>
                  </div>

                  <div className="llm-share-field">
                    <label htmlFor="llm-share-openapi">OpenAPI schema (Custom GPT Actions)</label>
                    <div className="llm-share-input-row">
                      <input id="llm-share-openapi" type="text" readOnly value={openApiUrl} />
                      <button
                        type="button"
                        className="llm-share-mini"
                        onClick={() => void handleCopy('openapi', openApiUrl, 'OpenAPI URL')}
                      >
                        {copiedField === 'openapi' ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}
                        <span>Copy</span>
                      </button>
                    </div>
                  </div>
                </div>

                <div className="llm-share-manage">
                  <button type="button" className="llm-share-secondary" disabled={busy} onClick={() => void handleRotate()}>
                    <RefreshCw size={15} aria-hidden="true" /> Rotate key
                  </button>
                  <button type="button" className="llm-share-danger" disabled={busy} onClick={() => void handleDisable()}>
                    <ShieldOff size={15} aria-hidden="true" /> Turn off sharing
                  </button>
                </div>
              </div>
            )}

            <footer className="llm-share-footer">
              <button
                type="button"
                className="llm-share-secondary"
                disabled={downloading}
                onClick={() => void handleDownload()}
              >
                <Download size={15} aria-hidden="true" />
                {downloading ? 'Preparing export…' : 'Download entire history (.md)'}
              </button>
              <small>Works with any chat that accepts file uploads, even without web access.</small>
            </footer>
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}
