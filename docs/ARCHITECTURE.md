# Architecture

Browser Atari 2600 emulator. TypeScript (strict), Vite, Vitest, no runtime dependencies.
`src/core` is DOM-free and deterministic. `src/ui` only talks to `Console` and the public members below.

| File | Content |
|---|---|
| `src/core/types.ts` | Shared contracts (do not change without updating all users) |
| `src/core/console.ts` | Wiring, bus decoding, stepping, savestates |
| `src/core/cpu.ts` | `Cpu6507` |
| `src/core/tia.ts` + `src/core/tia/*` | `Tia` (video, collisions, inputs, audio) |
| `src/core/riot.ts` | `Riot` (6532) |
| `src/core/controllers.ts` | `Controllers`: pins of everything plugged into the two ports, shared by RIOT and TIA; saved with the RIOT |
| `src/core/tia/revisions.ts` | Chip variations selectable via `tia.revision` |
| `src/core/cart/index.ts` | `createCartridge`, `detectMapper`; mappers in `mappers.ts`, `dpc.ts`, `rare.ts` (EF family aside, the rarer boards), `supercharger.ts` (AR tape images with a stand-in BIOS), `arm-carts.ts` (DPC+, CDF) |
| `src/core/palette.ts` | `getPalette(region): Uint32Array` (128 entries, index = colour value >> 1, 0xRRGGBB) |
| `src/tools/opcodes.ts`, `disasm.ts`, `asm.ts` | Opcode table, disassembler, mini assembler for tests and demo ROMs |
| `src/ui/*`, `index.html` | User interface |

## Timing model

`Console.stepColorClock()` runs `tia.clock()`. After every third one, a CPU cycle completes:
`riot.tick()`, `cart.tick()`, `cpu.tick(tia.rdy)`. `cpu.tick` performs exactly one bus access (none while halted),
so a write by the cycle ending at colour clock 3*C happens after the TIA processed clocks 0..3C-1 of the line.

## Component APIs used by others

```ts
class Cpu6507 implements Stateful {
  constructor(bus: Bus);
  a; x; y; sp; pc: number;        // pc: 16 bit. At an instruction boundary: address of the next opcode
  p: number;                      // status, NV1BDIZC (getter/setter is fine)
  readonly instructionAddress: number;       // address of the instruction in progress (debugger)
  readonly atInstructionStart: boolean;      // next tick fetches an opcode
  readonly justFinishedInstruction: boolean; // the last tick completed an instruction
  readonly jammed: boolean;       // KIL/JAM executed
  reset(): void;                  // starts the 7 cycle reset sequence (executed by tick)
  tick(rdy: boolean): void;       // one cycle. rdy=false halts on read cycles only, write cycles proceed
}

class Tia implements Stateful {
  constructor(input: InputState, controllers?: Controllers);
  reset(): void;
  clock(): void;                  // one colour clock
  readonly rdy: boolean;          // false while WSYNC halts the CPU
  read(addr, openBus): number;    // only driven bits (D7/D6) replace openBus
  write(addr, value): void;       // addr & 0x3f
  peek(addr): number;
  readonly frame: VideoFrame;     // last completed frame; buffers are swapped, `number` increments
  readonly current: VideoFrame;   // frame being drawn (debugger)
  readonly scanline: number;      // row in `current`
  readonly hpos: number;          // 0..227, next colour clock to run; 68 = first visible pixel
  readonly audio: AudioOutput;
  debug(): TiaDebug;              // plain object: registers, object positions, collisions (tia/debug.ts)
}

// tia/audio.ts: two samples per scanline (31399.5 Hz NTSC = cpuHz*3/114)
class AudioOutput { drain(target: Float32Array): number; readonly available: number }  // mono, 0..1; ring buffer, drops oldest

class Riot implements Stateful {
  constructor(input: InputState, controllers?: Controllers);
  readonly ram: Uint8Array;       // 128 bytes
  reset(); tick(); read(addr); write(addr, value); peek(addr);
  debug(): { intim: number; interval: number; timerFlag: boolean; swcha: number; swacnt: number; swchb: number; swbcnt: number };
}

function createCartridge(rom: Uint8Array, mapper?: MapperType): Cartridge; // throws Error with a readable message
function detectMapper(rom: Uint8Array): MapperType;
```

Frames: a new frame starts at the first scanline after VSYNC is switched off. Without VSYNC a frame is
forced at MAX_LINES. The frame that never ends must not hang `runFrame`.
