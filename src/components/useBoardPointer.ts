import { useLayoutEffect, useRef, type PointerEvent, type RefObject } from 'react';
import type { Square } from 'chess.js';
import type { Color } from '../engine';

interface Press {
  id: number;
  from: Square;
  origin: HTMLElement;
  x: number;
  y: number;
  touch: boolean;
  bounds: DOMRect;
  moved: boolean;
  dragging: boolean;
  hover: HTMLElement | null;
}

export function hitSquare(x: number, y: number, rect: DOMRect, orientation: Color): Square | null {
  const col = Math.floor(8 * (x - rect.left) / rect.width);
  const row = Math.floor(8 * (y - rect.top) / rect.height);
  if (!(col >= 0 && col < 8 && row >= 0 && row < 8)) return null;
  return (orientation === 'w' ? 'abcdefgh'[col] + (8 - row) : 'hgfedcba'[col] + (1 + row)) as Square;
}

export const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
export const spring = 'cubic-bezier(.2,.86,.26,1.08)';

interface Options {
  board: RefObject<HTMLDivElement | null>;
  position: string;
  orientation: Color;
  blocked: boolean;
  fast: boolean;
  canDrag: (sq: Square) => boolean;
  select: (sq: Square | null) => void;
  tap: (sq: Square) => void;
  drop: (from: Square, to: Square) => boolean;
}

// Only selection and a completed move enter React. The captured pointer owns
// the overlay and the two transient square attributes until release.
export function useBoardPointer({ board, position, orientation, blocked, fast, canDrag, select, tap, drop }: Options) {
  const press = useRef<Press | null>(null);
  const overlay = useRef<HTMLDivElement>(null);
  const returning = useRef<Animation | null>(null);

  function clearLift() {
    returning.current?.cancel();
    returning.current = null;
    overlay.current?.replaceChildren();
    board.current?.querySelector('[data-lifted]')?.removeAttribute('data-lifted');
  }

  function finish(p: Press, rebound: boolean) {
    press.current = null;
    if (board.current?.hasPointerCapture(p.id)) board.current.releasePointerCapture(p.id);
    p.hover?.removeAttribute('data-hover');
    if (!p.dragging) return;
    const layer = overlay.current;
    if (!layer || !rebound || reducedMotion()) {
      clearLift();
      return;
    }
    const { left, top } = p.origin.getBoundingClientRect();
    const animation = layer.animate([
      { transform: layer.style.transform },
      { transform: `translate3d(${left}px,${top}px,0) scale(1)` },
    ], { duration: fast ? 70 : 185, easing: spring });
    returning.current = animation;
    animation.onfinish = () => { if (returning.current === animation) clearLift(); };
  }

  useLayoutEffect(() => {
    function reset() {
      if (press.current) finish(press.current, false);
      clearLift();
      select(null);
    }
    reset();
    window.addEventListener('blur', reset);
    window.addEventListener('resize', reset);
    return () => {
      window.removeEventListener('blur', reset);
      window.removeEventListener('resize', reset);
      if (press.current) finish(press.current, false);
      clearLift();
    };
  }, [position, orientation, blocked]);

  function down(e: PointerEvent<HTMLElement>, from: Square) {
    if (blocked || press.current || e.button !== 0 || !e.isPrimary || !board.current) return;
    e.preventDefault();
    clearLift();
    board.current.setPointerCapture(e.pointerId);
    const grid = e.currentTarget.parentElement!;
    press.current = {
      id: e.pointerId, from, origin: e.currentTarget, x: e.clientX, y: e.clientY,
      touch: e.pointerType === 'touch', bounds: grid.getBoundingClientRect(),
      moved: false, dragging: false, hover: null,
    };
  }

  function move(e: PointerEvent) {
    const p = press.current;
    const layer = overlay.current;
    if (!p || p.id !== e.pointerId || !layer) return;
    const { clientX: x, clientY: y } = e;
    const size = p.bounds.width / 8;
    if (!p.moved) {
      if (Math.hypot(x - p.x, y - p.y) < 6) return;
      p.moved = true;
      const piece = p.origin.querySelector('.board-sq__piece');
      if (!piece || !canDrag(p.from)) return;
      piece.getAnimations().forEach(a => a.cancel());
      p.dragging = true;
      p.origin.dataset.lifted = '';
      layer.style.width = layer.style.height = size + 'px';
      layer.replaceChildren(piece.cloneNode(true));
      select(p.from);
    }
    if (!p.dragging) return;
    layer.style.transform = `translate3d(${x - size / 2}px,${y - size / 2 - (p.touch ? 36 : 0)}px,0) scale(${p.touch ? 1.18 : 1})`;
    const sq = hitSquare(x, y, p.bounds, orientation);
    if (sq !== (p.hover?.dataset.square ?? null)) {
      p.hover?.removeAttribute('data-hover');
      p.hover = sq ? board.current!.querySelector<HTMLElement>(`[data-square="${sq}"]`) : null;
      if (p.hover) p.hover.dataset.hover = '';
    }
  }

  function up(e: PointerEvent) {
    const p = press.current;
    if (!p || p.id !== e.pointerId) return;
    move(e);
    const sq = hitSquare(e.clientX, e.clientY, p.bounds, orientation);
    if (!p.moved) {
      finish(p, false);
      if (sq === p.from) tap(p.from);
      return;
    }
    const valid = p.dragging && sq && drop(p.from, sq);
    finish(p, !valid);
    select(null);
  }

  function cancel(e: PointerEvent) {
    if (press.current?.id !== e.pointerId) return;
    finish(press.current, true);
    select(null);
  }

  return { down, overlay, handlers: { onPointerMove: move, onPointerUp: up, onPointerCancel: cancel, onLostPointerCapture: cancel } };
}
