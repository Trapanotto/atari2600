/**
 * TIA movable objects, modelled on their motion clock (MOTCK) edges.
 *
 * Every object owns a position counter `c` (0..159) = 4 * count + phase of its local divide-by-4
 * two-phase clock. Each edge advances `c`; the divider wraps whenever `c` reaches a multiple of 4.
 * On a wrap the START decode of the count just finished is caught in a pending latch, and the
 * decode caught at the previous wrap is delivered to the serialiser ("one full cycle of the
 * two-phase clock" later). The main copy is decoded when `c` wraps to 0, the NUSIZ copies when it
 * reaches 16 / 32 / 64.
 *
 * RESxx plants the counter at count 0, phase 2 (two edges short of the next wrap). The strobe level
 * of RESPx / RESMx holds the wrap body (no catch, no delivery) from one clock before the write
 * lands until the plant, so a START already pending rides through the reset onto the new grid.
 * RESMx and RESBL also kill a scan that has not shown a pixel yet. RESBL itself is a START.
 *
 * Serialisers, counted in edges after the delivery:
 *  - player: a 2 edge lead (START latch + select tail), plus one lag edge at double/quad size,
 *    then 8 bits of 1, 2 or 4 edges each,
 *  - missile / ball: a 1 edge lead, then `width` lit edges.
 *
 * Two consequences of the stretched clocks and wide gates hanging off the counter phase (6502.ts
 * TIA test ROMs nusiz_during_draw / resx_during_draw, which pin what its author observed on
 * consoles; missingno-vcs-tests never change NUSIZ during a scan or reset a lit missile):
 *  - The 2x / 4x serial clock is the counter's edges to an odd count / to count 3 mod 4 (1x: every
 *    edge); the lag edge is the wait for the first of them. A NUSIZ write switches it two motion
 *    edges after the write reaches the chip (HBLANK: the first two edges after the release), and a
 *    running scan continues on the new grid (`Player.rescale`). Without a mid-scan write the edge
 *    counts above are exactly this.
 *  - A 4 / 8 clock missile gate closes on the edge after the first / second counter wrap that
 *    follows its delivery (a wrap held by the RESMx level does not count). RESMx replants the
 *    counter while the gate is open, so the gate stays lit up to the edge after its remaining
 *    wraps on the new grid, and a reset does not kill it before its first pixel (`Bar.spans`).
 *    1 and 2 clock gates take no wrap and keep the edge count and the kill.
 *
 * HMOVE stuffs extra edges (see Tia). In HBLANK a stuff is a plain edge. Coincident with a
 * regular edge it merges into one stretched pulse whose second advance reaches the object only
 * if `mergeFires()` (and, for players, not `mergeBlocked()`); the stretched pulse then subsumes
 * the object's next regular edge. The rules are hardware measurements (missingno-vcs-tests,
 * collision/merge-delivery*, tia-timing/hmove-stuck-*), following the MIT-licensed missingno core.
 *
 * Cases the suite does not measure, and what they rest on (a throw-away lockstep comparison against
 * a re-derivation of missingno's counter / player / missile / ball / motion rules found no
 * difference in 1000 random 60-line programs with 4x players, double strobes and RESMP):
 *  - 4x players: the merged stuff takes the class gate (phase 3) only, beyond the lead/lag stages.
 *    The 2x odd-cell grant comes from the divide-by-2 stretch stage, which has no 4x counterpart
 *    in the netlist (single mask leg); on the console every candidate 4x clause renders alike.
 *  - Double strobes: a second RESxx while the first is still pending raises the hold again
 *    (retract) and plants again; a START already caught rides through both plants. A second HMOVE
 *    restarts the SEC shift (and the comb countdown) without clearing running latches; a strobe
 *    coinciding with H@2 is not sampled by it.
 *  - A missile START still in its lead when RESMx plants would go back into the pending latch,
 *    but the kill that precedes the plant always clears that lead first, so it never happens
 *    (a wide gate is not killed: it is re-timed instead, see above).
 *  - A copy START caught while a scan stretched by a mid-scan NUSIZ write still runs: the scan
 *    goes on until the delivery wrap restarts the serialiser (6502.ts ends it one edge after the
 *    catch; no hardware test decides it).
 */
