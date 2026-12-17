import { describe, expect, it } from 'vitest';
import { Console } from '../src/core/console';
import { MAX_STATE_BYTES, describeStateError, sniffRomProblem, stateFileName } from '../src/ui/state-utils';

/** 4K ROM that counts in RAM forever; `seed` makes two different ROMs. */
function rom(seed: number): Uint8Array {
  const r = new Uint8Array(4096).fill(0xea);
  // F000: INC $80 ; LDA #seed ; STA $81 ; JMP $F000
  r.set([0xe6, 0x80, 0xa9, seed, 0x85, 0x81, 0x4c, 0x00, 0xf0], 0);
  r[0xffc] = 0x00; r[0xffd] = 0xf0;
  return r;
}

describe('savestate export / import round trip', () => {
  it('restores the exact state in a fresh console of the same ROM', () => {
    const a = new Console(rom(1));
    for (let i = 0; i < 5; i++) a.runFrame();
    const data = a.saveState();
    const ramAt = a.riot.ram[0];
    for (let i = 0; i < 3; i++) a.runFrame();
    const b = new Console(rom(1));
    b.loadState(data);
    expect(b.riot.ram[0]).toBe(ramAt);
    expect(Array.from(b.saveState())).toEqual(Array.from(data));
  });
  it('rejects the state of another ROM with a German message and leaves the console unchanged', () => {
    const a = new Console(rom(1));
    a.runFrame();
    const other = new Console(rom(2));
    other.runFrame();
    const before = Array.from(other.saveState());
    let err: unknown;
    try { other.loadState(a.saveState()); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(Error);
    expect(describeStateError(err)).toMatch(/anderen ROM/);
    expect(Array.from(other.saveState())).toEqual(before);
  });
  it('describes garbage, truncated and foreign files', () => {
    const a = new Console(rom(1));
    const good = a.saveState();
    const msg = (d: Uint8Array): string => { try { a.loadState(d); return ''; } catch (e) { return describeStateError(e); } };
    expect(msg(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]))).toMatch(/kein Spielstand|beschädigt/);
    expect(msg(good.slice(0, good.length - 7))).toMatch(/beschädigt/);
    expect(msg(new Uint8Array(0))).toMatch(/beschädigt|kein Spielstand/);
    expect(describeStateError(new Error('Incompatible savestate version'))).toMatch(/Version/);
    expect(MAX_STATE_BYTES).toBeGreaterThan(good.length);
  });
});

describe('stateFileName', () => {
  it('drops the ROM extension and characters file systems reject', () => {
    expect(stateFileName('Pitfall.bin')).toBe('Pitfall.a26state');
    expect(stateFileName('Demo (demo.a26)')).toBe('Demo (demo).a26state');
    expect(stateFileName('a/b:c*.A26')).toBe('a_b_c_.a26state');
    expect(stateFileName('')).toBe('atari2600.a26state');
    expect(stateFileName('.bin')).toBe('atari2600.a26state');
  });
});

describe('sniffRomProblem', () => {
  it('flags empty, huge, zip and html files but not ROMs', () => {
    expect(sniffRomProblem(new Uint8Array(0), 'x')).toMatch(/leer/);
    expect(sniffRomProblem(new Uint8Array(2 * 1024 * 1024), 'x')).toMatch(/zu groß/);
    expect(sniffRomProblem(Uint8Array.from([0x50, 0x4b, 3, 4, 0, 0]), 'x')).toMatch(/ZIP/);
    expect(sniffRomProblem(new TextEncoder().encode('<!DOCTYPE html><html>'), 'x')).toMatch(/Webseite/);
    expect(sniffRomProblem(Uint8Array.from([0x50, 0x4b, 0xa9, 0x00, 0x85]), 'x')).toBeNull();
    expect(sniffRomProblem(Uint8Array.from([0x3c, 0x00, 0x10, 0x00]), 'x')).toBeNull();
    expect(sniffRomProblem(rom(1), 'x')).toBeNull();
  });
});
