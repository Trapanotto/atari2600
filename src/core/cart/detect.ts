import type { MapperType } from '../types';
import { detectArmCart } from './arm-carts';
import { isSuperchargerSize } from './supercharger';

export const MAX_ROM_SIZE = 512 * 1024;

/*
 * Detection policy: a wrong guess for an ordinary F8/F6/F4 game (or any plain game) is far worse than
 * a missed rare mapper, which can be chosen by hand. So:
 *  - the default for each size is the common mapper (F8, F6, F4);
 *  - a rarer mapper needs a specific byte signature AND no hotspot access of the common mapper
 *    AND, where the hardware dictates it, a reset vector inside the fixed part of the cartridge;
 *  - loose "any reference to this address range" counts are never used to pick a rare mapper.
 */

const ABS_OPS = new Set([
  // absolute
  0x0d, 0x0e, 0x2c, 0x2d, 0x2e, 0x4d, 0x4e, 0x6d, 0x6e, 0x8c, 0x8d, 0x8e, 0xac, 0xad, 0xae,
  0xcc, 0xcd, 0xce, 0xec, 0xed, 0xee, 0x4c, 0x20, 0x0c,
  // absolute,X
  0x1d, 0x1e, 0x3d, 0x3e, 0x5d, 0x5e, 0x7d, 0x7e, 0x9d, 0xbc, 0xbd, 0xdd, 0xde, 0xfd, 0xfe,
  // absolute,Y
  0x19, 0x39, 0x59, 0x79, 0x99, 0xb9, 0xbe, 0xd9, 0xf9,
]);
/** STA/STX/STY absolute and STA absolute,X/Y. */
const STORE_OPS = new Set([0x8d, 0x8e, 0x8c, 0x9d, 0x99]);

const isPow2 = (n: number): boolean => n > 0 && (n & (n - 1)) === 0;

/** Counts instructions with an absolute operand whose 13 bit address lies in [lo, hi]. */
function countRefs(rom: Uint8Array, lo: number, hi: number, ops: Set<number> = ABS_OPS): number {
  let n = 0;
  for (let i = 0; i + 2 < rom.length; i++) {
    if (!ops.has(rom[i])) continue;
    const a = (rom[i + 1] | (rom[i + 2] << 8)) & 0x1fff;
    if (a >= lo && a <= hi) n++;
  }
  return n;
}

function indexOfBytes(rom: Uint8Array, p: number[], from = 0, to = rom.length): number {
  for (let i = from; i + p.length <= to; i++) {
    let ok = true;
    for (let k = 0; k < p.length; k++) if (rom[i + k] !== p[k]) { ok = false; break; }
    if (ok) return i;
  }
  return -1;
}
const ascii = (s: string): number[] => [...s].map((c) => c.charCodeAt(0));

/**
 * Instruction sequences found in commercial releases. They are specific enough to be trusted
 * (and are only consulted when the common mapper's hotspots are not accessed).
 */
const SIGNATURES: Partial<Record<MapperType, number[][]>> = {
  E0: [
    [0x8d, 0xe0, 0x1f], [0x8d, 0xe0, 0x5f], [0x8d, 0xe9, 0xff], [0x0c, 0xe0, 0x1f],
    [0xad, 0xe0, 0x1f], [0xad, 0xe9, 0xff], [0xad, 0xed, 0xff], [0xad, 0xf3, 0xbf],
  ],
  E7: [
    [0xad, 0xe2, 0xff], [0xad, 0xe5, 0xff], [0xad, 0xe5, 0x1f], [0xad, 0xe7, 0x1f],
    [0x0c, 0xe7, 0x1f], [0x8d, 0xe7, 0xff], [0x8d, 0xe7, 0x1f],
  ],
  // Commavid: STA $F3FF,X / STA $F400,Y clear the cartridge RAM. Loose checks for accesses to the
  // RAM ports misfire on almost every 4K game.
  CV: [[0x9d, 0xff, 0xf3], [0x99, 0x00, 0xf4]],
  UA: [[0x8d, 0x40, 0x02], [0xad, 0x40, 0x02], [0xbd, 0x1f, 0x02]],
  FE: [
    [0x20, 0x00, 0xd0, 0xc6, 0xc5], [0x20, 0xc3, 0xf8, 0xa5, 0x82],
    [0xd0, 0xfb, 0x20, 0x73, 0xfe], [0x20, 0x00, 0xf0, 0x84, 0xd6],
  ],
};

