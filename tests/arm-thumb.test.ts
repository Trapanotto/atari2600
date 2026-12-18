import { describe, expect, it } from 'vitest';
import { ARM_RETURN, ArmError, ThumbCpu } from '../src/core/arm/thumb';
import { LpcPeripherals } from '../src/core/arm/lpc';
import { ALU, T, put16, put32 } from './arm-asm';

const CODE = 0x1000;
const RAM = 0x40000000;

function makeCpu(code: (number | [number, number])[], mam = { mamcr: 2, mamtim: 4, apbdiv: 1 }) {
  const flash = new Uint8Array(0x8000);
  put16(flash, CODE, code);
  const ram = new Uint8Array(8192);
  const periph = new LpcPeripherals(mam);
  const cpu = new ThumbCpu(flash, ram, periph);
  return { cpu, flash, ram, periph };
}

function run(cpu: ThumbCpu, regs: Record<number, number> = {}, flags = 0, max = 100000): void {
  cpu.r.fill(0);
  for (const [k, v] of Object.entries(regs)) cpu.r[Number(k)] = v;
  cpu.r[13] = cpu.r[13] || RAM + 0x1000;
  cpu.r[14] = ARM_RETURN;
  cpu.cpsrFlags = flags;
  cpu.branch(CODE | 1);
  cpu.run(max);
}

// --- Independent reference model (BigInt, ARM ARM pseudo code) -------------------
const M = 0xffffffffn;
const u = (x: number) => BigInt(x >>> 0);
const sign = (x: bigint) => Number((x >> 31n) & 1n);
interface Res { res: number; n: number; z: number; c: number; v: number }
function fl(res: bigint, c: number, v: number): Res {
  return { res: Number(res & M) | 0, n: sign(res & M), z: (res & M) === 0n ? 1 : 0, c, v };
}
function refAdd(a: number, b: number, cin: number): Res {
  const s = u(a) + u(b) + BigInt(cin);
  const r = s & M;
  const v = sign(u(a)) === sign(u(b)) && sign(r) !== sign(u(a)) ? 1 : 0;
  return fl(r, s > M ? 1 : 0, v);
}
function refSub(a: number, b: number, cin: number): Res {
  const d = u(a) - u(b) - BigInt(1 - cin);
  const r = d & M;
  const v = sign(u(a)) !== sign(u(b)) && sign(r) !== sign(u(a)) ? 1 : 0;
  return fl(r, d >= 0n ? 1 : 0, v);
}
function refShift(kind: 'lsl' | 'lsr' | 'asr' | 'ror', a: number, s: number, cin: number): { res: number; c: number } {
  const x = u(a);
  if (s === 0) return { res: a | 0, c: cin };
  const bs = BigInt(s);
  switch (kind) {
    case 'lsl': {
      if (s > 32) return { res: 0, c: 0 };
      const w = x << bs;
      return { res: Number(w & M) | 0, c: Number((w >> 32n) & 1n) };
    }
    case 'lsr':
      if (s > 32) return { res: 0, c: 0 };
      return { res: Number(x >> bs) | 0, c: Number((x >> (bs - 1n)) & 1n) };
    case 'asr': {
      const sx = BigInt.asIntN(32, x);
      if (s >= 32) return { res: sx < 0n ? -1 : 0, c: sx < 0n ? 1 : 0 };
      return { res: Number(BigInt.asIntN(32, sx >> bs)), c: Number((sx >> (bs - 1n)) & 1n) };
    }
    case 'ror': {
      const k = BigInt(s % 32);
      if (k === 0n) return { res: a | 0, c: sign(x) };
      const r = ((x >> k) | (x << (32n - k))) & M;
      return { res: Number(r) | 0, c: sign(r) };
    }
  }
}

function values(): number[] {
  const v = [0, 1, 2, 0x7fffffff, 0x80000000, 0x80000001, 0xffffffff, 0xfffffffe, 0x12345678, 0xdeadbeef, 0x55555555, 0xaaaaaaaa, 0xff, 0x100];
  let s = 12345;
  for (let i = 0; i < 12; i++) { s = (Math.imul(s, 1103515245) + 12345) >>> 0; v.push(s); }
  return v;
}

const F = (n: number, z: number, c: number, v: number) => (n << 31) | (z << 30) | (c << 29) | (v << 28);

