/**
 * Cycle exact NMOS 6502 core in its 6507 package (no IRQ/NMI pins).
 *
 * Every tick() performs exactly one bus access with the address pattern of the real chip
 * (dummy reads, RMW dummy writes, page cross fix-up reads, stack dummy reads). The CPU is a
 * small state machine (opcode + cycle index + three latches), so it can be paused and
 * serialised between any two cycles. tick() never allocates.
 */
import type { Bus, StateReader, StateWriter, Stateful } from './types';

// --- Flags -------------------------------------------------------------------
const FC = 0x01, FZ = 0x02, FI = 0x04, FD = 0x08, FV = 0x40, FN = 0x80;

// --- Addressing modes / sequence classes -------------------------------------
const IMP = 0, IMM = 1, ZP = 2, ZPX = 3, ZPY = 4, ABS = 5, ABX = 6, ABY = 7, IZX = 8, IZY = 9, REL = 10, SPC = 11, RST = 12;
const MODE_NAMES = ['imp', 'imm', 'zp', 'zpx', 'zpy', 'abs', 'abx', 'aby', 'izx', 'izy', 'rel', 'spc'];
/** Cycle index at which the data access of read/write/RMW instructions starts, per mode. */
const DATA_CYCLE = [0, 0, 2, 3, 3, 3, 4, 4, 5, 5, 0, 0, 0];

// --- Operations (ids are indices into OP_NAMES) ---------------------------------
// Read class 0..20
const ORA = 0, AND = 1, EOR = 2, ADC = 3, SBC = 4, CMP = 5, CPX = 6, CPY = 7, BIT = 8, LDA = 9, LDX = 10, LDY = 11,
  LAX = 12, NOP = 13, LAS = 14, ANC = 15, ALR = 16, ARR = 17, XAA = 18, LXA = 19, SBX = 20;
// Write class 21..28
const STA = 21, STX = 22, STY = 23, SAX = 24, SHA = 25, SHX = 26, SHY = 27, TAS = 28;
// Read-modify-write class 29..40
const ASL = 29, LSR = 30, ROL = 31, ROR = 32, INC = 33, DEC = 34, SLO = 35, RLA = 36, SRE = 37, RRA = 38, DCP = 39, ISC = 40;
// Implied 41..57
const CLC = 41, SEC = 42, CLI = 43, SEI = 44, CLV = 45, CLD = 46, SED = 47, TAX = 48, TAY = 49, TXA = 50, TYA = 51,
  TSX = 52, TXS = 53, INX = 54, INY = 55, DEX = 56, DEY = 57;
// Control 58..69
const BRA = 58, BRK = 59, JSR = 60, RTI = 61, RTS = 62, PHA = 63, PHP = 64, PLA = 65, PLP = 66, JMP = 67, JMI = 68, JAM = 69;

const OP_NAMES = (
  'ORA AND EOR ADC SBC CMP CPX CPY BIT LDA LDX LDY LAX NOP LAS ANC ALR ARR XAA LXA SBX ' +
  'STA STX STY SAX SHA SHX SHY TAS ' +
  'ASL LSR ROL ROR INC DEC SLO RLA SRE RRA DCP ISC ' +
  'CLC SEC CLI SEI CLV CLD SED TAX TAY TXA TYA TSX TXS INX INY DEX DEY ' +
  'BRA BRK JSR RTI RTS PHA PHP PLA PLP JMP JMI JAM'
).split(' ');

const KIND_R = 0, KIND_W = 1, KIND_M = 2, KIND_X = 3;
const kindOf = (id: number): number => (id <= SBX ? KIND_R : id <= TAS ? KIND_W : id <= ISC ? KIND_M : KIND_X);

