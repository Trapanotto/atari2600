/** Plain debugger snapshot of the TIA. */
export interface TiaDebug {
  scanline: number;
  hpos: number;
  frameNumber: number;
  vsync: boolean;
  vblank: boolean;
  /** CPU halted by WSYNC. */
  wsync: boolean;
  /** HMOVE comb latch / HMOVE pulses still being generated. */
  hmoveLatch: boolean;
  hmoveActive: boolean;
  /** Last value written to each write register by name (as written, before delays). */
  regs: Record<string, number>;
  colors: { p0: number; p1: number; pf: number; bk: number };
  ctrlpf: number;
  playfield: { pf0: number; pf1: number; pf2: number };
  players: { pos: number; nusiz: number; grpNew: number; grpOld: number; vdel: boolean; refp: boolean; hm: number }[];
  missiles: { pos: number; size: number; enabled: boolean; resmp: boolean; hm: number }[];
  ball: { pos: number; size: number; enNew: boolean; enOld: boolean; vdel: boolean; hm: number };
  /** Collision latches by read register name; values are D7/D6 bits. */
  collisions: Record<'CXM0P' | 'CXM1P' | 'CXP0FB' | 'CXP1FB' | 'CXM0FB' | 'CXM1FB' | 'CXBLPF' | 'CXPPMM', number>;
  audio: { audc: number; audf: number; audv: number }[];
  inputs: { inpt: number[]; latchMode: boolean; dump: boolean };
}

export const WRITE_REG_NAMES = [
  'VSYNC', 'VBLANK', 'WSYNC', 'RSYNC', 'NUSIZ0', 'NUSIZ1', 'COLUP0', 'COLUP1',
  'COLUPF', 'COLUBK', 'CTRLPF', 'REFP0', 'REFP1', 'PF0', 'PF1', 'PF2',
  'RESP0', 'RESP1', 'RESM0', 'RESM1', 'RESBL', 'AUDC0', 'AUDC1', 'AUDF0',
  'AUDF1', 'AUDV0', 'AUDV1', 'GRP0', 'GRP1', 'ENAM0', 'ENAM1', 'ENABL',
  'HMP0', 'HMP1', 'HMM0', 'HMM1', 'HMBL', 'VDELP0', 'VDELP1', 'VDELBL',
  'RESMP0', 'RESMP1', 'HMOVE', 'HMCLR', 'CXCLR',
] as const;

export const READ_REG_NAMES = [
  'CXM0P', 'CXM1P', 'CXP0FB', 'CXP1FB', 'CXM0FB', 'CXM1FB', 'CXBLPF', 'CXPPMM',
  'INPT0', 'INPT1', 'INPT2', 'INPT3', 'INPT4', 'INPT5',
] as const;

/** Pixel at which an object's main copy starts, from its counter value. */
export function objectPosition(counter: number, nextPixel: number, drawDelay: number): number {
  return (((nextPixel - counter + drawDelay) % 160) + 160) % 160;
}
