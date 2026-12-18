/**
 * ARM7TDMI interpreter for the Thumb instruction set (ARMv4T, Thumb-1), as found in the NXP LPC2103
 * of the Harmony/Melody boards. Memory map: flash (the cartridge image) at 0x00000000, RAM at
 * 0x40000000 (mirrored over 0x4xxxxxxx), peripherals at 0xE0000000 and above (see lpc.ts).
 *
 * Behaviour follows the ARM7TDMI data sheet (ARM DDI 0029) and the ARMv4T architecture manual:
 * - Flags: logical ops set N/Z only; shifts set C from the last bit out; LSR/ASR #0 mean #32;
 *   register shifts use the bottom byte of the shift register (0 = no change, >=32 rules).
 *   MUL sets N/Z, leaves C and V unchanged (C is architecturally "unpredictable" on v4).
 * - Unaligned accesses (ARM7TDMI): LDR rotates the aligned word right by 8*(addr&3); LDRH at an
 *   odd address rotates the aligned halfword right by 8; LDSH at an odd address loads the byte
 *   sign-extended; STR/STRH ignore the low address bits; LDM/STM/PUSH/POP use word aligned addresses.
 * - LDM/STM with an empty list transfer R15 and move the base by 0x40 (v4 quirk). LDMIA with the base
 *   in the list does no write-back; STMIA stores the original base if it is the first listed register,
 *   otherwise the written-back value.
 * - POP {PC}, MOV PC and ADD PC stay in Thumb state (bit 0 ignored, v4T). Only BX changes state.
 *
 * ARM state is not interpreted. Entering it is allowed for the return address `ARM_RETURN` (ends
 * `run`), and for the standard C booter `add rN, pc, #1; bx rN` that every Harmony C runtime starts
 * with. Anything else stops with an ArmError.
 *
 * Cycles: ARM7TDMI S/N/I counts per instruction with the LPC MAM (memory accelerator) model:
 * flash accesses cost MAMTIM cycles unless served by the 128 bit line buffers (mode 2: current
 * fetch line, sequentially prefetched next line, branch trail line, data line; mode 1: sequential
 * code only; mode 0: none). RAM costs 1 cycle per access, peripherals (APB) 2.
 */
import type { LpcPeripherals } from './lpc';

/** Return address (ARM state) that ends `run`. Outside every mapped region. */
export const ARM_RETURN = 0x0eff_fff0;

export class ArmError extends Error {}

/** Called when the PC enters [0, hookLimit) (the driver area). Must set `cpu.pc` and return true, or return false. */
export type ArmHook = (cpu: ThumbCpu, pc: number) => boolean;

const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

function hex(v: number): string {
  return '0x' + (v >>> 0).toString(16).padStart(8, '0');
}

export class ThumbCpu {
  /** R0-R15. R15 holds the address of the current instruction + 4 while it executes. */
  readonly r = new Int32Array(16);
  /** Address of the next instruction to execute (Thumb, even). */
  pc = 0;
  n = 0;
  z = 0;
  c = 0;
  v = 0;
  /** ARM clock cycles spent by `run` calls (also forwarded to the peripherals clock). */
  cycles = 0;
  /** Instructions executed, total. */
  instructions = 0;
  hookLimit = 0;
  hook: ArmHook | null = null;

  private readonly flash8: Uint8Array;
  private readonly flash16: Uint16Array;
  private readonly flash32: Int32Array;
  private readonly flashSize: number;
  private readonly ram16: Uint16Array;
  private readonly ram32: Int32Array;
  private readonly ramMask: number;
  private fetchLine = -1;
  private trailLine = -1;
  private dataLine = -1;
  private seq = false;
  /** Value of `cycles` when the peripherals clock was last brought up to date. */
  private synced = 0;

  constructor(flash: Uint8Array, readonly ram: Uint8Array, readonly periph: LpcPeripherals) {
    if (!LITTLE_ENDIAN) throw new Error('ARM-Emulation benötigt eine Little-Endian-Plattform');
    if (ram.length & (ram.length - 1) || ram.byteOffset & 3) throw new Error('ARM RAM size must be a power of two');
    let copy = flash;
    if (flash.length & 3 || flash.byteOffset & 3) {
      copy = new Uint8Array((flash.length + 3) & ~3);
      copy.set(flash);
    }
    this.flash8 = copy;
    this.flash16 = new Uint16Array(copy.buffer, copy.byteOffset, copy.length >> 1);
    this.flash32 = new Int32Array(copy.buffer, copy.byteOffset, copy.length >> 2);
    this.flashSize = flash.length;
    this.ram16 = new Uint16Array(ram.buffer, ram.byteOffset, ram.length >> 1);
    this.ram32 = new Int32Array(ram.buffer, ram.byteOffset, ram.length >> 2);
    this.ramMask = ram.length - 1;
  }