import type { StateReader, StateWriter } from '../types';

/** Copy decode masks per NUSIZ (bit0: c = 16, bit1: c = 32, bit2: c = 64). */
const COPY_MASK = new Uint8Array([0, 1, 2, 3, 4, 0, 6, 0]);

/** Player pixel clocks per graphics bit for a NUSIZ value. */
function scaleOf(v: number): number {
  const n = v & 7;
  return n === 5 ? 2 : n === 7 ? 4 : 1;
}

/** Whether a wrap to `c` (a multiple of 4) catches a START for the given copy mask. */
function decodes(mask: number, c: number): boolean {
  return c === 0 || (c === 16 && (mask & 1) !== 0) || (c === 32 && (mask & 2) !== 0) || (c === 64 && (mask & 4) !== 0);
}

/**
 * Edges from counter value `c` until the next wrap that catches a START (for a dormant object:
 * nothing can be drawn before it). Always 1..160.
 */
export function edgesToDecode(c: number, copies: number): number {
  let d = 160 - c;
  if ((copies & 1) !== 0 && c < 16) d = Math.min(d, 16 - c);
  if ((copies & 2) !== 0 && c < 32) d = Math.min(d, 32 - c);
  if ((copies & 4) !== 0 && c < 64) d = Math.min(d, 64 - c);
  return d;
}

/** Counter value after RESxx: count 0, divider phase 2. */
export const PLANT = 2;

export class Player {
  /** Position counter 0..159. */
  c = 0;
  /** START caught at the last wrap, delivered at the next one. */
  pending = false;
  /** RESPx strobe level holds the wrap body. */
  hold = false;
  /** Edges before bit 0 shows; -1 = no scan. */
  lead = -1;
  /** Extra lead edge of double/quad size players. */
  lag = 0;
  /** Bit being shown 0..7 and the edges it has left. */
  bit = 0;
  left = 0;
  /** NUSIZ low 3 bits, copy mask and pixel clocks per bit (1, 2, 4). */
  nusiz = 0;
  copies = 0;
  scale = 1;
  grpNew = 0;
  grpOld = 0;
  vdel = false;
  refp = false;
  /** Last wrap (Tia clock number) and what it changed, to retract it under a strobe level. */
  wrapClk = -1;
  wrapPend = false;
  wrapDeliv = false;
  /** Pending serial clock switch: edges left (0 = none) and the NUSIZ value. */
  sw = 0;
  swTo = 0;
  private uLead = -1;
  private uLag = 0;
  private uBit = 0;
  private uLeft = 0;

  reset(): void {
    this.c = 0; this.pending = false; this.hold = false;
    this.lead = -1; this.lag = 0; this.bit = 0; this.left = 0;
    this.setNusiz(0); this.grpNew = 0; this.grpOld = 0; this.vdel = false; this.refp = false;
    this.wrapClk = -1; this.wrapPend = false; this.wrapDeliv = false; this.sw = 0; this.swTo = 0;
    this.uLead = -1; this.uLag = 0; this.uBit = 0; this.uLeft = 0;
  }

  setNusiz(v: number): void {
    this.setCopies(v);
    this.scale = scaleOf(v);
  }

  /** Delayed NUSIZx: the copy decodes switch (the serial clock follows via `switchScale`). */
  setCopies(v: number): void {
    this.nusiz = v & 7;
    this.copies = COPY_MASK[this.nusiz];
  }

  /** NUSIZx write reaching the chip: the serial clock select switches after two more edges. */
  switchScale(v: number): void {
    this.sw = 2;
    this.swTo = v & 7;
  }

