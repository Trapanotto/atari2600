/**
 * NMOS 6502 opcode table (documented and undocumented opcodes).
 *
 * `cycles` is the base cycle count. `pageCross` is true when a page crossing adds one cycle
 * (indexed reads, and branches: for branches the extra cycle only applies when taken).
 * Stores and read-modify-write instructions never have `pageCross`.
 * `JAM` (KIL) has no defined cycle count and is given 0 cycles.
 */

export type Mode =
  | 'imp' // implied, or accumulator for ASL/LSR/ROL/ROR
  | 'acc' // reserved, not used: accumulator forms are encoded as 'imp'
  | 'imm'
  | 'zp'
  | 'zpx'
  | 'zpy'
  | 'abs'
  | 'abx'
  | 'aby'
  | 'ind'
  | 'izx'
  | 'izy'
  | 'rel';

export interface OpcodeInfo {
  mnemonic: string;
  mode: Mode;
  /** Instruction length in bytes, including the opcode. */
  length: number;
  cycles: number;
  pageCross: boolean;
  illegal: boolean;
}

/** Instruction length in bytes for each addressing mode. */
export const MODE_LENGTH: Readonly<Record<Mode, number>> = {
  imp: 1,
  acc: 1,
  imm: 2,
  zp: 2,
  zpx: 2,
  zpy: 2,
  abs: 3,
  abx: 3,
  aby: 3,
  ind: 3,
  izx: 2,
  izy: 2,
  rel: 2,
};