// Opcode matrix. BRA = conditional branch, JMI = JMP (ind), "spc" = own cycle sequence.
const MATRIX = [
  'BRK spc,ORA izx,JAM spc,SLO izx,NOP zp,ORA zp,ASL zp,SLO zp,PHP spc,ORA imm,ASL imp,ANC imm,NOP abs,ORA abs,ASL abs,SLO abs',
  'BRA rel,ORA izy,JAM spc,SLO izy,NOP zpx,ORA zpx,ASL zpx,SLO zpx,CLC imp,ORA aby,NOP imp,SLO aby,NOP abx,ORA abx,ASL abx,SLO abx',
  'JSR spc,AND izx,JAM spc,RLA izx,BIT zp,AND zp,ROL zp,RLA zp,PLP spc,AND imm,ROL imp,ANC imm,BIT abs,AND abs,ROL abs,RLA abs',
  'BRA rel,AND izy,JAM spc,RLA izy,NOP zpx,AND zpx,ROL zpx,RLA zpx,SEC imp,AND aby,NOP imp,RLA aby,NOP abx,AND abx,ROL abx,RLA abx',
  'RTI spc,EOR izx,JAM spc,SRE izx,NOP zp,EOR zp,LSR zp,SRE zp,PHA spc,EOR imm,LSR imp,ALR imm,JMP spc,EOR abs,LSR abs,SRE abs',
  'BRA rel,EOR izy,JAM spc,SRE izy,NOP zpx,EOR zpx,LSR zpx,SRE zpx,CLI imp,EOR aby,NOP imp,SRE aby,NOP abx,EOR abx,LSR abx,SRE abx',
  'RTS spc,ADC izx,JAM spc,RRA izx,NOP zp,ADC zp,ROR zp,RRA zp,PLA spc,ADC imm,ROR imp,ARR imm,JMI spc,ADC abs,ROR abs,RRA abs',
  'BRA rel,ADC izy,JAM spc,RRA izy,NOP zpx,ADC zpx,ROR zpx,RRA zpx,SEI imp,ADC aby,NOP imp,RRA aby,NOP abx,ADC abx,ROR abx,RRA abx',
  'NOP imm,STA izx,NOP imm,SAX izx,STY zp,STA zp,STX zp,SAX zp,DEY imp,NOP imm,TXA imp,XAA imm,STY abs,STA abs,STX abs,SAX abs',
  'BRA rel,STA izy,JAM spc,SHA izy,STY zpx,STA zpx,STX zpy,SAX zpy,TYA imp,STA aby,TXS imp,TAS aby,SHY abx,STA abx,SHX aby,SHA aby',
  'LDY imm,LDA izx,LDX imm,LAX izx,LDY zp,LDA zp,LDX zp,LAX zp,TAY imp,LDA imm,TAX imp,LXA imm,LDY abs,LDA abs,LDX abs,LAX abs',
  'BRA rel,LDA izy,JAM spc,LAX izy,LDY zpx,LDA zpx,LDX zpy,LAX zpy,CLV imp,LDA aby,TSX imp,LAS aby,LDY abx,LDA abx,LDX aby,LAX aby',
  'CPY imm,CMP izx,NOP imm,DCP izx,CPY zp,CMP zp,DEC zp,DCP zp,INY imp,CMP imm,DEX imp,SBX imm,CPY abs,CMP abs,DEC abs,DCP abs',
  'BRA rel,CMP izy,JAM spc,DCP izy,NOP zpx,CMP zpx,DEC zpx,DCP zpx,CLD imp,CMP aby,NOP imp,DCP aby,NOP abx,CMP abx,DEC abx,DCP abx',
  'CPX imm,SBC izx,NOP imm,ISC izx,CPX zp,SBC zp,INC zp,ISC zp,INX imp,SBC imm,NOP imp,SBC imm,CPX abs,SBC abs,INC abs,ISC abs',
  'BRA rel,SBC izy,JAM spc,ISC izy,NOP zpx,SBC zpx,INC zpx,ISC zpx,SED imp,SBC aby,NOP imp,ISC aby,NOP abx,SBC abx,INC abx,ISC abx',
];

const RESET_OP = 256;
const MODE = new Uint8Array(257);
const ID = new Uint8Array(257);
const KIND = new Uint8Array(257);
/** Bit t set = cycle t of this opcode is a write cycle (RDY does not halt it). */
const WMASK = new Uint16Array(257);

for (let row = 0; row < 16; row++) {
  const cells = MATRIX[row].split(',');
  for (let col = 0; col < 16; col++) {
    const op = row * 16 + col;
    const [name, mode] = cells[col].split(' ');
    const id = OP_NAMES.indexOf(name);
    const m = MODE_NAMES.indexOf(mode);
    if (id < 0 || m < 0 || (m === REL) !== (id === BRA)) throw new Error(`cpu table: bad entry ${cells[col]}`);
    MODE[op] = m;
    ID[op] = id;
    const kind = m === IMP || m === SPC || m === REL ? KIND_X : kindOf(id);
    KIND[op] = kind;
    const d = DATA_CYCLE[m];
    if (kind === KIND_W) WMASK[op] = 1 << d;
    else if (kind === KIND_M) WMASK[op] = (1 << (d + 1)) | (1 << (d + 2));
    else if (id === BRK) WMASK[op] = 0b11100;
    else if (id === JSR) WMASK[op] = 0b11000;
    else if (id === PHA || id === PHP) WMASK[op] = 0b100;
  }
}
MODE[RESET_OP] = RST;
KIND[RESET_OP] = KIND_X;

