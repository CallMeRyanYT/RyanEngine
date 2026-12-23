import { Chess } from 'chess.js';
import { describe, expect, it } from 'vitest';
import {
  activeOutcome, CognitiveTimer, createDefaultEngineConfig, fullLossPhase, mateHorizon,
  mateToMoverCentipawns, nextOutcome, outcomeAfterReset, readMatchPreferences, RyanEngineController,
  selectMove, STARTING_FEN, type EngineConfig, type UciCandidateLine,
} from '..';
import { tradeWeight } from '../fullLoss';
import { perceivedDanger } from '../mateVision';
import { processRelayBoardUpdate } from '../../services/syncStateMachine';

const base = createDefaultEngineConfig('1000-plus');
const full = { ...base, matchOutcome: 'full-loss' as const };
const close = { ...base, matchOutcome: 'close-loss' as const };
const line = (uci: string, cp: number, mate: number | null = null): UciCandidateLine => ({
  uci, moverCp: mate === null ? cp : mateToMoverCentipawns(mate), mate, depth: 15, pv: [uci], multipv: 1,
});
function choose(config: EngineConfig, lines: UciCandidateLine[], probs: number[],
  roll = 0.5, ply = 16, fen = STARTING_FEN, positionHistory?: string[]) {
  return selectMove({
    config, fen, positionHistory, plyOverride: ply, rng: () => roll,
    uci: { lines, depth: 15, bestMove: lines[0].uci, elapsedMs: 100 },
    policy: { moves: lines.map((l,i) => ({ uci: l.uci, san: l.uci, probability: probs[i] })),
      winProbability: 0.4, isFallback: false, inferenceMs: 1, modelName: 'fixture' },
  });
}

describe('Match outcome preferences', () => {
  it('cycles, restores valid preferences, and defaults invalid storage to Normal with Auto enabled', () => {
    expect(nextOutcome('normal')).toBe('close-loss');
    expect(nextOutcome('close-loss')).toBe('full-loss');
    expect(nextOutcome('full-loss')).toBe('normal');
    expect(activeOutcome({ ...full, mode: 'max-stockfish' })).toBe('normal');
    expect(activeOutcome({ ...close, mode: 'pure-maia' })).toBe('normal');
    for (const raw of [null, 'oops', 'null', '{"matchOutcome":"oops","mateHorizon":7}']) {
      expect(readMatchPreferences(raw)).toEqual({matchOutcome: 'normal', humanMateVision: true, mateHorizon: 'auto'});
    }
    const saved = { matchOutcome: 'full-loss', humanMateVision: false, mateHorizon: 2 };
    expect(readMatchPreferences(JSON.stringify(saved))).toEqual(saved);
  });

  it.each(['close-loss','full-loss'] as const)('resets %s only for new games with auto-reset', mode => {
    const game = new Chess();
    game.move('e4');
    game.move('e5');
    const change = processRelayBoardUpdate(
      {currentFen: game.fen(), myColor: 'w', activeSuggestionUci: null},
      {type: 'board_state', fen: STARTING_FEN});
    expect(change.shouldResetGame).toBe(true);
    expect(outcomeAfterReset(mode, true)).toBe('normal');
    expect(outcomeAfterReset(mode, true, change.shouldResetGame)).toBe('normal');
    expect(outcomeAfterReset(mode, false, change.shouldResetGame)).toBe(mode);
    expect(outcomeAfterReset(mode, true, false)).toBe(mode);
  });
});

