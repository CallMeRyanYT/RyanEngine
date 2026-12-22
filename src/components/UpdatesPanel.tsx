import { useState } from 'react';
import { Download, FolderOpen, RefreshCw, ExternalLink } from 'lucide-react';
import { installedVersion, checkLatest, compareVersions, openReleases, windowsApp, androidDevice, downloadUpdate, showInstaller } from '../services/updates';

// Keep progress across tab switches and drawer closes. The one-time token
// stays in the form so unmounting it always drops the credential.
export function useUpdateStatus() {
  const [state, setState] = useState<{
    phase: 'idle' | 'checking' | 'available' | 'downloading' | 'saved' | 'browser' | 'failed';
    tag?: string;
    message?: string;
  }>({ phase: 'idle' });
  return { state, setState };
}

export function UpdatesPanel({ connected, viaRelay, update }: {
  connected: boolean;
  viaRelay: () => Promise<string | null>;
  update: ReturnType<typeof useUpdateStatus>;
}) {
  const [token, setToken] = useState('');
  const { state: { phase, tag, message }, setState } = update;
  const busy = phase === 'checking' || phase === 'downloading';
  const failed = phase === 'failed';
  const file = androidDevice ? 'Android APK' : 'Windows installer';

  async function check() {
    setState({ phase: 'checking', message: 'Checking GitHub…' });
    setToken('');
    try {
      const tag = await checkLatest(connected, viaRelay, token.trim());
      const diff = compareVersions(tag, installedVersion);
      if (diff > 0) {
        setState({ phase: 'available', tag, message: 'Update available · ' + tag });
      } else {
        setState({ phase: 'idle', message: diff === 0
          ? 'You’re up to date.' : `This build is newer than ${tag} on GitHub.` });
      }
    } catch (err) {
      setState({ phase: 'failed', message:
        err instanceof TypeError || (err instanceof Error && err.name === 'AbortError')
          ? 'Could not reach GitHub. Check your connection.'
          : err instanceof Error ? err.message : String(err) });
    }
  }

  async function download(browser = false) {
    if (!tag || busy) return;
    if (phase === 'saved') {
      try { await showInstaller(tag); }
      catch (error) { setState({ phase: 'failed', tag, message: String(error) }); }
      return;
    }
    setState({ phase: 'downloading', tag, message: 'Downloading ' + tag + '… You can close Settings.' });
    try {
      const result = await downloadUpdate(tag, browser);
      setState(result === 'saved'
        ? { phase: 'saved', tag, message: 'Verified and saved to Downloads. Open the installer to finish updating.' }
        : { phase: 'browser', tag, message: 'Download opened in your browser. Sign in to GitHub if needed, then open the downloaded file.' });
    } catch (error) {
      setState({ phase: 'failed', tag, message: String(error) });
    }
  }

  return <form className="panel-card" onSubmit={e => { e.preventDefault(); if (!busy) void check(); }}>
    <div className="panel-card__head">
      <h3>Updates</h3><span className="status-chip">v{installedVersion}</span>
    </div>
    <div className="button-row">
      <button type="submit" className="btn-primary flex-1" disabled={busy}>
        <RefreshCw size={14} /> {phase === 'checking' ? 'Checking…' : 'Check for updates'}
      </button>
      <button type="button" className="btn-secondary" disabled={busy} onClick={() => void openReleases().catch(() => {
        setState({ phase: 'failed', tag, message: 'Open github.com/CallMeRyanYT/RyanEngine/releases/latest in your browser.' });
      })}><ExternalLink size={14} /> GitHub</button>
    </div>
    <p role="status" className={failed ? 'alert-box is-warn mt-8' : 'field-hint'}>
      {message || (windowsApp ? 'Uses your PC’s GitHub CLI sign-in.' : connected
        ? 'Checks through the paired Windows app.' : 'Pair with Windows for private releases or open GitHub while signed in.')}
    </p>
    {tag && <div className="update-download">
      <button type="button" className="btn-primary" onClick={() => void download()}
        disabled={busy} aria-busy={phase === 'downloading'}>
        {phase === 'saved' ? <FolderOpen size={17} /> : <Download size={17} />}
        {phase === 'saved' ? 'Show in Downloads' : phase === 'downloading' ? 'Downloading…'
          : phase === 'failed' ? 'Retry download' : 'Download update'}
        <span>{tag}</span>
      </button>
      {phase === 'available' && <span className="field-hint">
        {file} · {windowsApp ? 'Saves to Downloads' : 'Sign in to GitHub in your browser'}
      </span>}
      {failed && windowsApp && <button type="button" className="btn-secondary"
        onClick={() => void download(true)}><ExternalLink size={14} /> Download in browser</button>}
    </div>}
    <details className="field-hint">
      <summary>Check directly with a GitHub token</summary>
      <p>Use read-only Contents access to RyanEngine. Sent to GitHub for this check only.</p>
      <input hidden readOnly type="text" autoComplete="username" value="GitHub" aria-label="Token provider" />
      <input type="password" autoComplete="one-time-code" value={token} aria-label="One-time GitHub token"
        className="text-input" placeholder="Token for one check" onChange={e => setToken(e.target.value)} />
    </details>
  </form>;
}
