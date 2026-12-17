import { describe, expect, it } from 'vitest';
import { Cpu6507 } from '../src/core/cpu';
import { StateReader, StateWriter, type Bus } from '../src/core/types';

const h2 = (v: number): string => v.toString(16).padStart(2, '0');
const h4 = (v: number): string => v.toString(16).padStart(4, '0');

class FakeBus implements Bus {
  mem = new Uint8Array(0x10000);
  log: string[] = [];
  logging = true;
  read(addr: number): number {
    if (!Number.isInteger(addr) || addr < 0 || addr > 0xffff) throw new Error(`bad read address ${addr}`);
    const v = this.mem[addr];
    if (this.logging) this.log.push(`R ${h4(addr)} ${h2(v)}`);
    return v;
  }
  write(addr: number, value: number): void {
    if (!Number.isInteger(addr) || addr < 0 || addr > 0xffff) throw new Error(`bad write address ${addr}`);
    if (!Number.isInteger(value) || value < 0 || value > 0xff) throw new Error(`bad write value ${value}`);
    this.mem[addr] = value;
    if (this.logging) this.log.push(`W ${h4(addr)} ${h2(value)}`);
  }
  load(addr: number, bytes: number[]): void {
    this.mem.set(bytes, addr);
  }
}

const F = { C: 0x01, Z: 0x02, I: 0x04, D: 0x08, B: 0x10, U: 0x20, V: 0x40, N: 0x80 };

/** Creates a CPU, runs the reset sequence to $1000 (or `start`) and clears the log. */
function boot(bus = new FakeBus(), start = 0x1000): { cpu: Cpu6507; bus: FakeBus } {
  bus.mem[0xfffc] = start & 0xff;
  bus.mem[0xfffd] = start >> 8;
  const cpu = new Cpu6507(bus);
  for (let i = 0; i < 7; i++) cpu.tick(true);
  bus.log = [];
  return { cpu, bus };
}

/** Ticks until an instruction completes; returns the number of cycles. */
function step(cpu: Cpu6507): number {
  for (let n = 1; n <= 16; n++) {
    cpu.tick(true);
    if (cpu.justFinishedInstruction) return n;
    if (cpu.jammed) return -1;
  }
  throw new Error('instruction did not finish');
}

/** Places code at $1000, applies setup, executes one instruction and returns its bus trace. */
function exec(code: number[], setup?: (cpu: Cpu6507, bus: FakeBus) => void, at = 0x1000) {
  const { cpu, bus } = boot(undefined, at);
  bus.load(at, code);
  setup?.(cpu, bus);
  const cycles = step(cpu);
  return { cpu, bus, cycles, trace: bus.log };
}

// ------------------------------------------------------------------------------------------
describe('reset', () => {
  it('runs the 7 cycle sequence with three stack reads', () => {
    const bus = new FakeBus();
    bus.mem[0xfffc] = 0x34;
    bus.mem[0xfffd] = 0x12;
    const cpu = new Cpu6507(bus);
    expect(bus.log).toEqual([]);
    for (let i = 0; i < 7; i++) {
      expect(cpu.atInstructionStart).toBe(false);
      cpu.tick(true);
      expect(cpu.justFinishedInstruction).toBe(i === 6);
    }
    expect(bus.log).toEqual([
      'R 0000 00', 'R 0000 00', 'R 0100 00', 'R 01ff 00', 'R 01fe 00', 'R fffc 34', 'R fffd 12',
    ]);
    expect(cpu.pc).toBe(0x1234);
    expect(cpu.sp).toBe(0xfd);
    expect(cpu.p & F.I).toBe(F.I);
    expect(cpu.atInstructionStart).toBe(true);
  });

  it('RDY halts the reset sequence (all reads)', () => {
    const bus = new FakeBus();
    const cpu = new Cpu6507(bus);
    for (let i = 0; i < 5; i++) cpu.tick(false);
    expect(bus.log.length).toBe(0);
    for (let i = 0; i < 7; i++) cpu.tick(true);
    expect(bus.log.length).toBe(7);
    expect(cpu.atInstructionStart).toBe(true);
  });

  it('reset() mid-instruction restarts the sequence and clears jam', () => {
    const { cpu, bus } = boot();
    bus.load(0x1000, [0x02]);
    step(cpu);
    expect(cpu.jammed).toBe(true);
    cpu.reset();
    expect(cpu.jammed).toBe(false);
    for (let i = 0; i < 7; i++) cpu.tick(true);
    expect(cpu.pc).toBe(0x1000);
    expect(cpu.atInstructionStart).toBe(true);
  });
});