  // --- Flags -----------------------------------------------------------------
  get cpsrFlags(): number { return (this.n << 31) | (this.z << 30) | (this.c << 29) | (this.v << 28); }
  set cpsrFlags(f: number) {
    this.n = (f >>> 31) & 1;
    this.z = (f >>> 30) & 1;
    this.c = (f >>> 29) & 1;
    this.v = (f >>> 28) & 1;
  }

  // --- Memory ----------------------------------------------------------------
  private flashData(a: number): void {
    const p = this.periph;
    if (p.mamcr === 2) {
      const line = a >>> 4;
      if (line === this.dataLine) { this.cycles += 1; return; }
      this.dataLine = line;
    }
    this.cycles += p.mamtim || 1;
  }

  read32(addr: number): number {
    const a = addr >>> 0;
    let v: number;
    if (a < this.flashSize) { this.flashData(a); v = this.flash32[a >>> 2]; }
    else if (a >>> 28 === 4) { this.cycles += 1; v = this.ram32[(a & this.ramMask) >>> 2]; }
    else if (a >= 0xe0000000) { this.cycles += 2; this.syncClock(); v = this.periph.read(a & ~3) | 0; }
    else { this.cycles += 1; v = 0; }
    const rot = (a & 3) << 3;
    return rot ? (v >>> rot) | (v << (32 - rot)) : v;
  }

  /** Halfword at an even address, zero-extended. */
  read16(addr: number): number {
    const a = addr >>> 0;
    if (a < this.flashSize) { this.flashData(a); return this.flash16[a >>> 1]; }
    if (a >>> 28 === 4) { this.cycles += 1; return this.ram16[(a & this.ramMask) >>> 1]; }
    if (a >= 0xe0000000) { this.cycles += 2; this.syncClock(); return (this.periph.read(a & ~3) >>> ((a & 2) << 3)) & 0xffff; }
    this.cycles += 1;
    return 0;
  }

  read8(addr: number): number {
    const a = addr >>> 0;
    if (a < this.flashSize) { this.flashData(a); return this.flash8[a]; }
    if (a >>> 28 === 4) { this.cycles += 1; return this.ram[a & this.ramMask]; }
    if (a >= 0xe0000000) { this.cycles += 2; this.syncClock(); return (this.periph.read(a & ~3) >>> ((a & 3) << 3)) & 0xff; }
    this.cycles += 1;
    return 0;
  }

  write32(addr: number, value: number): void {
    const a = addr >>> 0;
    if (a >>> 28 === 4) { this.cycles += 1; this.ram32[(a & this.ramMask) >>> 2] = value; return; }
    if (a >= 0xe0000000) { this.cycles += 2; this.syncClock(); this.periph.write(a & ~3, value | 0); return; }
    this.cycles += 1; // flash and unmapped: ignored
  }

  write16(addr: number, value: number): void {
    const a = addr >>> 0;
    if (a >>> 28 === 4) { this.cycles += 1; this.ram16[(a & this.ramMask) >>> 1] = value; return; }
    if (a >= 0xe0000000) { this.cycles += 2; this.syncClock(); this.periph.write(a & ~3, value & 0xffff); return; }
    this.cycles += 1;
  }

  write8(addr: number, value: number): void {
    const a = addr >>> 0;
    if (a >>> 28 === 4) { this.cycles += 1; this.ram[a & this.ramMask] = value; return; }
    if (a >= 0xe0000000) { this.cycles += 2; this.syncClock(); this.periph.write(a & ~3, value & 0xff); return; }
    this.cycles += 1;
  }

  /** Adds the cycles run since the last call to the peripherals clock (timers read live time). */
  syncClock(): void {
    this.periph.clock += this.cycles - this.synced;
    this.synced = this.cycles;
  }

