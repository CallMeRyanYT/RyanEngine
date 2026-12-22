import { useCallback, useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  ExternalLink,
  KeyRound,
  RefreshCw,
  ShieldCheck,
  X,
} from 'lucide-react';
import {
  androidDevice,
  checkAppUpdate,
  downloadAndInstallUpdate,
  formatBytesMb,
  formatUpdateError,
  installedVersion,
  loadAutoCheckEnabled,
  loadLastCheckedAt,
  loadSavedUpdateToken,
  loadSilentInstallWindows,
  openReleases,
  saveAutoCheckEnabled,
  saveLastCheckedAt,
  saveSilentInstallWindows,
  saveUpdateToken,
  windowsApp,
  type AppUpdateInfo,
  type UpdateProgressEvent,
} from '../services/updates';

export type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'verifying'
  | 'installing'
  | 'permission'
  | 'failed';

export interface UpdateState {
  phase: UpdatePhase;
  info: AppUpdateInfo | null;
  progress: UpdateProgressEvent | null;
  message: string;
  bannerDismissed: boolean;
  autoCheckOnStartup: boolean;
  silentInstallWindows: boolean;
  githubToken: string;
  lastCheckedAt: number | null;
  connectionStatus: 'untested' | 'ok' | 'error';
  connectionDetail: string;
}

