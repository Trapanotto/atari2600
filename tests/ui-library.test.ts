import { describe, expect, it } from 'vitest';
import { MAX_RECENT, planRecents, sanitizeRecent } from '../src/ui/rom-library';

const e = (key: string, lastUsed: number): { key: string; lastUsed: number } => ({ key, lastUsed });

describe('planRecents', () => {
  it('puts the newest first and refreshes an existing entry instead of duplicating it', () => {
    const existing = [e('a', 30), e('b', 20), e('c', 10)];
    const { keep, dropped } = planRecents(existing, e('c', 40));
    expect(keep.map((x) => x.key)).toEqual(['c', 'a', 'b']);
    expect(dropped).toEqual([]);
  });
  it('keeps at most 12 entries and drops the oldest', () => {
    const existing = Array.from({ length: MAX_RECENT }, (_, i) => e(`k${i}`, 100 - i));
    const { keep, dropped } = planRecents(existing, e('new', 200));
    expect(keep).toHaveLength(MAX_RECENT);
    expect(keep[0].key).toBe('new');
    expect(dropped).toEqual([`k${MAX_RECENT - 1}`]);
  });
  it('treats equal times in favour of the new entry', () => {
    expect(planRecents([e('a', 5)], e('b', 5)).keep.map((x) => x.key)).toEqual(['b', 'a']);
  });
});

describe('sanitizeRecent', () => {
  it('accepts valid records and repairs optional fields', () => {
    const r = sanitizeRecent({ key: 'k', name: 'x.bin', bytes: new Uint8Array(4096), mapper: 'F8', region: 'bogus', lastUsed: 5 });
    expect(r).toMatchObject({ key: 'k', name: 'x.bin', size: 4096, mapper: 'F8', region: 'auto', lastUsed: 5 });
  });
  it('rejects broken records', () => {
    expect(sanitizeRecent(null)).toBeNull();
    expect(sanitizeRecent({ key: 'k', name: 'x', bytes: [1, 2, 3] })).toBeNull();
    expect(sanitizeRecent({ key: 'k', name: 'x', bytes: new Uint8Array(0) })).toBeNull();
    expect(sanitizeRecent({ key: 1, name: 'x', bytes: new Uint8Array(2) })).toBeNull();
  });
});
