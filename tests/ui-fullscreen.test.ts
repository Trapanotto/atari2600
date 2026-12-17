import { describe, expect, it } from 'vitest';
import { FullscreenController, fullscreenMode, nativeFullscreenElement } from '../src/ui/fullscreen';

class ClassList {
  readonly set = new Set<string>();
  add(c: string): void { this.set.add(c); }
  remove(c: string): void { this.set.delete(c); }
}
const makeDoc = (): Record<string, unknown> & { listeners: Map<string, (() => void)[]> } => {
  const listeners = new Map<string, (() => void)[]>();
  return {
    listeners,
    documentElement: { classList: new ClassList() },
    addEventListener(ev: string, fn: () => void) { listeners.set(ev, [...(listeners.get(ev) ?? []), fn]); },
  };
};
const fire = (doc: { listeners: Map<string, ((e?: unknown) => void)[]> }, ev: string, arg?: unknown): void => { for (const f of doc.listeners.get(ev) ?? []) f(arg); };

describe('fullscreen', () => {
  it('detects standard, webkit-prefixed and missing element fullscreen', () => {
    expect(fullscreenMode({ requestFullscreen: () => undefined })).toBe('standard');
    expect(fullscreenMode({ webkitRequestFullscreen: () => undefined })).toBe('webkit');
    expect(fullscreenMode({})).toBe('pseudo');
    expect(nativeFullscreenElement({ webkitFullscreenElement: 'x' })).toBe('x');
    expect(nativeFullscreenElement({})).toBeNull();
  });

  it('uses the CSS fallback on iPhone-like browsers and Escape leaves it', async () => {
    const doc = makeDoc();
    const area = { classList: new ClassList() };
    let changes = 0;
    const c = new FullscreenController(doc as unknown as Document, area as unknown as HTMLElement, () => { changes++; });
    expect(c.active).toBe(false);
    expect(await c.toggle()).toBeNull();
    expect(c.active).toBe(true);
    expect(area.classList.set.has('pseudo-full')).toBe(true);
    fire(doc, 'keydown', { key: 'Escape' });
    expect(c.active).toBe(false);
    expect(area.classList.set.size).toBe(0);
    expect(changes).toBe(2);
    await c.toggle();
    await c.toggle();
    expect(c.active).toBe(false);
  });

  it('falls back to the CSS variant when the browser refuses native fullscreen', async () => {
    const doc = makeDoc();
    const area = { classList: new ClassList(), requestFullscreen: () => Promise.reject(new Error('denied')) };
    const c = new FullscreenController(doc as unknown as Document, area as unknown as HTMLElement, () => undefined);
    await c.toggle();
    expect(c.active).toBe(true);
  });

  it('enters and leaves native fullscreen (webkit prefix) and reports changes of both event names', async () => {
    const doc = makeDoc();
    let entered = 0;
    const area = { classList: new ClassList(), webkitRequestFullscreen: () => { entered++; doc.webkitFullscreenElement = area; } };
    doc.webkitExitFullscreen = () => { doc.webkitFullscreenElement = undefined; };
    let changes = 0;
    const c = new FullscreenController(doc as unknown as Document, area as unknown as HTMLElement, () => { changes++; });
    await c.toggle();
    expect(entered).toBe(1);
    expect(c.active).toBe(true);
    fire(doc, 'webkitfullscreenchange');
    fire(doc, 'fullscreenchange');
    expect(changes).toBe(2);
    await c.toggle();
    expect(c.active).toBe(false);
  });
});