export function useUpdateStatus() {
  const checkId = useRef(0);
  const [state, setState] = useState<UpdateState>(() => ({
    phase: 'idle',
    info: null,
    progress: null,
    message: '',
    bannerDismissed: false,
    autoCheckOnStartup: loadAutoCheckEnabled(),
    silentInstallWindows: loadSilentInstallWindows(),
    githubToken: loadSavedUpdateToken(),
    lastCheckedAt: loadLastCheckedAt(),
    connectionStatus: 'untested',
    connectionDetail: '',
  }));

  const setAutoCheck = useCallback((enabled: boolean) => {
    saveAutoCheckEnabled(enabled);
    setState((prev) => ({ ...prev, autoCheckOnStartup: enabled }));
  }, []);

  const setSilentInstall = useCallback((enabled: boolean) => {
    saveSilentInstallWindows(enabled);
    setState((prev) => ({ ...prev, silentInstallWindows: enabled }));
  }, []);

  const setGithubToken = useCallback((token: string) => {
    ++checkId.current;
    token = token.trim();
    saveUpdateToken(token);
    setState((prev) => ({
      ...prev,
      ...(['checking', 'failed'].includes(prev.phase) ? { phase: 'idle' as const, message: '' } : {}),
      githubToken: token,
      connectionStatus: 'untested',
      connectionDetail: '',
    }));
  }, []);

  const dismissBanner = useCallback(() => {
    setState((prev) => ({ ...prev, bannerDismissed: true }));
  }, []);

  const checkNow = useCallback(
    async (opts?: { silentStartup?: boolean; tokenOverride?: string }) => {
      const silentStartup = Boolean(opts?.silentStartup);
      if (silentStartup && checkId.current !== 0) return;
      const requestId = ++checkId.current;
      const activeToken = (opts?.tokenOverride ?? state.githubToken).trim();

      if (!silentStartup) {
        setState((prev) => ({
          ...prev,
          phase: 'checking',
          message: 'Checking GitHub Releases…',
        }));
      }

      try {
        const info = await checkAppUpdate(activeToken);
        if (requestId !== checkId.current) return;
        const now = Date.now();
        saveLastCheckedAt(now);

        if (info.hasUpdate) {
          setState((prev) => ({
            ...prev,
            phase: 'available',
            info,
            progress: null,
            bannerDismissed: false,
            lastCheckedAt: now,
            connectionStatus: 'ok',
            connectionDetail: `Connected · Latest ${info.latestVersion}`,
            message: `Update available: ${info.latestVersion}`,
          }));
        } else {
          setState((prev) => ({
            ...prev,
            phase: 'idle',
            info,
            progress: null,
            lastCheckedAt: now,
            connectionStatus: 'ok',
            connectionDetail: `Connected · Latest ${info.latestVersion}`,
            message: silentStartup ? prev.message : `You're up to date (v${installedVersion}).`,
          }));
        }
      } catch (err) {
        if (requestId !== checkId.current) return;
        const formatted = formatUpdateError(err, activeToken.length > 0);
        if (silentStartup) {
          // Never interrupt startup play with an error toast; record quietly for Settings
          setState((prev) => ({
            ...prev,
            connectionStatus: 'error',
            connectionDetail: formatted,
          }));
          return;
        }
        setState((prev) => ({
          ...prev,
          phase: 'failed',
          connectionStatus: 'error',
          connectionDetail: formatted,
          message: formatted,
        }));
      }
    },
    [state.githubToken]
  );

  const installNow = useCallback(async () => {
    const info = state.info;
    if (!info || !info.hasUpdate) return;
    if (
      state.phase === 'downloading' ||
      state.phase === 'verifying' ||
      state.phase === 'installing'
    ) {
      return;
    }

    setState((prev) => ({
      ...prev,
      phase: 'downloading',
      bannerDismissed: false,
      progress: {
        downloaded: 0,
        total: info.assetSize ?? 0,
        percent: 0,
        phase: 'downloading',
      },
      message: `Downloading ${info.latestVersion}…`,
    }));

    try {
      const outcome = await downloadAndInstallUpdate(info, {
        githubToken: state.githubToken,
        silentInstall: state.silentInstallWindows,
        onProgress: (progress) => {
          setState((prev) => ({
            ...prev,
            phase:
              progress.phase === 'verifying'
                ? 'verifying'
                : progress.phase === 'installing'
                ? 'installing'
                : 'downloading',
            progress,
            message:
              progress.phase === 'verifying'
                ? 'Verifying SHA-256…'
                : progress.phase === 'installing'
                ? windowsApp
                  ? 'Installing & Restarting…'
                  : 'Opening Android installer…'
                : progress.total > 0
                ? `Downloading ${formatBytesMb(progress.downloaded)} / ${formatBytesMb(progress.total)} — ${progress.percent}%`
                : `Downloading ${formatBytesMb(progress.downloaded)}…`,
          }));
        },
      });

      if (outcome.startsWith('PERMISSION_REQUIRED:')) {
        setState((prev) => ({
          ...prev,
          phase: 'permission',
          message: outcome.replace(/^PERMISSION_REQUIRED:\s*/, ''),
        }));
      } else if (outcome === 'INSTALL_PROMPTED') {
        setState((prev) => ({
          ...prev,
          phase: 'installing',
          message: 'Tap Update in the Android installer prompt to finish updating.',
        }));
      } else if (outcome === 'INSTALLING_WINDOWS') {
        setState((prev) => ({
          ...prev,
          phase: 'installing',
          message: 'Installing & Restarting RyanEngine…',
        }));
      } else if (outcome === 'BROWSER_FALLBACK') {
        setState((prev) => ({
          ...prev,
          phase: 'available',
          message: 'Download opened in your browser.',
        }));
      }
    } catch (err) {
      const formatted = formatUpdateError(err, state.githubToken.trim().length > 0);
      setState((prev) => ({
        ...prev,
        phase: 'failed',
        progress: null,
        message: formatted,
      }));
    }
  }, [state.info, state.phase, state.githubToken, state.silentInstallWindows]);

  // Automatic silent check 3 seconds after launch (never blocks chessboard or Blitz play)
  useEffect(() => {
    if (!state.autoCheckOnStartup) return;
    const timer = setTimeout(() => {
      void checkNow({ silentStartup: true });
    }, 3000);
    return () => clearTimeout(timer);
    // Run once on startup
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return {
    state,
    setState,
    checkNow,
    installNow,
    dismissBanner,
    setAutoCheck,
    setSilentInstall,
    setGithubToken,
  };
}

function summarizeReleaseNotes(raw: string): string {
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.replace(/^#+\s*/, '').replace(/^[-*]\s*/, '• ').trim())
    .filter((l) => l.length > 0 && !l.startsWith('RyanEngine v'));
  return lines.slice(0, 4).join('\n') || 'Includes latest engine, sync, and UI improvements.';
}

export function UpdateBanner({
  update,
}: {
  update: ReturnType<typeof useUpdateStatus>;
}) {
  const [expanded, setExpanded] = useState(false);
  const { state, installNow, dismissBanner } = update;
  const { phase, info, progress, message, bannerDismissed } = state;

  const isBusy = phase === 'downloading' || phase === 'verifying' || phase === 'installing';
  const showBanner =
    !bannerDismissed &&
    info?.hasUpdate &&
    (phase === 'available' ||
      phase === 'downloading' ||
      phase === 'verifying' ||
      phase === 'installing' ||
      phase === 'permission' ||
      phase === 'failed');

  if (!showBanner || !info) return null;

  const pct = progress?.percent ?? (phase === 'verifying' || phase === 'installing' ? 100 : 0);

  return (
    <div className="update-banner" role="status" aria-live="polite">
      <div className="update-banner__row">
        <div className="update-banner__info">
          <span className="update-banner__badge">{info.latestVersion} Ready</span>
          <span className="update-banner__text">
            {isBusy || phase === 'permission' || phase === 'failed'
              ? message
              : `${info.assetName ?? (androidDevice ? 'Android APK' : 'Windows Installer')}${
                  info.assetSize ? ` · ${formatBytesMb(info.assetSize)}` : ''
                }`}
          </span>
        </div>

        <div className="update-banner__actions">
          {!isBusy && (
            <button
              type="button"
              className="update-banner__cta"
              onClick={() => void installNow()}
            >
              <Download size={13} />
              <span>{phase === 'permission' ? 'Install Now' : phase === 'failed' ? 'Retry' : 'Update Now'}</span>
            </button>
          )}
          <button
            type="button"
            className="update-banner__icon-btn"
            onClick={() => setExpanded((v) => !v)}
            title={expanded ? 'Hide release notes' : 'Show release notes'}
            aria-label={expanded ? 'Hide release notes' : 'Show release notes'}
          >
            {expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          </button>
          {!isBusy && (
            <button
              type="button"
              className="update-banner__icon-btn"
              onClick={dismissBanner}
              title="Dismiss"
              aria-label="Dismiss update banner"
            >
              <X size={14} />
            </button>
          )}
        </div>
      </div>

      {isBusy && (
        <div className="update-banner__progress" aria-label="Update download progress">
          <div
            className={`update-banner__bar ${phase !== 'downloading' ? 'is-indeterminate' : ''}`}
            style={{ width: `${Math.max(4, pct)}%` }}
          />
        </div>
      )}

      {expanded && (
        <pre className="update-notes-preview">{summarizeReleaseNotes(info.releaseNotes)}</pre>
      )}
    </div>
  );
}

export function UpdatesPanel({
  update,
}: {
  connected?: boolean;
  viaRelay?: () => Promise<string | null>;
  update: ReturnType<typeof useUpdateStatus>;
}) {
  const { state, checkNow, installNow, setAutoCheck, setSilentInstall, setGithubToken } = update;
  const tokenInput = useRef<HTMLInputElement>(null);
  const {
    phase,
    info,
    progress,
    message,
    autoCheckOnStartup,
    silentInstallWindows,
    githubToken,
    lastCheckedAt,
    connectionStatus,
    connectionDetail,
  } = state;

  const busy =
    phase === 'checking' ||
    phase === 'downloading' ||
    phase === 'verifying' ||
    phase === 'installing';
  const failed = phase === 'failed' || phase === 'permission';

  return (
    <form
      className="panel-card"
      onSubmit={(e) => {
        e.preventDefault();
        if (!busy) void checkNow();
      }}
    >
      <div className="panel-card__head">
        <h3>App Updates</h3>
        <span className="status-chip">v{installedVersion}</span>
      </div>

      <div className="button-row">
        <button type="submit" className="btn-primary flex-1" disabled={busy}>
          <RefreshCw size={14} /> {phase === 'checking' ? 'Checking…' : 'Check Now'}
        </button>
        <button
          type="button"
          className="btn-secondary"
          disabled={busy}
          onClick={() =>
            void openReleases().catch(() => {
              /* fallback handled */
            })
          }
        >
          <ExternalLink size={14} /> GitHub
        </button>
      </div>

      {lastCheckedAt && (
        <p className="field-hint mt-6">
          Last checked: {new Date(lastCheckedAt).toLocaleTimeString()}
        </p>
      )}

      {message && (
        <p role="status" className={failed ? 'alert-box is-warn mt-8' : 'field-hint mt-8'}>
          {message}
        </p>
      )}

      {info?.hasUpdate && (
        <div className="update-download mt-8">
          <button
            type="button"
            className="btn-primary"
            onClick={() => void installNow()}
            disabled={busy}
            aria-busy={busy}
          >
            {phase === 'verifying' ? <ShieldCheck size={16} /> : <Download size={16} />}
            <span>
              {phase === 'downloading'
                ? `Downloading ${progress?.percent ?? 0}%`
                : phase === 'verifying'
                ? 'Verifying SHA-256…'
                : phase === 'installing'
                ? windowsApp
                  ? 'Installing & Restarting…'
                  : 'Opening Installer…'
                : phase === 'permission'
                ? 'Install Now'
                : `Update to ${info.latestVersion}`}
            </span>
          </button>

          {(phase === 'downloading' || phase === 'verifying' || phase === 'installing') && (
            <div className="update-banner__progress mt-6">
              <div
                className="update-banner__bar"
                style={{
                  width: `${Math.max(
                    4,
                    progress?.percent ?? (phase === 'downloading' ? 4 : 100)
                  )}%`,
                }}
              />
            </div>
          )}

          {info.releaseNotes && (
            <pre className="update-notes-preview mt-6">
              {summarizeReleaseNotes(info.releaseNotes)}
            </pre>
          )}
        </div>
      )}

      <div className="mt-12">
        <label className="toggle-row">
          <div>
            <strong>Auto-check on startup</strong>
            <span>Silently checks GitHub Releases 3s after launch</span>
          </div>
          <input
            type="checkbox"
            checked={autoCheckOnStartup}
            onChange={(e) => setAutoCheck(e.target.checked)}
          />
        </label>

        {windowsApp && (
          <label className="toggle-row mt-8">
            <div>
              <strong>Auto-install silently on Windows</strong>
              <span>Runs NSIS `/S` silently and relaunches RyanEngine automatically</span>
            </div>
            <input
              type="checkbox"
              checked={silentInstallWindows}
              onChange={(e) => setSilentInstall(e.target.checked)}
            />
          </label>
        )}
      </div>

      <div className="mt-12">
        <label className="field-label" htmlFor="update-gh-token">
          <KeyRound size={13} style={{ verticalAlign: '-2px', marginRight: 5 }} />
          Private GitHub Token (read-only Contents)
        </label>
        <div className="token-row">
          <input
            id="update-gh-token"
            ref={tokenInput}
            type="password"
            autoComplete="off"
            value={githubToken}
            className="text-input flex-1"
            placeholder="github_pat_... (stored locally)"
            onChange={(e) => setGithubToken(e.target.value)}
          />
          <button
            type="button"
            className="btn-secondary"
            disabled={busy}
            onClick={() => void checkNow({ tokenOverride: (tokenInput.current?.value ?? githubToken).trim() })}
          >
            Test
          </button>
        </div>
        {connectionStatus === 'ok' && (
          <p className="field-hint text-emerald mt-6">
            <CheckCircle2 size={12} style={{ verticalAlign: '-2px', marginRight: 4 }} />
            {connectionDetail}
          </p>
        )}
        {connectionStatus === 'error' && connectionDetail && (
          <p className="field-hint text-amber mt-6">{connectionDetail}</p>
        )}
      </div>
    </form>
  );
}
