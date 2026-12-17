type Attrs = Record<string, string | number | boolean | undefined>;

/** Tiny element factory. `class` sets className, true boolean attributes become empty, false/undefined are skipped. */
export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K, attrs?: Attrs | null, ...kids: (Node | string | null | undefined)[]
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === false) continue;
      if (k === 'class') e.className = String(v);
      else e.setAttribute(k, v === true ? '' : String(v));
    }
  }
  for (const k of kids) if (k !== null && k !== undefined) e.append(k);
  return e;
}

/** Text holder that only touches the DOM when the value changes. */
export class Cell {
  private last = '';
  constructor(readonly node: HTMLElement) {}
  set(text: string): void {
    if (text !== this.last) { this.last = text; this.node.textContent = text; }
  }
}

export function $<T extends HTMLElement = HTMLElement>(id: string): T {
  const e = document.getElementById(id);
  if (!e) throw new Error(`Element #${id} fehlt in index.html`);
  return e as T;
}