export class Cpu6507 implements Stateful {
  a = 0;
  x = 0;
  y = 0;
  sp = 0xfd;
  /** 16 bit. At an instruction boundary: address of the next opcode. */
  pc = 0;
  private flags = 0x34;
  /** Current opcode (256 = reset sequence). */
  private op = RESET_OP;
  /** Cycle index within the current instruction; 0 = opcode fetch. */
  private t = 0;
  /** Latches: effective address, base address / pointer, data. */
  private ea = 0;
  private tmp = 0;
  private val = 0;
  private isJammed = false;
  private finished = false;
  /** Address the current opcode was fetched from. */
  private opPc = 0;

  constructor(private readonly bus: Bus) {
    this.reset();
  }

  /** NV1BDIZC. Bits 4 and 5 always read as 1. */
  get p(): number { return this.flags; }
  set p(v: number) { this.flags = (v | 0x30) & 0xff; }

  /** The next tick fetches an opcode. */
  get atInstructionStart(): boolean { return this.t === 0 && this.op !== RESET_OP && !this.isJammed; }
  /** The last tick completed an instruction (or the reset sequence). */
  get justFinishedInstruction(): boolean { return this.finished; }
  get jammed(): boolean { return this.isJammed; }
  /** Opcode of the instruction in progress or last executed; -1 during the reset sequence (debugger). */
  get opcode(): number { return this.op === RESET_OP ? -1 : this.op; }
  /** Cycle index within the current instruction, 0 = next tick fetches the opcode (debugger). */
  get cycle(): number { return this.t; }
  /** Address of the instruction in progress, or of the next one at an instruction boundary (debugger). */
  get instructionAddress(): number { return this.t === 0 ? this.pc : this.opPc; }

  /** Starts the 7 cycle reset sequence; registers are cleared (power cycle semantics). */
  reset(): void {
    this.a = 0;
    this.x = 0;
    this.y = 0;
    this.sp = 0;
    this.flags = 0x34;
    this.op = RESET_OP;
    this.t = 0;
    this.opPc = this.pc;
    this.ea = 0;
    this.tmp = 0;
    this.val = 0;
    this.isJammed = false;
    this.finished = false;
  }

  saveState(w: StateWriter): void {
    w.u8(this.a);
    w.u8(this.x);
    w.u8(this.y);
    w.u8(this.sp);
    w.u8(this.flags);
    w.i32(this.pc);
    w.i32(this.opPc);
    w.i32(this.op);
    w.u8(this.t);
    w.i32(this.ea);
    w.i32(this.tmp);
    w.u8(this.val);
    w.bool(this.isJammed);
    w.bool(this.finished);
  }

  loadState(r: StateReader): void {
    this.a = r.u8();
    this.x = r.u8();
    this.y = r.u8();
    this.sp = r.u8();
    this.flags = r.u8() | 0x30;
    this.pc = r.i32() & 0xffff;
    this.opPc = r.i32() & 0xffff;
    const op = r.i32();
    if (op < 0 || op > RESET_OP) throw new Error('Savestate: bad CPU opcode');
    this.op = op;
    this.t = r.u8();
    if (this.t > 7) throw new Error('Savestate: bad CPU cycle');
    this.ea = r.i32() & 0xffff;
    this.tmp = r.i32() & 0xffff;
    this.val = r.u8();
    this.isJammed = r.bool();
    this.finished = r.bool();
  }