// ------------------------------------------------------------------------------------------
describe('bus traces', () => {
  it('implied and accumulator: dummy read of the next byte', () => {
    expect(exec([0x0a, 0x77]).trace).toEqual(['R 1000 0a', 'R 1001 77']);
    const r = exec([0xe8, 0x55], (c) => { c.x = 0xff; });
    expect(r.trace).toEqual(['R 1000 e8', 'R 1001 55']);
    expect(r.cpu.x).toBe(0);
    expect(r.cpu.pc).toBe(0x1001);
  });

  it('immediate', () => {
    const r = exec([0xa9, 0x42]);
    expect(r.trace).toEqual(['R 1000 a9', 'R 1001 42']);
    expect(r.cpu.a).toBe(0x42);
    expect(r.cpu.pc).toBe(0x1002);
  });

  it('zero page read', () => {
    const r = exec([0xa5, 0x80], (_, b) => { b.mem[0x80] = 0x11; });
    expect(r.trace).toEqual(['R 1000 a5', 'R 1001 80', 'R 0080 11']);
  });

  it('zero page,X: dummy read of the base, wraps within page 0', () => {
    const r = exec([0xb5, 0xf0], (c, b) => { c.x = 0x20; b.mem[0x10] = 0x99; b.mem[0xf0] = 0x01; });
    expect(r.trace).toEqual(['R 1000 b5', 'R 1001 f0', 'R 00f0 01', 'R 0010 99']);
    expect(r.cpu.a).toBe(0x99);
  });

  it('zero page,Y (LDX) wraps', () => {
    const r = exec([0xb6, 0xff], (c, b) => { c.y = 0x02; b.mem[0x01] = 0x5a; });
    expect(r.trace).toEqual(['R 1000 b6', 'R 1001 ff', 'R 00ff 00', 'R 0001 5a']);
    expect(r.cpu.x).toBe(0x5a);
  });

  it('absolute', () => {
    const r = exec([0xad, 0x34, 0x12], (_, b) => { b.mem[0x1234] = 0x77; });
    expect(r.trace).toEqual(['R 1000 ad', 'R 1001 34', 'R 1002 12', 'R 1234 77']);
  });

  it('absolute,X without and with page cross', () => {
    let r = exec([0xbd, 0xf0, 0x12], (c) => { c.x = 0x05; });
    expect(r.trace).toEqual(['R 1000 bd', 'R 1001 f0', 'R 1002 12', 'R 12f5 00']);
    r = exec([0xbd, 0xf0, 0x12], (c, b) => { c.x = 0x20; b.mem[0x1210] = 0xaa; b.mem[0x1310] = 0xbb; });
    expect(r.trace).toEqual(['R 1000 bd', 'R 1001 f0', 'R 1002 12', 'R 1210 aa', 'R 1310 bb']);
    expect(r.cpu.a).toBe(0xbb);
  });

  it('absolute,Y wraps at $FFFF', () => {
    const r = exec([0xb9, 0xff, 0xff], (c, b) => { c.y = 0x02; b.mem[0x0001] = 0x3c; });
    expect(r.trace).toEqual(['R 1000 b9', 'R 1001 ff', 'R 1002 ff', 'R ff01 00', 'R 0001 3c']);
    expect(r.cpu.a).toBe(0x3c);
  });

  it('(zp,X): dummy read, pointer wraps in page 0', () => {
    const r = exec([0xa1, 0xfe], (c, b) => {
      c.x = 0x01; b.mem[0xff] = 0x34; b.mem[0x00] = 0x12; b.mem[0x1234] = 0x66;
    });
    expect(r.trace).toEqual(['R 1000 a1', 'R 1001 fe', 'R 00fe 00', 'R 00ff 34', 'R 0000 12', 'R 1234 66']);
    expect(r.cpu.a).toBe(0x66);
  });

  it('(zp),Y without and with page cross, pointer wraps', () => {
    let r = exec([0xb1, 0xff], (c, b) => { c.y = 0x01; b.mem[0xff] = 0x34; b.mem[0x00] = 0x12; });
    expect(r.trace).toEqual(['R 1000 b1', 'R 1001 ff', 'R 00ff 34', 'R 0000 12', 'R 1235 00']);
    r = exec([0xb1, 0x80], (c, b) => { c.y = 0x10; b.mem[0x80] = 0xf8; b.mem[0x81] = 0x12; b.mem[0x1308] = 0x42; });
    expect(r.trace).toEqual(['R 1000 b1', 'R 1001 80', 'R 0080 f8', 'R 0081 12', 'R 1208 00', 'R 1308 42']);
    expect(r.cpu.a).toBe(0x42);
  });

  it('stores: zp, abs,X (always fix-up read), (zp),Y', () => {
    expect(exec([0x85, 0x80], (c) => { c.a = 0x12; }).trace).toEqual(['R 1000 85', 'R 1001 80', 'W 0080 12']);
    expect(exec([0x9d, 0xf0, 0x12], (c) => { c.a = 0x12; c.x = 5; }).trace)
      .toEqual(['R 1000 9d', 'R 1001 f0', 'R 1002 12', 'R 12f5 00', 'W 12f5 12']);
    expect(exec([0x9d, 0xf0, 0x12], (c) => { c.a = 0x12; c.x = 0x20; }).trace)
      .toEqual(['R 1000 9d', 'R 1001 f0', 'R 1002 12', 'R 1210 00', 'W 1310 12']);
    expect(exec([0x91, 0x80], (c, b) => { c.a = 0x77; c.y = 0x01; b.mem[0x80] = 0x00; b.mem[0x81] = 0x02; }).trace)
      .toEqual(['R 1000 91', 'R 1001 80', 'R 0080 00', 'R 0081 02', 'R 0201 00', 'W 0201 77']);
    expect(exec([0x81, 0x80], (c, b) => { c.a = 0x77; c.x = 0x02; b.mem[0x82] = 0x00; b.mem[0x83] = 0x02; }).trace)
      .toEqual(['R 1000 81', 'R 1001 80', 'R 0080 00', 'R 0082 00', 'R 0083 02', 'W 0200 77']);
    expect(exec([0x96, 0x80], (c) => { c.x = 0x77; c.y = 0x90; }).trace)
      .toEqual(['R 1000 96', 'R 1001 80', 'R 0080 00', 'W 0010 77']);
  });

  it('read-modify-write: dummy write of the unmodified value', () => {
    expect(exec([0xe6, 0x80], (_, b) => { b.mem[0x80] = 0x41; }).trace)
      .toEqual(['R 1000 e6', 'R 1001 80', 'R 0080 41', 'W 0080 41', 'W 0080 42']);
    expect(exec([0xfe, 0xf0, 0x12], (c, b) => { c.x = 0x20; b.mem[0x1310] = 0x7f; }).trace)
      .toEqual(['R 1000 fe', 'R 1001 f0', 'R 1002 12', 'R 1210 00', 'R 1310 7f', 'W 1310 7f', 'W 1310 80']);
    expect(exec([0x16, 0x80], (c, b) => { c.x = 0x01; b.mem[0x81] = 0x81; }).trace)
      .toEqual(['R 1000 16', 'R 1001 80', 'R 0080 00', 'R 0081 81', 'W 0081 81', 'W 0081 02']);
    expect(exec([0x0e, 0x00, 0x02], (_, b) => { b.mem[0x200] = 0x40; }).trace)
      .toEqual(['R 1000 0e', 'R 1001 00', 'R 1002 02', 'R 0200 40', 'W 0200 40', 'W 0200 80']);
    // undocumented (zp),Y RMW: 8 cycles
    expect(exec([0xd3, 0x80], (c, b) => { c.y = 1; c.a = 0x10; b.mem[0x80] = 0xff; b.mem[0x81] = 0x02; b.mem[0x300] = 0x11; }).trace)
      .toEqual(['R 1000 d3', 'R 1001 80', 'R 0080 ff', 'R 0081 02', 'R 0200 00', 'R 0300 11', 'W 0300 11', 'W 0300 10']);
    expect(exec([0x03, 0x80], (c, b) => { c.x = 0; b.mem[0x80] = 0x00; b.mem[0x81] = 0x03; b.mem[0x300] = 0x81; }).trace)
      .toEqual(['R 1000 03', 'R 1001 80', 'R 0080 00', 'R 0080 00', 'R 0081 03', 'R 0300 81', 'W 0300 81', 'W 0300 02']);
  });

  it('PHA / PHP / PLA / PLP', () => {
    let r = exec([0x48], (c) => { c.a = 0x99; });
    expect(r.trace).toEqual(['R 1000 48', 'R 1001 00', 'W 01fd 99']);
    expect(r.cpu.sp).toBe(0xfc);
    r = exec([0x08], (c) => { c.p = 0xc3; });
    expect(r.trace).toEqual(['R 1000 08', 'R 1001 00', 'W 01fd f3']);
    r = exec([0x68], (c, b) => { c.sp = 0xfc; b.mem[0x1fd] = 0x80; });
    expect(r.trace).toEqual(['R 1000 68', 'R 1001 00', 'R 01fc 00', 'R 01fd 80']);
    expect(r.cpu.a).toBe(0x80);
    expect(r.cpu.p & (F.N | F.Z)).toBe(F.N);
    expect(r.cpu.sp).toBe(0xfd);
    r = exec([0x28], (c, b) => { c.sp = 0xfc; b.mem[0x1fd] = 0x00; });
    expect(r.trace).toEqual(['R 1000 28', 'R 1001 00', 'R 01fc 00', 'R 01fd 00']);
    expect(r.cpu.p).toBe(0x30);
  });

  it('JSR / RTS', () => {
    const r = exec([0x20, 0x00, 0x20]);
    expect(r.trace).toEqual(['R 1000 20', 'R 1001 00', 'R 01fd 00', 'W 01fd 10', 'W 01fc 02', 'R 1002 20']);
    expect(r.cpu.pc).toBe(0x2000);
    expect(r.cpu.sp).toBe(0xfb);
    const { cpu, bus } = r;
    bus.mem[0x2000] = 0x60;
    bus.log = [];
    expect(step(cpu)).toBe(6);
    expect(bus.log).toEqual(['R 2000 60', 'R 2001 00', 'R 01fb 00', 'R 01fc 02', 'R 01fd 10', 'R 1002 20']);
    expect(cpu.pc).toBe(0x1003);
    expect(cpu.sp).toBe(0xfd);
  });

  it('BRK / RTI', () => {
    const r = exec([0x00, 0xff], (c, b) => { c.p = 0x00; b.mem[0xfffe] = 0x00; b.mem[0xffff] = 0x30; });
    expect(r.trace).toEqual(['R 1000 00', 'R 1001 ff', 'W 01fd 10', 'W 01fc 02', 'W 01fb 30', 'R fffe 00', 'R ffff 30']);
    expect(r.cpu.pc).toBe(0x3000);
    expect(r.cpu.p & F.I).toBe(F.I);
    const { cpu, bus } = r;
    bus.mem[0x3000] = 0x40;
    bus.log = [];
    expect(step(cpu)).toBe(6);
    expect(bus.log).toEqual(['R 3000 40', 'R 3001 00', 'R 01fa 00', 'R 01fb 30', 'R 01fc 02', 'R 01fd 10']);
    expect(cpu.pc).toBe(0x1002);
    expect(cpu.p).toBe(0x30);
    expect(cpu.sp).toBe(0xfd);
  });

  it('JMP abs and JMP (ind) with page wrap bug', () => {
    let r = exec([0x4c, 0x34, 0x12]);
    expect(r.trace).toEqual(['R 1000 4c', 'R 1001 34', 'R 1002 12']);
    expect(r.cpu.pc).toBe(0x1234);
    r = exec([0x6c, 0xff, 0x20], (_, b) => { b.mem[0x20ff] = 0x34; b.mem[0x2000] = 0x12; b.mem[0x2100] = 0x56; });
    expect(r.trace).toEqual(['R 1000 6c', 'R 1001 ff', 'R 1002 20', 'R 20ff 34', 'R 2000 12']);
    expect(r.cpu.pc).toBe(0x1234);
  });

  it('branches: not taken, taken, taken with page cross (both directions)', () => {
    let r = exec([0xd0, 0x05], (c) => { c.p = F.Z; });
    expect(r.trace).toEqual(['R 1000 d0', 'R 1001 05']);
    expect(r.cpu.pc).toBe(0x1002);
    r = exec([0xd0, 0x05], (c) => { c.p = 0; });
    expect(r.trace).toEqual(['R 1000 d0', 'R 1001 05', 'R 1002 00']);
    expect(r.cpu.pc).toBe(0x1007);
    r = exec([0xd0, 0x20], (c) => { c.p = 0; }, 0x10f0);
    expect(r.trace).toEqual(['R 10f0 d0', 'R 10f1 20', 'R 10f2 00', 'R 1012 00']);
    expect(r.cpu.pc).toBe(0x1112);
    r = exec([0xd0, 0xf0], (c) => { c.p = 0; });
    expect(r.trace).toEqual(['R 1000 d0', 'R 1001 f0', 'R 1002 00', 'R 10f2 00']);
    expect(r.cpu.pc).toBe(0x0ff2);
  });

  it('SHA / SHX / SHY / TAS: AND with high byte + 1, address corruption on page cross', () => {
    // no cross: value = A & X & (H+1)
    let r = exec([0x9f, 0xf0, 0x12], (c) => { c.a = 0xff; c.x = 0xff; c.y = 0x05; });
    expect(r.trace).toEqual(['R 1000 9f', 'R 1001 f0', 'R 1002 12', 'R 12f5 00', 'W 12f5 13']);
    // cross: high byte of the address becomes the value
    r = exec([0x9f, 0xf0, 0x12], (c) => { c.a = 0x0f; c.x = 0xff; c.y = 0x20; });
    expect(r.trace).toEqual(['R 1000 9f', 'R 1001 f0', 'R 1002 12', 'R 1210 00', 'W 0310 03']);
    r = exec([0x93, 0x80], (c, b) => { c.a = 0xff; c.x = 0x31; c.y = 0x20; b.mem[0x80] = 0xf0; b.mem[0x81] = 0x12; });
    expect(r.trace).toEqual(['R 1000 93', 'R 1001 80', 'R 0080 f0', 'R 0081 12', 'R 1210 00', 'W 1110 11']);
    r = exec([0x9e, 0x00, 0x12], (c) => { c.x = 0xff; c.y = 0x01; });
    expect(r.trace).toEqual(['R 1000 9e', 'R 1001 00', 'R 1002 12', 'R 1201 00', 'W 1201 13']);
    r = exec([0x9c, 0x80, 0x12], (c) => { c.y = 0xff; c.x = 0x01; });
    expect(r.trace).toEqual(['R 1000 9c', 'R 1001 80', 'R 1002 12', 'R 1281 00', 'W 1281 13']);
    r = exec([0x9c, 0xff, 0x12], (c) => { c.y = 0x0f; c.x = 0x01; });
    expect(r.trace).toEqual(['R 1000 9c', 'R 1001 ff', 'R 1002 12', 'R 1200 00', 'W 0300 03']);
    r = exec([0x9b, 0x00, 0x12], (c) => { c.a = 0xf7; c.x = 0x7e; c.y = 0x01; });
    expect(r.cpu.sp).toBe(0x76);
    expect(r.trace).toEqual(['R 1000 9b', 'R 1001 00', 'R 1002 12', 'R 1201 00', 'W 1201 12']);
  });

  it('NOP variants read their operands', () => {
    expect(exec([0x1c, 0xf0, 0x12], (c) => { c.x = 0x20; }).trace)
      .toEqual(['R 1000 1c', 'R 1001 f0', 'R 1002 12', 'R 1210 00', 'R 1310 00']);
    expect(exec([0x04, 0x80]).trace).toEqual(['R 1000 04', 'R 1001 80', 'R 0080 00']);
    expect(exec([0x14, 0x80], (c) => { c.x = 1; }).trace).toEqual(['R 1000 14', 'R 1001 80', 'R 0080 00', 'R 0081 00']);
    expect(exec([0x0c, 0x80, 0x02]).trace).toEqual(['R 1000 0c', 'R 1001 80', 'R 1002 02', 'R 0280 00']);
    expect(exec([0x80, 0x80]).trace).toEqual(['R 1000 80', 'R 1001 80']);
  });

  it('JAM stops the CPU; further ticks do nothing', () => {
    const { cpu, bus } = boot();
    bus.load(0x1000, [0x02]);
    cpu.tick(true);
    cpu.tick(true);
    expect(cpu.jammed).toBe(true);
    expect(cpu.atInstructionStart).toBe(false);
    const n = bus.log.length;
    for (let i = 0; i < 10; i++) cpu.tick(true);
    expect(bus.log.length).toBe(n);
    expect(cpu.justFinishedInstruction).toBe(false);
  });
});