  /** Side-effect free byte read for the cartridge logic (no cycles, no peripherals). */
  peek8(addr: number): number {
    const a = addr >>> 0;
    if (a < this.flashSize) return this.flash8[a];
    if (a >>> 28 === 4) return this.ram[a & this.ramMask];
    return 0;
  }

  peek32(addr: number): number {
    const a = addr >>> 0;
    if (a < this.flashSize) return this.flash32[a >>> 2];
    if (a >>> 28 === 4) return this.ram32[(a & this.ramMask) >>> 2];
    return 0;
  }

  // --- Control flow helpers ---------------------------------------------------
  /** Branch to a Thumb address (bit 0 ignored); costs the pipeline refill. */
  branch(target: number): void {
    this.pc = (target & ~1) >>> 0;
    this.seq = false;
    this.cycles += 1;
  }

  /** BX semantics: bit 0 selects Thumb; ARM targets must be ARM_RETURN or the C booter. Returns false at ARM_RETURN. */
  interwork(target: number): boolean {
    const t = target >>> 0;
    if (t & 1) { this.branch(t); return true; }
    if (t === ARM_RETURN) { this.pc = t; return false; }
    return this.enterArm(t);
  }

  /** Emulates the `add rN, pc, #1; bx rN` ARM-state prologue at `addr`; otherwise throws. */
  enterArm(addr: number): boolean {
    const a = addr >>> 0;
    if (a === ARM_RETURN) { this.pc = a; return false; }
    if ((a & 3) === 0 && a + 8 <= this.flashSize) {
      const w1 = this.flash32[a >>> 2] >>> 0;
      const w2 = this.flash32[(a >>> 2) + 1] >>> 0;
      const rd = (w1 >>> 12) & 15;
      if (((w1 & 0xffff0fff) >>> 0) === 0xe28f0001 && w2 === ((0xe12fff10 | rd) >>> 0) && rd < 15) {
        this.r[rd] = a + 9;
        this.cycles += 4; // ADD (1S) + BX (2S+1N)
        this.branch(a + 8);
        return true;
      }
    }
    throw new ArmError(`ARM-Code: Wechsel in den ARM-Modus bei ${hex(a)} wird nicht unterstützt`);
  }

