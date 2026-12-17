import { OPCODES, type Mode } from './opcodes';

/** TIA register names for writes (index = address & 0x3f). Undefined = no name. */
export const TIA_WRITE_NAMES: readonly (string | undefined)[] = [
  'VSYNC', 'VBLANK', 'WSYNC', 'RSYNC', 'NUSIZ0', 'NUSIZ1', 'COLUP0', 'COLUP1',
  'COLUPF', 'COLUBK', 'CTRLPF', 'REFP0', 'REFP1', 'PF0', 'PF1', 'PF2',
  'RESP0', 'RESP1', 'RESM0', 'RESM1', 'RESBL', 'AUDC0', 'AUDC1', 'AUDF0',
  'AUDF1', 'AUDV0', 'AUDV1', 'GRP0', 'GRP1', 'ENAM0', 'ENAM1', 'ENABL',
  'HMP0', 'HMP1', 'HMM0', 'HMM1', 'HMBL', 'VDELP0', 'VDELP1', 'VDELBL',
  'RESMP0', 'RESMP1', 'HMOVE', 'HMCLR', 'CXCLR',
];

/** TIA register names for reads (index = address & 0x3f). Undefined = no name. */
export const TIA_READ_NAMES: readonly (string | undefined)[] = [
  'CXM0P', 'CXM1P', 'CXP0FB', 'CXP1FB', 'CXM0FB', 'CXM1FB', 'CXBLPF', 'CXPPMM',
  'INPT0', 'INPT1', 'INPT2', 'INPT3', 'INPT4', 'INPT5',
];

/** RIOT register names, keyed by full address $0280..$0297 (read and write names). */
export const RIOT_NAMES: Readonly<Record<number, { read?: string; write?: string }>> = {
  0x280: { read: 'SWCHA', write: 'SWCHA' },
  0x281: { read: 'SWACNT', write: 'SWACNT' },
  0x282: { read: 'SWCHB', write: 'SWCHB' },
  0x283: { read: 'SWBCNT', write: 'SWBCNT' },
  0x284: { read: 'INTIM' },
  0x285: { read: 'TIMINT' },
  0x294: { write: 'TIM1T' },
  0x295: { write: 'TIM8T' },
  0x296: { write: 'TIM64T' },
  0x297: { write: 'T1024T' },
};

/**
 * Name of the register at `addr` (a memory operand address), or undefined.
 * `write` selects the write name where read and write names differ.
 */
export function registerName(addr: number, write: boolean): string | undefined {
  // Only addresses inside the 6507's 13 bit space are named; mirrors above $1FFF are shown as numbers.
  if (addr < 0 || addr > 0x1fff) return undefined;
  if (addr & 0x1000) return undefined; // cartridge space
  if ((addr & 0x80) === 0) {
    const names = write ? TIA_WRITE_NAMES : TIA_READ_NAMES;
    return names[addr & 0x3f];
  }
  const riot = RIOT_NAMES[addr];
  if (riot) return write ? riot.write : riot.read;
  return undefined;
}

export interface Disassembly {
  addr: number;
  bytes: number[];
  text: string;
  length: number;
}

const SHIFT_MNEMONICS = new Set(['ASL', 'LSR', 'ROL', 'ROR']);
/** Instructions that only write their memory operand (STA, STX, STY, SAX, SHA, SHX, SHY). */
const WRITE_ONLY = new Set(['STA', 'STX', 'STY', 'SAX', 'SHA', 'SHX', 'SHY']);
/** Read-modify-write instructions (memory is read and written back). */
const RMW = new Set(['ASL', 'LSR', 'ROL', 'ROR', 'INC', 'DEC', 'SLO', 'RLA', 'SRE', 'RRA', 'DCP', 'ISC']);

const hex2 = (v: number): string => '$' + v.toString(16).toUpperCase().padStart(2, '0');
const hex4 = (v: number): string => '$' + v.toString(16).toUpperCase().padStart(4, '0');

/**
 * Disassembles the instruction at `addr`. `read` is called with 16 bit addresses (wrapped).
 * TIA and RIOT registers are shown by name. Read-modify-write instructions use write names.
 */
export function disassemble(read: (addr: number) => number, addr: number): Disassembly {
  const a = addr & 0xffff;
  const opcode = read(a) & 0xff;
  const info = OPCODES[opcode];
  const bytes: number[] = [opcode];
  for (let i = 1; i < info.length; i++) {
    bytes.push(read((a + i) & 0xffff) & 0xff);
  }

  const mnemonic = info.mnemonic;
  // Stores and read-modify-write instructions use write names, the rest read names.
  const write = WRITE_ONLY.has(mnemonic) || RMW.has(mnemonic);
  const lo = bytes[1] ?? 0;
  const hi = bytes[2] ?? 0;
  const abs = (lo | (hi << 8)) & 0xffff;
  const zpName = (v: number): string => registerName(v, write) ?? hex2(v);
  const absName = (v: number): string => registerName(v, write) ?? hex4(v);

  const operand = formatOperand(info.mode, mnemonic, lo, abs, a, zpName, absName);
  const prefix = info.illegal ? '*' : '';
  const text = operand === '' ? prefix + mnemonic : `${prefix}${mnemonic} ${operand}`;

  return { addr: a, bytes, text, length: info.length };
}

function formatOperand(
  mode: Mode,
  mnemonic: string,
  lo: number,
  abs: number,
  pc: number,
  zpName: (v: number) => string,
  absName: (v: number) => string,
): string {
  switch (mode) {
    case 'imp':
      return SHIFT_MNEMONICS.has(mnemonic) ? 'A' : '';
    case 'imm':
      return `#${hex2(lo)}`;
    case 'zp':
      return zpName(lo);
    case 'zpx':
      return `${zpName(lo)},X`;
    case 'zpy':
      return `${zpName(lo)},Y`;
    case 'abs':
      return absName(abs);
    case 'abx':
      return `${absName(abs)},X`;
    case 'aby':
      return `${absName(abs)},Y`;
    case 'ind':
      return `(${hex4(abs)})`;
    case 'izx':
      return `(${hex2(lo)},X)`;
    case 'izy':
      return `(${hex2(lo)}),Y`;
    case 'rel': {
      const offset = (lo << 24) >> 24; // signed
      return hex4((pc + 2 + offset) & 0xffff);
    }
    case 'acc':
      return 'A';
  }
}
