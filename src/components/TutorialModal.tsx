import { usePresence } from './usePresence';
import React, { useEffect, useRef, useState } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { windowsApp } from '../services/updates';
import { BookOpen, ChevronLeft, ChevronRight, ExternalLink, FolderOpen, KeyRound, Puzzle, Search, X } from 'lucide-react';
import { HelpTopics } from './HelpTopics';

interface TutorialModalProps {
  open: boolean;
  onClose: () => void;
}

const CARDS = [
  {
    title: '1. Pick Your Side & Elo Mode',
    body: 'Toggle White or Black in the top bar, then use the 1-tap Elo pill below the board to switch between <1000 Elo and 1000+ Elo. RyanEngine tunes Maia-2 human style, MultiPV 8 spread, streak breaking, and blunder guardrails automatically.',
    diagram: (
      <svg viewBox="0 0 280 110" className="tutorial-svg" aria-hidden="true">
        <rect x="8" y="12" width="264" height="36" rx="10" fill="#1e293b" stroke="#334155" />
        <text x="22" y="34" fill="#f8fafc" fontSize="12" fontWeight="700">RyanEngine</text>
        <rect x="112" y="20" width="54" height="20" rx="6" fill="#0ea5e9" />
        <text x="139" y="34" fill="#082f49" fontSize="10" fontWeight="700" textAnchor="middle">Float</text>
        <rect x="172" y="20" width="46" height="20" rx="6" fill="#10b981" />
        <text x="195" y="34" fill="#062118" fontSize="10" fontWeight="700" textAnchor="middle">White</text>
        <rect x="224" y="20" width="42" height="20" rx="6" fill="#334155" />
        <text x="245" y="34" fill="#f59e0b" fontSize="10" fontWeight="700" textAnchor="middle">⚡</text>

        <rect x="26" y="64" width="108" height="28" rx="9" fill="#1e293b" stroke="#334155" />
        <text x="80" y="82" fill="#cbd5e1" fontSize="11" fontWeight="600" textAnchor="middle">&lt;1000 Elo</text>
        <rect x="146" y="64" width="108" height="28" rx="9" fill="#10b981" fillOpacity="0.22" stroke="#10b981" />
        <text x="200" y="82" fill="#34d399" fontSize="11" fontWeight="700" textAnchor="middle">1000+ Elo</text>
      </svg>
    ),
  },
  {
    title: '2. PC Sync, Phone Sync & Float Mode',
    body: 'Tap Float in the top bar for a draggable Android mini-board & chess bubble (or Always-on-Top corner widget on Windows). In ⚙ Settings, choose Standalone, read-only PC LAN Sync, or on-device Phone Sync (127.0.0.1:8765) with optional Mobile Auto-Move.',
    diagram: (
      <svg viewBox="0 0 280 110" className="tutorial-svg" aria-hidden="true">
        <rect x="12" y="18" width="84" height="66" rx="8" fill="#1e293b" stroke="#475569" />
        <text x="54" y="45" fill="#f8fafc" fontSize="10.5" fontWeight="700" textAnchor="middle">PC or Phone</text>
        <text x="54" y="60" fill="#94a3b8" fontSize="9" textAnchor="middle">Browser Board</text>
        <text x="54" y="73" fill="#34d399" fontSize="8.5" textAnchor="middle">LAN / Localhost</text>

        <line x1="100" y1="51" x2="164" y2="51" stroke="#10b981" strokeWidth="2.5" strokeDasharray="5 4" />
        <polygon points="168,51 160,46 160,56" fill="#10b981" />
        <text x="134" y="41" fill="#34d399" fontSize="9" fontWeight="700" textAnchor="middle">Auto Sync</text>

        <rect x="174" y="14" width="94" height="76" rx="12" fill="#1e293b" stroke="#10b981" />
        <text x="221" y="42" fill="#f8fafc" fontSize="11" fontWeight="700" textAnchor="middle">Float Overlay</text>
        <text x="221" y="58" fill="#34d399" fontSize="9" textAnchor="middle">Mini-Board / Bubble</text>
        <text x="221" y="72" fill="#94a3b8" fontSize="8.5" textAnchor="middle">1-Tap Kill Switch</text>
      </svg>
    ),
  },
  {
    title: '3. 5-Min Blitz & ⚡ Low-Time Scramble',
    body: 'The ring shows a suggested thinking time. Move whenever you’re ready. When the clock runs low, tap ⚡ Low Time for quicker suggestions and automatic queen promotion. You can enable Smart One-Tap Move in Settings.',
    diagram: (
      <svg viewBox="0 0 280 110" className="tutorial-svg" aria-hidden="true">
        <rect x="20" y="18" width="240" height="44" rx="22" fill="#1e293b" stroke="#10b981" strokeWidth="1.5" />
        <circle cx="44" cy="40" r="13" fill="none" stroke="#334155" strokeWidth="3" />
        <circle cx="44" cy="40" r="13" fill="none" stroke="#10b981" strokeWidth="3" strokeDasharray="60 22" transform="rotate(-90 44 40)" />
        <text x="68" y="37" fill="#f8fafc" fontSize="12" fontWeight="700">Play Nf3 · Human 44%</text>
        <text x="68" y="51" fill="#94a3b8" fontSize="9.5">Balanced · 2.1s Human Pace Ring</text>

        <rect x="34" y="72" width="212" height="24" rx="8" fill="#f59e0b" fillOpacity="0.16" stroke="#f59e0b" strokeOpacity="0.5" />
        <text x="140" y="88" fill="#fbbf24" fontSize="10" fontWeight="700" textAnchor="middle">⚡ Low Time (&lt;45s): &lt;120ms · One-Tap ON</text>
      </svg>
    ),
  },
  {
    title: '4. Board Setup & Telemetry Tools',
    body: 'Open ⚙ Settings anytime for the full Board Editor (piece palette, FEN edit/copy, castling & turn toggles), custom Maia/Stockfish sliders, and Diagnostics Telemetry with one-click PGN + JSON export.',
    diagram: (
      <svg viewBox="0 0 280 110" className="tutorial-svg" aria-hidden="true">
        <rect x="16" y="16" width="116" height="78" rx="10" fill="#1e293b" stroke="#334155" />
        <text x="28" y="36" fill="#f8fafc" fontSize="10.5" fontWeight="700">Board Editor</text>
        <text x="28" y="53" fill="#94a3b8" fontSize="9">• K Q R B N P + Clear</text>
        <text x="28" y="67" fill="#94a3b8" fontSize="9">• Castling K Q k q</text>
        <text x="28" y="81" fill="#94a3b8" fontSize="9">• FEN Edit &amp; Copy</text>

        <rect x="148" y="16" width="116" height="78" rx="10" fill="#1e293b" stroke="#334155" />
        <text x="160" y="36" fill="#34d399" fontSize="10.5" fontWeight="700">Telemetry Log</text>
        <text x="160" y="53" fill="#94a3b8" fontSize="9">• Maia % &amp; SF Eval</text>
        <text x="160" y="67" fill="#94a3b8" fontSize="9">• Running Avg CPL</text>
        <text x="160" y="81" fill="#94a3b8" fontSize="9">• Export PGN + JSON</text>
      </svg>
    ),
  },
];