// ------------------------------------------------------------------------------------------
// Independent cycle table (NMOS 6502 incl. undocumented). '*' = +1 on page cross
// (branches: +1 taken, +2 taken across a page). 0 = JAM.
const CYCLES = `
7 6 0 8 3 3 5 5 3 2 2 2 4 4 6 6
2* 5* 0 8 4 4 6 6 2 4* 2 7 4* 4* 7 7
6 6 0 8 3 3 5 5 4 2 2 2 4 4 6 6
2* 5* 0 8 4 4 6 6 2 4* 2 7 4* 4* 7 7
6 6 0 8 3 3 5 5 3 2 2 2 3 4 6 6
2* 5* 0 8 4 4 6 6 2 4* 2 7 4* 4* 7 7
6 6 0 8 3 3 5 5 4 2 2 2 5 4 6 6
2* 5* 0 8 4 4 6 6 2 4* 2 7 4* 4* 7 7
2 6 2 6 3 3 3 3 2 2 2 2 4 4 4 4
2* 6 0 6 4 4 4 4 2 5 2 5 5 5 5 5
2 6 2 6 3 3 3 3 2 2 2 2 4 4 4 4
2* 5* 0 5* 4 4 4 4 2 4* 2 4* 4* 4* 4* 4*
2 6 2 8 3 3 5 5 2 2 2 2 4 4 6 6
2* 5* 0 8 4 4 6 6 2 4* 2 7 4* 4* 7 7
2 6 2 8 3 3 5 5 2 2 2 2 4 4 6 6
2* 5* 0 8 4 4 6 6 2 4* 2 7 4* 4* 7 7
`.trim().split(/\s+/);

