/** TV standard from the file name, and the precedence of manual choice, file name and timing detection. */
import type { Region } from '../core/types';

export type RegionOrigin = 'manuell' | 'laut Dateiname' | 'erkannt';

/**
 * Looks for the words SECAM, PAL or NTSC as separate tokens ("Game (PAL).bin", "game_secam.a26",
 * "Game [NTSC]"). "PAL60" or "Pals" are not tokens of their own. Returns null if there is no hint
 * or the name names several standards ("(NTSC, PAL)").
 */
export function regionFromName(name: string): Region | null {
  const found = new Set<Region>();
  for (const tok of name.split(/[^A-Za-z0-9]+/)) {
    const t = tok.toUpperCase();
    if (t === 'SECAM' || t === 'PAL' || t === 'NTSC') found.add(t);
  }
  return found.size === 1 ? [...found][0] : null;
}

export interface RegionChoice { region: Region; origin: RegionOrigin }

/** Manual choice wins over the file name, which wins over the timing detection. */
export function resolveRegion(override: Region | 'auto', name: string, detected: Region): RegionChoice {
  if (override !== 'auto') return { region: override, origin: 'manuell' };
  const hint = regionFromName(name);
  if (hint) return { region: hint, origin: 'laut Dateiname' };
  return { region: detected, origin: 'erkannt' };
}