export const TutorialModal: React.FC<TutorialModalProps> = ({ open, onClose }) => {
  const [step, setStep] = useState(0);

  const [tab, setTab] = useState<'play' | 'sync' | 'token' | 'help'>('play');
  const [linkError, setLinkError] = useState(false);
  const [query, setQuery] = useState('');
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [open, onClose]);
  useEffect(() => {
    if (panel.current) panel.current.scrollTop = 0;
  }, [tab, step, open]);
  const [folder, setFolder] = useState('');
  if (!usePresence(open)) return null;

  const card = CARDS[step];
  const isLast = step === CARDS.length - 1;

  return (
    <div className="modal-backdrop" data-open={open} inert={!open} onClick={onClose}>
      <div
        className="modal-card tutorial-modal"
        ref={panel}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="RyanEngine Quick Guide"
      >
        <div className="modal-header">
          <div className="modal-title-group">
            <span className="tutorial-badge">Quick Guide</span>
            {tab === 'play' && <span className="tutorial-counter">
              {step + 1} / {CARDS.length}
            </span>}
          </div>
          <div className="inline-actions">
            <button type="button" className="link-btn" onClick={onClose}>
              {tab === 'play' ? 'Skip' : 'Done'}
            </button>
            <button type="button" className="icon-btn" onClick={onClose} aria-label="Close tutorial">
              <X size={18} />
            </button>
          </div>
        </div>

        <div className="guide-nav" role="group" aria-label="Guide sections">
          {([['play', 'How to play', BookOpen], ['sync', 'Connect extension', Puzzle],
            ['token', 'GitHub token', KeyRound], ['help', 'Troubleshooting', Search]] as const)
            .map(([id, label, Icon]) => (
              <button key={id} type="button" aria-pressed={tab === id} onClick={() => { setQuery(''); setTab(id); }}>
                <Icon size={15} /> {label}
              </button>
            ))}
        </div>
        {tab === 'help' ? <HelpTopics key={query} initialQuery={query} onToken={() => setTab('token')} /> : tab === 'token' ? <>
          <h3 className="tutorial-title">Get a fine-grained GitHub token</h3>
          <p className="modal-hint">Only needed for private updates. Both Maia models work offline without a token.</p>
          <button type="button" className="btn-primary guide-action" onClick={() => {
            setLinkError(false);
            if (isTauri()) void invoke('open_token_settings').catch(() => setLinkError(true));
            else window.open('https://github.com/settings/personal-access-tokens/new', '_blank', 'noopener,noreferrer');
          }}><ExternalLink size={16} /> Open GitHub token setup</button>
          {linkError && <p role="alert">Open GitHub in your browser and follow step 1.</p>}
          <ol className="setup-steps">
            <li>Sign in to GitHub with an account that can open <strong>CallMeRyanYT/RyanEngine</strong>. The button opens the creation form. To find it manually, go to Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token.</li>
            <li>Name it <strong>RyanEngine updates</strong> and set an expiration. Select <strong>CallMeRyanYT</strong> as Resource owner. If missing, see the access note below.</li>
            <li>Under Repository access, choose <strong>Only select repositories</strong> and select <strong>RyanEngine</strong>.</li>
            <li>Choose Add permissions → Repositories → <strong>Contents → Read-only</strong>. Leave the automatic Metadata access in place. No write access is needed.</li>
            <li>Generate the token and copy it immediately. In RyanEngine open Settings → Engine &amp; Sync → App Updates. Paste just the token in <strong>Private GitHub Token</strong> and press <strong>Test</strong>. Look for Connected and a version.</li>
          </ol>
          <details className="guide-answer"><summary>Owner or repository missing?</summary>
            <p>A fine-grained token cannot grant access you lack. A collaborator on another person's private repository may be unable to select its owner. Sign in with the correct account. If you can view Releases, download there manually. Otherwise ask the owner for access. Never use someone else's token.</p>
          </details>
          <p className="modal-hint">The app saves the token locally on this device. Clear the field to remove it here. If exposed, revoke it in GitHub immediately and create a replacement. Keep it out of screenshots, chat and the sync URL.</p>
          <button type="button" className="btn-secondary guide-action" onClick={() => { setQuery('Updates'); setTab('help'); }}>Troubleshoot updates</button>
        </> : tab === 'sync' ? <>
          <ol className="setup-steps">
            <li><strong>Get the extension on Windows.</strong> Open RyanEngine → ? → Connect extension.
              Select <strong>Open extension folder</strong> and copy the path from File Explorer.
              {windowsApp && <div>
                <button type="button" className="btn-secondary"
                  onClick={() => void invoke<string>('open_extension').then(setFolder).catch(() =>
                    setFolder('Use the extension ZIP from the v1.4.5 release. Unzip it before loading.'))}>
                  <FolderOpen size={15} /> Open extension folder
                </button>
                {folder && <p><code>{folder}</code></p>}
              </div>}
            </li>
            <li><strong>Load it once.</strong> Open <code>chrome://extensions</code> or <code>edge://extensions</code>.
              Turn on Developer mode, select <strong>Load unpacked</strong> and choose the folder containing <code>manifest.json</code>.</li>
            <li><strong>Start on PC.</strong> In Settings → PC Sync, choose This PC only or a network for your phone.
              Press <strong>Start PC sync</strong>. Refresh one Chess.com practice or analysis board. Look for Synced.</li>
            <li><strong>Pair Android.</strong> Use the same Wi-Fi or enable USB tethering or Bluetooth tethering and join
              its network on Windows. Refresh adapters before starting sync. Tap the QR icon in phone settings and scan the PC code.</li>
            <li><strong>Preview a reply.</strong> Enable Auto-preview my reply on each device. Browser moves always take priority.
              Use engine help only where permitted.</li>
          </ol>
          <p className="modal-hint">Still waiting? Check the extension is enabled, refresh the board tab, close extra boards
            and check that both devices are on the selected private network. Scan a fresh code after restarting sync.</p>
          <button type="button" className="btn-secondary guide-action" onClick={() => { setQuery('Sync'); setTab('help'); }}>Troubleshoot sync</button>
        </> : <>
        <div key={step} className="tutorial-diagram-wrap mt-12">{card.diagram}</div>

        <h3 className="tutorial-title">{card.title}</h3>
        <p className="tutorial-body">{card.body}</p>

        <div className="tutorial-dots">
          {CARDS.map((c, idx) => (
            <button
              key={c.title}
              type="button"
              className={`tutorial-dot ${idx === step ? 'is-active' : ''}`}
              onClick={() => setStep(idx)}
              aria-label={`Step ${idx + 1}`}
            />
          ))}
        </div>

        <div className="tutorial-footer">
          <button
            type="button"
            className="btn-secondary"
            onClick={() => setStep((s) => Math.max(0, s - 1))}
            disabled={step === 0}
          >
            <ChevronLeft size={16} /> Back
          </button>

          {isLast ? (
            <button type="button" className="btn-primary" onClick={onClose}>
              Start Playing
            </button>
          ) : (
            <button
              type="button"
              className="btn-primary"
              onClick={() => setStep((s) => Math.min(CARDS.length - 1, s + 1))}
            >
              Next <ChevronRight size={16} />
            </button>
          )}
        </div>
        </>}
      </div>
    </div>
  );
};