describe('ThumbCpu arithmetic flags', () => {
  const vals = values();
  const cases: [string, number, (a: number, b: number, c: number) => Res, boolean][] = [
    ['ADD reg', T.addr(0, 0, 1), (a, b) => refAdd(a, b, 0), true],
    ['SUB reg', T.subr(0, 0, 1), (a, b) => refSub(a, b, 1), true],
    ['ADC', T.alu(ALU.ADC, 0, 1), refAdd, true],
    ['SBC', T.alu(ALU.SBC, 0, 1), refSub, true],
    ['CMP', T.alu(ALU.CMP, 0, 1), (a, b) => refSub(a, b, 1), false],
    ['CMN', T.alu(ALU.CMN, 0, 1), (a, b) => refAdd(a, b, 0), false],
    ['NEG', T.alu(ALU.NEG, 0, 1), (_a, b) => refSub(0, b, 1), true],
    ['CMP hi', T.hi(1, 8, 1), (a, b) => refSub(a, b, 1), false],
  ];
  for (const [name, op, ref, writes] of cases) {
    it(`${name} matches the reference for all operand pairs and carry in`, () => {
      const { cpu } = makeCpu([op, T.bxlr]);
      for (const a of vals) for (const b of vals) for (const cin of [0, 1]) {
        const regs: Record<number, number> = name === 'CMP hi' ? { 8: a, 1: b } : { 0: a, 1: b };
        run(cpu, regs, F(0, 0, cin, 0));
        const e = ref(a, b, cin);
        const got = { res: writes ? cpu.r[0] : e.res, n: cpu.n, z: cpu.z, c: cpu.c, v: cpu.v };
        if (JSON.stringify(got) !== JSON.stringify(e)) expect({ name, a, b, cin, got }).toEqual({ name, a, b, cin, got: e });
      }
    });
  }

  it('ADD/SUB immediate forms', () => {
    const { cpu } = makeCpu([T.addi3(0, 1, 7), T.subi3(2, 1, 5), T.addi(3, 200), T.subi(4, 1), T.cmp(5, 0x80), T.bxlr]);
    for (const a of vals) {
      run(cpu, { 1: a, 3: a, 4: a, 5: a });
      expect(cpu.r[0]).toBe(refAdd(a, 7, 0).res);
      expect(cpu.r[2]).toBe(refSub(a, 5, 1).res);
      expect(cpu.r[3]).toBe(refAdd(a, 200, 0).res);
      expect(cpu.r[4]).toBe(refSub(a, 1, 1).res);
      const e = refSub(a, 0x80, 1);
      expect([cpu.n, cpu.z, cpu.c, cpu.v]).toEqual([e.n, e.z, e.c, e.v]);
    }
  });

  it('MOV immediate sets N=0/Z and keeps C, V', () => {
    const { cpu } = makeCpu([T.mov(0, 0), T.bxlr]);
    run(cpu, {}, F(1, 0, 1, 1));
    expect([cpu.n, cpu.z, cpu.c, cpu.v]).toEqual([0, 1, 1, 1]);
  });
});

