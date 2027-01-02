import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { QRCodeSVG } from 'qrcode.react';
import {
  Check,
  Copy,
  Crosshair,
  Download,
  FlipVertical2,
  Globe,
  Hand,
  Laptop,
  QrCode,
  RefreshCw,
  ScanSearch,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Video,
  Wifi,
} from 'lucide-react';
import { windowsApp } from '../services/updates';
import type { RelayConnectionState } from '../services/relayClient';
import {
  checkAccessibilityEnabled,
  checkBoardCalibrated,
  exportPhoneWebConnector,
  fetchUserscriptText,
  isAndroidApp,
  openAccessibilitySettings,
  startBoardCalibration,
  type MobileAutoMoveMethod,
  type PhoneAppSyncState,
  type SyncHubMode,
} from '../services/nativeBridge';
import { getSyncStatusView } from '../services/syncStatus';

export interface SyncProps {
  syncMode: SyncHubMode;
  onSyncModeChange: (mode: SyncHubMode) => Promise<void>;
  relayUrl: string;
  onRelayUrlChange: (url: string) => void;
  relayStatus: RelayConnectionState;
  relayDetail?: string;
  receivedBoard: boolean;
  host: { url: string | null } | null;
  phoneRelayRunning: boolean;
  phoneAppState: PhoneAppSyncState;
  phoneAppDetail?: string;
  onStartHost: (address: string | null) => Promise<void>;
  onStartPhoneWebRelay: () => Promise<void>;
  onStartPhoneAppSync: () => Promise<void>;
  onStopPhoneAppSync: () => Promise<void>;
  onRescanPhoneAppBoard: () => Promise<void>;
  onFlipPhoneAppOrientation: () => Promise<void>;
  onResyncRestart: () => Promise<void>;
  onRelayConnect: (url: string) => void;
  onRelayDisconnect: () => Promise<void>;
  onOpenQrScanner: () => void;
  autoPreview: boolean;
  onAutoPreviewChange: (value: boolean) => void;
  // Phone Web Sync Mobile Auto-Move (Phone Mode ONLY — OFF by default)
  mobileAutoMoveEnabled: boolean;
  onMobileAutoMoveEnabledChange: (enabled: boolean) => void;
  mobileAutoMoveMethod: MobileAutoMoveMethod;
  onMobileAutoMoveMethodChange: (method: MobileAutoMoveMethod) => void;
  calibrationTick: number;
}