  // --- Execution ---------------------------------------------------------------
  /**
   * Runs Thumb code from `this.pc` until an interworking branch reaches ARM_RETURN. Throws ArmError on
   * undefined instructions, a jump into unmapped memory, or when `maxInstructions` are exceeded.
   */
  run(maxInstructions: number): void {
    const r = this.r;
    const flash16 = this.flash16;
    const ram16 = this.ram16;
    const flashSize = this.flashSize;
    const ramMask = this.ramMask;
    const periph = this.periph;
    let budget = maxInstructions;
    let pc = this.pc;
    this.fetchLine = this.trailLine = this.dataLine = -1;
    this.seq = false;
    try {
      for (;;) {
        if (pc < this.hookLimit) {
          this.pc = pc;
          if (!this.hook || !this.hook(this, pc)) throw new ArmError(`ARM-Code: Sprung in den Treiberbereich bei ${hex(pc)}`);
          if (this.pc === ARM_RETURN) return;
          pc = this.pc;
          continue;
        }
        if (--budget < 0) {
          throw new ArmError(`ARM-Code: mehr als ${maxInstructions} Befehle ohne Rückkehr (Endlosschleife?) bei ${hex(pc)}`);
        }
        // Fetch
        let op: number;
        if (pc < flashSize) {
          op = flash16[pc >>> 1];
          const line = pc >>> 4;
          const mode = periph.mamcr;
          if (mode === 0) this.cycles += periph.mamtim || 1;
          else if (this.seq) {
            // Sequential: current line buffer or the prefetched next line.
            if (line === this.fetchLine) this.cycles += 1;
            else { this.cycles += line === this.fetchLine + 1 ? 1 : periph.mamtim || 1; this.fetchLine = line; }
          } else {
            // Branch target: mode 2 hits the current line and the branch trail buffer, mode 1 never.
            this.cycles += mode === 2 && (line === this.fetchLine || line === this.trailLine) ? 1 : periph.mamtim || 1;
            this.trailLine = line;
            this.fetchLine = line;
          }
        } else if (pc >>> 28 === 4) {
          op = ram16[(pc & ramMask) >>> 1];
          this.cycles += 1;
        } else {
          throw new ArmError(`ARM-Code: Befehlsabruf aus nicht belegtem Speicher bei ${hex(pc)}`);
        }
        this.seq = true;
        this.instructions++;
        const cur = pc;
        pc = (pc + 2) >>> 0;
        r[15] = cur + 4;

        switch (op >>> 11) {
          case 0: { // LSL Rd, Rs, #imm
            const rd = op & 7, val = r[(op >>> 3) & 7], sh = (op >>> 6) & 31;
            let res = val;
            if (sh) { this.c = (val >>> (32 - sh)) & 1; res = val << sh; }
            r[rd] = res;
            this.n = res >>> 31; this.z = res === 0 ? 1 : 0;
            break;
          }
          case 1: { // LSR Rd, Rs, #imm (0 = 32)
            const rd = op & 7, val = r[(op >>> 3) & 7], sh = (op >>> 6) & 31;
            let res: number;
            if (sh) { this.c = (val >>> (sh - 1)) & 1; res = val >>> sh; } else { this.c = val >>> 31; res = 0; }
            r[rd] = res;
            this.n = res >>> 31; this.z = res === 0 ? 1 : 0;
            break;
          }
          case 2: { // ASR Rd, Rs, #imm (0 = 32)
            const rd = op & 7, val = r[(op >>> 3) & 7], sh = (op >>> 6) & 31;
            let res: number;
            if (sh) { this.c = (val >> (sh - 1)) & 1; res = val >> sh; } else { this.c = val >>> 31; res = val >> 31; }
            r[rd] = res;
            this.n = res >>> 31; this.z = res === 0 ? 1 : 0;
            break;
          }
          case 3: { // ADD/SUB Rd, Rs, Rn|#imm3
            const rd = op & 7, a = r[(op >>> 3) & 7], f = (op >>> 6) & 7;
            const b = op & 0x0400 ? f : r[f];
            r[rd] = op & 0x0200 ? this.sub(a, b) : this.add(a, b);
            break;
          }
          case 4: { // MOV Rd, #imm8
            const imm = op & 0xff;
            r[(op >>> 8) & 7] = imm;
            this.n = 0; this.z = imm === 0 ? 1 : 0;
            break;
          }
          case 5: this.sub(r[(op >>> 8) & 7], op & 0xff); break; // CMP
          case 6: { const rd = (op >>> 8) & 7; r[rd] = this.add(r[rd], op & 0xff); break; }
          case 7: { const rd = (op >>> 8) & 7; r[rd] = this.sub(r[rd], op & 0xff); break; }
          case 8:
            if ((op & 0x0400) === 0) this.alu(op);
            else {
              // Hi register operations / BX
              const rs = (op >>> 3) & 15;
              const rd = (op & 7) | ((op >>> 4) & 8);
              const val = r[rs];
              switch ((op >>> 8) & 3) {
                case 0: // ADD
                  if (rd === 15) { this.branch(r[15] + val); pc = this.pc; }
                  else r[rd] = r[rd] + val;
                  break;
                case 1: this.sub(r[rd], val); break; // CMP
                case 2: // MOV
                  if (rd === 15) { this.branch(val); pc = this.pc; }
                  else r[rd] = val;
                  break;
                case 3: // BX (BLX does not exist on v4T)
                  if (op & 0x80) throw this.undefinedOp(op, cur);
                  this.cycles += 1;
                  if (!this.interwork(val)) return;
                  pc = this.pc;
                  break;
              }
            }
            break;
          case 9: // LDR Rd, [PC, #imm8*4]
            r[(op >>> 8) & 7] = this.read32(((r[15] & ~2) + ((op & 0xff) << 2)) >>> 0);
            this.cycles += 1; this.seq = false;
            break;
          case 10: case 11: { // Load/store with register offset
            const rd = op & 7;
            const addr = (r[(op >>> 3) & 7] + r[(op >>> 6) & 7]) >>> 0;
            this.loadStore((op >>> 9) & 7, rd, addr);
            break;
          }
          case 12: // STR Rd, [Rb, #imm5*4]
            this.write32((r[(op >>> 3) & 7] + ((op >>> 4) & 0x7c)) & ~3, r[op & 7]);
            this.seq = false;
            break;
          case 13: // LDR Rd, [Rb, #imm5*4]
            r[op & 7] = this.read32(r[(op >>> 3) & 7] + ((op >>> 4) & 0x7c));
            this.cycles += 1; this.seq = false;
            break;
          case 14: // STRB
            this.write8(r[(op >>> 3) & 7] + ((op >>> 6) & 31), r[op & 7] & 0xff);
            this.seq = false;
            break;
          case 15: // LDRB
            r[op & 7] = this.read8(r[(op >>> 3) & 7] + ((op >>> 6) & 31));
            this.cycles += 1; this.seq = false;
            break;
          case 16: // STRH Rd, [Rb, #imm5*2]
            this.write16((r[(op >>> 3) & 7] + ((op >>> 5) & 0x3e)) & ~1, r[op & 7] & 0xffff);
            this.seq = false;
            break;
          case 17: // LDRH
            r[op & 7] = this.loadHalf(r[(op >>> 3) & 7] + ((op >>> 5) & 0x3e));
            this.cycles += 1; this.seq = false;
            break;
          case 18: // STR Rd, [SP, #imm8*4]
            this.write32((r[13] + ((op & 0xff) << 2)) & ~3, r[(op >>> 8) & 7]);
            this.seq = false;
            break;
          case 19: // LDR Rd, [SP, #imm8*4]
            r[(op >>> 8) & 7] = this.read32(r[13] + ((op & 0xff) << 2));
            this.cycles += 1; this.seq = false;
            break;
          case 20: r[(op >>> 8) & 7] = (r[15] & ~2) + ((op & 0xff) << 2); break; // ADD Rd, PC, #imm
          case 21: r[(op >>> 8) & 7] = r[13] + ((op & 0xff) << 2); break; // ADD Rd, SP, #imm
          case 22: case 23:
            switch ((op >>> 8) & 15) {
              case 0: { // ADD/SUB SP, #imm7*4
                const off = (op & 0x7f) << 2;
                r[13] = op & 0x80 ? r[13] - off : r[13] + off;
                break;
              }
              case 4: case 5: this.push(op); break;
              case 12: case 13:
                if (this.pop(op)) pc = this.pc;
                break;
              default: throw this.undefinedOp(op, cur);
            }
            break;
          case 24: this.stmia(op, cur); break;
          case 25: if (this.ldmia(op)) pc = this.pc; break;
          case 26: case 27: { // Bcc / SWI
            const cond = (op >>> 8) & 15;
            if (cond >= 14) {
              if (cond === 15) throw new ArmError(`ARM-Code: SWI ${op & 0xff} bei ${hex(cur)} wird nicht unterstützt`);
              throw this.undefinedOp(op, cur);
            }
            if (this.condition(cond)) {
              this.branch(r[15] + (((op & 0xff) << 24) >> 23));
              pc = this.pc;
            }
            break;
          }
          case 28: // B
            this.branch(r[15] + (((op & 0x7ff) << 21) >> 20));
            pc = this.pc;
            break;
          case 29: throw this.undefinedOp(op, cur); // BLX suffix (v5 only)
          case 30: // BL prefix
            r[14] = r[15] + (((op & 0x7ff) << 21) >> 9);
            break;
          case 31: { // BL suffix
            const target = r[14] + ((op & 0x7ff) << 1);
            r[14] = pc | 1;
            this.branch(target);
            pc = this.pc;
            break;
          }
        }
      }
    } finally {
      this.pc = pc;
      this.syncClock();
    }
  }

