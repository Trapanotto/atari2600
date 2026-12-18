/** Thumb (ARMv4T) instruction encoders for hand-assembled test programs. Encodings from the ARM7TDMI data sheet. */
export const T = {
  lsl: (rd: number, rs: number, imm: number) => (0 << 11) | (imm << 6) | (rs << 3) | rd,
  lsr: (rd: number, rs: number, imm: number) => (1 << 11) | (imm << 6) | (rs << 3) | rd,
  asr: (rd: number, rs: number, imm: number) => (2 << 11) | (imm << 6) | (rs << 3) | rd,
  addr: (rd: number, rs: number, rn: number) => 0x1800 | (rn << 6) | (rs << 3) | rd,
  subr: (rd: number, rs: number, rn: number) => 0x1a00 | (rn << 6) | (rs << 3) | rd,
  addi3: (rd: number, rs: number, imm: number) => 0x1c00 | (imm << 6) | (rs << 3) | rd,
  subi3: (rd: number, rs: number, imm: number) => 0x1e00 | (imm << 6) | (rs << 3) | rd,
  mov: (rd: number, imm: number) => 0x2000 | (rd << 8) | imm,
  cmp: (rd: number, imm: number) => 0x2800 | (rd << 8) | imm,
  addi: (rd: number, imm: number) => 0x3000 | (rd << 8) | imm,
  subi: (rd: number, imm: number) => 0x3800 | (rd << 8) | imm,
  /** Format 4 ALU: and eor lsl lsr asr adc sbc ror tst neg cmp cmn orr mul bic mvn */
  alu: (op: number, rd: number, rs: number) => 0x4000 | (op << 6) | (rs << 3) | rd,
  /** Format 5: op 0 ADD, 1 CMP, 2 MOV (registers 0-15). */
  hi: (op: number, rd: number, rs: number) => 0x4400 | (op << 8) | ((rd & 8) << 4) | ((rs & 8) << 3) | ((rs & 7) << 3) | (rd & 7),
  bx: (rs: number) => 0x4700 | (rs << 3),
  ldrpc: (rd: number, imm8: number) => 0x4800 | (rd << 8) | imm8,
  /** Format 7/8: kind 0 STR,1 STRH,2 STRB,3 LDSB,4 LDR,5 LDRH,6 LDRB,7 LDSH */
  ldst: (kind: number, rd: number, rb: number, ro: number) => 0x5000 | (kind << 9) | (ro << 6) | (rb << 3) | rd,
  str: (rd: number, rb: number, imm5: number) => 0x6000 | (imm5 << 6) | (rb << 3) | rd,
  ldr: (rd: number, rb: number, imm5: number) => 0x6800 | (imm5 << 6) | (rb << 3) | rd,
  strb: (rd: number, rb: number, imm5: number) => 0x7000 | (imm5 << 6) | (rb << 3) | rd,
  ldrb: (rd: number, rb: number, imm5: number) => 0x7800 | (imm5 << 6) | (rb << 3) | rd,
  strh: (rd: number, rb: number, imm5: number) => 0x8000 | (imm5 << 6) | (rb << 3) | rd,
  ldrh: (rd: number, rb: number, imm5: number) => 0x8800 | (imm5 << 6) | (rb << 3) | rd,
  strsp: (rd: number, imm8: number) => 0x9000 | (rd << 8) | imm8,
  ldrsp: (rd: number, imm8: number) => 0x9800 | (rd << 8) | imm8,
  addpc: (rd: number, imm8: number) => 0xa000 | (rd << 8) | imm8,
  addsp: (rd: number, imm8: number) => 0xa800 | (rd << 8) | imm8,
  spadd: (imm7: number) => 0xb000 | imm7,
  spsub: (imm7: number) => 0xb080 | imm7,
  push: (list: number, lr = false) => 0xb400 | (lr ? 0x100 : 0) | list,
  pop: (list: number, pc = false) => 0xbc00 | (pc ? 0x100 : 0) | list,
  stmia: (rb: number, list: number) => 0xc000 | (rb << 8) | list,
  ldmia: (rb: number, list: number) => 0xc800 | (rb << 8) | list,
  /** Conditional branch by halfword offset relative to (address + 4). */
  bcc: (cond: number, off: number) => 0xd000 | (cond << 8) | (off & 0xff),
  swi: (n: number) => 0xdf00 | n,
  b: (off: number) => 0xe000 | (off & 0x7ff),
  /** BL from `at` to `target` (two halfwords). */
  bl: (at: number, target: number): [number, number] => {
    const off = (target - (at + 4)) >> 1;
    return [0xf000 | ((off >> 11) & 0x7ff), 0xf800 | (off & 0x7ff)];
  },
  bxlr: 0x4770,
  nop: 0x46c0, // mov r8, r8
};

export const ALU = { AND: 0, EOR: 1, LSL: 2, LSR: 3, ASR: 4, ADC: 5, SBC: 6, ROR: 7, TST: 8, NEG: 9, CMP: 10, CMN: 11, ORR: 12, MUL: 13, BIC: 14, MVN: 15 };

/** Writes halfwords little endian at `at`. */
export function put16(mem: Uint8Array, at: number, code: (number | [number, number])[]): number {
  let a = at;
  for (const c of code.flat()) {
    mem[a++] = c & 0xff;
    mem[a++] = (c >> 8) & 0xff;
  }
  return a;
}

export function put32(mem: Uint8Array, at: number, v: number): void {
  mem[at] = v & 0xff;
  mem[at + 1] = (v >>> 8) & 0xff;
  mem[at + 2] = (v >>> 16) & 0xff;
  mem[at + 3] = (v >>> 24) & 0xff;
}