  /**
   * Serial clock switch. Its edges are phase locked to the position counter (2x: edges to an odd
   * count, 4x: to count 3 mod 4), so a running scan keeps its bit and continues on the new grid:
   * the lead is unchanged, the wait for the first serial edge (lag) and the clocks left of the bit
   * shown come from the phase.
   */
  rescale(v: number): void {
    const s = scaleOf(v);
    if (s === this.scale) return;
    this.scale = s;
    const l = this.lead;
    if (l < 0) return;
    // Edges from the one producing counter value `to` up to the first serial edge (0: itself).
    const wait = (to: number): number => (s === 1 ? 0 : s === 2 ? (to & 1) ^ 1 : (3 - to) & 3);
    if (l > 0) { this.lag = wait(this.c + l); this.left = s; }
    else if (this.lag > 0) { this.lag = 1 + wait(this.c + 1); this.left = s; }
    else this.left = 1 + wait(this.c + 1);
  }

  /** 1 if the serialiser shows a set bit. */
  pixel(): number {
    if (this.lead !== 0 || this.lag !== 0) return 0;
    const g = this.vdel ? this.grpOld : this.grpNew;
    return this.refp ? (g >> this.bit) & 1 : (g >> (7 - this.bit)) & 1;
  }

  /**
   * One motion clock edge. `clk` stamps a wrap for `retract`. Returns true when the object
   * became dormant at this edge (no scan, nothing pending: dark until the next START decode).
   */
  tick(clk: number): boolean {
    const l = this.lead;
    if (l > 0) this.lead = l - 1;
    else if (l === 0) {
      if (this.lag !== 0) this.lag--;
      else if (--this.left === 0) {
        if (++this.bit === 8) this.lead = -1;
        else this.left = this.scale;
      }
    }
    const c = this.c === 159 ? 0 : this.c + 1;
    this.c = c;
    if ((c & 3) === 0 && !this.hold) {
      const dormant = this.wrap(c, clk);
      if (this.sw !== 0 && --this.sw === 0) this.rescale(this.swTo);
      return dormant;
    }
    if (this.sw !== 0 && --this.sw === 0) this.rescale(this.swTo);
    return false;
  }

  private wrap(c: number, clk: number): boolean {
    const deliver = this.pending;
    this.wrapClk = clk;
    this.wrapPend = deliver;
    this.wrapDeliv = deliver;
    this.pending = decodes(this.copies, c);
    if (!deliver) return !this.pending && this.lead < 0;
    {
      this.uLead = this.lead; this.uLag = this.lag; this.uBit = this.bit; this.uLeft = this.left;
      this.lead = 2;
      this.bit = 0;
      this.left = this.scale;
      this.lag = this.scale > 1 ? 1 : 0;
    }
    return false;
  }

  /** RESPx strobe rise: a wrap at clock `clk` is retracted (the level already held it). */
  retract(clk: number): void {
    if (this.wrapClk !== clk) return;
    this.wrapClk = -1;
    this.pending = this.wrapPend;
    if (this.wrapDeliv) { this.lead = this.uLead; this.lag = this.uLag; this.bit = this.uBit; this.left = this.uLeft; }
  }

  plant(): void {
    this.c = PLANT;
    this.hold = false;
  }

  /**
   * Whether a stuff merged into this edge delivers its second advance. A 1x scan before or on
   * bit 0 takes it at any divider phase, otherwise only at phase 1. Stretched scans take it in
   * the lead/lag stages; at 2x, on the first clock of bits 0..2 only for the odd bits; otherwise
   * at phase 3.
   */
  mergeFires(): boolean {
    const scale = this.scale;
    const atClass = (this.c & 3) === (scale === 1 ? 1 : 3);
    if (this.lead < 0) return atClass;
    if (scale === 1) return this.lead > 0 || this.bit === 0 || atClass;
    if (this.lead > 0 || this.lag > 0) return true;
    if (scale === 2 && this.bit < 3 && this.left === 2) return (this.bit & 1) === 1;
    return atClass;
  }

  /** The second advance would leave bit 0 before it was shown: consumed. */
  mergeBlocked(): boolean {
    return this.lead === 1 && this.lag === 0 && this.left === 1 && this.bit === 0;
  }

