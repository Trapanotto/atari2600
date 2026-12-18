/**
 * Shared machinery of the Harmony/Melody ARM cartridges (DPC+, CDF family).
 *
 * Bus feeding while the ARM runs (from the drivers' CALLFUNCTION/CALLFN handlers): the driver puts
 * $EA (NOP) on the data bus at the opcode fetch following the store and keeps it there, so the 6507
 * walks through NOPs. When the ARM routine returns, the driver waits for the next change of the
 * address bus and then drives JMP <resume> one byte per address change ($4C, low, high), resume =
 * address of the instruction after the store. In "254" mode (DPC+ CALLFUNCTION 254, CDF CALLFN $FE)
 * a 20 kHz timer interrupt also injects LDA #amp / STA AUDV0 (DPC+) or LDX #amp / STX AUDV0 (CDF)
 * so sampled audio keeps playing; those clobber A or X exactly as on the board.
 *
 * Timing model: the ARM routine is executed at once when the store happens; its cycle count
 * (ThumbCpu S/N/I + MAM estimate, plus a fixed driver overhead) is converted to 6507 cycles and the
 * NOP sled lasts that long. If the sled would run past the end of the 4K window (which would crash
 * real hardware too, so only happens when our cycle estimate is too high), a JMP back to the resume
 * address is fed and the sled continues there.
 */
import { ARM_RETURN, ThumbCpu } from '../arm/thumb';
import { LpcPeripherals } from '../arm/lpc';
import type { StateReader, StateWriter } from '../types';
import { BaseCart } from './mappers';

/** Maximum Thumb instructions per ARM call before it is reported as hanging (~4 frames of real ARM time). */
export const ARM_INSTRUCTION_BUDGET = 5_000_000;

const QUEUE_SIZE = 16;

export interface ArmClockConfig {
  /** ARM core clock (CCLK) in Hz. */
  armHz: number;
  /** Music/sample clock in Hz (timer 0 rate set up by the driver). */
  musicHz: number;
  mamcr: number;
  mamtim: number;
  apbdiv: number;
}

export abstract class ArmCartBase extends BaseCart {
  readonly rom: Uint8Array;
  readonly ram: Uint8Array;
  readonly periph: LpcPeripherals;
  readonly cpu: ThumbCpu;
  protected bank = 0;
  /** Music: phase accumulators and frequencies of the three voices (driver FIQ registers r8-r12, sp). */
  protected readonly counters = new Uint32Array(3);
  protected readonly freqs = new Uint32Array(3);
  private musicAcc = 0;
  protected cpuHz = 1193182;

  // Bus feeder state
  protected feeding = false;
  private drive = 0xea;
  private readonly queue = new Uint8Array(QUEUE_SIZE);
  private qHead = 0;
  private qLen = 0;
  private feedLast = -1;
  private resume = -1;
  private stall = 0;
  private finished = false;
  private irqFeed = false;

  /** Last ARM call: instructions and ARM cycles (debugger/tests). */
  lastArmInstructions = 0;
  lastArmCycles = 0;

  protected constructor(rom: Uint8Array, ramSize: number, readonly clock: ArmClockConfig) {
    super();
    this.rom = rom;
    this.ram = new Uint8Array(ramSize);
    this.periph = new LpcPeripherals(clock);
    this.cpu = new ThumbCpu(rom, this.ram, this.periph);
  }

  get currentBank(): number { return this.bank; }

  /** Restores RAM and registers to the power-on state the driver sets up. */
  protected abstract resetDriver(): void;

  /** The music/sample amplitude byte fed during "254" mode calls. */
  protected abstract irqAmplitude(): number;

  /** Bytes of the instruction pair injected by the audio interrupt: [load #, opcode store zp]. */
  protected abstract readonly irqOpcodes: readonly [number, number];

  reset(): void {
    this.ram.fill(0);
    this.periph.reset();
    this.counters.fill(0);
    this.freqs.fill(0);
    this.musicAcc = 0;
    this.feeding = false;
    this.qLen = 0;
    this.qHead = 0;
    this.resetDriver();
  }

  // --- Clock -------------------------------------------------------------------
  tick(cpuHz: number): void {
    this.cpuHz = cpuHz;
    if (!this.feeding) {
      this.periph.clock += this.clock.armHz / cpuHz;
      this.advanceMusic(cpuHz);
      this.tickExtra();
      return;
    }
    if (this.resume < 0) return; // the sled starts with the next bus read
    if (this.irqFeed) {
      this.musicAcc += this.clock.musicHz;
      while (this.musicAcc >= cpuHz) {
        this.musicAcc -= cpuHz;
        this.clockMusic();
        if (this.qLen === 0 && !this.finished) {
          const [ld, st] = this.irqOpcodes;
          this.enqueue(ld, this.irqAmplitude() & 0xff, st, 0x19, 0xea);
        }
      }
    }
    if (this.stall > 0) {
      this.stall -= 1;
      if (this.stall <= 0 && !this.finished) this.finishFeed();
    }
  }

  /** Per-cycle work of the subclass while the driver is idle (fast fetch windows). */
  protected tickExtra(): void {}

