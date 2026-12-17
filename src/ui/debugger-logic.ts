/** DOM-free helpers of the debugger panel. */

export interface DisasmLine { addr: number; bytes: number[]; text: string; length: number }
export type Disassemble = (read: (addr: number) => number, addr: number) => DisasmLine;

export function hex(v: number, digits: number): string {
  return (v >>> 0).toString(16).toUpperCase().padStart(digits, '0');
}

/** NV-BDIZC, set flags upper case, cleared ones lower case, bit 5 always shown as "-". */
export function formatFlags(p: number): string {
  const names = ['N', 'V', '-', 'B', 'D', 'I', 'Z', 'C'];
  let s = '';
  for (let i = 0; i < 8; i++) {
    const on = (p & (0x80 >> i)) !== 0;
    s += i === 2 ? '-' : on ? names[i] : names[i].toLowerCase();
  }
  return s;
}

/**
 * Instructions around `pc`: up to `before` lines before it (found by resynchronising from earlier
 * start offsets), then `after` lines from pc on. The 6502 is not self-synchronising, so this is a heuristic.
 */
export function disasmWindow(
  read: (addr: number) => number, dis: Disassemble, pc: number, before: number, after: number,
): { lines: DisasmLine[]; pcIndex: number } {
  let prefix: DisasmLine[] = [];
  for (let off = before * 3; off >= 1 && prefix.length === 0; off--) {
    const lines: DisasmLine[] = [];
    let a = (pc - off) & 0xffff;
    let ok = false;
    for (let guard = 0; guard < off + 1; guard++) {
      if (a === pc) { ok = true; break; }
      const l = dis(read, a);
      lines.push(l);
      const next = (a + Math.max(1, l.length)) & 0xffff;
      // Passing over pc without landing on it means this start offset is wrong.
      if (((next - (pc - off)) & 0xffff) > off) break;
      a = next;
    }
    if (ok && lines.length > 0) prefix = lines.slice(-before);
  }
  const lines = [...prefix];
  const pcIndex = lines.length;
  let a = pc;
  for (let i = 0; i < after; i++) {
    const l = dis(read, a);
    lines.push(l);
    a = (a + Math.max(1, l.length)) & 0xffff;
  }
  return { lines, pcIndex };
}

export type Primitive = string | number | boolean | null | undefined;
export interface FlatEntry { path: string; label: string; depth: number; value?: Primitive; group: boolean }

function inlineArray(v: unknown): string | null {
  if (!(Array.isArray(v) || ArrayBuffer.isView(v))) return null;
  const items = Array.from(v as ArrayLike<unknown>);
  if (items.length > 16 || items.some((x) => x !== null && typeof x === 'object')) return null;
  return items.map((x) => fmtValue(x as Primitive)).join(' ');
}

/** Flattens a nested plain object into an ordered list for generic rendering. Short arrays of primitives stay inline. */
export function flattenState(obj: unknown, depth = 0, prefix = '', out: FlatEntry[] = []): FlatEntry[] {
  const leaf = (path: string, d: number, value: Primitive): void => {
    out.push({ path, label: path.split('.').pop() ?? '', depth: d, value, group: false });
  };
  if (obj === null || typeof obj !== 'object') { leaf(prefix, depth, obj as Primitive); return out; }
  const inl = inlineArray(obj);
  if (inl !== null) { leaf(prefix, depth, inl); return out; }
  const entries: [string, unknown][] = Array.isArray(obj) || ArrayBuffer.isView(obj)
    ? Array.from(obj as ArrayLike<unknown>).map((v, i) => [String(i), v])
    : Object.entries(obj as Record<string, unknown>);
  for (const [k, v] of entries) {
    const path = prefix ? `${prefix}.${k}` : k;
    const il = inlineArray(v);
    if (il !== null) leaf(path, depth, il);
    else if (v !== null && typeof v === 'object') {
      out.push({ path, label: k, depth, group: true });
      flattenState(v, depth + 1, path, out);
    } else leaf(path, depth, v as Primitive);
  }
  return out;
}

export function fmtValue(v: Primitive): string {
  if (typeof v === 'boolean') return v ? 'ja' : 'nein';
  if (typeof v === 'number') {
    if (Number.isInteger(v) && v >= 0 && v <= 0xffff) return v > 9 ? `${v} ($${hex(v, v > 255 ? 4 : 2)})` : String(v);
    return Number.isInteger(v) ? String(v) : v.toFixed(3);
  }
  if (v === null || v === undefined) return '–';
  return String(v);
}

/** Hex address parsing for breakpoint input: "f000", "$F000", "0xf000"; returns 13 bit address or null. */
export function parseAddress(s: string): number | null {
  const m = /^\s*(?:\$|0x)?([0-9a-f]{1,4})\s*$/i.exec(s);
  if (!m) return null;
  return parseInt(m[1], 16) & 0x1fff;
}