  private undefinedOp(op: number, at: number): ArmError {
    return new ArmError(`ARM-Code: undefinierter Thumb-Befehl 0x${op.toString(16).padStart(4, '0')} bei ${hex(at)}`);
  }

  condition(cond: number): boolean {
    switch (cond) {
      case 0: return this.z === 1;
      case 1: return this.z === 0;
      case 2: return this.c === 1;
      case 3: return this.c === 0;
      case 4: return this.n === 1;
      case 5: return this.n === 0;
      case 6: return this.v === 1;
      case 7: return this.v === 0;
      case 8: return this.c === 1 && this.z === 0;
      case 9: return this.c === 0 || this.z === 1;
      case 10: return this.n === this.v;
      case 11: return this.n !== this.v;
      case 12: return this.z === 0 && this.n === this.v;
      case 13: return this.z === 1 || this.n !== this.v;
      default: return true;
    }
  }

  private add(a: number, b: number): number {
    const sum = (a >>> 0) + (b >>> 0);
    const res = sum | 0;
    this.n = res >>> 31;
    this.z = res === 0 ? 1 : 0;
    this.c = sum > 0xffffffff ? 1 : 0;
    this.v = ((a ^ res) & (b ^ res)) >>> 31;
    return res;
  }

  private sub(a: number, b: number): number {
    const res = (a - b) | 0;
    this.n = res >>> 31;
    this.z = res === 0 ? 1 : 0;
    this.c = (a >>> 0) >= (b >>> 0) ? 1 : 0;
    this.v = ((a ^ b) & (a ^ res)) >>> 31;
    return res;
  }