function hasSignature(rom: Uint8Array, type: MapperType): boolean {
  return (SIGNATURES[type] ?? []).some((p) => indexOfBytes(rom, p) >= 0);
}

/** Reset vector ($FFFC) of the last 4K, as a 13 bit address. */
function resetVector(rom: Uint8Array): number {
  const n = rom.length;
  return (rom[n - 4] | (rom[n - 3] << 8)) & 0x1fff;
}

/** Stores of $3E / $3F to zero page (STA/STX/STY) or absolute $003E/$003F (STA). */
function tigerWrites(rom: Uint8Array, target: 0x3e | 0x3f): number {
  let n = 0;
  for (let i = 0; i + 1 < rom.length; i++) {
    const op = rom[i];
    if ((op === 0x85 || op === 0x86 || op === 0x84) && rom[i + 1] === target) n++;
    else if (op === 0x8d && rom[i + 1] === target && rom[i + 2] === 0x00) n++;
  }
  return n;
}

/**
 * Tigervision 3F or 3E: stores to $3F (and $3E for the RAM variant), and a reset vector in the fixed
 * upper 2K bank. Returns null if the evidence is not there.
 */
function detectTigervision(rom: Uint8Array): '3F' | '3E' | null {
  if (resetVector(rom) < 0x1800) return null;
  const w3f = tigerWrites(rom, 0x3f);
  const w3e = tigerWrites(rom, 0x3e);
  if (w3e >= 1 && w3f >= 1) return '3E';
  if (w3e === 0 && w3f >= 2) return '3F';
  return null;
}

/** All 4K banks equal: a smaller game in a larger file, which any banking scheme runs identically. */
function banksIdentical(rom: Uint8Array): boolean {
  for (let i = 4096; i < rom.length; i++) if (rom[i] !== rom[i & 0xfff]) return false;
  return true;
}

/** Superchip dumps have a 256 byte RAM window at the start of every bank: constant or duplicated halves. */
function looksLikeSuperchip(rom: Uint8Array): boolean {
  for (let off = 0; off + 4096 <= rom.length; off += 4096) {
    for (let i = 0; i < 128; i++) if (rom[off + i] !== rom[off + 128 + i]) return false;
  }
  // Padding looks the same, so the code must actually store into the 128 byte write port.
  return countRefs(rom, 0x1000, 0x107f, STORE_OPS) > 0;
}

/**
 * Rarer formats recognised by an unmistakable marker: ASCII tags written by the board designers (3E+ "TJ3E",
 * the EF/DF/BF family "EFEF"/"EFSC" etc.) or a specific multi-byte code sequence at a size where no ordinary game
 * exists (F0: 64K, JANE: 16K). Counting accesses to hotspot addresses is deliberately NOT used: in large images
 * the same three bytes occur by chance several times. Formats without such a marker (WD, X07, WF8, MDM, FC, SB,
 * 0840, 03E0, 0FA0) can only be chosen by hand, except WD in the odd 8195 byte dump size.
 */
function markedFormat(rom: Uint8Array): MapperType | null {
  const n = rom.length;
  const has = (tag: string): boolean => indexOfBytes(rom, ascii(tag)) >= 0;
  if (n >= 8192 && n <= 65536 && n % 1024 === 0 && has('TJ3E')) return '3E+';
  // Images carrying both the plain and the Superchip tag (a plain board that satisfies either detector) count as plain.
  const family = (size: number, plain: MapperType, sc: MapperType, p: string, s: string): MapperType | null => {
    if (n !== size) return null;
    const hasPlain = has(p);
    return hasPlain ? plain : has(s) ? sc : null;
  };
  const tagged = family(65536, 'EF', 'EFSC', 'EFEF', 'EFSC') ?? family(131072, 'DF', 'DFSC', 'DFDF', 'DFSC') ??
    family(262144, 'BF', 'BFSC', 'BFBF', 'BFSC');
  if (tagged) return tagged;
  // Both signatures are only consulted if no Tigervision evidence is present (a 3F game that happens to contain them).
  if (n === 65536 && tigerWrites(rom, 0x3f) < 2 && indexOfBytes(rom, [0x8d, 0xf0, 0xff]) >= 0) return 'F0';
  if (n === 16384 && indexOfBytes(rom, [0xad, 0xf1, 0xff, 0x60]) >= 0 && countRefs(rom, 0x1ff6, 0x1ff7) === 0) return 'JANE';
  return null;
}

