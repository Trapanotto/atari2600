import type { MapperType } from '../types';

export const MAX_ROM_SIZE = 512 * 1024;

const ABS_OPS = new Set([
  // absolute
  0x0d, 0x0e, 0x2c, 0x2d, 0x2e, 0x4d, 0x4e, 0x6d, 0x6e, 0x8c, 0x8d, 0x8e, 0xac, 0xad, 0xae,
  0xcc, 0xcd, 0xce, 0xec, 0xed, 0xee, 0x4c, 0x20,
  // absolute,X
  0x1d, 0x1e, 0x3d, 0x3e, 0x5d, 0x5e, 0x7d, 0x7e, 0x9d, 0xbc, 0xbd, 0xdd, 0xde, 0xfd, 0xfe,
  // absolute,Y
  0x19, 0x39, 0x59, 0x79, 0x99, 0xb9, 0xbe, 0xd9, 0xf9,
]);
const STORE_OPS = new Set([0x8c, 0x8d, 0x8e, 0x99, 0x9d]);
const LOAD_OPS = new Set([0xac, 0xad, 0xae, 0xb9, 0xbc, 0xbd, 0xbe, 0x2c]);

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

function countPairs(rom: Uint8Array, b0: number, b1: number): number {
  let n = 0;
  for (let i = 0; i + 1 < rom.length; i++) if (rom[i] === b0 && rom[i + 1] === b1) n++;
  return n;
}

/**
 * Instruction sequences found in commercial releases. They are checked before the generic
 * heuristics because data bytes often look like a stray $1FF8 access.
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
  UA: [[0x8d, 0x40, 0x02], [0xad, 0x40, 0x02], [0xbd, 0x1f, 0x02]],
  FE: [
    [0x20, 0x00, 0xd0, 0xc6, 0xc5], [0x20, 0xc3, 0xf8, 0xa5, 0x82],
    [0xd0, 0xfb, 0x20, 0x73, 0xfe], [0x20, 0x00, 0xf0, 0x84, 0xd6],
  ],
};

function hasSignature(rom: Uint8Array, type: MapperType): boolean {
  return (SIGNATURES[type] ?? []).some((p) => {
    for (let i = 0; i + p.length <= rom.length; i++) if (p.every((b, k) => rom[i + k] === b)) return true;
    return false;
  });
}

/** JSR to $Dxxx: A13=0 addresses are what Activision FE games use for their first bank. */
function countJsrD(rom: Uint8Array): number {
  let n = 0;
  for (let i = 0; i + 2 < rom.length; i++) if (rom[i] === 0x20 && (rom[i + 2] & 0xf0) === 0xd0) n++;
  return n;
}

/** Superchip dumps have a 256 byte RAM window at the start of every bank: constant or duplicated. */
function looksLikeSuperchip(rom: Uint8Array): boolean {
  for (let off = 0; off + 4096 <= rom.length; off += 4096) {
    let constant = true;
    let halves = true;
    for (let i = 1; i < 256; i++) if (rom[off + i] !== rom[off]) { constant = false; break; }
    for (let i = 0; i < 128; i++) if (rom[off + i] !== rom[off + 128 + i]) { halves = false; break; }
    if (!constant && !halves) return false;
  }
  return true;
}

/** Commavid: stores to the RAM write port ($1400-$17FF) and loads from the read port ($1000-$13FF). */
function looksLikeCommavid(rom: Uint8Array): boolean {
  return countRefs(rom, 0x1400, 0x17ff, STORE_OPS) > 0 && countRefs(rom, 0x1000, 0x13ff, LOAD_OPS) > 0;
}

function sizeError(n: number): Error {
  return new Error(
    `Die ROM-Größe von ${n} Bytes wird nicht unterstützt. Gültig sind 2, 4, 8, 12, 16 und 32 KB, ` +
    'Vielfache von 2 KB bis 512 KB (Tigervision) sowie 10240 Bytes (Pitfall II). ' +
    'Möglicherweise ist die Datei beschädigt oder hat einen Dateikopf.',
  );
}

/** Throws a German error message for sizes no mapper can handle. */
export function checkRomSize(n: number): void {
  if (n === 0) throw new Error('Die ROM-Datei ist leer.');
  if (n > MAX_ROM_SIZE) {
    throw new Error(`Die ROM-Datei ist zu groß (${n} Bytes). Maximal 512 KB werden unterstützt.`);
  }
  if (n % 8448 === 0 || n === 6144) {
    throw new Error('Supercharger-Kassettenabbilder (6144 oder 8448 Bytes pro Ladevorgang) werden nicht unterstützt.');
  }
}

export function detectMapper(rom: Uint8Array): MapperType {
  const n = rom.length;
  checkRomSize(n);

  if (n <= 4096) {
    if (!isPow2(n) || n < 64) throw sizeError(n);
    if (n >= 2048 && looksLikeCommavid(rom)) return 'CV';
    return n <= 2048 ? '2K' : '4K';
  }
  if (n >= 10240 && n <= 10495) return 'DPC';
  if (n === 12288) return 'FA';
  if (n % 2048 !== 0) throw sizeError(n);

  const tiger = countPairs(rom, 0x85, 0x3e) > 0 ? '3E' : countPairs(rom, 0x85, 0x3f) > 0 ? '3F' : null;

  if (n === 8192) {
    if (looksLikeSuperchip(rom)) return 'F8SC';
    if (hasSignature(rom, 'E0')) return 'E0';
    if (tiger && countPairs(rom, 0x85, 0x3f) >= 2) return tiger;
    if (hasSignature(rom, 'UA')) return 'UA';
    if (hasSignature(rom, 'FE')) return 'FE';
    const f8 = countRefs(rom, 0x1ff8, 0x1ff9);
    if (f8 === 0) {
      if (tiger) return tiger;
      if (countRefs(rom, 0x1fe0, 0x1ff7) > 0) return 'E0';
      if (countRefs(rom, 0x0220, 0x0220) + countRefs(rom, 0x0240, 0x0240) > 0) return 'UA';
      if (countJsrD(rom) >= 2) return 'FE';
    }
    return 'F8';
  }
  if (n === 16384) {
    if (looksLikeSuperchip(rom)) return 'F6SC';
    if (hasSignature(rom, 'E7')) return 'E7';
    const f6 = countRefs(rom, 0x1ff6, 0x1ff9);
    if (f6 === 0) {
      if (tiger) return tiger;
      if (countRefs(rom, 0x1fe0, 0x1feb) > 0) return 'E7';
    }
    return 'F6';
  }
  if (n === 32768) {
    if (tiger && countRefs(rom, 0x1ff4, 0x1ffb) === 0) return tiger;
    return looksLikeSuperchip(rom) ? 'F4SC' : 'F4';
  }
  if (tiger) return tiger;
  if (isPow2(n) && n >= 65536) return '3F';
  throw sizeError(n);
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
    case 'DPC': return { ok: (n) => n >= 10240 && n <= 10495, text: '10240 bis 10495 Bytes' };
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
