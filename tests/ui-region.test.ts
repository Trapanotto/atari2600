import { describe, expect, it } from 'vitest';
import { regionFromName, resolveRegion } from '../src/ui/region-hint';

describe('regionFromName', () => {
  it('finds SECAM, PAL and NTSC as separate tokens, case-insensitively', () => {
    expect(regionFromName('Pitfall (SECAM).bin')).toBe('SECAM');
    expect(regionFromName('pitfall_secam.a26')).toBe('SECAM');
    expect(regionFromName('Pitfall [PAL].bin')).toBe('PAL');
    expect(regionFromName('pitfall.pal.a26')).toBe('PAL');
    expect(regionFromName('Pitfall - NTSC.bin')).toBe('NTSC');
    expect(regionFromName('SeCaM Game.bin')).toBe('SECAM');
  });
  it('does not react to parts of other words', () => {
    expect(regionFromName('Pals Adventure.bin')).toBeNull();
    expect(regionFromName('Palace.a26')).toBeNull();
    expect(regionFromName('Pitfall PAL60.bin')).toBeNull();
    expect(regionFromName('ntscape.bin')).toBeNull();
    expect(regionFromName('secams.bin')).toBeNull();
    expect(regionFromName('Demo (demo.a26)')).toBeNull();
  });
  it('treats names that name several standards as no hint', () => {
    expect(regionFromName('Game (NTSC, PAL).bin')).toBeNull();
    expect(regionFromName('Game (PAL) (SECAM).bin')).toBeNull();
    expect(regionFromName('Game (PAL) v2 (PAL).bin')).toBe('PAL');
  });
});

describe('resolveRegion', () => {
  it('prefers the manual choice, then the file name, then the timing', () => {
    expect(resolveRegion('NTSC', 'Game (PAL).bin', 'PAL')).toEqual({ region: 'NTSC', origin: 'manuell' });
    expect(resolveRegion('auto', 'Game (SECAM).bin', 'PAL')).toEqual({ region: 'SECAM', origin: 'laut Dateiname' });
    expect(resolveRegion('auto', 'Game (PAL).bin', 'NTSC')).toEqual({ region: 'PAL', origin: 'laut Dateiname' });
    expect(resolveRegion('auto', 'Game (NTSC).bin', 'PAL')).toEqual({ region: 'NTSC', origin: 'laut Dateiname' });
    expect(resolveRegion('auto', 'Game.bin', 'PAL')).toEqual({ region: 'PAL', origin: 'erkannt' });
  });
});