describe('cycle counts for all 256 opcodes', () => {
  function cyclesFor(op: number, operand: number, regs: number, p: number, at = 0x1000): number {
    const { cpu, bus } = boot(undefined, at);
    bus.load(at, [op, operand, 0x02]);
    bus.mem[0x80] = 0x80; bus.mem[0x81] = 0x02;
    bus.mem[0x7f] = 0x80;
    cpu.x = regs; cpu.y = regs; cpu.p = p;
    return step(cpu);
  }

  for (let op = 0; op < 256; op++) {
    const entry = CYCLES[op];
    const base = parseInt(entry, 10);
    const star = entry.endsWith('*');
    it(`opcode $${h2(op)}`, () => {
      if (base === 0) {
        expect(cyclesFor(op, 0x80, 0, 0)).toBe(-1);
        return;
      }
      if ((op & 0x1f) === 0x10) {
        // one of p=0 / p=$ff takes the branch, the other does not
        const counts = [cyclesFor(op, 0x02, 0, 0), cyclesFor(op, 0x02, 0, 0xff)].sort();
        expect(counts).toEqual([base, base + 1]);
        const cross = [cyclesFor(op, 0x80, 0, 0), cyclesFor(op, 0x80, 0, 0xff)].sort();
        expect(cross).toEqual([base, base + 2]);
        return;
      }
      expect(cyclesFor(op, 0x80, 0x00, 0x00)).toBe(base);
      expect(cyclesFor(op, 0x80, 0xff, 0x00)).toBe(base + (star ? 1 : 0));
    });
  }
});