  /** One CPU cycle. rdy=false halts on read cycles (no bus access); write cycles proceed. */
  tick(rdy: boolean): void {
    this.finished = false;
    if (this.isJammed) return;
    const t = this.t;
    const op = this.op;
    if (!rdy && (t === 0 || ((WMASK[op] >> t) & 1) === 0)) return;
    const bus = this.bus;

    if (t === 0 && op !== RESET_OP) {
      this.opPc = this.pc;
      this.op = bus.read(this.pc) & 0xff;
      this.pc = (this.pc + 1) & 0xffff;
      this.t = 1;
      return;
    }
    this.t = t + 1;

    switch (MODE[op]) {
      case IMP:
        bus.read(this.pc);
        this.implied(ID[op]);
        this.finish();
        return;

      case IMM:
        this.readOp(ID[op], bus.read(this.pc));
        this.pc = (this.pc + 1) & 0xffff;
        this.finish();
        return;

      case ZP:
        if (t === 1) { this.ea = bus.read(this.pc); this.incPc(); return; }
        this.data(op, t - 2);
        return;

      case ZPX:
      case ZPY:
        if (t === 1) { this.tmp = bus.read(this.pc); this.incPc(); return; }
        if (t === 2) {
          bus.read(this.tmp);
          this.ea = (this.tmp + (MODE[op] === ZPX ? this.x : this.y)) & 0xff;
          return;
        }
        this.data(op, t - 3);
        return;

      case ABS:
        if (t === 1) { this.ea = bus.read(this.pc); this.incPc(); return; }
        if (t === 2) { this.ea |= bus.read(this.pc) << 8; this.incPc(); return; }
        this.data(op, t - 3);
        return;

      case ABX:
      case ABY:
        if (t === 1) { this.ea = bus.read(this.pc); this.incPc(); return; }
        if (t === 2) {
          this.tmp = this.ea | (bus.read(this.pc) << 8);
          this.incPc();
          this.ea = (this.tmp + (MODE[op] === ABX ? this.x : this.y)) & 0xffff;
          return;
        }
        if (t === 3) { this.fixup(op); return; }
        this.data(op, t - 4);
        return;

      case IZX:
        if (t === 1) { this.tmp = bus.read(this.pc); this.incPc(); return; }
        if (t === 2) { bus.read(this.tmp); this.tmp = (this.tmp + this.x) & 0xff; return; }
        if (t === 3) { this.ea = bus.read(this.tmp); return; }
        if (t === 4) { this.ea |= bus.read((this.tmp + 1) & 0xff) << 8; return; }
        this.data(op, t - 5);
        return;

      case IZY:
        if (t === 1) { this.tmp = bus.read(this.pc); this.incPc(); return; }
        if (t === 2) { this.ea = bus.read(this.tmp); return; }
        if (t === 3) {
          this.tmp = this.ea | (bus.read((this.tmp + 1) & 0xff) << 8);
          this.ea = (this.tmp + this.y) & 0xffff;
          return;
        }
        if (t === 4) { this.fixup(op); return; }
        this.data(op, t - 5);
        return;

      case REL:
        if (t === 1) {
          this.val = bus.read(this.pc);
          this.incPc();
          if (!this.branchTaken(op)) this.finish();
          return;
        }
        if (t === 2) {
          bus.read(this.pc);
          const target = (this.pc + ((this.val ^ 0x80) - 0x80)) & 0xffff;
          if (((target ^ this.pc) & 0xff00) === 0) {
            this.pc = target;
            this.finish();
          } else {
            this.ea = target;
            this.pc = (this.pc & 0xff00) | (target & 0xff);
          }
          return;
        }
        bus.read(this.pc);
        this.pc = this.ea;
        this.finish();
        return;

      case SPC:
        this.special(ID[op], t);
        return;

      case RST:
        this.resetCycle(t);
        return;
    }
  }

  // --- Cycle helpers -----------------------------------------------------------

  private finish(): void {
    this.t = 0;
    this.finished = true;
  }

  private incPc(): void {
    this.pc = (this.pc + 1) & 0xffff;
  }

  private push(v: number): void {
    this.bus.write(0x100 | this.sp, v);
    this.sp = (this.sp - 1) & 0xff;
  }

  /** Indexed modes: read at the un-fixed address (high byte not yet carried). */
  private fixup(op: number): void {
    const unfixed = (this.tmp & 0xff00) | (this.ea & 0xff);
    const v = this.bus.read(unfixed);
    if (unfixed === this.ea && KIND[op] === KIND_R) {
      this.readOp(ID[op], v);
      this.finish();
    }
  }

  /** Data phase of read / write / RMW instructions; s = cycle within the phase. */
  private data(op: number, s: number): void {
    const kind = KIND[op];
    if (kind === KIND_R) {
      this.readOp(ID[op], this.bus.read(this.ea));
      this.finish();
    } else if (kind === KIND_W) {
      this.store(ID[op]);
      this.finish();
    } else if (s === 0) {
      this.val = this.bus.read(this.ea);
    } else if (s === 1) {
      this.bus.write(this.ea, this.val);
      this.val = this.rmw(ID[op], this.val);
    } else {
      this.bus.write(this.ea, this.val);
      this.finish();
    }
  }