describe('ThumbCpu shifts and logic', () => {
  const vals = values();
  const amounts = [0, 1, 4, 31, 32, 33, 63, 64, 255, 256, 257];
  const kinds: ['lsl' | 'lsr' | 'asr' | 'ror', number][] = [['lsl', ALU.LSL], ['lsr', ALU.LSR], ['asr', ALU.ASR], ['ror', ALU.ROR]];
  for (const [kind, op] of kinds) {
    it(`${kind.toUpperCase()} by register: result and carry for amounts incl. 0, 32, >32, >255`, () => {
      const { cpu } = makeCpu([T.alu(op, 0, 1), T.bxlr]);
      for (const a of vals) for (const s of amounts) for (const cin of [0, 1]) {
        run(cpu, { 0: a, 1: s }, F(0, 0, cin, 1));
        const e = refShift(kind, a, s & 0xff, cin);
        expect({ kind, a, s, r: cpu.r[0], c: cpu.c, z: cpu.z, n: cpu.n, v: cpu.v })
          .toEqual({ kind, a, s, r: e.res, c: e.c, z: e.res === 0 ? 1 : 0, n: e.res < 0 ? 1 : 0, v: 1 });
      }
    });
  }

  it('immediate shifts: LSL #0 keeps C, LSR/ASR #0 mean #32', () => {
    const { cpu } = makeCpu([T.lsl(0, 1, 0), T.bxlr]);
    for (const a of vals) for (const cin of [0, 1]) {
      run(cpu, { 1: a }, F(0, 0, cin, 0));
      expect([cpu.r[0], cpu.c]).toEqual([a | 0, cin]);
    }
    for (const [enc, kind] of [[T.lsl, 'lsl'], [T.lsr, 'lsr'], [T.asr, 'asr']] as const) {
      for (const imm of [0, 1, 7, 31]) {
        const { cpu: c2 } = makeCpu([enc(0, 1, imm), T.bxlr]);
        for (const a of vals) {
          run(c2, { 1: a }, F(0, 0, 1, 0));
          const e = refShift(kind, a, imm === 0 && kind !== 'lsl' ? 32 : imm, 1);
          expect({ kind, imm, a, r: c2.r[0], c: c2.c }).toEqual({ kind, imm, a, r: e.res, c: e.c });
        }
      }
    }
  });

  it('logical ops set N/Z only and keep C/V', () => {
    const ops: [number, (a: number, b: number) => number, boolean][] = [
      [ALU.AND, (a, b) => a & b, true], [ALU.EOR, (a, b) => a ^ b, true], [ALU.ORR, (a, b) => a | b, true],
      [ALU.BIC, (a, b) => a & ~b, true], [ALU.MVN, (_a, b) => ~b, true], [ALU.TST, (a, b) => a & b, false],
    ];
    for (const [op, f, writes] of ops) {
      const { cpu } = makeCpu([T.alu(op, 0, 1), T.bxlr]);
      for (const a of vals.slice(0, 10)) for (const b of vals.slice(0, 10)) for (const cv of [0, 1]) {
        run(cpu, { 0: a, 1: b }, F(0, 0, cv, cv));
        const e = f(a, b) | 0;
        if (writes) expect(cpu.r[0]).toBe(e);
        expect([cpu.n, cpu.z, cpu.c, cpu.v]).toEqual([e < 0 ? 1 : 0, e === 0 ? 1 : 0, cv, cv]);
      }
    }
  });

  it('MUL: low 32 bits, N/Z, C and V unchanged, early-termination cycles', () => {
    const { cpu } = makeCpu([T.alu(ALU.MUL, 0, 1), T.bxlr]);
    for (const a of vals) for (const b of vals) {
      run(cpu, { 0: a, 1: b }, F(0, 0, 1, 1));
      const e = Number((u(a) * u(b)) & M) | 0;
      expect([cpu.r[0], cpu.n, cpu.z, cpu.c, cpu.v]).toEqual([e, e < 0 ? 1 : 0, e === 0 ? 1 : 0, 1, 1]);
    }
    const cyc = (mult: number) => { run(cpu, { 0: mult, 1: 3 }); return cpu.cycles; };
    const c0 = cpu.cycles; cyc(5); const small = cpu.cycles - c0;
    const c1 = cpu.cycles; cyc(0x12345678); const big = cpu.cycles - c1;
    expect(big - small).toBe(3);
  });
});

