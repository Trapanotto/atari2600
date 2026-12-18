/**
 * LPC2103-class peripherals that Harmony/Melody homebrew touches: MAM (memory accelerator),
 * APB divider, Timer 0/1 and the VIC (only stored). Time is the ARM clock (`cclk` cycles, a float):
 * it advances while ARM code runs and, scaled, while the 6507 runs, so a timer read from ARM code
 * reflects real elapsed time.
 *
 * Register addresses (LPC2101/02/03 user manual UM10161):
 *   MAMCR  0xE01FC000   MAMTIM 0xE01FC004   APBDIV 0xE01FC100
 *   T0 base 0xE0004000, T1 base 0xE0008000: IR +0, TCR +4, TC +8, PR +C, PC +10, MCR +14,
 *     MR0-3 +18..+24, CCR +28, CR0-3 +2C..+38, EMR +3C, CTCR +70
 * Timers count PCLK/(PR+1); PCLK = CCLK/4 (APBDIV=0), CCLK (1) or CCLK/2 (2).
 */
import type { StateReader, StateWriter } from '../types';

const TIMER_REGS = 0x74 >> 2;

export class LpcTimer {
  /** Stored registers (word index = offset/4). TC and PC are derived from `base*` while running. */
  readonly reg = new Int32Array(TIMER_REGS);
  /** Fractional PCLK ticks accumulated (prescale input) and the TC value at `baseClock`. */
  private baseClock = 0;
  private baseTicks = 0;

  constructor(private readonly periph: LpcPeripherals) {}

  reset(): void {
    this.reg.fill(0);
    this.baseClock = 0;
    this.baseTicks = 0;
  }

  private get enabled(): boolean { return (this.reg[1] & 3) === 1; }

  /** Total prescaler input ticks (PCLK cycles) since the counter value was last fixed. */
  private ticksNow(): number {
    if (!this.enabled) return this.baseTicks;
    return this.baseTicks + (this.periph.clock - this.baseClock) / this.periph.pclkDivisor;
  }

  /** Freezes the derived counters into baseTicks (before any register or clock rate change). */
  settle(): void {
    this.baseTicks = this.ticksNow();
    this.baseClock = this.periph.clock;
  }

  read(off: number): number {
    switch (off) {
      case 0x08: { // TC
        const pr = (this.reg[3] >>> 0) + 1;
        return Math.floor(this.ticksNow() / pr) | 0;
      }
      case 0x10: { // PC
        const pr = (this.reg[3] >>> 0) + 1;
        return Math.floor(this.ticksNow() % pr) | 0;
      }
      default:
        return off < 0x74 ? this.reg[off >> 2] : 0;
    }
  }

  write(off: number, value: number): void {
    if (off >= 0x74) return;
    this.settle();
    const pr = (this.reg[3] >>> 0) + 1;
    switch (off) {
      case 0x00: this.reg[0] &= ~value; return; // IR: write 1 to clear
      case 0x04:
        this.reg[1] = value & 3;
        if (value & 2) this.baseTicks = 0; // counter reset
        return;
      case 0x08: this.baseTicks = (value >>> 0) * pr + (this.baseTicks % pr); return;
      case 0x0c: { // PR: keep TC, restart the prescale counter
        const tc = Math.floor(this.baseTicks / pr);
        this.reg[3] = value;
        this.baseTicks = tc * ((value >>> 0) + 1);
        return;
      }
      case 0x10: this.baseTicks = Math.floor(this.baseTicks / pr) * pr + (value >>> 0) % pr; return;
      default: this.reg[off >> 2] = value;
    }
  }

  saveState(w: StateWriter): void {
    for (let i = 0; i < this.reg.length; i++) w.i32(this.reg[i]);
    w.f64(this.baseClock);
    w.f64(this.baseTicks);
  }

  loadState(r: StateReader): void {
    for (let i = 0; i < this.reg.length; i++) this.reg[i] = r.i32();
    this.baseClock = r.f64();
    this.baseTicks = r.f64();
  }
}

export class LpcPeripherals {
  /** ARM clock cycles since reset (float). */
  clock = 0;
  mamcr = 2;
  mamtim = 4;
  apbdiv = 1;
  readonly timer0 = new LpcTimer(this);
  readonly timer1 = new LpcTimer(this);
  /** VIC and anything else written: kept so reads return what was written. */
  private readonly misc = new Map<number, number>();

  constructor(private readonly resetMam: { mamcr: number; mamtim: number; apbdiv: number }) {
    this.reset();
  }

  reset(): void {
    this.clock = 0;
    this.mamcr = this.resetMam.mamcr;
    this.mamtim = this.resetMam.mamtim;
    this.apbdiv = this.resetMam.apbdiv;
    this.timer0.reset();
    this.timer1.reset();
    this.misc.clear();
  }

  get pclkDivisor(): number {
    const d = this.apbdiv & 3;
    return d === 0 ? 4 : d === 2 ? 2 : 1;
  }

  read(addr: number): number {
    addr >>>= 0;
    if (addr >= 0xe0004000 && addr < 0xe0004074) return this.timer0.read(addr - 0xe0004000);
    if (addr >= 0xe0008000 && addr < 0xe0008074) return this.timer1.read(addr - 0xe0008000);
    switch (addr) {
      case 0xe01fc000: return this.mamcr;
      case 0xe01fc004: return this.mamtim;
      case 0xe01fc100: return this.apbdiv;
    }
    return this.misc.get(addr) ?? 0;
  }

  write(addr: number, value: number): void {
    addr >>>= 0;
    if (addr >= 0xe0004000 && addr < 0xe0004074) { this.timer0.write(addr - 0xe0004000, value); return; }
    if (addr >= 0xe0008000 && addr < 0xe0008074) { this.timer1.write(addr - 0xe0008000, value); return; }
    switch (addr) {
      case 0xe01fc000: this.mamcr = value & 3; return;
      case 0xe01fc004: this.mamtim = value & 7; return;
      case 0xe01fc100: {
        // The timers keep their count across a divider change.
        this.timer0.settle();
        this.timer1.settle();
        this.apbdiv = value & 3;
        return;
      }
    }
    if (this.misc.size < 256 || this.misc.has(addr)) this.misc.set(addr, value | 0);
  }

  saveState(w: StateWriter): void {
    w.f64(this.clock);
    w.u8(this.mamcr);
    w.u8(this.mamtim);
    w.u8(this.apbdiv);
    this.timer0.saveState(w);
    this.timer1.saveState(w);
    w.i32(this.misc.size);
    for (const [k, v] of this.misc) { w.i32(k | 0); w.i32(v); }
  }

  loadState(r: StateReader): void {
    this.clock = r.f64();
    this.mamcr = r.u8();
    this.mamtim = r.u8();
    this.apbdiv = r.u8();
    this.timer0.loadState(r);
    this.timer1.loadState(r);
    this.misc.clear();
    const n = r.i32();
    if (n < 0 || n > 256) throw new Error('Savestate corrupt (ARM peripherals)');
    for (let i = 0; i < n; i++) { const k = r.i32() >>> 0; this.misc.set(k, r.i32()); }
  }
}