  private store(id: number): void {
    let v: number;
    switch (id) {
      case STA: v = this.a; break;
      case STX: v = this.x; break;
      case STY: v = this.y; break;
      case SAX: v = this.a & this.x; break;
      default: {
        // SHA / SHX / SHY / TAS: value ANDed with (base high byte + 1); on a page cross the
        // high byte of the address is replaced by the stored value.
        const h = ((this.tmp >> 8) + 1) & 0xff;
        if (id === SHA) v = this.a & this.x & h;
        else if (id === SHX) v = this.x & h;
        else if (id === SHY) v = this.y & h;
        else {
          this.sp = this.a & this.x;
          v = this.sp & h;
        }
        if ((this.tmp ^ this.ea) & 0xff00) this.ea = (v << 8) | (this.ea & 0xff);
      }
    }
    this.bus.write(this.ea, v);
  }

  private branchTaken(op: number): boolean {
    let flag: number;
    switch (op >> 6) {
      case 0: flag = this.flags & FN; break;
      case 1: flag = this.flags & FV; break;
      case 2: flag = this.flags & FC; break;
      default: flag = this.flags & FZ; break;
    }
    return (flag !== 0) === ((op & 0x20) !== 0);
  }

  private special(id: number, t: number): void {
    const bus = this.bus;
    switch (id) {
      case BRK:
        switch (t) {
          case 1: bus.read(this.pc); this.incPc(); return;
          case 2: this.push(this.pc >> 8); return;
          case 3: this.push(this.pc & 0xff); return;
          case 4: this.push(this.flags | 0x30); return;
          case 5: this.ea = bus.read(0xfffe); this.flags |= FI; return;
          default: this.pc = this.ea | (bus.read(0xffff) << 8); this.finish(); return;
        }
      case JSR:
        switch (t) {
          case 1: this.ea = bus.read(this.pc); this.incPc(); return;
          case 2: bus.read(0x100 | this.sp); return;
          case 3: this.push(this.pc >> 8); return;
          case 4: this.push(this.pc & 0xff); return;
          default: this.pc = this.ea | (bus.read(this.pc) << 8); this.finish(); return;
        }
      case RTI:
        switch (t) {
          case 1: bus.read(this.pc); return;
          case 2: bus.read(0x100 | this.sp); this.sp = (this.sp + 1) & 0xff; return;
          case 3: this.p = bus.read(0x100 | this.sp); this.sp = (this.sp + 1) & 0xff; return;
          case 4: this.ea = bus.read(0x100 | this.sp); this.sp = (this.sp + 1) & 0xff; return;
          default: this.pc = this.ea | (bus.read(0x100 | this.sp) << 8); this.finish(); return;
        }
      case RTS:
        switch (t) {
          case 1: bus.read(this.pc); return;
          case 2: bus.read(0x100 | this.sp); this.sp = (this.sp + 1) & 0xff; return;
          case 3: this.ea = bus.read(0x100 | this.sp); this.sp = (this.sp + 1) & 0xff; return;
          case 4: this.pc = this.ea | (bus.read(0x100 | this.sp) << 8); return;
          default: bus.read(this.pc); this.incPc(); this.finish(); return;
        }
      case PHA:
      case PHP:
        if (t === 1) { bus.read(this.pc); return; }
        this.push(id === PHA ? this.a : this.flags | 0x30);
        this.finish();
        return;
      case PLA:
      case PLP:
        if (t === 1) { bus.read(this.pc); return; }
        if (t === 2) { bus.read(0x100 | this.sp); this.sp = (this.sp + 1) & 0xff; return; }
        if (id === PLA) {
          this.a = bus.read(0x100 | this.sp);
          this.nz(this.a);
        } else {
          this.p = bus.read(0x100 | this.sp);
        }
        this.finish();
        return;
      case JMP:
        if (t === 1) { this.ea = bus.read(this.pc); this.incPc(); return; }
        this.pc = this.ea | (bus.read(this.pc) << 8);
        this.finish();
        return;
      case JMI:
        switch (t) {
          case 1: this.tmp = bus.read(this.pc); this.incPc(); return;
          case 2: this.tmp |= bus.read(this.pc) << 8; this.incPc(); return;
          case 3: this.ea = bus.read(this.tmp); return;
          // NMOS bug: the pointer's high byte is fetched without carry into the page.
          default:
            this.pc = this.ea | (bus.read((this.tmp & 0xff00) | ((this.tmp + 1) & 0xff)) << 8);
            this.finish();
            return;
        }
      case JAM:
      default:
        bus.read(this.pc);
        this.isJammed = true;
        return;
    }
  }

