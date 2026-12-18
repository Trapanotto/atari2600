import type { Cartridge } from '../types';
import { CdfCart, cdfVersionOf } from './cdf';
import { DpcPlusCart } from './dpcplus';

export type ArmMapper = 'DPC+' | 'CDF';

function hasText(rom: Uint8Array, text: string, from: number, to: number): boolean {
  const end = Math.min(rom.length, to) - text.length;
  outer: for (let i = from; i <= end; i++) {
    for (let j = 0; j < text.length; j++) if (rom[i + j] !== text.charCodeAt(j)) continue outer;
    return true;
  }
  return false;
}

/**
 * Recognises DPC+ and CDF/CDFJ/CDFJ+ images by the driver contained in the ROM; null for everything else.
 * DPC+: 32K image with "DPC+" inside the 3K driver (the random seed at $031C and the tag at $0BF0).
 * CDF: 32K+ image whose 2K driver contains "PLUSCDFJ" or "CDF" + version byte three times in a row.
 */
export function detectArmCart(rom: Uint8Array): ArmMapper | null {
  if (rom.length === 0x8000 && hasText(rom, 'DPC+', 0, 0xc00)) return 'DPC+';
  if (cdfVersionOf(rom)) return 'CDF';
  return null;
}

/** Throws an Error with a German message for unusable ROMs. */
export function createArmCart(type: ArmMapper, rom: Uint8Array): Cartridge {
  if (type === 'DPC+') return new DpcPlusCart(rom);
  return new CdfCart(rom);
}