  saveState(w: StateWriter): void {
    w.u8(this.c); w.bool(this.pending); w.bool(this.hold);
    w.i32(this.lead); w.u8(this.lag); w.u8(this.bit); w.u8(this.left);
    w.u8(this.nusiz); w.u8(this.grpNew); w.u8(this.grpOld); w.bool(this.vdel); w.bool(this.refp);
    w.f64(this.wrapClk); w.bool(this.wrapPend); w.bool(this.wrapDeliv);
    w.i32(this.uLead); w.u8(this.uLag); w.u8(this.uBit); w.u8(this.uLeft);
    w.u8(this.scale); w.u8(this.sw); w.u8(this.swTo);
  }

  loadState(r: StateReader): void {
    this.c = r.u8() % 160; this.pending = r.bool(); this.hold = r.bool();
    this.lead = r.i32(); this.lag = r.u8(); this.bit = Math.min(8, r.u8()); this.left = r.u8();
    this.setNusiz(r.u8()); this.grpNew = r.u8(); this.grpOld = r.u8(); this.vdel = r.bool(); this.refp = r.bool();
    this.wrapClk = r.f64(); this.wrapPend = r.bool(); this.wrapDeliv = r.bool();
    this.uLead = r.i32(); this.uLag = r.u8(); this.uBit = Math.min(8, r.u8()); this.uLeft = r.u8();
    const scale = r.u8();
    this.scale = scale === 2 || scale === 4 ? scale : 1;
    this.sw = Math.min(2, r.u8()); this.swTo = r.u8() & 7;
  }
}

/**
 * Missile or ball: a width gate opened by each delivered START. Missiles use the NUSIZ copy
 * decodes and the RESMPx lock; the ball has only the main decode and its RESBL is a START.
 */
export class Bar {
  /** Position counter 0..159. */
  c = 0;
  pending = false;
  /** RESMx strobe level holds the wrap body (never set for the ball). */
  hold = false;
  /** Edges before the gate opens after a delivery (0 or 1). */
  lead = 0;
  /** Lit edges left. */
  left = 0;
  /** Delivered, no pixel shown yet (a reset still kills it). */
  unshown = false;
  /** Width in clocks (1, 2, 4, 8) taken at the next delivery. */
  width = 1;
  /**
   * Missile width 4 / 8: counter wraps still to come before the gate closes (it closes on the
   * edge after its last wrap). A held wrap does not count. 0 for narrow missiles and the ball.
   */
  spans = 0;
  /** Copy decode mask (missiles: from NUSIZ; ball: 0). */
  copies = 0;
  /** Output enable: missile ENAMx and not RESMPx; ball ENABL / VDELBL selected. */
  en = false;
  /** Divider phase at which a merged stuff does not deliver early (missile 1, ball none). */
  readonly inertPhase: number;
  // Missile registers
  nusiz = 0;
  enabled = false;
  resmp = false;
  // Ball registers
  enNew = false;
  enOld = false;
  vdel = false;
  /** Last wrap, for `retract`. */
  wrapClk = -1;
  wrapPend = false;
  wrapDeliv = false;
  private uLead = 0;
  private uLeft = 0;
  private uUnshown = false;
  private uSpans = 0;

  constructor(readonly ball: boolean) {
    this.inertPhase = ball ? 4 : 1;
  }

  reset(): void {
    this.c = 0; this.pending = false; this.hold = false; this.lead = 0; this.left = 0; this.unshown = false;
    this.width = 1; this.copies = 0; this.nusiz = 0;
    this.enabled = false; this.resmp = false; this.enNew = false; this.enOld = false; this.vdel = false;
    this.en = false;
    this.wrapClk = -1; this.wrapPend = false; this.wrapDeliv = false;
    this.uLead = 0; this.uLeft = 0; this.uUnshown = false; this.spans = 0; this.uSpans = 0;
  }

  /** Missile: NUSIZ copies and width. */
  setNusiz(v: number): void {
    this.nusiz = v & 0x37;
    this.copies = COPY_MASK[v & 7];
    this.width = 1 << ((v >> 4) & 3);
  }