function sizeError(n: number): Error {
  return new Error(
    `Die ROM-Größe von ${n} Bytes wird nicht unterstützt. Gültig sind 2, 4, 8, 12, 16 und 32 KB, ` +
    'Vielfache von 2 KB bis 512 KB (Tigervision), 10240 bis 10496 Bytes (Pitfall II), 8195 Bytes (WD) sowie ' +
    'Supercharger-Kassettenabbilder mit 6144 oder n x 8448 Bytes. ' +
    'Möglicherweise ist die Datei beschädigt oder hat einen Dateikopf.',
  );
}

/** Throws a German error message for sizes no mapper can handle. */
export function checkRomSize(n: number): void {
  if (n === 0) throw new Error('Die ROM-Datei ist leer.');
  if (n > MAX_ROM_SIZE) {
    throw new Error(`Die ROM-Datei ist zu groß (${n} Bytes). Maximal 512 KB werden unterstützt.`);
  }
}

export function detectMapper(rom: Uint8Array): MapperType {
  const n = rom.length;
  checkRomSize(n);

  // ARM boards (DPC+, CDF) carry their own driver, which the other agent's detector recognises.
  if (n >= 24 * 1024) {
    const arm = detectArmCart(rom);
    if (arm) return arm;
  }
  // Supercharger tape images have sizes no ROM cartridge has.
  if (isSuperchargerSize(n)) return 'AR';
  if (n === 8195) return 'WD';
  const marked = markedFormat(rom);
  if (marked) return marked;

  if (n <= 4096) {
    if (!isPow2(n) || n < 64) throw sizeError(n);
    if (n >= 2048 && hasSignature(rom, 'CV')) return 'CV';
    return n <= 2048 ? '2K' : '4K';
  }
  if (n >= 10240 && n <= 10496) return 'DPC';
  if (n === 12288) return 'FA';
  if (n % 2048 !== 0) throw sizeError(n);

  if (n === 8192) {
    if (banksIdentical(rom)) return 'F8';
    if (looksLikeSuperchip(rom)) return 'F8SC';
    // 5 byte sequences from the two Activision releases: specific enough to beat a stray $1FF8 access.
    if (hasSignature(rom, 'FE')) return 'FE';
    if (countRefs(rom, 0x1ff8, 0x1ff9) > 0) return 'F8';
    if (hasSignature(rom, 'E0') && resetVector(rom) >= 0x1c00) return 'E0';
    const tiger = detectTigervision(rom);
    if (tiger) return tiger;
    if (hasSignature(rom, 'UA')) return 'UA';
    return 'F8';
  }
  if (n === 16384) {
    if (banksIdentical(rom)) return 'F6';
    if (looksLikeSuperchip(rom)) return 'F6SC';
    if (countRefs(rom, 0x1ff6, 0x1ff9) > 0) return 'F6';
    if (hasSignature(rom, 'E7') && resetVector(rom) >= 0x1a00) return 'E7';
    return detectTigervision(rom) ?? 'F6';
  }
  if (n === 32768) {
    if (banksIdentical(rom)) return 'F4';
    if (looksLikeSuperchip(rom)) return 'F4SC';
    if (countRefs(rom, 0x1ff4, 0x1ffb) > 0) return 'F4';
    return detectTigervision(rom) ?? 'F4';
  }
  const tiger = detectTigervision(rom);
  if (tiger) return tiger;
  throw new Error(
    `Für dieses ${Math.round(n / 1024)} KB große Abbild wurde kein unterstützter Mapper erkannt ` +
    '(erwartet werden Schreibzugriffe auf $3F/$3E für Tigervision 3F/3E). ' +
    'Der Mapper lässt sich von Hand wählen.',
  );
}

