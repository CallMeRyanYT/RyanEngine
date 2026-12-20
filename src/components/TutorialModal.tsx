import React, { useState } from 'react';
import { ChevronLeft, ChevronRight, X } from 'lucide-react';

interface TutorialModalProps {
  open: boolean;
  onClose: () => void;
}

const CARDS = [
  {
    title: '1. Pick Your Side & Bracket',
    body: 'Toggle White or Black in the top bar, then tap the Bracket pill below the board (<1000 up to 1700–2000+) to match your opponent tier. RyanEngine tunes Maia-2 human style and Stockfish tactical guardrails automatically.',
    diagram: (
      <svg viewBox="0 0 280 110" className="tutorial-svg" aria-hidden="true">
        <rect x="8" y="12" width="264" height="36" rx="10" fill="#1e293b" stroke="#334155" />
        <text x="22" y="34" fill="#f8fafc" fontSize="12" fontWeight="700">RyanEngine</text>
        <rect x="122" y="20" width="64" height="20" rx="6" fill="#10b981" />
        <text x="154" y="34" fill="#062118" fontSize="10" fontWeight="700" textAnchor="middle">White / Black</text>
        <rect x="196" y="20" width="66" height="20" rx="6" fill="#334155" />
        <text x="229" y="34" fill="#f59e0b" fontSize="10" fontWeight="700" textAnchor="middle">⚡ Low Time</text>

        <rect x="20" y="64" width="54" height="28" rx="8" fill="#1e293b" stroke="#334155" />
        <text x="47" y="82" fill="#cbd5e1" fontSize="10" textAnchor="middle">&lt;1000</text>
        <rect x="82" y="64" width="64" height="28" rx="8" fill="#10b981" fillOpacity="0.2" stroke="#10b981" />
        <text x="114" y="82" fill="#34d399" fontSize="10" fontWeight="700" textAnchor="middle">1000–1400</text>
        <rect x="154" y="64" width="56" height="28" rx="8" fill="#1e293b" stroke="#334155" />
        <text x="182" y="82" fill="#cbd5e1" fontSize="10" textAnchor="middle">1400–1700</text>
        <rect x="218" y="64" width="46" height="28" rx="8" fill="#1e293b" stroke="#334155" />
        <text x="241" y="82" fill="#cbd5e1" fontSize="10" textAnchor="middle">2000+</text>
      </svg>
    ),
  },
  {
    title: '2. Live PC Sync vs. Standalone Phone',
    body: 'Connect to the silent LAN PC Relay (via Settings → Scan QR) to mirror your PC browser board automatically with zero PC overlays. Play your own different move anytime—RyanEngine cancels, tracks your move, and resumes seamlessly. Offline on phone? Use Standalone mode and enable Auto-Apply My Move to tap only opponent moves.',
    diagram: (
      <svg viewBox="0 0 280 110" className="tutorial-svg" aria-hidden="true">
        <rect x="14" y="20" width="90" height="62" rx="8" fill="#1e293b" stroke="#475569" />
        <text x="59" y="47" fill="#f8fafc" fontSize="11" fontWeight="700" textAnchor="middle">PC Browser</text>
        <text x="59" y="63" fill="#94a3b8" fontSize="9" textAnchor="middle">Read-Only Relay</text>

        <line x1="108" y1="51" x2="172" y2="51" stroke="#10b981" strokeWidth="2.5" strokeDasharray="5 4" />
        <polygon points="174,51 166,46 166,56" fill="#10b981" />
        <text x="140" y="41" fill="#34d399" fontSize="9" fontWeight="700" textAnchor="middle">LAN Wi-Fi</text>

        <rect x="180" y="14" width="84" height="76" rx="12" fill="#1e293b" stroke="#10b981" />
        <text x="222" y="45" fill="#f8fafc" fontSize="11" fontWeight="700" textAnchor="middle">RyanEngine</text>
        <text x="222" y="60" fill="#34d399" fontSize="9" textAnchor="middle">Green Arrow</text>
        <text x="222" y="73" fill="#94a3b8" fontSize="8.5" textAnchor="middle">Auto Deviation Sync</text>
      </svg>
    ),
  },
  {
    title: '3. 5-Min Blitz & ⚡ Low-Time Scramble',
    body: 'The subtle circular Human Pace Ring around the suggestion pill guides natural 5+0 rhythm without ever blocking you. Under 45 seconds, tap ⚡ Low Time for sub-120ms practical moves, Smart One-Tap Move, and Auto-Queen promotion.',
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

  if (!open) return null;

  const card = CARDS[step];
  const isLast = step === CARDS.length - 1;

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card tutorial-modal"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="RyanEngine Quick Guide"
      >
        <div className="modal-header">
          <div className="modal-title-group">
            <span className="tutorial-badge">Quick Guide</span>
            <span className="tutorial-counter">
              {step + 1} / {CARDS.length}
            </span>
          </div>
          <div className="inline-actions">
            <button type="button" className="link-btn" onClick={onClose}>
              Skip
            </button>
            <button type="button" className="icon-btn" onClick={onClose} aria-label="Close tutorial">
              <X size={18} />
            </button>
          </div>
        </div>

        <div className="tutorial-diagram-wrap">{card.diagram}</div>

        <h3 className="tutorial-title">{card.title}</h3>
        <p className="tutorial-body">{card.body}</p>

        <div className="tutorial-dots" aria-hidden="true">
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
      </div>
    </div>
  );
};