export function SyncPanel(props: SyncProps) {
  const {
    syncMode,
    onSyncModeChange,
    relayStatus,
    host,
    phoneRelayRunning,
    phoneAppState,
    phoneAppDetail,
    receivedBoard,
    autoPreview,
    onAutoPreviewChange,
    mobileAutoMoveEnabled,
    onMobileAutoMoveEnabledChange,
    mobileAutoMoveMethod,
    onMobileAutoMoveMethodChange,
    calibrationTick,
  } = props;

  const [adapters, setAdapters] = useState<[string, string][]>([]);
  const [address, setAddress] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [toast, setToast] = useState<string | null>(null);
  const [copiedScript, setCopiedScript] = useState(false);
  const [accessibilityEnabled, setAccessibilityEnabled] = useState(false);
  const [boardCalibrated, setBoardCalibrated] = useState(false);

  const connected = relayStatus === 'connected';
  const pcActive = syncMode === 'pc' && (relayStatus !== 'disconnected' || Boolean(host));
  const phoneWebActive =
    syncMode === 'phone-web' && (phoneRelayRunning || relayStatus !== 'disconnected');
  const phoneAppActive = syncMode === 'phone-app' && phoneAppState !== 'idle';
  const androidRuntime = isAndroidApp();
  const autoMoveArmed =
    (syncMode === 'phone-web' || syncMode === 'phone-app') && mobileAutoMoveEnabled;

  const syncView = getSyncStatusView({
    syncMode,
    relayStatus,
    receivedBoard,
    phoneRelayRunning,
    phoneAppState,
    hostActive: Boolean(host),
  });

  function showToast(msg: string) {
    setToast(msg);
    setTimeout(() => {
      setToast((prev) => (prev === msg ? null : prev));
    }, 3600);
  }

  async function run(action: () => Promise<void>) {
    setError('');
    setBusy(true);
    try {
      await action();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  function refreshAdapters() {
    void run(async () => {
      const list = await invoke<[string, string][]>('interfaces');
      setAdapters(list);
      setAddress((prev) => (list.some(([, ip]) => ip === prev) ? prev : ''));
    });
  }

  function refreshAndroidStatus() {
    if (!androidRuntime) return;
    void checkAccessibilityEnabled().then(setAccessibilityEnabled).catch(() => undefined);
    void checkBoardCalibrated().then(setBoardCalibrated).catch(() => undefined);
  }

  useEffect(() => {
    if (windowsApp) refreshAdapters();
  }, []);

  useEffect(() => {
    if (syncMode === 'phone-web' || syncMode === 'phone-app') {
      refreshAndroidStatus();
    }
  }, [syncMode, calibrationTick]);

  async function handleDownloadConnector(kind: 'xpi' | 'userscript') {
    await run(async () => {
      const savedPath = await exportPhoneWebConnector(kind);
      showToast(
        kind === 'xpi'
          ? `Saved Firefox Add-on to ${savedPath}`
          : `Saved Userscript to ${savedPath}`
      );
    });
  }

  async function handleCopyUserscript() {
    await run(async () => {
      const source = await fetchUserscriptText();
      await navigator.clipboard.writeText(source);
      setCopiedScript(true);
      showToast('Copied ryanengine-live-sync.user.js to clipboard — paste into Violentmonkey');
      setTimeout(() => setCopiedScript(false), 2200);
    });
  }

  const chipClass =
    syncMode === 'standalone'
      ? 'is-disconnected'
      : syncMode === 'phone-app'
      ? phoneAppState === 'live'
        ? 'is-connected'
        : phoneAppState === 'watching'
        ? 'is-connecting'
        : 'is-disconnected'
      : `is-${relayStatus}`;

  const pcJoinForm = (
    <>
      <div className="input-row mt-8">
        <input
          className="text-input"
          value={props.relayUrl}
          aria-label="PC relay URL"
          onChange={(e) => props.onRelayUrlChange(e.target.value)}
          placeholder="ws://192.168.1.50:8765"
          spellCheck={false}
        />
        <button
          type="button"
          className="btn-secondary icon-only"
          onClick={props.onOpenQrScanner}
          aria-label="Scan PC QR code"
          title="Scan PC QR code"
        >
          <QrCode size={17} />
        </button>
      </div>
      <div className="button-row">
        <button
          type="button"
          className="btn-primary flex-1"
          onClick={() => props.onRelayConnect(props.relayUrl)}
        >
          Connect to PC
        </button>
      </div>
    </>
  );

  return (
    <section className="panel-card">
      <div className="panel-card__head">
        <h3>Connection &amp; Sync Hub</h3>
        <span className={`status-chip ${chipClass}`}>
          <Wifi size={13} />
          {syncView.badgeLabel}
        </span>
      </div>

      {/* 4-Mode Sync Hub Switcher: Standalone | PC Sync | Phone Web | Phone App */}
      <div className="segmented-control sync-hub-tabs sync-hub-tabs--four" role="tablist" aria-label="Sync mode">
        <button
          type="button"
          role="tab"
          aria-selected={syncMode === 'standalone'}
          className={`seg-btn ${syncMode === 'standalone' ? 'is-active' : ''}`}
          disabled={busy}
          onClick={() => void run(() => onSyncModeChange('standalone'))}
        >
          <Hand size={13} /> Standalone
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={syncMode === 'pc'}
          className={`seg-btn ${syncMode === 'pc' ? 'is-active' : ''}`}
          disabled={busy}
          onClick={() => void run(() => onSyncModeChange('pc'))}
        >
          <Laptop size={13} /> PC Sync
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={syncMode === 'phone-web'}
          className={`seg-btn ${syncMode === 'phone-web' ? 'is-active' : ''}`}
          disabled={busy}
          onClick={() => void run(() => onSyncModeChange('phone-web'))}
        >
          <Globe size={13} /> Phone Web
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={syncMode === 'phone-app'}
          className={`seg-btn ${syncMode === 'phone-app' ? 'is-active' : ''}`}
          disabled={busy}
          onClick={() => void run(() => onSyncModeChange('phone-app'))}
        >
          <Smartphone size={13} /> Phone App
        </button>
      </div>

      {/* ==================== MODE 1: STANDALONE ==================== */}
      {syncMode === 'standalone' && (
        <div className="sync-hub-pane mt-8">
          <p className="field-hint">
            100% offline manual play with zero external connections. Tap or drag moves directly on
            the board, use <strong>Smart One-Tap Move</strong> for blitz speed, or enable{' '}
            <strong>Auto-Apply My Move</strong> below for Opponent-Only Tap Mode.
          </p>
        </div>
      )}

      {/* ==================== MODE 2: PC SYNC (LAN WI-FI) ==================== */}
      {syncMode === 'pc' && (
        <div className="sync-hub-pane mt-8">
          <div className="safety-strip is-safe">
            <ShieldCheck size={14} />
            <span>
              <strong>PC Zero-Automation:</strong> Strictly read-only mirror over LAN. Never moves
              your PC mouse or injects overlays.
            </span>
          </div>

          {pcActive ? (
            <>
              {host?.url && (
                <div className="pair-code mt-8">
                  <QRCodeSVG value={host.url} size={148} marginSize={4} />
                  <p className="field-hint">
                    Scan on Android inside Sync Hub → PC Sync. Keep this link private.
                  </p>
                  <code>{host.url}</code>
                </div>
              )}
              {connected && !receivedBoard && (
                <p className="field-hint mt-8">
                  Open one chess board tab on your PC and refresh it. See ? → Connect extension.
                </p>
              )}
              <div className="button-row mt-8">
                <button
                  type="button"
                  className="btn-secondary flex-1"
                  disabled={busy}
                  onClick={() => void run(props.onResyncRestart)}
                >
                  <RefreshCw size={14} /> Resync / Restart
                </button>
                <button
                  type="button"
                  className="btn-danger flex-1"
                  disabled={busy}
                  onClick={() => void run(props.onRelayDisconnect)}
                >
                  {host ? 'Stop PC Sync' : 'Disconnect'}
                </button>
              </div>
              {props.relayDetail && <p className="field-hint">{props.relayDetail}</p>}
            </>
          ) : windowsApp ? (
            <>
              <div className="input-row mt-8">
                <select
                  className="text-input"
                  aria-label="Share board over"
                  value={address}
                  onChange={(e) => setAddress(e.target.value)}
                >
                  <option value="">This PC only</option>
                  {adapters.map(([name, ip]) => (
                    <option value={ip} key={ip}>
                      {name} · {ip}
                    </option>
                  ))}
                </select>
                <button
                  className="btn-secondary icon-only"
                  type="button"
                  aria-label="Refresh network adapters"
                  disabled={busy}
                  onClick={refreshAdapters}
                >
                  <RefreshCw size={15} />
                </button>
              </div>
              <div className="button-row mt-8">
                <button
                  type="button"
                  className="btn-primary flex-1"
                  disabled={busy}
                  onClick={() => void run(() => props.onStartHost(address || null))}
                >
                  {address ? 'Start PC Sync & Show QR' : 'Start PC Sync'}
                </button>
              </div>
              <p className="field-hint mt-8">
                Pick a trusted Wi-Fi, USB tethering or Bluetooth PAN adapter to pair your phone.
              </p>
              <details className="field-hint mt-8">
                <summary>Join another PC relay</summary>
                {pcJoinForm}
              </details>
            </>
          ) : (
            <>
              <p className="field-hint mt-8">
                Scan the QR code from RyanEngine on Windows or paste the complete private link.
                Your phone remembers it for automatic reconnects.
              </p>
              {pcJoinForm}
            </>
          )}

          <label className="toggle-row mt-8">
            <div>
              <strong>Auto-preview my reply</strong>
              <span>Move the piece on this app’s board only. Your PC browser stays read-only.</span>
            </div>
            <input
              type="checkbox"
              checked={autoPreview}
              onChange={(e) => onAutoPreviewChange(e.target.checked)}
            />
          </label>
        </div>
      )}

      {/* ==================== MODE 3: PHONE WEB SYNC (LOCALHOST 127.0.0.1:8765) ==================== */}
      {syncMode === 'phone-web' && (
        <div className="sync-hub-pane mt-8">
          <div className={`safety-strip ${autoMoveArmed ? 'is-armed' : 'is-safe'}`}>
            {autoMoveArmed ? <ShieldAlert size={14} /> : <ShieldCheck size={14} />}
            <span>
              <strong>{syncView.badgeLabel}</strong> · Dual HTTP (<code>/sync</code>, <code>/ping</code>)
              + WebSocket on <code>127.0.0.1:8765</code> (zero PC needed, bypasses Chess.com CSP).
            </span>
          </div>

          <div className="button-row mt-8">
            {phoneWebActive ? (
              <>
                <button
                  type="button"
                  className="btn-secondary flex-1"
                  disabled={busy}
                  onClick={() => void run(props.onResyncRestart)}
                >
                  <RefreshCw size={14} /> Resync / Restart
                </button>
                <button
                  type="button"
                  className="btn-danger flex-1"
                  disabled={busy}
                  onClick={() => void run(props.onRelayDisconnect)}
                >
                  Stop (8765)
                </button>
              </>
            ) : (
              <button
                type="button"
                className="btn-primary flex-1"
                disabled={busy}
                onClick={() => void run(props.onStartPhoneWebRelay)}
              >
                Start Phone Web Sync (127.0.0.1:8765)
              </button>
            )}
          </div>
          {props.relayDetail && phoneWebActive && (
            <p className="field-hint mt-6">{props.relayDetail}</p>
          )}

          {/* Built-in Firefox Android .xpi + Violentmonkey .user.js Downloads Exporter */}
          <div className="connector-box mt-12">
            <h4>Firefox Android &amp; Violentmonkey Connectors</h4>
            <div className="connector-btn-stack mt-8">
              <button
                type="button"
                className="btn-primary"
                disabled={busy}
                onClick={() => void handleDownloadConnector('xpi')}
              >
                <Download size={14} /> Download Firefox Add-on (.xpi)
              </button>
              <button
                type="button"
                className="btn-secondary"
                disabled={busy}
                onClick={() => void handleDownloadConnector('userscript')}
              >
                <Download size={14} /> Download Userscript (.user.js)
              </button>
              <button
                type="button"
                className="btn-secondary"
                disabled={busy}
                onClick={() => void handleCopyUserscript()}
              >
                {copiedScript ? <Check size={14} /> : <Copy size={14} />}
                {copiedScript ? 'Copied Userscript!' : 'Copy Userscript'}
              </button>
            </div>
            <p className="field-hint mt-8">
              <strong>Standard Firefox Android:</strong> install <strong>Violentmonkey</strong> and
              tap <strong>Copy Userscript</strong> (or Download <code>.user.js</code>).{' '}
              <strong>Firefox Nightly</strong> (or AMO-signed builds) can install the{' '}
              <code>.xpi</code> directly via{' '}
              <em>Settings → Install extension from file</em>.
            </p>
          </div>

          <label className="toggle-row mt-8">
            <div>
              <strong>Auto-preview my reply</strong>
              <span>Preview your suggested move on RyanEngine’s board while playing in Firefox.</span>
            </div>
            <input
              type="checkbox"
              checked={autoPreview}
              onChange={(e) => onAutoPreviewChange(e.target.checked)}
            />
          </label>

          {/* Optional Mobile Auto-Move (Phone Sync Mode ONLY — OFF by default) */}
          <div className="automove-box mt-12">
            <label className="toggle-row">
              <div>
                <strong>Mobile Auto-Move (Phone Only)</strong>
                <span>
                  Off by default. Executes moves with natural human pace delay and cancels if you
                  touch the board first.
                </span>
              </div>
              <input
                type="checkbox"
                checked={mobileAutoMoveEnabled}
                onChange={(e) => onMobileAutoMoveEnabledChange(e.target.checked)}
              />
            </label>

            {mobileAutoMoveEnabled && (
              <div className="automove-methods mt-8">
                <div className="segmented-control">
                  <button
                    type="button"
                    className={`seg-btn ${
                      mobileAutoMoveMethod === 'browser-bridge' ? 'is-active' : ''
                    }`}
                    onClick={() => onMobileAutoMoveMethodChange('browser-bridge')}
                  >
                    Browser Bridge
                  </button>
                  <button
                    type="button"
                    className={`seg-btn ${
                      mobileAutoMoveMethod === 'accessibility-tapper' ? 'is-active' : ''
                    }`}
                    onClick={() => onMobileAutoMoveMethodChange('accessibility-tapper')}
                  >
                    Accessibility Tapper
                  </button>
                </div>

                {mobileAutoMoveMethod === 'browser-bridge' ? (
                  <p className="field-hint mt-8">
                    <strong>Web Chess:</strong> Sends chosen UCI moves over{' '}
                    <code>ws://127.0.0.1:8765</code> to the browser extension, waits the{' '}
                    <code>timing.ts</code> pace delay, and cancels immediately on touch.
                  </p>
                ) : (
                  <div className="accessibility-setup mt-8">
                    <p className="field-hint">
                      <strong>Native Android Chess Apps:</strong> Uses Android{' '}
                      <code>AccessibilityService</code> curved human drag gestures after 2-corner
                      calibration.
                    </p>
                    <div className="health-list mt-8">
                      <div className="health-row">
                        <span>Accessibility Service</span>
                        <strong className={accessibilityEnabled ? 'text-emerald' : 'text-amber'}>
                          {androidRuntime
                            ? accessibilityEnabled
                              ? 'Enabled'
                              : 'Not Enabled'
                            : 'Android Only'}
                        </strong>
                      </div>
                      <div className="health-row">
                        <span>2-Corner Board Box</span>
                        <strong className={boardCalibrated ? 'text-emerald' : 'text-amber'}>
                          {androidRuntime
                            ? boardCalibrated
                              ? 'Calibrated'
                              : 'Auto-Detect'
                            : 'Android Only'}
                        </strong>
                      </div>
                    </div>
                    <div className="button-row mt-8">
                      <button
                        type="button"
                        className="btn-secondary flex-1"
                        disabled={!androidRuntime}
                        onClick={() => {
                          void openAccessibilitySettings();
                          setTimeout(refreshAndroidStatus, 1500);
                        }}
                      >
                        Accessibility Settings
                      </button>
                      <button
                        type="button"
                        className="btn-primary flex-1"
                        disabled={!androidRuntime}
                        onClick={() => void startBoardCalibration()}
                      >
                        <Crosshair size={14} /> Set Board Box
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* ==================== MODE 4: PHONE APP SYNC (NATIVE CHESS.COM VIA MEDIAPROJECTION) ==================== */}
      {syncMode === 'phone-app' && (
        <div className="sync-hub-pane mt-8">
          <div className={`safety-strip ${phoneAppActive ? 'is-safe' : ''}`}>
            <Video size={14} />
            <span>
              <strong>{syncView.badgeLabel}</strong> · Reads the native{' '}
              <strong>Chess.com Android app</strong> on-device via Android{' '}
              <code>MediaProjection</code> (~1.8 FPS, theme-agnostic, legal-move verified).
            </span>
          </div>

          <p className="field-hint mt-8">
            Tap <strong>Start Capture</strong> and pick either the <strong>Chess.com</strong> app
            directly (Android 14+ single-app capture) or <strong>Entire screen</strong>, then tap{' '}
            <strong>Float</strong> in the header to keep RyanEngine over your game.
          </p>

          <div className="button-row mt-8">
            {phoneAppActive ? (
              <>
                <button
                  type="button"
                  className="btn-secondary flex-1"
                  disabled={busy}
                  onClick={() => void run(props.onResyncRestart)}
                >
                  <RefreshCw size={14} /> Resync / Restart
                </button>
                <button
                  type="button"
                  className="btn-danger flex-1"
                  disabled={busy}
                  onClick={() => void run(props.onStopPhoneAppSync)}
                >
                  Stop Capture
                </button>
              </>
            ) : (
              <button
                type="button"
                className="btn-primary flex-1"
                disabled={busy || !androidRuntime}
                onClick={() => void run(props.onStartPhoneAppSync)}
              >
                <Video size={14} /> {androidRuntime ? 'Start Capture' : 'Start Capture (Android Only)'}
              </button>
            )}
          </div>

          <div className="button-row mt-8">
            <button
              type="button"
              className="btn-secondary flex-1"
              disabled={busy || !phoneAppActive}
              onClick={() => void run(props.onRescanPhoneAppBoard)}
            >
              <ScanSearch size={14} /> Rescan Board
            </button>
            <button
              type="button"
              className="btn-secondary flex-1"
              disabled={busy || !phoneAppActive}
              onClick={() => void run(props.onFlipPhoneAppOrientation)}
            >
              <FlipVertical2 size={14} /> Flip Side
            </button>
            <button
              type="button"
              className="btn-secondary flex-1"
              disabled={busy || !androidRuntime}
              onClick={() => void startBoardCalibration()}
              title="Optional 2-corner fallback if an unusual theme hides grid lines"
            >
              <Crosshair size={14} /> Set Board Box
            </button>
          </div>

          <div className="health-list mt-8">
            <div className="health-row">
              <span>Board Region</span>
              <strong className={boardCalibrated ? 'text-emerald' : undefined}>
                {boardCalibrated ? 'Custom Box Saved' : 'Auto 8×8 Grid Detect'}
              </strong>
            </div>
            {phoneAppDetail && (
              <div className="health-row">
                <span>Capture Status</span>
                <strong>{phoneAppDetail}</strong>
              </div>
            )}
          </div>

          <label className="toggle-row mt-8">
            <div>
              <strong>Auto-preview my reply</strong>
              <span>Preview your suggested move on RyanEngine’s board while playing.</span>
            </div>
            <input
              type="checkbox"
              checked={autoPreview}
              onChange={(e) => onAutoPreviewChange(e.target.checked)}
            />
          </label>
        </div>
      )}

      {toast && <p className="alert-box is-success mt-8" role="status">{toast}</p>}
      {error && <p className="alert-box is-error mt-8" role="alert">{error}</p>}
    </section>
  );
}