describe('Human Mate Vision', () => {
  it('uses bracket presets and caps late Close Loss even with an explicit three-move setting', () => {
    expect(mateHorizon(base, 6)).toBe(3);
    expect(mateHorizon(createDefaultEngineConfig('under-1000'), 6)).toBe(2);
    expect(mateHorizon(close, 19)).toBe(3);
    expect(mateHorizon({...close, mateHorizon: 3}, 20)).toBe(2);
    expect(mateHorizon({...close, humanMateVision: false}, 35)).toBe(Infinity);
    expect(perceivedDanger(4)).toBeLessThan(perceivedDanger(6));
    expect(perceivedDanger(99)).toBe(-280);
  });
  for (const h of [2, 3] as const) {
    it.each([-4,-5,-7])(`allows a common move beyond ${h} moves against M%i and retains real eval`, mate => {
      const lines = [line('a2a3', 0), line('e2e4', 0, mate)];
      const decision = choose({...base, mateHorizon:h}, lines, [0.01,0.99]);
      expect(decision.uci).toBe('e2e4');
      expect(decision.mate).toBe(mate);
      expect(decision.mateVision).toContain('Ignored deep');
      expect(choose({...base, humanMateVision:false},lines,[0.01,0.99]).uci).toBe('a2a3');
      expect(choose({...full, mode:'max-stockfish'},lines,[0.01,0.99]).uci).toBe('a2a3');
    });
  }
  it.each([-1,-2])('blocks M%i with the natural defense', mate => {
    const result = choose(base,[line('a2a3',15),line('g1f3',-28),line('e2e4',0,mate)], [0.01,0.26,0.73]);
    expect(result.uci).toBe('g1f3');
    expect(result.mateVision).toContain(`Human block M${mate} (Maia 26%)`);
  });
  it('allows only the specified obscure quiet M-2 misses', () => {
    const lines = [line('a2a3',0),line('e2e4',0,-2)];
    for (const [cfg, threshold] of [[base,0.35],[close,0.6]] as const) {
      expect(choose(cfg,lines,[0.03,0.97],threshold-0.001).uci).toBe('e2e4');
      expect(choose(cfg,lines,[0.03,0.97],threshold).uci).toBe('a2a3');
      expect(choose(cfg,lines,[0.04,0.96],0).uci).toBe('a2a3');
    }
  });
  it('does not force obscure M-3 defenses, but sees a 10% defense at horizon 3', () => {
    const lines = [line('a2a3',-5),line('e2e4',0,-3)];
    expect(choose(base,lines,[0.04,0.96]).uci).toBe('e2e4');
    expect(choose(base,lines,[0.10,0.90]).uci).toBe('a2a3');
    expect(choose(close,lines,[0.10,0.90],0.4,22).uci).toBe('e2e4');
    expect(choose({...close, humanMateVision:false},lines,[0.01,0.99],0.4,22).uci).toBe('a2a3');
  });
});

describe('Close Loss queen safety during mate defense', () => {
  const fen = 'r1bq2r1/6bk/P2p3p/PB1Pp3/2P5/1n1PBPp1/3Q2P1/R4R1K w - - 3 37';
  it('does not use Bc6 allowing Nxd2 when Qc3 is a legal escape', () => {
    const result = choose(close, [line('b5c6', -400),line('d2c3', 0, -2)], [0.98,0.02],0.8,72,fen);
    expect(result.uci).toBe('d2c3');
  });
  it('probes escapes when every scored move drops the queen', async () => {
    const engine = new RyanEngineController({
      policyModel: {name:'fixture',isFallback:false,isReady:()=>true,warmup:async()=>{},predict:async()=>({
        moves:[{uci:'b5c6',san:'Bc6',probability:1}],winProbability:0.1,modelName:'fixture',isFallback:false,inferenceMs:1})},
      uciEngine: {isReady:()=>true,stop:()=>{},warmup:async()=>{},analyze:async(_,opts)=>{
        const uci = opts.searchMoves?.includes('d2c3') ? 'd2c3' : 'b5c6';
        return {bestMove:uci,depth:12,elapsedMs:2,lines:[line(uci,-420)]};
      }},
    });
    expect((await engine.suggestMove(fen,close))?.uci).toBe('d2c3');
  });
});