  private resetCycle(t: number): void {
    const bus = this.bus;
    if (t <= 1) {
      bus.read(this.pc);
    } else if (t <= 4) {
      bus.read(0x100 | this.sp);
      this.sp = (this.sp - 1) & 0xff;
    } else if (t === 5) {
      this.ea = bus.read(0xfffc);
      this.flags |= FI;
    } else {
      this.pc = this.ea | (bus.read(0xfffd) << 8);
      this.op = 0xea;
      this.finish();
    }
  }

  // --- ALU ---------------------------------------------------------------------

  private nz(v: number): void {
    this.flags = (this.flags & ~(FN | FZ)) | (v & FN) | (v === 0 ? FZ : 0);
  }

  private setC(c: boolean): void {
    this.flags = c ? this.flags | FC : this.flags & ~FC;
  }

  private compare(reg: number, v: number): void {
    const r = reg - v;
    this.setC(r >= 0);
    this.nz(r & 0xff);
  }

  private adc(v: number): void {
    const a = this.a;
    const c = this.flags & FC;
    if ((this.flags & FD) === 0) {
      const sum = a + v + c;
      this.flags &= ~(FC | FV);
      if (sum > 0xff) this.flags |= FC;
      if (~(a ^ v) & (a ^ sum) & 0x80) this.flags |= FV;
      this.a = sum & 0xff;
      this.nz(this.a);
      return;
    }
    // NMOS decimal: Z from the binary sum, N and V from the intermediate high nibble.
    let lo = (a & 0x0f) + (v & 0x0f) + c;
    if (lo > 9) lo += 6;
    let hi = (a >> 4) + (v >> 4) + (lo > 0x0f ? 1 : 0);
    const bin = (a + v + c) & 0xff;
    let f = this.flags & ~(FN | FV | FZ | FC);
    if (bin === 0) f |= FZ;
    f |= (hi << 4) & FN;
    if (~(a ^ v) & (a ^ (hi << 4)) & 0x80) f |= FV;
    if (hi > 9) hi += 6;
    if (hi > 0x0f) f |= FC;
    this.flags = f;
    this.a = ((hi << 4) | (lo & 0x0f)) & 0xff;
  }

  private sbc(v: number): void {
    const a = this.a;
    const borrow = (this.flags & FC) ^ 1;
    const diff = a - v - borrow;
    let f = this.flags & ~(FN | FV | FZ | FC);
    if (diff >= 0) f |= FC;
    if ((a ^ v) & (a ^ diff) & 0x80) f |= FV;
    f |= diff & FN;
    if ((diff & 0xff) === 0) f |= FZ;
    this.flags = f;
    if ((f & FD) === 0) {
      this.a = diff & 0xff;
      return;
    }
    // NMOS decimal: flags are those of the binary subtraction.
    let lo = (a & 0x0f) - (v & 0x0f) - borrow;
    let hi = (a >> 4) - (v >> 4);
    if (lo & 0x10) {
      lo -= 6;
      hi--;
    }
    if (hi & 0x10) hi -= 6;
    this.a = ((hi << 4) | (lo & 0x0f)) & 0xff;
  }

  private arr(v: number): void {
    const t = this.a & v;
    const cin = this.flags & FC;
    let r = (t >> 1) | (cin << 7);
    let f = this.flags & ~(FN | FV | FZ | FC);
    if ((this.flags & FD) === 0) {
      f |= r & FN;
      if (r === 0) f |= FZ;
      if (r & 0x40) f |= FC;
      if (((r >> 6) ^ (r >> 5)) & 1) f |= FV;
      this.flags = f;
      this.a = r;
      return;
    }
    f |= r & FN;
    if (r === 0) f |= FZ;
    if ((r ^ t) & 0x40) f |= FV;
    if ((t & 0x0f) + (t & 0x01) > 5) r = (r & 0xf0) | ((r + 6) & 0x0f);
    if ((t & 0xf0) + (t & 0x10) > 0x50) {
      r = (r + 0x60) & 0xff;
      f |= FC;
    }
    this.flags = f;
    this.a = r;
  }

