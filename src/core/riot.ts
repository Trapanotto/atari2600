import type { InputState, StateReader, StateWriter, Stateful } from './types';

const INTERVALS = [1, 8, 64, 1024];

export interface RiotDebug {
  intim: number;
  interval: number;
  timerFlag: boolean;
  swcha: number;
  swacnt: number;
  swchb: number;
  swbcnt: number;
}

/**
 * MOS 6532 RIOT: 128 bytes RAM, two 8 bit ports with data direction registers, interval timer
 * and PA7 edge detection. Address decoding follows the address lines, so all mirrors work:
 * A9=0 selects RAM; A9=1 selects I/O where A2=0 is the port block (A1/A0 = register),
 * A2=1 with A4=1 writes the timer (A1/A0 = interval), A2=1 with A4=0 writes the edge control,
 * and A2=1 reads INTIM (A0=0) or TIMINT (A0=1).
 *
 * Timer model (tick() runs once per CPU cycle, before that cycle's bus access): a write loads
 * the timer and arms the prescaler so that the first decrement happens on the next tick, then
 * every `interval` ticks. When the timer passes 0 it wraps to $FF, sets the timer flag and
 * decrements every cycle. Reading INTIM then clears the flag and restores the prescaler,
 * except when the read happens in the very cycle of the underflow: that read returns $FF and
 * leaves flag and fast counting untouched. A timer write always wins and clears everything.
 */
export class Riot implements Stateful {
  readonly ram = new Uint8Array(128);
  private timer = 0;
  private interval = 1024;
  private div = 1024;
  private fast = false;
  private timerFlag = false;
  private wrapped = false;
  private pa7Flag = false;
  private pa7Prev = true;
  private edgePositive = false;
  private outA = 0;
  private ddrA = 0;
  private outB = 0;
  private ddrB = 0;

  constructor(private readonly input: InputState) {}

  reset(): void {
    this.ram.fill(0);
    this.timer = 0;
    this.interval = 1024;
    this.div = 1024;
    this.fast = false;
    this.timerFlag = false;
    this.wrapped = false;
    this.pa7Flag = false;
    this.pa7Prev = true;
    this.edgePositive = false;
    this.outA = 0;
    this.ddrA = 0;
    this.outB = 0;
    this.ddrB = 0;
  }

  /** One CPU cycle, before that cycle's bus access. */
  tick(): void {
    this.wrapped = false;

    const pin = this.pa7Level();
    if (pin !== this.pa7Prev) {
      if (pin === this.edgePositive) this.pa7Flag = true;
      this.pa7Prev = pin;
    }

    if (this.fast) {
      this.timer = (this.timer - 1) & 0xff;
    } else if (--this.div === 0) {
      this.div = this.interval;
      if (this.timer === 0) {
        this.timer = 0xff;
        this.timerFlag = true;
        this.fast = true;
        this.wrapped = true;
      } else {
        this.timer--;
      }
    }
  }

  read(addr: number): number {
    if (!(addr & 0x200)) return this.ram[addr & 0x7f];
    if (!(addr & 4)) return this.readPort(addr & 3);
    if (addr & 1) {
      const v = this.timint();
      this.pa7Flag = false;
      return v;
    }
    if (this.wrapped) return this.timer;
    const v = this.timer;
    if (this.fast) {
      this.fast = false;
      this.div = this.interval;
    }
    this.timerFlag = false;
    return v;
  }

  write(addr: number, value: number): void {
    value &= 0xff;
    if (!(addr & 0x200)) {
      this.ram[addr & 0x7f] = value;
      return;
    }
    if (!(addr & 4)) {
      switch (addr & 3) {
        case 0: this.outA = value; break;
        case 1: this.ddrA = value; break;
        case 2: this.outB = value; break;
        default: this.ddrB = value; break;
      }
      return;
    }
    if (addr & 0x10) {
      this.interval = INTERVALS[addr & 3];
      this.timer = value;
      this.div = 1;
      this.fast = false;
      this.timerFlag = false;
      this.wrapped = false;
    } else {
      this.edgePositive = (addr & 1) !== 0;
    }
  }

