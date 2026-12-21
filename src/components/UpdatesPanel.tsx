import { useState } from 'react';
import { RefreshCw, ExternalLink } from 'lucide-react';
import { installedVersion, checkLatest, compareVersions, openReleases, windowsApp } from '../services/updates';

export function UpdatesPanel({ connected, viaRelay }: {
  connected: boolean;
  viaRelay: () => Promise<string | null>;
}) {
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [failed, setFailed] = useState(false);

  async function check() {
    setBusy(true);
    setFailed(false);
    setStatus('');
    setToken('');
    try {
      const tag = await checkLatest(connected, viaRelay, token.trim());
      const diff = compareVersions(tag, installedVersion);
      setStatus(diff > 0 ? `Update available · ${tag}` : diff === 0
        ? 'You’re up to date.' : `This build is newer than ${tag} on GitHub.`);
    } catch (err) {
      setFailed(true);
      setStatus(err instanceof TypeError || (err instanceof Error && err.name === 'AbortError')
        ? 'Could not reach GitHub. Check your connection.'
        : err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return <section className="panel-card">
    <div className="panel-card__head">
      <h3>Updates</h3><span className="status-chip">v{installedVersion}</span>
    </div>
    <div className="button-row">
      <button type="button" className="btn-primary flex-1" onClick={check} disabled={busy}>
        <RefreshCw size={14} /> {busy ? 'Checking…' : 'Check for updates'}
      </button>
      <button type="button" className="btn-secondary" onClick={() => void openReleases().catch(() => {
        setFailed(true);
        setStatus('Open github.com/CallMeRyanYT/RyanEngine/releases/latest in your browser.');
      })}><ExternalLink size={14} /> GitHub</button>
    </div>
    <p role="status" className={failed ? 'alert-box is-warn mt-8' : 'field-hint'}>
      {status || (windowsApp ? 'Uses your PC’s GitHub CLI sign-in.' : connected
        ? 'Checks through the paired Windows app.' : 'Pair with Windows for private releases or open GitHub while signed in.')}
    </p>
    <details className="field-hint">
      <summary>Check directly with a GitHub token</summary>
      <p>Use read-only Contents access to RyanEngine. Sent to GitHub for this check only.</p>
      <input type="password" autoComplete="off" value={token} aria-label="One-time GitHub token"
        className="text-input" placeholder="Token for one check" onChange={e => setToken(e.target.value)} />
    </details>
  </section>;
}