  private readOp(id: number, v: number): void {
    switch (id) {
      case ORA: this.a |= v; this.nz(this.a); return;
      case AND: this.a &= v; this.nz(this.a); return;
      case EOR: this.a ^= v; this.nz(this.a); return;
      case ADC: this.adc(v); return;
      case SBC: this.sbc(v); return;
      case CMP: this.compare(this.a, v); return;
      case CPX: this.compare(this.x, v); return;
      case CPY: this.compare(this.y, v); return;
      case BIT:
        this.flags = (this.flags & ~(FN | FV | FZ)) | (v & (FN | FV)) | ((this.a & v) === 0 ? FZ : 0);
        return;
      case LDA: this.a = v; this.nz(v); return;
      case LDX: this.x = v; this.nz(v); return;
      case LDY: this.y = v; this.nz(v); return;
      case LAX: this.a = this.x = v; this.nz(v); return;
      case NOP: return;
      case LAS: v &= this.sp; this.a = this.x = this.sp = v; this.nz(v); return;
      case ANC: this.a &= v; this.nz(this.a); this.setC((this.a & 0x80) !== 0); return;
      case ALR: {
        const t = this.a & v;
        this.setC((t & 1) !== 0);
        this.a = t >> 1;
        this.nz(this.a);
        return;
      }
      case ARR: this.arr(v); return;
      case XAA: this.a = (this.a | 0xee) & this.x & v; this.nz(this.a); return;
      case LXA: this.a = this.x = (this.a | 0xee) & v; this.nz(this.a); return;
      case SBX: {
        const r = (this.a & this.x) - v;
        this.setC(r >= 0);
        this.x = r & 0xff;
        this.nz(this.x);
        return;
      }
    }
  }

  private rmw(id: number, v: number): number {
    switch (id) {
      case ASL: this.setC((v & 0x80) !== 0); v = (v << 1) & 0xff; break;
      case LSR: this.setC((v & 1) !== 0); v >>= 1; break;
      case ROL: { const c = this.flags & FC; this.setC((v & 0x80) !== 0); v = ((v << 1) | c) & 0xff; break; }
      case ROR: { const c = this.flags & FC; this.setC((v & 1) !== 0); v = (v >> 1) | (c << 7); break; }
      case INC: v = (v + 1) & 0xff; break;
      case DEC: v = (v - 1) & 0xff; break;
      case SLO: v = this.rmw(ASL, v); this.a |= v; this.nz(this.a); return v;
      case RLA: v = this.rmw(ROL, v); this.a &= v; this.nz(this.a); return v;
      case SRE: v = this.rmw(LSR, v); this.a ^= v; this.nz(this.a); return v;
      case RRA: v = this.rmw(ROR, v); this.adc(v); return v;
      case DCP: v = (v - 1) & 0xff; this.compare(this.a, v); return v;
      case ISC: v = (v + 1) & 0xff; this.sbc(v); return v;
    }
    this.nz(v);
    return v;
  }

  private implied(id: number): void {
    switch (id) {
      case NOP: return;
      case CLC: this.flags &= ~FC; return;
      case SEC: this.flags |= FC; return;
      case CLI: this.flags &= ~FI; return;
      case SEI: this.flags |= FI; return;
      case CLV: this.flags &= ~FV; return;
      case CLD: this.flags &= ~FD; return;
      case SED: this.flags |= FD; return;
      case TAX: this.x = this.a; this.nz(this.x); return;
      case TAY: this.y = this.a; this.nz(this.y); return;
      case TXA: this.a = this.x; this.nz(this.a); return;
      case TYA: this.a = this.y; this.nz(this.a); return;
      case TSX: this.x = this.sp; this.nz(this.x); return;
      case TXS: this.sp = this.x; return;
      case INX: this.x = (this.x + 1) & 0xff; this.nz(this.x); return;
      case INY: this.y = (this.y + 1) & 0xff; this.nz(this.y); return;
      case DEX: this.x = (this.x - 1) & 0xff; this.nz(this.x); return;
      case DEY: this.y = (this.y - 1) & 0xff; this.nz(this.y); return;
      default: this.a = this.rmw(id, this.a); return; // ASL/LSR/ROL/ROR A
    }
  }
}