// ------------------------------------------------------------------------------------------
// Independent decimal references (after Bruce Clark, "Decimal Mode", 6502.org, NMOS rules).
const s8 = (v: number): number => (v & 0x80 ? v - 256 : v);

function refAdc(a: number, b: number, c: number, d: boolean): { a: number; flags: number } {
  if (!d) {
    const r = a + b + c;
    const sr = s8(a) + s8(b) + c;
    const flags = (r > 255 ? F.C : 0) | ((r & 0xff) === 0 ? F.Z : 0) | (r & 0x80) | (sr < -128 || sr > 127 ? F.V : 0);
    return { a: r & 0xff, flags };
  }
  // seq 1: accumulator and carry
  let al = (a & 0x0f) + (b & 0x0f) + c;
  if (al >= 0x0a) al = ((al + 0x06) & 0x0f) + 0x10;
  let r = (a & 0xf0) + (b & 0xf0) + al;
  if (r >= 0xa0) r += 0x60;
  // seq 2: N and V
  let al2 = (a & 0x0f) + (b & 0x0f) + c;
  if (al2 >= 0x0a) al2 = ((al2 + 0x06) & 0x0f) + 0x10;
  const sr = s8(a & 0xf0) + s8(b & 0xf0) + al2;
  const flags = (r >= 0x100 ? F.C : 0) | (((a + b + c) & 0xff) === 0 ? F.Z : 0) | (sr & 0x80) | (sr < -128 || sr > 127 ? F.V : 0);
  return { a: r & 0xff, flags };
}

function refSbc(a: number, b: number, c: number, d: boolean): { a: number; flags: number } {
  const r = a - b - (1 - c);
  const sr = s8(a) - s8(b) - (1 - c);
  const flags = (r >= 0 ? F.C : 0) | ((r & 0xff) === 0 ? F.Z : 0) | (r & 0x80) | (sr < -128 || sr > 127 ? F.V : 0);
  if (!d) return { a: r & 0xff, flags };
  // seq 3
  let al = (a & 0x0f) - (b & 0x0f) + c - 1;
  if (al < 0) al = ((al - 0x06) & 0x0f) - 0x10;
  let x = (a & 0xf0) - (b & 0xf0) + al;
  if (x < 0) x -= 0x60;
  return { a: x & 0xff, flags };
}

/** ARR, from the description in "No More Secrets" (NMOS 6502 opcodes). */
function refArr(a: number, imm: number, c: number, d: boolean): { a: number; flags: number } {
  const and = a & imm;
  const ror = (and >>> 1) + c * 128;
  if (!d) {
    const b6 = (ror >> 6) & 1, b5 = (ror >> 5) & 1;
    return { a: ror, flags: (b6 ? F.C : 0) | (b6 !== b5 ? F.V : 0) | (ror === 0 ? F.Z : 0) | (c ? F.N : 0) };
  }
  let flags = (c ? F.N : 0) | (ror === 0 ? F.Z : 0) | (((ror >> 6) & 1) !== ((and >> 6) & 1) ? F.V : 0);
  let lo = ror % 16, hi = Math.floor(ror / 16);
  const andLo = and % 16, andHi = Math.floor(and / 16);
  if (andLo + (andLo % 2) > 5) lo = (lo + 6) % 16;
  if (andHi + (andHi % 2) > 5) { hi = (hi + 6) % 16; flags |= F.C; }
  return { a: hi * 16 + lo, flags };
}