describe('ThumbCpu loads and stores', () => {
  it('LDR rotates unaligned words, STR ignores the low address bits', () => {
    const { cpu, ram } = makeCpu([T.ldr(0, 1, 0), T.str(2, 3, 0), T.bxlr]);
    put32(ram, 0x100, 0x11223344);
    for (const [off, e] of [[0, 0x11223344], [1, 0x44112233], [2, 0x33441122], [3, 0x22334411]]) {
      run(cpu, { 1: RAM + 0x100 + off, 2: 0xcafebabe | 0, 3: RAM + 0x203 });
      expect(cpu.r[0]).toBe(e | 0);
      expect([...ram.subarray(0x200, 0x204)]).toEqual([0xbe, 0xba, 0xfe, 0xca]);
    }
  });

  it('halfword and byte loads incl. odd addresses (ARM7TDMI rules)', () => {
    const { cpu, ram } = makeCpu([
      T.ldst(5, 0, 1, 7), T.ldst(7, 2, 1, 7), T.ldst(3, 3, 1, 7), T.ldst(6, 4, 1, 7), T.ldrh(5, 1, 1), T.bxlr,
    ]);
    ram.set([0x80, 0xf1, 0x7f, 0x02], 0x300);
    run(cpu, { 1: RAM + 0x300, 7: 0 });
    expect(cpu.r[0]).toBe(0xf180); // LDRH
    expect(cpu.r[2]).toBe(0xfffff180 | 0); // LDSH
    expect(cpu.r[3]).toBe(-128); // LDSB 0x80
    expect(cpu.r[4]).toBe(0x80); // LDRB
    expect(cpu.r[5]).toBe(0x027f); // LDRH [r1, #2]
    run(cpu, { 1: RAM + 0x300, 7: 1 });
    expect(cpu.r[0]).toBe(0x800000f1 | 0); // LDRH odd: aligned halfword rotated right by 8
    expect(cpu.r[2]).toBe(-15); // LDSH odd: sign-extended byte 0xf1
    expect(cpu.r[3]).toBe(-15);
  });

  it('STRH/STRB with register and immediate offsets', () => {
    const { cpu, ram } = makeCpu([T.ldst(1, 0, 1, 2), T.ldst(2, 0, 1, 3), T.strh(0, 1, 4), T.strb(0, 1, 31), T.bxlr]);
    run(cpu, { 0: 0x12345678, 1: RAM + 0x400, 2: 3, 3: 5 });
    expect([...ram.subarray(0x400, 0x40a)]).toEqual([0, 0, 0x78, 0x56, 0, 0x78, 0, 0, 0x78, 0x56]);
    expect(ram[0x41f]).toBe(0x78);
  });

  it('SP and PC relative addressing (PC word aligned)', () => {
    // At 0x1000: nop; at 0x1002: LDR r0,[pc,#4] -> (0x1006 & ~3) + 4 = 0x1008
    const { cpu, flash } = makeCpu([T.nop, T.ldrpc(0, 1), T.addpc(1, 2), T.b(1), 0, 0, T.strsp(0, 3), T.ldrsp(2, 3), T.addsp(3, 5), T.spsub(4), T.spadd(1), T.bxlr]);
    put32(flash, 0x1008, 0xa5a5f00d);
    run(cpu, { 13: RAM + 0x800 });
    expect(cpu.r[0]).toBe(0xa5a5f00d | 0);
    expect(cpu.r[1]).toBe(0x1008 + 8); // ADD r1, pc at 0x1004: (0x1008 & ~3) + 8
    expect(cpu.r[2]).toBe(0xa5a5f00d | 0);
    expect(cpu.r[3]).toBe(RAM + 0x800 + 20);
    expect(cpu.r[13]).toBe(RAM + 0x800 - 12);
  });

  it('PUSH/POP order and SP, POP {PC} stays in Thumb state', () => {
    const fn = CODE + 0x40;
    const { cpu, flash, ram } = makeCpu([T.hi(2, 6, 14), T.push(0b111, true), T.pop(0b111000), T.mov(0, 0), T.bl(CODE + 8, fn), T.bx(6)]);
    // Subroutine: push {lr}; adds r0, #9; pop {pc}
    put16(flash, fn, [T.push(0, true), T.addi(0, 9), T.pop(0, true)]);
    run(cpu, { 0: 1, 1: 2, 2: 3, 13: RAM + 0x100 });
    expect([cpu.r[3], cpu.r[4], cpu.r[5]]).toEqual([1, 2, 3]);
    expect(cpu.r[0]).toBe(9);
    expect(cpu.r[13]).toBe(RAM + 0x100 - 4); // the first PUSH's LR remains on the stack
    expect([...ram.subarray(0xf0, 0xf8)]).toEqual([1, 0, 0, 0, 2, 0, 0, 0]);
    expect(new Int32Array(ram.buffer, 0xf8, 1)[0]).toBe(CODE + 0x0c + 1); // overwritten by the callee's PUSH {LR}
  });

  it('LDMIA/STMIA write-back, base in list, empty list quirk', () => {
    const { cpu, ram } = makeCpu([T.stmia(0, 0b1110), T.ldmia(1, 0b1111_0000), T.bxlr]);
    run(cpu, { 0: RAM + 0x10, 1: RAM + 0x10, 2: 22, 3: 33 });
    expect(cpu.r[0]).toBe(RAM + 0x1c);
    expect([...ram.subarray(0x10, 0x1c)]).toEqual([0x10, 0, 0, 0x40, 22, 0, 0, 0, 33, 0, 0, 0]);
    expect([cpu.r[4], cpu.r[5], cpu.r[6], cpu.r[1]]).toEqual([RAM + 0x10, 22, 33, RAM + 0x20]);
    // Base first in list -> stores old base; base not first -> stores written-back value.
    const a = makeCpu([T.stmia(1, 0b0110), T.stmia(2, 0b0110), T.bxlr]);
    run(a.cpu, { 1: RAM + 0x40, 2: RAM + 0x80 });
    expect(new Int32Array(a.ram.buffer, 0x40, 2)[0]).toBe(RAM + 0x40);
    expect(new Int32Array(a.ram.buffer, 0x80, 2)[0]).toBe(RAM + 0x48); // r1 after the first STMIA
    expect(new Int32Array(a.ram.buffer, 0x84, 1)[0]).toBe(RAM + 0x88); // r2 = written-back base
    // LDMIA with base in list: no write-back, loaded value wins
    const b = makeCpu([T.ldmia(2, 0b0110), T.bxlr]);
    put32(b.ram, 0x20, 0x111); put32(b.ram, 0x24, 0x222);
    run(b.cpu, { 2: RAM + 0x20 });
    expect([b.cpu.r[1], b.cpu.r[2]]).toEqual([0x111, 0x222]);
    // Empty list: loads PC, base += 0x40
    const c = makeCpu([T.ldmia(0, 0), T.bxlr]);
    put32(c.ram, 0x30, CODE + 2);
    run(c.cpu, { 0: RAM + 0x30 });
    expect(c.cpu.r[0]).toBe(RAM + 0x70);
  });
});

