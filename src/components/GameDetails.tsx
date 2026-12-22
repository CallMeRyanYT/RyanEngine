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

export function MoveHistory({ moves }: { moves: TelemetryEntry[] }) {
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const box = scroller.current;
    if (box) {
      box.scrollTop = box.scrollHeight;
      box.scrollLeft = box.scrollWidth;
    }
  }, [moves]);

  const rows: Array<{ number: number; w?: TelemetryEntry; b?: TelemetryEntry }> = [];
  for (const move of moves) {
    const previous = rows[rows.length - 1];
    if (move.side === 'b' && previous?.number === move.moveNumber && !previous.b) {
      previous.b = move;
    } else {
      rows.push({ number: move.moveNumber, [move.side]: move });
    }
  }
  const latest = moves[moves.length - 1];
  return (
    <section className="move-history" aria-label="Move history">
      <h2><History size={16} /><span>Move history</span></h2>
      <div className="move-scroll" ref={scroller}>
        {rows.length === 0 && <span className="empty-history">No moves yet</span>}
        {rows.map(row => (
          <div className="move-pair" key={(row.w ?? row.b)!.id}>
            <span>{row.number}.</span>
            {(['w', 'b'] as const).map(side => (
              <strong key={side} className={row[side] === latest ? 'latest' : ''}>
                {row[side]?.san ?? (side === 'w' ? '…' : '')}
              </strong>
            ))}
          </div>
        ))}
      </div>
    </section>
  );
}