describe('Full Loss', () => {
  it('plays six normal moves then gives the edge and trades down', () => {
    expect(fullLossPhase(11,-400)).toBe('opening');
    expect(fullLossPhase(12,-349)).toBe('giving-edge');
    expect(fullLossPhase(35,-350)).toBe('trading-down');
    expect(fullLossPhase(36,120)).toBe('trading-down');
    const lines=[line('e2e4',125),line('g1f3',-40),line('b2b3',-185),line('a2a3',-800)];
    expect(choose(full,lines,[0.5,0.2,0.2,0.1],0.8,5).uci).toBe('e2e4');
    expect(choose(full,lines,[0.5,0.2,0.2,0.1],0.2,12).uci).toBe('b2b3');
  });
  it('refuses a comeback at move 19 even on an aggressive roll and avoids repeated positions', () => {
    const lines = [line('e2e4',900),line('d2d4',-249),line('a2a3',-301),line('h2h3',-430)];
    for(const r of [0,0.2,0.9]) expect(choose(full,lines,[0.6,0.36,0.03,0.01],r,36).moverCp).toBeLessThanOrEqual(-250);
    const repeated = new Chess().move('a3').after;
    expect(choose(full,lines,[0.6,0.36,0.03,0.01],0,40,STARTING_FEN,[repeated]).uci).toBe('h2h3');
  });
  it('never mates with alternatives and suppresses checks and material gains', () => {
    const fen = '7k/8/5KQ1/8/8/8/8/8 w - - 0 25';
    const mate = new Chess(fen).move('Qg7#');
    expect(mate.san).toContain('#');
    expect(choose(full,[line('g6g7',0,1),line('g6e4',250)],[0.999,0.001],0,48,fen).uci).toBe('g6e4');
    expect(choose(full,[line('g6g7',0,1)],[1],0,48,fen).san).not.toContain('#');
    const check = new Chess(fen).move('Qh5+');
    expect(tradeWeight(check,true,false)).toBe(0.1);
    const take = new Chess('4k3/8/8/3q4/4P3/8/8/4K3 w - - 0 22').move('exd5');
    expect(tradeWeight(take,true,false)).toBe(0.15);
    const trade = new Chess('4k3/8/4p3/3q4/4Q3/8/8/4K3 w - - 0 22').move('Qxd5');
    expect(tradeWeight(trade,true,true)).toBeGreaterThan(1);
  });
  it('uses several different 3–9 second delays', () => {
    const timer=new CognitiveTimer();
    const times = Array.from({length:32},()=>timer.estimate({fullLoss:true,ply:20,legalMoveCount:20,maiaEntropyBits:1,
      topMaiaProb:0.3,isBookMove:false,isRecapture:false,isForcedMateIn1:false,lowTimeMode:false}).targetMs);
    expect(times.every(t=>t>=3000 && t<=9000)).toBe(true);
    expect(new Set(times).size).toBeGreaterThan(1);
  });
  it('scores the eight most probable unscored Maia candidates and the remaining legal moves', async () => {
    const game = new Chess(); game.move('e4');game.move('e5');
    const fen=game.fen();
    const moves=game.moves({verbose:true}).map((m,i)=>({uci:m.from+m.to,san:m.san,probability:i<9 ? 0.11-i*0.005 : 0.01}));
    const probes: string[][]=[];
    const engine=new RyanEngineController({
      policyModel:{name:'fixture',isFallback:false,isReady:()=>true,warmup:async()=>{},predict:async()=>({
        moves,winProbability:0.5,modelName:'fixture',isFallback:false,inferenceMs:1})},
      uciEngine:{isReady:()=>true,stop:()=>{},warmup:async()=>{},analyze:async(_,opts)=>{
        if(opts.searchMoves) probes.push(opts.searchMoves);
        const candidates=opts.searchMoves ?? [moves.at(-1)!.uci];
        return {bestMove:candidates[0],depth:12,elapsedMs:2,lines:candidates.map(m=>line(m,opts.searchMoves?-330:180))};
      }},
    });
    const sug = await engine.suggestMove(fen,full,{plyOverride:20});
    expect(probes[0]).toEqual(moves.slice(0,8).map(m=>m.uci));
    expect(probes.flat()).toHaveLength(moves.length-1);
    expect(sug?.closeLossPhase).toBe('giving-edge');
  });
});
