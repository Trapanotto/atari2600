import { describe, expect, it } from 'vitest';
import { disasmWindow, flattenState, fmtValue, formatFlags, hex, parseAddress, type Disassemble } from '../src/ui/debugger-logic';

// Toy ISA: 0x00 = 1 byte, 0x01 = 2 bytes, 0x02 = 3 bytes.
const mem = Uint8Array.from([0, 1, 9, 2, 9, 9, 0, 0, 1, 9, 0, 0]);
const dis: Disassemble = (read, addr) => {
  const op = read(addr);
  const length = op === 2 ? 3 : op === 1 ? 2 : 1;
  return { addr, bytes: Array.from({ length }, (_, i) => read(addr + i)), text: `op${op}`, length };
};
const read = (a: number): number => mem[a] ?? 0;

describe('debugger logic', () => {
  it('finds instructions before the PC that resynchronise onto it', () => {
    const { lines, pcIndex } = disasmWindow(read, dis, 6, 3, 3);
    expect(lines[pcIndex].addr).toBe(6);
    expect(lines.slice(0, pcIndex).map((l) => l.addr)).toEqual([0, 1, 3]);
    expect(lines.length).toBe(pcIndex + 3);
  });
  it('always includes the PC line first after the prefix', () => {
    const { lines, pcIndex } = disasmWindow(read, dis, 0, 3, 2);
    expect(lines[pcIndex].addr).toBe(0);
    expect(lines.length).toBe(pcIndex + 2);
  });
  it('formats flags and hex', () => {
    expect(formatFlags(0b10100101)).toBe('Nv-bdIzC');
    expect(hex(0xab, 4)).toBe('00AB');
  });
  it('flattens nested state generically', () => {
    const flat = flattenState({ a: 1, p0: { x: 5, on: true }, list: [1, 2, 3] });
    expect(flat.map((f) => f.path)).toEqual(['a', 'p0', 'p0.x', 'p0.on', 'list']);
    expect(flat.find((f) => f.path === 'list')?.value).toBe('1 2 3');
    expect(fmtValue(true)).toBe('ja');
    expect(fmtValue(200)).toContain('$C8');
  });
  it('parses breakpoint addresses', () => {
    expect(parseAddress('$f000')).toBe(0x1000);
    expect(parseAddress('0xF123')).toBe(0x1123);
    expect(parseAddress('xyz')).toBeNull();
  });
});
