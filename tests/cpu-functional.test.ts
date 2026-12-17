import { describe, expect, it } from 'vitest';
import { Cpu6507 } from '../src/core/cpu';

/**
 * Klaus Dormann's 6502 functional test (GPL-3.0, not part of this project, git-ignored).
 * Put bin_files/6502_functional_test.bin from github.com/Klaus2m5/6502_65C02_functional_tests
 * into tests/external/ to enable this test.
 */
const files = import.meta.glob('./external/6502_functional_test.bin', { query: '?inline', import: 'default', eager: true });
const dataUrl = Object.values(files)[0] as string | undefined;

const START = 0x0400;
const SUCCESS = 0x3469;

describe.skipIf(!dataUrl)('Klaus Dormann functional test', () => {
  it('reaches the success trap', () => {
    const mem = Uint8Array.from(atob(dataUrl!.slice(dataUrl!.indexOf(',') + 1)), (c) => c.charCodeAt(0));
    expect(mem.length).toBe(0x10000);
    mem[0xfffc] = START & 0xff;
    mem[0xfffd] = START >> 8;
    const cpu = new Cpu6507({ read: (a) => mem[a & 0xffff], write: (a, v) => { mem[a & 0xffff] = v; } });
    cpu.reset();
    let last = -1;
    let cycles = 0;
    // A jump or branch to itself is a trap: the failing test's address, or the success address.
    for (; cycles < 120_000_000; cycles++) {
      cpu.tick(true);
      if (!cpu.justFinishedInstruction) continue;
      if (cpu.pc === last) break;
      last = cpu.pc;
    }
    console.log(`trap at $${cpu.pc.toString(16)} after ${cycles} cycles, test number $${mem[0x200].toString(16)}`);
    expect(cpu.pc).toBe(SUCCESS);
  }, 120_000);
});