describe('ThumbCpu control flow', () => {
  it('all 14 conditions for all 16 flag combinations', () => {
    // b<cond> L; movs r0,#0; bx lr; L: movs r0,#1; bx lr
    const ref = (c: number, n: number, z: number, cf: number, v: number): boolean => [
      z === 1, z === 0, cf === 1, cf === 0, n === 1, n === 0, v === 1, v === 0,
      cf === 1 && z === 0, cf === 0 || z === 1, n === v, n !== v, z === 0 && n === v, z === 1 || n !== v,
    ][c];
    for (let cond = 0; cond < 14; cond++) {
      const { cpu } = makeCpu([T.bcc(cond, 1), T.mov(0, 0), T.bxlr, T.mov(0, 1), T.bxlr]);
      for (let f = 0; f < 16; f++) {
        const [n, z, c, v] = [(f >> 3) & 1, (f >> 2) & 1, (f >> 1) & 1, f & 1];
        run(cpu, { 0: 7 }, F(n, z, c, v));
        expect({ cond, f, r0: cpu.r[0] }).toEqual({ cond, f, r0: ref(cond, n, z, c, v) ? 1 : 0 });
      }
    }
  });

  it('loop with backward branch, BL and hi register ops', () => {
    // r0 = sum 1..100 via loop; r8 = r0; add r8 to r1 via hi ADD; mov pc via hi MOV
    const { cpu } = makeCpu([
      T.mov(0, 0), T.mov(1, 100),
      T.alu(ALU.ORR, 0, 0), // dummy
      T.addr(0, 0, 1), T.subi(1, 1), T.bcc(1, -4), // bne back to addr
      T.hi(2, 8, 0), T.mov(1, 5), T.hi(0, 1, 8), T.hi(2, 9, 13), T.bxlr,
    ]);
    run(cpu, { 13: RAM + 0x123 });
    expect(cpu.r[0]).toBe(5050);
    expect(cpu.r[8]).toBe(5050);
    expect(cpu.r[1]).toBe(5055);
    expect(cpu.r[9]).toBe(RAM + 0x123);
  });

  it('MOV PC and ADD PC ignore bit 0; BX switches only for odd targets', () => {
    const { cpu } = makeCpu([T.hi(2, 15, 2), T.mov(0, 1), T.bxlr, T.mov(0, 2), T.bxlr]);
    run(cpu, { 2: CODE + 6 + 1 }); // MOV PC, r2 -> 0x1006 even in Thumb
    expect(cpu.r[0]).toBe(2);
    const b = makeCpu([T.hi(0, 15, 2), T.mov(0, 1), T.bxlr, T.mov(0, 2), T.bxlr]);
    run(b.cpu, { 2: 2 }); // ADD PC, r2: 0x1000+4+2 = 0x1006
    expect(b.cpu.r[0]).toBe(2);
  });

  it('enters Thumb code through the ARM state C booter (add r0, pc, #1; bx r0)', () => {
    const { cpu, flash } = makeCpu([]);
    put32(flash, 0x800, 0xe28f0001);
    put32(flash, 0x804, 0xe12fff10);
    put16(flash, 0x808, [T.mov(1, 42), T.bxlr]);
    cpu.r.fill(0);
    cpu.r[14] = ARM_RETURN;
    expect(cpu.enterArm(0x800)).toBe(true);
    cpu.run(100);
    expect(cpu.r[1]).toBe(42);
    expect(cpu.r[0]).toBe(0x809);
  });

  it('hooks calls into the driver area', () => {
    const { cpu } = makeCpu([T.hi(2, 5, 14), T.mov(4, 0x75), T.lsl(4, 4, 4), T.addi(4, 1), T.mov(2, 7), T.hi(2, 14, 15), T.bx(4), T.addi(2, 1), T.bx(5)]);
    // r4 = 0x751; mov lr, pc (-> 0x100c); bx r4 -> hook; returns to lr|1
    cpu.hookLimit = 0x800;
    let seen = -1;
    cpu.hook = (c, pc) => { seen = pc; c.r[2] = 100; c.branch(c.r[14] | 1); return true; };
    run(cpu);
    expect(seen).toBe(0x750);
    expect(cpu.r[2]).toBe(101);
  });

  it('errors: budget, undefined, SWI, BLX, unmapped fetch, ARM state', () => {
    expect(() => run(makeCpu([T.b(-2)]).cpu, {}, 0, 1000)).toThrow(/Endlosschleife/);
    expect(() => run(makeCpu([0xde00]).cpu)).toThrow(ArmError);
    expect(() => run(makeCpu([T.swi(1)]).cpu)).toThrow(/SWI/);
    expect(() => run(makeCpu([0xe800]).cpu)).toThrow(/undefiniert/);
    expect(() => run(makeCpu([T.bx(1)]).cpu, { 1: 0x20000001 })).toThrow(/nicht belegtem/);
    expect(() => run(makeCpu([T.bx(1)]).cpu, { 1: 0x2000 })).toThrow(/ARM-Modus/);
    const h = makeCpu([T.bx(1)]);
    h.cpu.hookLimit = 0x800; // no hook installed
    expect(() => run(h.cpu, { 1: 0x101 })).toThrow(/Treiberbereich/);
  });
});

