import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { QRCodeSVG } from 'qrcode.react';
import { QrCode, RefreshCw, Wifi } from 'lucide-react';
import { windowsApp } from '../services/updates';
import type { RelayConnectionState } from '../services/relayClient';

export interface SyncProps {
  relayUrl: string;
  onRelayUrlChange: (url: string) => void;
  relayStatus: RelayConnectionState;
  relayDetail?: string;
  receivedBoard: boolean;
  host: { url: string | null } | null;
  onStartHost: (address: string | null) => Promise<void>;
  onRelayConnect: (url: string) => void;
  onRelayDisconnect: () => Promise<void>;
  onOpenQrScanner: () => void;
  autoPreview: boolean;
  onAutoPreviewChange: (value: boolean) => void;
}

export function SyncPanel(props: SyncProps) {
  const { relayStatus, host, receivedBoard, autoPreview, onAutoPreviewChange } = props;
  const [adapters, setAdapters] = useState<[string,string][]>([]);
  const [address, setAddress] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const connected = relayStatus === 'connected';
  const active = relayStatus !== 'disconnected' || Boolean(host);

  async function run(action: () => Promise<void>) {
    setError('');
    setBusy(true);
    try { await action(); } catch (err) { setError(String(err)); }
    finally { setBusy(false); }
  }
  function refresh() {
    void run(async () => {
      const list = await invoke<[string,string][]>('interfaces');
      setAdapters(list);
      setAddress(prev => list.some(([,ip]) => ip === prev) ? prev : '');
    });
  }
  useEffect(() => { if (windowsApp) refresh(); }, []);

  const join = <>
    <div className="input-row mt-8">
      <input className="text-input" value={props.relayUrl} aria-label="PC relay URL"
        onChange={e => props.onRelayUrlChange(e.target.value)} placeholder="ws://192.168.1.50:8765"
        spellCheck={false} />
      <button type="button" className="btn-secondary icon-only" onClick={props.onOpenQrScanner}
        aria-label="Scan PC QR code" title="Scan PC QR code"><QrCode size={17} /></button>
    </div>
    <div className="button-row">
      <button type="button" className="btn-primary flex-1" onClick={() => props.onRelayConnect(props.relayUrl)}>
        Connect to PC
      </button>
    </div>
  </>;

  return <section className="panel-card">
    <div className="panel-card__head">
      <h3>PC board sync</h3>
      <span className={`status-chip is-${relayStatus}`}><Wifi size={13} />
        {connected ? receivedBoard ? 'Synced' : 'Waiting for board'
          : relayStatus === 'disconnected' ? 'Standalone' : relayStatus === 'connecting' ? 'Connecting' : 'Reconnecting'}
      </span>
    </div>
    {active ? <>
      {host?.url && <div className="pair-code">
        <QRCodeSVG value={host.url} size={148} marginSize={4} />
        <p className="field-hint">Scan on Android in PC board sync. Keep this link private.</p>
        <code>{host.url}</code>
      </div>}
      {connected && !receivedBoard && <p className="field-hint">Open one board tab on your PC and refresh it. See ? → Connect extension.</p>}
      <div className="button-row">
        <button type="button" className="btn-danger flex-1" disabled={busy} onClick={() => run(props.onRelayDisconnect)}>
          {host ? 'Stop PC sync' : 'Disconnect'}
        </button>
      </div>
      {props.relayDetail && <p className="field-hint">{props.relayDetail}</p>}
    </> : windowsApp ? <>
      <div className="input-row">
        <select className="text-input" aria-label="Share board over" value={address} onChange={e => setAddress(e.target.value)}>
          <option value="">This PC only</option>
          {adapters.map(([name,ip]) => <option value={ip} key={ip}>{name} · {ip}</option>)}
        </select>
        <button className="btn-secondary icon-only" type="button" aria-label="Refresh network adapters"
          disabled={busy} onClick={refresh}><RefreshCw size={15} /></button>
      </div>
      <div className="button-row">
        <button type="button" className="btn-primary flex-1" disabled={busy}
          onClick={() => run(() => props.onStartHost(address || null))}>
          {address ? 'Start PC sync & show QR' : 'Start PC sync'}
        </button>
      </div>
      <p className="field-hint">For Android, pick a trusted Wi-Fi, USB tethering or Bluetooth PAN adapter. See ? → Connect extension.</p>
      <details className="field-hint"><summary>Join another relay</summary>{join}</details>
    </> : <>
      <p className="field-hint">Scan the QR from Windows or paste its link. Use the same Wi-Fi, USB tethering or Bluetooth network.</p>
      {join}
    </>}
    {error && <p className="alert-box is-error">{error}</p>}
    <label className="toggle-row mt-8">
      <div><strong>Auto-preview my reply</strong>
        <span>Move the piece on this app’s board only. Your browser stays read-only.</span>
      </div>
      <input type="checkbox" checked={autoPreview} onChange={e => onAutoPreviewChange(e.target.checked)} />
    </label>
  </section>;
}
