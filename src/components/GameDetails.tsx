import { useEffect, useRef } from 'react';
import { Crown, History } from 'lucide-react';
import { ChessPieceSvg } from './ChessPieces';
import type { Color, TelemetryEntry } from '../engine';

interface SideProps {
  side: Color;
  mine: boolean;
  active: boolean;
  winner?: Color;
  inCheck: boolean;
  lastMove?: string;
}

export function PlayerRow({ side, mine, active, winner, inCheck, lastMove }: SideProps) {
  const won = side === winner;
  return (
    <div className={`player-row ${won ? 'is-winner' : active ? 'is-turn' : ''}`}>
      <span className="player-avatar"><ChessPieceSvg code={side === 'w' ? 'wK' : 'bK'} /></span>
      <strong>{mine ? 'You' : 'Opponent'}</strong>
      <span>{side === 'w' ? 'White' : 'Black'}</span>
      {lastMove && <span className="player-move">{lastMove}</span>}
      {won ? <span className="player-turn"><Crown size={14} /> Winner</span>
        : active && <span className={`player-turn ${inCheck ? 'in-check' : ''}`}>
          <i /> {inCheck ? 'In check' : 'To move'}
        </span>}
    </div>
  );
}

export function MoveHistory({
  moves,
  myColor,
  onSelectPly,
}: {
  moves: TelemetryEntry[];
  myColor?: Color;
  onSelectPly?: (plyIndex: number) => void;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const box = scroller.current;
    if (box) {
      box.scrollTop = box.scrollHeight;
      box.scrollLeft = box.scrollWidth;
    }
  }, [moves]);

  const rows: Array<{
    number: number;
    w?: { entry: TelemetryEntry; index: number };
    b?: { entry: TelemetryEntry; index: number };
  }> = [];
  for (let idx = 0; idx < moves.length; idx++) {
    const move = moves[idx];
    const previous = rows[rows.length - 1];
    if (move.side === 'b' && previous?.number === move.moveNumber && !previous.b) {
      previous.b = { entry: move, index: idx };
    } else {
      rows.push({ number: move.moveNumber, [move.side]: { entry: move, index: idx } });
    }
  }
  const latest = moves[moves.length - 1];
  return (
    <section className="move-history" aria-label="Move history">
      <h2><History size={16} /><span>Move history</span></h2>
      <div className="move-history-box">
        <div className="move-col-header" aria-hidden="true">
          <span className="move-col-num">#</span>
          <span className="move-col-side is-side-w">
            <i className="move-side-dot is-w" />
            <span>White</span>
            {myColor === 'w' && <em className="move-you-tag">You</em>}
          </span>
          <span className="move-col-side is-side-b">
            <i className="move-side-dot is-b" />
            <span>Black</span>
            {myColor === 'b' && <em className="move-you-tag">You</em>}
          </span>
        </div>
        <div className="move-scroll" ref={scroller}>
          {rows.length === 0 && <span className="empty-history">No moves yet</span>}
          {rows.map(row => (
            <div className="move-pair" key={(row.w ?? row.b)!.entry.id}>
              <span className="move-num">{row.number}.</span>
              {(['w', 'b'] as const).map(side => {
                const cell = row[side];
                if (!cell) {
                  return <strong key={side} className="move-empty">{side === 'w' ? '…' : ''}</strong>;
                }
                const sideClass = side === 'w' ? 'is-side-w' : 'is-side-b';
                const sideName = side === 'w' ? 'White' : 'Black';
                const isLatest = cell.entry === latest;
                return onSelectPly ? (
                  <button
                    key={side}
                    type="button"
                    className={`history-move-btn ${sideClass} ${isLatest ? 'latest' : ''}`}
                    onClick={() => onSelectPly(cell.index)}
                    title={`${sideName} move ${row.number}${side === 'w' ? '.' : '...'} ${cell.entry.san} — click to review`}
                  >
                    <i className={`move-side-dot is-${side}`} aria-hidden="true" />
                    <span>{cell.entry.san}</span>
                  </button>
                ) : (
                  <strong
                    key={side}
                    className={`history-move-chip ${sideClass} ${isLatest ? 'latest' : ''}`}
                  >
                    <i className={`move-side-dot is-${side}`} aria-hidden="true" />
                    <span>{cell.entry.san}</span>
                  </strong>
                );
              })}
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