  private logic(res: number): number {
    this.n = res >>> 31;
    this.z = res === 0 ? 1 : 0;
    return res;
  }

  /** Format 4: data processing on low registers. */
  private alu(op: number): void {
    const r = this.r;
    const rd = op & 7;
    const a = r[rd];
    const b = r[(op >>> 3) & 7];
    switch ((op >>> 6) & 15) {
      case 0: r[rd] = this.logic(a & b); break; // AND
      case 1: r[rd] = this.logic(a ^ b); break; // EOR
      case 2: { // LSL Rd, Rs
        const s = b & 0xff;
        let res = a;
        if (s !== 0) {
          if (s < 32) { this.c = (a >>> (32 - s)) & 1; res = a << s; }
          else { this.c = s === 32 ? a & 1 : 0; res = 0; }
        }
        r[rd] = this.logic(res);
        this.cycles += 1;
        break;
      }
      case 3: { // LSR
        const s = b & 0xff;
        let res = a;
        if (s !== 0) {
          if (s < 32) { this.c = (a >>> (s - 1)) & 1; res = a >>> s; }
          else { this.c = s === 32 ? a >>> 31 : 0; res = 0; }
        }
        r[rd] = this.logic(res | 0);
        this.cycles += 1;
        break;
      }
      case 4: { // ASR
        const s = b & 0xff;
        let res = a;
        if (s !== 0) {
          if (s < 32) { this.c = (a >> (s - 1)) & 1; res = a >> s; }
          else { this.c = a >>> 31; res = a >> 31; }
        }
        r[rd] = this.logic(res);
        this.cycles += 1;
        break;
      }
      case 5: { // ADC
        const sum = (a >>> 0) + (b >>> 0) + this.c;
        const res = sum | 0;
        this.c = sum > 0xffffffff ? 1 : 0;
        this.v = ((a ^ res) & (b ^ res)) >>> 31;
        r[rd] = this.logic(res);
        break;
      }
      case 6: { // SBC
        const borrow = 1 - this.c;
        const res = (a - b - borrow) | 0;
        this.c = (a >>> 0) >= (b >>> 0) + borrow ? 1 : 0;
        this.v = ((a ^ b) & (a ^ res)) >>> 31;
        r[rd] = this.logic(res);
        break;
      }
      case 7: { // ROR
        const s = b & 0xff;
        let res = a;
        if (s !== 0) {
          const k = s & 31;
          if (k === 0) this.c = a >>> 31;
          else { res = (a >>> k) | (a << (32 - k)); this.c = (a >>> (k - 1)) & 1; }
        }
        r[rd] = this.logic(res);
        this.cycles += 1;
        break;
      }
      case 8: this.logic(a & b); break; // TST
      case 9: r[rd] = this.sub(0, b); break; // NEG
      case 10: this.sub(a, b); break; // CMP
      case 11: this.add(a, b); break; // CMN
      case 12: r[rd] = this.logic(a | b); break; // ORR
      case 13: { // MUL: Rd = Rs * Rd. Early termination on the multiplier (Rd).
        r[rd] = this.logic(Math.imul(a, b));
        const m = a >> 8;
        this.cycles += m === 0 || m === -1 ? 1 : (a >> 16 === 0 || a >> 16 === -1) ? 2 : (a >> 24 === 0 || a >> 24 === -1) ? 3 : 4;
        break;
      }
      case 14: r[rd] = this.logic(a & ~b); break; // BIC
      case 15: r[rd] = this.logic(~b); break; // MVN
    }
  }