describe('ALU exhaustive', () => {
  const FLAGS = F.N | F.V | F.Z | F.C;

  function sweep(code: number[], ref: (a: number, v: number, c: number, d: boolean) => { a: number; flags: number },
    pre?: (bus: FakeBus, v: number) => void) {
    const { cpu, bus } = boot();
    bus.logging = false;
    bus.load(0x1000, code);
    const bad: string[] = [];
    for (const d of [false, true]) {
      for (let a = 0; a < 256; a++) {
        for (let v = 0; v < 256; v++) {
          for (let c = 0; c < 2; c++) {
            cpu.pc = 0x1000;
            if (pre) pre(bus, v); else bus.mem[0x1001] = v;
            cpu.a = a;
            cpu.p = (d ? F.D : 0) | c;
            step(cpu);
            const exp = ref(a, v, c, d);
            if (cpu.a !== exp.a || (cpu.p & FLAGS) !== exp.flags) {
              if (bad.length < 5) bad.push(`d=${d} a=${h2(a)} v=${h2(v)} c=${c}: got ${h2(cpu.a)}/${h2(cpu.p & FLAGS)} want ${h2(exp.a)}/${h2(exp.flags)}`);
            }
          }
        }
      }
    }
    expect(bad).toEqual([]);
  }

  it('ADC (binary + NMOS decimal)', () => sweep([0x69], refAdc));
  it('SBC $E9 (binary + NMOS decimal)', () => sweep([0xe9], refSbc));
  it('SBC $EB equals SBC $E9', () => sweep([0xeb], refSbc));
  it('ARR (binary + decimal)', () => sweep([0x6b], refArr));
  it('RRA = ROR + ADC', () => sweep([0x67, 0x80], (a, v, c, d) => {
    const r = refAdc(a, (v >> 1) | (c << 7), v & 1, d);
    return r;
  }, (bus, v) => { bus.mem[0x80] = v; }));
  it('ISC = INC + SBC', () => sweep([0xe7, 0x80], (a, v, c, d) => refSbc(a, (v + 1) & 0xff, c, d),
    (bus, v) => { bus.mem[0x80] = v; }));
});