  private advanceMusic(cpuHz: number): void {
    this.musicAcc += this.clock.musicHz;
    while (this.musicAcc >= cpuHz) {
      this.musicAcc -= cpuHz;
      this.clockMusic();
    }
  }

  protected clockMusic(): void {
    this.counters[0] += this.freqs[0];
    this.counters[1] += this.freqs[1];
    this.counters[2] += this.freqs[2];
  }

  // --- Bus feeder --------------------------------------------------------------
  private enqueue(...bytes: number[]): void {
    for (const b of bytes) {
      if (this.qLen >= QUEUE_SIZE) return;
      this.queue[(this.qHead + this.qLen) % QUEUE_SIZE] = b;
      this.qLen++;
    }
  }

  private finishFeed(): void {
    this.finished = true;
    const target = this.resume < 0 ? 0x1000 : this.resume | 0x1000;
    this.enqueue(0x4c, target & 0xff, target >> 8);
  }

  /**
   * Starts the NOP sled for a call that took `armCycles` ARM cycles. `irq` = audio interrupt
   * injection active (254 mode).
   */
  protected startFeed(armCycles: number, irq: boolean): void {
    this.feeding = true;
    this.drive = 0xea;
    this.qHead = 0;
    this.qLen = 0;
    this.feedLast = -1;
    this.resume = -1;
    this.finished = false;
    this.irqFeed = irq;
    this.stall = Math.max(1, Math.ceil(armCycles * this.cpuHz / this.clock.armHz));
  }

  /** Read while feeding: the byte the driver drives, or -1 once the feed has ended. */
  protected feedRead(addr: number): number {
    const a = addr & 0x1fff;
    if (this.resume < 0) {
      this.resume = a;
      this.feedLast = a;
      return this.drive;
    }
    if (a !== this.feedLast) {
      this.feedLast = a;
      if (this.qLen > 0) {
        this.drive = this.queue[this.qHead];
        this.qHead = (this.qHead + 1) % QUEUE_SIZE;
        this.qLen--;
      } else if (this.finished) {
        this.feeding = false;
        return -1;
      } else {
        this.drive = 0xea;
        if ((a & 0xfff) >= 0xff8) {
          // Sled about to leave the cartridge window: loop back to the resume address.
          const t = this.resume | 0x1000;
          this.drive = 0x4c;
          this.enqueue(t & 0xff, t >> 8, 0xea);
        }
      }
    }
    return this.drive;
  }

  protected peekFeed(): number { return this.drive; }

  // --- ARM calls ---------------------------------------------------------------
  /**
   * Runs ARM code until it returns to the driver. `entry`: Thumb address (bit 0 set) or ARM address
   * of a `add rN, pc, #1; bx rN` booter. Returns the ARM cycles used.
   */
  protected runArm(entry: number, stack: number): number {
    const cpu = this.cpu;
    cpu.r.fill(0);
    cpu.r[13] = stack;
    cpu.r[14] = ARM_RETURN;
    const c0 = cpu.cycles;
    const i0 = cpu.instructions;
    if (entry & 1) cpu.branch(entry);
    else if (!cpu.enterArm(entry)) return 0;
    cpu.run(ARM_INSTRUCTION_BUDGET);
    this.lastArmInstructions = cpu.instructions - i0;
    this.lastArmCycles = cpu.cycles - c0;
    return this.lastArmCycles;
  }

  /** Byte from the ARM address space (flash/RAM) without side effects. */
  protected armByte(addr: number): number { return this.cpu.peek8(addr); }

  // --- State -------------------------------------------------------------------
  protected saveBase(w: StateWriter): void {
    w.bytes(this.ram);
    w.u8(this.bank);
    for (let i = 0; i < 3; i++) { w.i32(this.counters[i]); w.i32(this.freqs[i]); }
    w.f64(this.musicAcc);
    w.f64(this.cpuHz);
    w.bool(this.feeding);
    w.u8(this.drive);
    w.u8(this.qLen);
    for (let i = 0; i < this.qLen; i++) w.u8(this.queue[(this.qHead + i) % QUEUE_SIZE]);
    w.i32(this.feedLast);
    w.i32(this.resume);
    w.f64(this.stall);
    w.bool(this.finished);
    w.bool(this.irqFeed);
    this.periph.saveState(w);
  }

  protected loadBase(r: StateReader): void {
    r.bytes(this.ram);
    this.bank = r.u8();
    for (let i = 0; i < 3; i++) { this.counters[i] = r.i32(); this.freqs[i] = r.i32(); }
    this.musicAcc = r.f64();
    this.cpuHz = r.f64();
    this.feeding = r.bool();
    this.drive = r.u8();
    this.qLen = r.u8();
    if (this.qLen > QUEUE_SIZE) throw new Error('Savestate corrupt (ARM feed queue)');
    this.qHead = 0;
    for (let i = 0; i < this.qLen; i++) this.queue[i] = r.u8();
    this.feedLast = r.i32();
    this.resume = r.i32();
    this.stall = r.f64();
    this.finished = r.bool();
    this.irqFeed = r.bool();
    this.periph.loadState(r);
  }
}