  private loadHalf(addr: number): number {
    const a = addr >>> 0;
    const h = this.read16(a & ~1);
    return a & 1 ? ((h >>> 8) | (h << 24)) | 0 : h;
  }

  /** Formats 7 and 8 (register offset). */
  private loadStore(kind: number, rd: number, addr: number): void {
    const r = this.r;
    this.seq = false;
    switch (kind) {
      case 0: this.write32(addr & ~3, r[rd]); return; // STR
      case 1: this.write16(addr & ~1, r[rd] & 0xffff); return; // STRH
      case 2: this.write8(addr, r[rd] & 0xff); return; // STRB
      case 3: r[rd] = (this.read8(addr) << 24) >> 24; break; // LDSB
      case 4: r[rd] = this.read32(addr); break; // LDR
      case 5: r[rd] = this.loadHalf(addr); break; // LDRH
      case 6: r[rd] = this.read8(addr); break; // LDRB
      case 7: // LDSH (odd address: sign-extended byte on ARM7TDMI)
        r[rd] = addr & 1 ? (this.read8(addr) << 24) >> 24 : (this.read16(addr) << 16) >> 16;
        break;
    }
    this.cycles += 1;
  }

  private push(op: number): void {
    const r = this.r;
    const list = op & 0xff;
    const lr = (op >>> 8) & 1;
    let count = lr;
    for (let i = 0; i < 8; i++) if (list & (1 << i)) count++;
    this.seq = false;
    if (count === 0) { // empty list: stores PC, SP -= 0x40
      r[13] -= 0x40;
      this.write32(r[13] & ~3, r[15] + 2);
      return;
    }
    let addr = (r[13] - count * 4) >>> 0;
    r[13] = addr;
    for (let i = 0; i < 8; i++) {
      if (list & (1 << i)) { this.write32(addr & ~3, r[i]); addr += 4; }
    }
    if (lr) this.write32(addr & ~3, r[14]);
  }

  /** Returns true if the PC was loaded. */
  private pop(op: number): boolean {
    const r = this.r;
    const list = op & 0xff;
    const loadPc = (op >>> 8) & 1;
    this.seq = false;
    let addr = r[13] >>> 0;
    if (list === 0 && !loadPc) { // empty list: loads PC, SP += 0x40
      const v = this.read32(addr & ~3);
      r[13] = addr + 0x40;
      this.cycles += 1;
      this.branch(v);
      return true;
    }
    for (let i = 0; i < 8; i++) {
      if (list & (1 << i)) { r[i] = this.read32(addr & ~3); addr += 4; }
    }
    this.cycles += 1;
    if (loadPc) {
      const v = this.read32(addr & ~3);
      r[13] = addr + 4;
      this.branch(v); // v4T: no interworking, stays in Thumb state
      return true;
    }
    r[13] = addr;
    return false;
  }

  private stmia(op: number, cur: number): void {
    const r = this.r;
    const rb = (op >>> 8) & 7;
    const list = op & 0xff;
    this.seq = false;
    let addr = r[rb] >>> 0;
    if (list === 0) {
      this.write32(addr & ~3, cur + 6);
      r[rb] = addr + 0x40;
      return;
    }
    let count = 0;
    for (let i = 0; i < 8; i++) if (list & (1 << i)) count++;
    const end = (addr + count * 4) | 0;
    const firstIsBase = (list & ((1 << rb) - 1)) === 0;
    for (let i = 0; i < 8; i++) {
      if (!(list & (1 << i))) continue;
      const v = i === rb && !firstIsBase ? end : r[i];
      this.write32(addr & ~3, v);
      addr += 4;
    }
    r[rb] = end;
  }

  /** Returns true if the PC was loaded (empty list quirk). */
  private ldmia(op: number): boolean {
    const r = this.r;
    const rb = (op >>> 8) & 7;
    const list = op & 0xff;
    this.seq = false;
    let addr = r[rb] >>> 0;
    this.cycles += 1;
    if (list === 0) {
      const v = this.read32(addr & ~3);
      r[rb] = addr + 0x40;
      this.branch(v);
      return true;
    }
    for (let i = 0; i < 8; i++) {
      if (list & (1 << i)) { r[i] = this.read32(addr & ~3); addr += 4; }
    }
    if (!(list & (1 << rb))) r[rb] = addr;
    return false;
  }
}