describe('ThumbCpu timing and peripherals', () => {
  it('MAM modes change flash fetch costs; RAM code costs 1 cycle per fetch', () => {
    const prog = [T.mov(1, 200), T.subi(1, 1), T.bcc(1, -3), T.bxlr];
    const cyc = (mamcr: number) => { const { cpu } = makeCpu(prog, { mamcr, mamtim: 4, apbdiv: 1 }); run(cpu); return cpu.cycles; };
    const m0 = cyc(0), m1 = cyc(1), m2 = cyc(2);
    expect(m0).toBeGreaterThan(m1);
    expect(m1).toBeGreaterThan(m2);
    // mode 2: loop of 2 instructions in one line: 1S + (2S+1N) per iteration ~ 4-5 cycles
    expect(m2 / 200).toBeGreaterThan(3);
    expect(m2 / 200).toBeLessThan(7);
  });

  it('timer 1 counts PCLK/(PR+1) of the ARM clock', () => {
    // T1PR = 9, T1TCR = 1, loop 1000 times, read T1TC
    const { cpu, flash } = makeCpu([
      T.ldrpc(0, 4), T.mov(1, 9), T.str(1, 0, 3), T.mov(1, 1), T.str(1, 0, 1),
      T.ldrpc(2, 3), T.subi(2, 1), T.bcc(1, -3), T.ldr(3, 0, 2), T.bxlr,
    ]);
    put32(flash, CODE + 0x14, 0xe0008000);
    put32(flash, CODE + 0x18, 1000);
    run(cpu);
    const elapsed = cpu.periph.clock;
    expect(cpu.r[3]).toBeGreaterThan(Math.floor(elapsed / 10) - 20);
    expect(cpu.r[3]).toBeLessThanOrEqual(Math.floor(elapsed / 10));
    expect(cpu.r[3]).toBeGreaterThan(250);
  });

  it('runs a few million instructions quickly', () => {
    // r0 = 1e6 iterations of: adds r1, r1, r0; eors r2, r1; subs r0, #1; bne
    const { cpu, flash } = makeCpu([T.ldrpc(0, 2), T.addr(1, 1, 0), T.alu(ALU.EOR, 2, 1), T.subi(0, 1), T.bcc(1, -5), T.bxlr, 0, 0]);
    put32(flash, CODE + 0x0c, 1_000_000);
    const t0 = performance.now();
    run(cpu, {}, 0, 10_000_000);
    const ms = performance.now() - t0;
    expect(cpu.instructions).toBeGreaterThan(4_000_000);
    console.log(`ARM: ${(cpu.instructions / ms / 1000).toFixed(1)} M instructions/s`);
    expect(ms).toBeLessThan(2000);
  });
});