// ------------------------------------------------------------------------------------------
describe('flags and undocumented results', () => {
  const one = (code: number[], setup?: (cpu: Cpu6507, bus: FakeBus) => void) => exec(code, setup);

  it('PHP and BRK push B and bit 5 set, PLP/RTI ignore them', () => {
    let r = one([0x08], (c) => { c.p = 0; });
    expect(r.bus.mem[0x1fd]).toBe(0x30);
    r = one([0x28], (c, b) => { c.sp = 0xfc; b.mem[0x1fd] = 0xff; });
    expect(r.cpu.p).toBe(0xff);
    r = one([0x28], (c, b) => { c.sp = 0xfc; b.mem[0x1fd] = 0xcf; });
    expect(r.cpu.p).toBe(0xff);
  });

  it('CMP / CPX / CPY', () => {
    let r = one([0xc9, 0x10], (c) => { c.a = 0x10; });
    expect(r.cpu.p & 0xc3).toBe(F.Z | F.C);
    r = one([0xc9, 0x20], (c) => { c.a = 0x10; });
    expect(r.cpu.p & 0xc3).toBe(F.N);
    r = one([0xe0, 0x01], (c) => { c.x = 0x80; });
    expect(r.cpu.p & 0xc3).toBe(F.C);
    r = one([0xc0, 0x81], (c) => { c.y = 0x01; });
    expect(r.cpu.p & 0xc3).toBe(F.N);
    r = one([0xc0, 0x82], (c) => { c.y = 0x01; });
    expect(r.cpu.p & 0xc3).toBe(0);
  });

  it('BIT', () => {
    const r = one([0x24, 0x80], (c, b) => { c.a = 0x01; b.mem[0x80] = 0xc0; });
    expect(r.cpu.p & 0xc2).toBe(F.N | F.V | F.Z);
  });

  it('shifts and rotates set C', () => {
    let r = one([0x2a], (c) => { c.a = 0x80; c.p = F.C; });
    expect(r.cpu.a).toBe(0x01);
    expect(r.cpu.p & F.C).toBe(F.C);
    r = one([0x6a], (c) => { c.a = 0x01; c.p = 0; });
    expect(r.cpu.a).toBe(0x00);
    expect(r.cpu.p & 0xc3).toBe(F.Z | F.C);
    r = one([0x4a], (c) => { c.a = 0x81; });
    expect(r.cpu.a).toBe(0x40);
    expect(r.cpu.p & 0xc3).toBe(F.C);
  });

  it('LAX, SAX, ANC, ALR, SBX, LAS, XAA, LXA', () => {
    let r = one([0xa7, 0x80], (_, b) => { b.mem[0x80] = 0x85; });
    expect([r.cpu.a, r.cpu.x, r.cpu.p & 0x82]).toEqual([0x85, 0x85, F.N]);
    r = one([0x87, 0x80], (c) => { c.a = 0xf0; c.x = 0x3c; });
    expect(r.bus.mem[0x80]).toBe(0x30);
    r = one([0x0b, 0x80], (c) => { c.a = 0xff; });
    expect([r.cpu.a, r.cpu.p & 0x83]).toEqual([0x80, F.N | F.C]);
    r = one([0x2b, 0x7f], (c) => { c.a = 0xff; c.p = F.C; });
    expect([r.cpu.a, r.cpu.p & 0x83]).toEqual([0x7f, 0]);
    r = one([0x4b, 0x03], (c) => { c.a = 0xff; });
    expect([r.cpu.a, r.cpu.p & 0x83]).toEqual([0x01, F.C]);
    r = one([0xcb, 0x05], (c) => { c.a = 0x0f; c.x = 0xfc; c.p = F.D; });
    expect([r.cpu.x, r.cpu.p & 0x83]).toEqual([0x07, F.C]);
    r = one([0xcb, 0x10], (c) => { c.a = 0x0f; c.x = 0xff; });
    expect([r.cpu.x, r.cpu.p & 0x83]).toEqual([0xff, F.N]);
    r = one([0xbb, 0x00, 0x02], (c, b) => { c.sp = 0xf3; c.y = 0; b.mem[0x200] = 0x3e; });
    expect([r.cpu.a, r.cpu.x, r.cpu.sp]).toEqual([0x32, 0x32, 0x32]);
    r = one([0x8b, 0xff], (c) => { c.a = 0x00; c.x = 0xff; });
    expect(r.cpu.a).toBe(0xee);
    r = one([0x8b, 0x0f], (c) => { c.a = 0x01; c.x = 0x3f; });
    expect(r.cpu.a).toBe(0x0f & 0x3f & 0xef);
    r = one([0xab, 0xff], (c) => { c.a = 0x00; c.x = 0x12; });
    expect([r.cpu.a, r.cpu.x, r.cpu.p & 0x82]).toEqual([0xee, 0xee, F.N]);
    r = one([0xab, 0x00], (c) => { c.a = 0xff; });
    expect([r.cpu.a, r.cpu.x, r.cpu.p & 0x82]).toEqual([0, 0, F.Z]);
  });

  it('SLO, RLA, SRE, RRA, DCP, ISC', () => {
    let r = one([0x07, 0x80], (c, b) => { c.a = 0x01; b.mem[0x80] = 0x81; });
    expect([r.bus.mem[0x80], r.cpu.a, r.cpu.p & 0x83]).toEqual([0x02, 0x03, F.C]);
    r = one([0x27, 0x80], (c, b) => { c.a = 0xff; c.p = F.C; b.mem[0x80] = 0x40; });
    expect([r.bus.mem[0x80], r.cpu.a, r.cpu.p & 0x83]).toEqual([0x81, 0x81, F.N]);
    r = one([0x47, 0x80], (c, b) => { c.a = 0xff; b.mem[0x80] = 0x03; });
    expect([r.bus.mem[0x80], r.cpu.a, r.cpu.p & 0x83]).toEqual([0x01, 0xfe, F.N | F.C]);
    r = one([0x67, 0x80], (c, b) => { c.a = 0x10; c.p = 0; b.mem[0x80] = 0x03; });
    expect([r.bus.mem[0x80], r.cpu.a, r.cpu.p & 0x83]).toEqual([0x01, 0x12, 0]);
    r = one([0xc7, 0x80], (c, b) => { c.a = 0x10; b.mem[0x80] = 0x11; });
    expect([r.bus.mem[0x80], r.cpu.p & 0x83]).toEqual([0x10, F.Z | F.C]);
    r = one([0xe7, 0x80], (c, b) => { c.a = 0x10; c.p = F.C; b.mem[0x80] = 0x0f; });
    expect([r.bus.mem[0x80], r.cpu.a, r.cpu.p & 0x83]).toEqual([0x10, 0x00, F.Z | F.C]);
  });

  it('transfers: TXS does not touch flags, TSX does', () => {
    let r = one([0x9a], (c) => { c.x = 0x00; c.p = 0; });
    expect([r.cpu.sp, r.cpu.p & 0x82]).toEqual([0, 0]);
    r = one([0xba], (c) => { c.sp = 0x80; c.p = 0; });
    expect([r.cpu.x, r.cpu.p & 0x82]).toEqual([0x80, F.N]);
  });

  it('flag instructions', () => {
    const r = exec([0x38, 0xf8, 0x78, 0x18, 0xd8, 0x58, 0xb8], (c) => { c.p = 0x40; });
    const { cpu } = r;
    step(cpu); step(cpu);
    expect(cpu.p & 0x4f).toBe(F.V | F.C | F.D | F.I);
    step(cpu); step(cpu); step(cpu); step(cpu);
    expect(cpu.p & 0x4f).toBe(0);
  });
});