function sizeDescription(type: MapperType): { ok: (n: number) => boolean; text: string } {
  switch (type) {
    case '2K': return { ok: (n) => isPow2(n) && n >= 64 && n <= 2048, text: '64 bis 2048 Bytes (Zweierpotenz)' };
    case '4K': return { ok: (n) => isPow2(n) && n >= 64 && n <= 4096, text: '64 bis 4096 Bytes (Zweierpotenz)' };
    case 'CV': return { ok: (n) => n === 2048 || n === 4096, text: '2048 oder 4096 Bytes' };
    case 'F8': case 'F8SC': case 'FE': case 'E0': case 'UA':
      return { ok: (n) => n === 8192, text: '8192 Bytes' };
    case 'F6': case 'F6SC': case 'E7':
      return { ok: (n) => n === 16384, text: '16384 Bytes' };
    case 'F4': case 'F4SC':
      return { ok: (n) => n === 32768, text: '32768 Bytes' };
    case 'FA': return { ok: (n) => n === 12288, text: '12288 Bytes' };
    case '3F': case '3E':
      return { ok: (n) => n >= 4096 && n <= MAX_ROM_SIZE && n % 2048 === 0, text: 'ein Vielfaches von 2048 Bytes (4 KB bis 512 KB)' };
    case 'DPC': return { ok: (n) => n >= 10240 && n <= 10496, text: '10240 bis 10496 Bytes' };
    case 'AR':
      return {
        ok: (n) => n === 6144 || (n >= 8448 && n % 8448 === 0),
        text: '6144 Bytes oder ein Vielfaches von 8448 Bytes (ein Ladevorgang je 8448 Bytes)',
      };
    case '3E+':
      return { ok: (n) => n >= 1024 && n <= 65536 && n % 1024 === 0, text: 'ein Vielfaches von 1024 Bytes (1 KB bis 64 KB)' };
    case 'EF': case 'EFSC': case 'F0': case 'X07':
      return { ok: (n) => n === 65536, text: '65536 Bytes' };
    case 'DF': case 'DFSC': return { ok: (n) => n === 131072, text: '131072 Bytes' };
    case 'BF': case 'BFSC': return { ok: (n) => n === 262144, text: '262144 Bytes' };
    case 'SB': return { ok: (n) => isPow2(n) && n >= 16384, text: 'eine Zweierpotenz von 16 KB bis 512 KB (üblich 128 KB)' };
    case 'MDM':
      return { ok: (n) => n >= 8192 && n % 4096 === 0, text: 'ein Vielfaches von 4096 Bytes (8 KB bis 512 KB)' };
    case 'FC': return { ok: (n) => n === 32768, text: '32768 Bytes' };
    case 'JANE': return { ok: (n) => n === 16384, text: '16384 Bytes' };
    case 'WD': return { ok: (n) => n === 8192 || n === 8195, text: '8192 Bytes (oder 8195 Bytes mit Zusatzbytes)' };
    case 'WF8': case '03E0': case '0840': case '0FA0': return { ok: (n) => n === 8192, text: '8192 Bytes' };
    case 'DPC+': return { ok: (n) => n >= 24 * 1024 && n <= 64 * 1024, text: '24 KB bis 64 KB' };
    case 'CDF': return { ok: (n) => n >= 32 * 1024 && n <= 512 * 1024, text: '32 KB bis 512 KB' };
  }
}

/** Throws a German error if rom does not fit the explicitly chosen mapper. */
export function checkMapperSize(type: MapperType, n: number): void {
  checkRomSize(n);
  const d = sizeDescription(type);
  if (!d.ok(n)) {
    throw new Error(`Die ROM-Größe von ${n} Bytes passt nicht zum Mapper ${type} (erwartet: ${d.text}).`);
  }
}