  /** Side-effect free read. */
  peek(addr: number): number {
    if (!(addr & 0x200)) return this.ram[addr & 0x7f];
    if (!(addr & 4)) return this.readPort(addr & 3);
    return addr & 1 ? this.timint() : this.timer;
  }

  debug(): RiotDebug {
    return {
      intim: this.timer,
      interval: this.interval,
      timerFlag: this.timerFlag,
      swcha: this.readPort(0),
      swacnt: this.ddrA,
      swchb: this.readPort(2),
      swbcnt: this.ddrB,
    };
  }

  saveState(w: StateWriter): void {
    w.bytes(this.ram);
    w.u8(this.timer);
    w.i32(this.interval);
    w.i32(this.div);
    w.bool(this.fast);
    w.bool(this.timerFlag);
    w.bool(this.wrapped);
    w.bool(this.pa7Flag);
    w.bool(this.pa7Prev);
    w.bool(this.edgePositive);
    w.u8(this.outA);
    w.u8(this.ddrA);
    w.u8(this.outB);
    w.u8(this.ddrB);
  }

  loadState(r: StateReader): void {
    r.bytes(this.ram);
    this.timer = r.u8();
    this.interval = r.i32();
    this.div = r.i32();
    this.fast = r.bool();
    this.timerFlag = r.bool();
    this.wrapped = r.bool();
    this.pa7Flag = r.bool();
    this.pa7Prev = r.bool();
    this.edgePositive = r.bool();
    this.outA = r.u8();
    this.ddrA = r.u8();
    this.outB = r.u8();
    this.ddrB = r.u8();
  }

  private timint(): number {
    return (this.timerFlag ? 0x80 : 0) | (this.pa7Flag ? 0x40 : 0);
  }

  private readPort(reg: number): number {
    switch (reg) {
      case 0: return (this.outA & this.ddrA) | (this.pinsA() & ~this.ddrA & 0xff);
      case 1: return this.ddrA;
      case 2: return (this.outB & this.ddrB) | (this.pinsB() & ~this.ddrB & 0xff);
      default: return this.ddrB;
    }
  }

  /** Level of the PA7 pin (output latch if PA7 is an output). */
  private pa7Level(): boolean {
    if (this.ddrA & 0x80) return (this.outA & 0x80) !== 0;
    const t = this.input.controller[0];
    if (t === 'joystick') return !this.input.joystick[0].right;
    if (t === 'paddles') return !this.input.paddle[0].fire;
    return true;
  }

  /** External levels of port A: joysticks active low, left port in the high nibble. */
  private pinsA(): number {
    let v = 0xff;
    for (let port = 0; port < 2; port++) {
      const s = port === 0 ? 4 : 0;
      const type = this.input.controller[port];
      if (type === 'joystick') {
        const j = this.input.joystick[port];
        if (j.up) v &= ~(1 << s);
        if (j.down) v &= ~(2 << s);
        if (j.left) v &= ~(4 << s);
        if (j.right) v &= ~(8 << s);
      } else if (type === 'paddles') {
        // Left port: paddle 0 on D7, paddle 1 on D6. Right port: paddle 2 on D3, paddle 3 on D2.
        if (this.input.paddle[port * 2].fire) v &= ~(8 << s);
        if (this.input.paddle[port * 2 + 1].fire) v &= ~(4 << s);
      }
    }
    return v;
  }

  /** External levels of port B: D0 reset, D1 select (active low), D3 colour, D6/D7 difficulty. */
  private pinsB(): number {
    const i = this.input;
    let v = 0x34; // D2, D4, D5 unused, read 1
    if (!i.reset) v |= 0x01;
    if (!i.select) v |= 0x02;
    if (i.color) v |= 0x08;
    if (i.difficultyA[0]) v |= 0x40;
    if (i.difficultyA[1]) v |= 0x80;
    return v;
  }
}