// ------------------------------------------------------------------------------------------
describe('RDY', () => {
  it('halts read cycles without bus access or progress', () => {
    const { cpu, bus } = boot();
    bus.load(0x1000, [0xad, 0x34, 0x12]);
    for (let i = 0; i < 3; i++) cpu.tick(false);
    expect(bus.log).toEqual([]);
    expect(cpu.atInstructionStart).toBe(true);
    cpu.tick(true);
    cpu.tick(false);
    cpu.tick(false);
    expect(bus.log).toEqual(['R 1000 ad']);
    cpu.tick(true);
    cpu.tick(true);
    expect(cpu.justFinishedInstruction).toBe(false);
    cpu.tick(false);
    expect(cpu.justFinishedInstruction).toBe(false);
    cpu.tick(true);
    expect(cpu.justFinishedInstruction).toBe(true);
    expect(bus.log).toEqual(['R 1000 ad', 'R 1001 34', 'R 1002 12', 'R 1234 00']);
  });

  it('write cycles proceed, the following read halts', () => {
    const { cpu, bus } = boot();
    bus.load(0x1000, [0x8d, 0x02, 0x00, 0xea]);
    cpu.tick(true); cpu.tick(true); cpu.tick(true);
    cpu.tick(false); // write cycle (e.g. STA WSYNC)
    expect(cpu.justFinishedInstruction).toBe(true);
    expect(bus.log.at(-1)).toBe('W 0002 00');
    cpu.tick(false);
    expect(cpu.justFinishedInstruction).toBe(false);
    expect(cpu.atInstructionStart).toBe(true);
    expect(bus.log.length).toBe(4);
  });

  it('RMW: read halts, both writes proceed', () => {
    const { cpu, bus } = boot();
    bus.load(0x1000, [0xe6, 0x80]);
    bus.mem[0x80] = 5;
    cpu.tick(true); cpu.tick(true);
    cpu.tick(false);
    expect(bus.log.length).toBe(2);
    cpu.tick(true);
    cpu.tick(false);
    cpu.tick(false);
    expect(cpu.justFinishedInstruction).toBe(true);
    expect(bus.log).toEqual(['R 1000 e6', 'R 1001 80', 'R 0080 05', 'W 0080 05', 'W 0080 06']);
  });

  it('BRK/JSR: pushes proceed, reads halt', () => {
    const { cpu, bus } = boot();
    bus.load(0x1000, [0x20, 0x00, 0x20]);
    cpu.tick(true); cpu.tick(true);
    cpu.tick(false); // stack dummy read halts
    expect(bus.log.length).toBe(2);
    cpu.tick(true);
    cpu.tick(false); cpu.tick(false); // two pushes
    expect(bus.log.length).toBe(5);
    cpu.tick(false); // final read halts
    expect(bus.log.length).toBe(5);
    cpu.tick(true);
    expect(cpu.pc).toBe(0x2000);
  });
});

// ------------------------------------------------------------------------------------------
describe('savestates mid-instruction', () => {
  // Program mixing many instruction classes; loops forever.
  function program(bus: FakeBus): void {
    bus.load(0x1000, [
      0xa2, 0x05, //       LDX #5
      0xa0, 0x03, //       LDY #3
      0xb5, 0xf0, //       LDA $F0,X
      0x9d, 0xf0, 0x12, // STA $12F0,X
      0xfe, 0xf0, 0x12, // INC $12F0,X
      0x20, 0x00, 0x20, // JSR $2000
      0x88, //             DEY
      0xd0, 0xfa, //       BNE -6 (JSR)
      0x00, 0xea, //       BRK
      0xf8, //             SED
      0x69, 0x19, //       ADC #$19
      0xd8, //             CLD
      0x6c, 0xff, 0x30, // JMP ($30FF) -> $1000
    ]);
    bus.load(0x2000, [0x48, 0x08, 0x28, 0x68, 0x71, 0x80, 0x93, 0x80, 0xdb, 0xff, 0x12, 0x60]);
    bus.mem[0x80] = 0xf8; bus.mem[0x81] = 0x12;
    bus.load(0x3000, [0x10]); bus.mem[0x30ff] = 0x00;
    bus.mem[0xfffe] = 0x00; bus.mem[0xffff] = 0x40; bus.mem[0x4000] = 0x40; // BRK -> RTI
  }

  function saveCpu(cpu: Cpu6507): Uint8Array {
    const w = new StateWriter();
    cpu.saveState(w);
    return w.finish();
  }

  it('save/load between any two ticks reproduces the trace', () => {
    const N = 400;
    const ref = boot();
    program(ref.bus);
    ref.bus.log = [];
    for (let i = 0; i < N; i++) ref.cpu.tick(true);
    const refState = saveCpu(ref.cpu);
    let midInstruction = 0;

    for (let k = 0; k <= N; k++) {
      const a = boot();
      program(a.bus);
      a.bus.log = [];
      for (let i = 0; i < k; i++) a.cpu.tick(true);
      if (!a.cpu.atInstructionStart) midInstruction++;
      const state = saveCpu(a.cpu);
      const bus2 = new FakeBus();
      bus2.mem.set(a.bus.mem);
      const cpu2 = new Cpu6507(bus2);
      const r = new StateReader(state);
      cpu2.loadState(r);
      expect(r.done).toBe(true);
      for (let i = k; i < N; i++) cpu2.tick(true);
      expect(bus2.log).toEqual(ref.bus.log.slice(k));
      expect(saveCpu(cpu2)).toEqual(refState);
    }
    expect(midInstruction).toBeGreaterThan(200);
  });
});

// ------------------------------------------------------------------------------------------
describe('performance', () => {
  it('runs well above 1.2M ticks per second', () => {
    const mem = new Uint8Array(0x10000);
    const bus: Bus = { read: (a) => mem[a], write: (a, v) => { mem[a] = v; } };
    mem.set([0xfe, 0xf0, 0x12, 0xb1, 0x80, 0x6c, 0xff, 0x30, 0x91, 0x80, 0x88, 0xd0, 0xf3, 0x4c, 0x00, 0x10], 0x1000);
    mem[0xfffc] = 0x00; mem[0xfffd] = 0x10; mem[0x30ff] = 0x08; mem[0x3000] = 0x10;
    const cpu = new Cpu6507(bus);
    for (let i = 0; i < 200_000; i++) cpu.tick(true); // warm-up
    const t0 = performance.now();
    const n = 2_400_000;
    for (let i = 0; i < n; i++) cpu.tick((i & 63) !== 0);
    const ms = performance.now() - t0;
    expect(ms).toBeLessThan(2000); // 2 emulated seconds in under 2 real seconds (typically far less)
  });
});