// Compact source rows: "MNEMONIC mode cycles [flags]". Flags: p = pageCross, i = illegal.
// Rows are indexed by the high nibble of the opcode, columns by the low nibble.
const ROWS: readonly (readonly string[])[] = [
  // 0x00
  ['BRK imp 7', 'ORA izx 6', 'JAM imp 0 i', 'SLO izx 8 i', 'NOP zp 3 i', 'ORA zp 3', 'ASL zp 5', 'SLO zp 5 i',
    'PHP imp 3', 'ORA imm 2', 'ASL imp 2', 'ANC imm 2 i', 'NOP abs 4 i', 'ORA abs 4', 'ASL abs 6', 'SLO abs 6 i'],
  // 0x10
  ['BPL rel 2 p', 'ORA izy 5 p', 'JAM imp 0 i', 'SLO izy 8 i', 'NOP zpx 4 i', 'ORA zpx 4', 'ASL zpx 6', 'SLO zpx 6 i',
    'CLC imp 2', 'ORA aby 4 p', 'NOP imp 2 i', 'SLO aby 7 i', 'NOP abx 4 pi', 'ORA abx 4 p', 'ASL abx 7', 'SLO abx 7 i'],
  // 0x20
  ['JSR abs 6', 'AND izx 6', 'JAM imp 0 i', 'RLA izx 8 i', 'BIT zp 3', 'AND zp 3', 'ROL zp 5', 'RLA zp 5 i',
    'PLP imp 4', 'AND imm 2', 'ROL imp 2', 'ANC imm 2 i', 'BIT abs 4', 'AND abs 4', 'ROL abs 6', 'RLA abs 6 i'],
  // 0x30
  ['BMI rel 2 p', 'AND izy 5 p', 'JAM imp 0 i', 'RLA izy 8 i', 'NOP zpx 4 i', 'AND zpx 4', 'ROL zpx 6', 'RLA zpx 6 i',
    'SEC imp 2', 'AND aby 4 p', 'NOP imp 2 i', 'RLA aby 7 i', 'NOP abx 4 pi', 'AND abx 4 p', 'ROL abx 7', 'RLA abx 7 i'],
  // 0x40
  ['RTI imp 6', 'EOR izx 6', 'JAM imp 0 i', 'SRE izx 8 i', 'NOP zp 3 i', 'EOR zp 3', 'LSR zp 5', 'SRE zp 5 i',
    'PHA imp 3', 'EOR imm 2', 'LSR imp 2', 'ALR imm 2 i', 'JMP abs 3', 'EOR abs 4', 'LSR abs 6', 'SRE abs 6 i'],
  // 0x50
  ['BVC rel 2 p', 'EOR izy 5 p', 'JAM imp 0 i', 'SRE izy 8 i', 'NOP zpx 4 i', 'EOR zpx 4', 'LSR zpx 6', 'SRE zpx 6 i',
    'CLI imp 2', 'EOR aby 4 p', 'NOP imp 2 i', 'SRE aby 7 i', 'NOP abx 4 pi', 'EOR abx 4 p', 'LSR abx 7', 'SRE abx 7 i'],
  // 0x60
  ['RTS imp 6', 'ADC izx 6', 'JAM imp 0 i', 'RRA izx 8 i', 'NOP zp 3 i', 'ADC zp 3', 'ROR zp 5', 'RRA zp 5 i',
    'PLA imp 4', 'ADC imm 2', 'ROR imp 2', 'ARR imm 2 i', 'JMP ind 5', 'ADC abs 4', 'ROR abs 6', 'RRA abs 6 i'],
  // 0x70
  ['BVS rel 2 p', 'ADC izy 5 p', 'JAM imp 0 i', 'RRA izy 8 i', 'NOP zpx 4 i', 'ADC zpx 4', 'ROR zpx 6', 'RRA zpx 6 i',
    'SEI imp 2', 'ADC aby 4 p', 'NOP imp 2 i', 'RRA aby 7 i', 'NOP abx 4 pi', 'ADC abx 4 p', 'ROR abx 7', 'RRA abx 7 i'],
  // 0x80
  ['NOP imm 2 i', 'STA izx 6', 'NOP imm 2 i', 'SAX izx 6 i', 'STY zp 3', 'STA zp 3', 'STX zp 3', 'SAX zp 3 i',
    'DEY imp 2', 'NOP imm 2 i', 'TXA imp 2', 'XAA imm 2 i', 'STY abs 4', 'STA abs 4', 'STX abs 4', 'SAX abs 4 i'],
  // 0x90
  ['BCC rel 2 p', 'STA izy 6', 'JAM imp 0 i', 'SHA izy 6 i', 'STY zpx 4', 'STA zpx 4', 'STX zpy 4', 'SAX zpy 4 i',
    'TYA imp 2', 'STA aby 5', 'TXS imp 2', 'TAS aby 5 i', 'SHY abx 5 i', 'STA abx 5', 'SHX aby 5 i', 'SHA aby 5 i'],
  // 0xA0
  ['LDY imm 2', 'LDA izx 6', 'LDX imm 2', 'LAX izx 6 i', 'LDY zp 3', 'LDA zp 3', 'LDX zp 3', 'LAX zp 3 i',
    'TAY imp 2', 'LDA imm 2', 'TAX imp 2', 'LXA imm 2 i', 'LDY abs 4', 'LDA abs 4', 'LDX abs 4', 'LAX abs 4 i'],
  // 0xB0
  ['BCS rel 2 p', 'LDA izy 5 p', 'JAM imp 0 i', 'LAX izy 5 pi', 'LDY zpx 4', 'LDA zpx 4', 'LDX zpy 4', 'LAX zpy 4 i',
    'CLV imp 2', 'LDA aby 4 p', 'TSX imp 2', 'LAS aby 4 pi', 'LDY abx 4 p', 'LDA abx 4 p', 'LDX aby 4 p', 'LAX aby 4 pi'],
  // 0xC0
  ['CPY imm 2', 'CMP izx 6', 'NOP imm 2 i', 'DCP izx 8 i', 'CPY zp 3', 'CMP zp 3', 'DEC zp 5', 'DCP zp 5 i',
    'INY imp 2', 'CMP imm 2', 'DEX imp 2', 'SBX imm 2 i', 'CPY abs 4', 'CMP abs 4', 'DEC abs 6', 'DCP abs 6 i'],
  // 0xD0
  ['BNE rel 2 p', 'CMP izy 5 p', 'JAM imp 0 i', 'DCP izy 8 i', 'NOP zpx 4 i', 'CMP zpx 4', 'DEC zpx 6', 'DCP zpx 6 i',
    'CLD imp 2', 'CMP aby 4 p', 'NOP imp 2 i', 'DCP aby 7 i', 'NOP abx 4 pi', 'CMP abx 4 p', 'DEC abx 7', 'DCP abx 7 i'],
  // 0xE0
  ['CPX imm 2', 'SBC izx 6', 'NOP imm 2 i', 'ISC izx 8 i', 'CPX zp 3', 'SBC zp 3', 'INC zp 5', 'ISC zp 5 i',
    'INX imp 2', 'SBC imm 2', 'NOP imp 2', 'SBC imm 2 i', 'CPX abs 4', 'SBC abs 4', 'INC abs 6', 'ISC abs 6 i'],
  // 0xF0
  ['BEQ rel 2 p', 'SBC izy 5 p', 'JAM imp 0 i', 'ISC izy 8 i', 'NOP zpx 4 i', 'SBC zpx 4', 'INC zpx 6', 'ISC zpx 6 i',
    'SED imp 2', 'SBC aby 4 p', 'NOP imp 2 i', 'ISC aby 7 i', 'NOP abx 4 pi', 'SBC abx 4 p', 'INC abx 7', 'ISC abx 7 i'],
];

function parseRow(spec: string): OpcodeInfo {
  const [mnemonic, mode, cycles, flags = ''] = spec.split(' ');
  if (mnemonic === undefined || mode === undefined || cycles === undefined) {
    throw new Error(`Bad opcode spec: "${spec}"`);
  }
  const m = mode as Mode;
  if (!(m in MODE_LENGTH)) throw new Error(`Bad mode in opcode spec: "${spec}"`);
  return {
    mnemonic,
    mode: m,
    length: MODE_LENGTH[m],
    cycles: Number(cycles),
    pageCross: flags.includes('p'),
    illegal: flags.includes('i'),
  };
}

/** All 256 opcodes, indexed by opcode byte. */
export const OPCODES: readonly OpcodeInfo[] = Object.freeze(
  ROWS.flatMap((row) => row.map(parseRow)),
);