  updateEnable(): void {
    this.en = this.ball ? (this.vdel ? this.enOld : this.enNew) : this.enabled && !this.resmp;
  }

  pixel(): number {
    return this.lead === 0 && this.left !== 0 && this.en ? 1 : 0;
  }

  /** As Player.tick. */
  tick(clk: number): boolean {
    if (this.lead !== 0) this.lead--;
    else {
      this.unshown = false;
      if (this.left !== 0) this.left--;
    }
    const c = this.c === 159 ? 0 : this.c + 1;
    this.c = c;
    return (c & 3) === 0 && !this.hold && this.wrap(c, clk);
  }

  private wrap(c: number, clk: number): boolean {
    const deliver = this.pending;
    this.wrapClk = clk;
    this.wrapPend = deliver;
    this.wrapDeliv = deliver;
    const spans = this.spans;
    this.uSpans = spans;
    if (spans !== 0) this.spans = spans - 1;
    this.pending = decodes(this.copies, c);
    if (!deliver) return !this.pending && this.left === 0 && this.lead === 0;
    this.uLead = this.lead; this.uLeft = this.left; this.uUnshown = this.unshown;
    this.lead = 1;
    this.left = this.width;
    this.unshown = true;
    this.spans = this.ball ? 0 : this.width >> 2;
    return false;
  }

  retract(clk: number): void {
    if (this.wrapClk !== clk) return;
    this.wrapClk = -1;
    this.pending = this.wrapPend;
    this.spans = this.uSpans;
    if (this.wrapDeliv) { this.lead = this.uLead; this.left = this.uLeft; this.unshown = this.uUnshown; }
  }

  /** Reset strobe: clears a scan that has not shown a pixel yet (a wide missile gate stays open). */
  kill(): void {
    if ((this.lead !== 0 || this.unshown) && this.spans === 0) { this.lead = 0; this.left = 0; this.unshown = false; }
  }

  /**
   * Counter plant. A wide missile gate still open is re-timed by the new counter: it stays lit
   * up to the edge after its remaining wraps (count 0 phase 2: the wraps come 2 and 6 edges on).
   */
  plant(): void {
    this.c = PLANT;
    this.hold = false;
    if (this.ball) this.pending = true;
    else if (this.spans !== 0) { this.lead = 0; this.left = this.spans === 2 ? 7 : 3; this.unshown = false; }
  }

  mergeFires(): boolean {
    return (this.c & 3) !== this.inertPhase;
  }

  saveState(w: StateWriter): void {
    w.u8(this.c); w.bool(this.pending); w.bool(this.hold);
    w.u8(this.lead); w.u8(this.left); w.bool(this.unshown); w.u8(this.width);
    w.u8(this.nusiz); w.bool(this.enabled); w.bool(this.resmp);
    w.bool(this.enNew); w.bool(this.enOld); w.bool(this.vdel);
    w.f64(this.wrapClk); w.bool(this.wrapPend); w.bool(this.wrapDeliv);
    w.u8(this.uLead); w.u8(this.uLeft); w.bool(this.uUnshown);
    w.u8(this.spans); w.u8(this.uSpans);
  }

  loadState(r: StateReader): void {
    this.c = r.u8() % 160; this.pending = r.bool(); this.hold = r.bool();
    this.lead = r.u8() & 1; this.left = r.u8() & 15; this.unshown = r.bool(); const width = r.u8();
    const nusiz = r.u8();
    if (!this.ball) this.setNusiz(nusiz);
    this.width = width === 1 || width === 2 || width === 4 || width === 8 ? width : 1;
    this.enabled = r.bool(); this.resmp = r.bool();
    this.enNew = r.bool(); this.enOld = r.bool(); this.vdel = r.bool();
    this.wrapClk = r.f64(); this.wrapPend = r.bool(); this.wrapDeliv = r.bool();
    this.uLead = r.u8() & 1; this.uLeft = r.u8() & 15; this.uUnshown = r.bool();
    this.spans = Math.min(2, r.u8()); this.uSpans = Math.min(2, r.u8());
    this.updateEnable();
  }
}
