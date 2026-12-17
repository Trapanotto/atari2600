/**
 * Two-pass mini assembler for tests and demo ROMs.
 *
 * Syntax (case-insensitive mnemonics and directives, case-sensitive symbols):
 *   org $F000  |  *= $F000        set the current address
 *   name = expr                    constant (must only use symbols defined before it)
 *   name:  /  .name:               global label / local label (scoped to the last global label)
 *   .byte a, b, ...  .word a, b    data (little endian for .word)
 *   .fill count[, value]           fill with value (default 0)
 *   .align n                       pad with $FF to a multiple of n
 *   ; comment
 *
 * Operands: #imm, zp/abs (automatic zero page if the value is < 256 and known in pass 1),
 * zp,X / abs,X / zp,Y / abs,Y, (zp,X), (zp),Y, (abs) for JMP, branch targets. Suffix .b forces
 * zero page, .w forces absolute (e.g. `LDA.w $80`). Illegal opcodes are used by mnemonic (e.g. LAX).
 *
 * Expressions: + - * / & | ^ << >> and parentheses. Unary - and < (low byte) and > (high byte),
 * which bind tighter than binary operators (`<label+1` is `(<label)+1`; write `<(label+1)` for the other).
 * Literals: $hex, %binary, decimal, 'c'. `*` is the current address.
 * Predefined: every TIA and RIOT register name at its address. Write and read names can share an
 * address (WSYNC and CXP0FB are both $02). User symbols may not reuse these names.
 */
import { OPCODES, MODE_LENGTH, type Mode } from './opcodes';
import { TIA_WRITE_NAMES, TIA_READ_NAMES, RIOT_NAMES } from './disasm';

export interface AssembledBlock {
  /** Lowest address that was written (0 for an empty program). */
  origin: number;
  /** Bytes from `origin` to the highest written address, gaps filled with $FF. */
  bytes: Uint8Array;
}

/** Assembles `source` and returns the bytes (see `assembleBlock` for the origin). */
export function assemble(source: string): Uint8Array {
  return assembleBlock(source).bytes;
}

/** Assembles `source`; returns the bytes together with the lowest written address. */
export function assembleBlock(source: string): AssembledBlock {
  const table = predefinedSymbols();
  const items = parseLines(source);
  pass1(items, table);
  const mem = pass2(items, table);
  if (mem.size === 0) return { origin: 0, bytes: new Uint8Array(0) };
  let lo = Infinity;
  let hi = -Infinity;
  for (const a of mem.keys()) {
    if (a < lo) lo = a;
    if (a > hi) hi = a;
  }
  const bytes = new Uint8Array(hi - lo + 1).fill(0xff);
  for (const [a, v] of mem) bytes[a - lo] = v;
  return { origin: lo, bytes };
}

// ---------------------------------------------------------------------------
// Symbols and opcode lookup

function predefinedSymbols(): Map<string, number> {
  const m = new Map<string, number>();
  TIA_WRITE_NAMES.forEach((n, i) => { if (n) m.set(n, i); });
  TIA_READ_NAMES.forEach((n, i) => { if (n) m.set(n, i); });
  for (const [addr, names] of Object.entries(RIOT_NAMES)) {
    const a = Number(addr);
    if (names.read) m.set(names.read, a);
    if (names.write) m.set(names.write, a);
  }
  return m;
}

/** "MNEMONIC|mode" -> opcode. Legal opcodes win over illegal ones, then the lowest opcode. */
const OPCODE_MAP: ReadonlyMap<string, number> = (() => {
  const m = new Map<string, number>();
  for (const wantIllegal of [false, true]) {
    OPCODES.forEach((o, op) => {
      if (o.illegal !== wantIllegal) return;
      const k = `${o.mnemonic}|${o.mode}`;
      if (!m.has(k)) m.set(k, op);
    });
  }
  return m;
})();

const KNOWN_MNEMONICS = new Set(OPCODES.map((o) => o.mnemonic));
const MNEMONIC_ALIASES: Readonly<Record<string, string>> = { KIL: 'JAM' };
const DIRECTIVES = new Set(['org', '.org', '.byte', '.word', '.fill', '.align']);
const SHIFT_MNEMONICS = new Set(['ASL', 'LSR', 'ROL', 'ROR']);

// ---------------------------------------------------------------------------
// Expressions

type Expr =
  | { k: 'num'; v: number }
  | { k: 'pc' }
  | { k: 'sym'; name: string; key: string }
  | { k: 'un'; op: string; e: Expr }
  | { k: 'bin'; op: string; l: Expr; r: Expr };

interface Tok { t: 'n' | 'i' | 'o'; v: string | number }

function lex(s: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === ' ' || c === '\t') { i++; continue; }
    if (c === '$' || c === '%') {
      const re = c === '$' ? /^[0-9A-Fa-f]+/ : /^[01]+/;
      const m = re.exec(s.slice(i + 1));
      if (!m) throw new Error(c === '$' ? 'bad hex number' : 'bad binary number');
      out.push({ t: 'n', v: parseInt(m[0], c === '$' ? 16 : 2) });
      i += 1 + m[0].length;
      continue;
    }
    if (c >= '0' && c <= '9') {
      const m = /^[0-9]+/.exec(s.slice(i))!;
      out.push({ t: 'n', v: parseInt(m[0], 10) });
      i += m[0].length;
      continue;
    }
    if (c === "'") {
      if (s[i + 2] !== "'") throw new Error('bad character literal');
      out.push({ t: 'n', v: s.charCodeAt(i + 1) });
      i += 3;
      continue;
    }
    if (/[A-Za-z_.]/.test(c)) {
      const m = /^\.?[A-Za-z_][A-Za-z0-9_]*/.exec(s.slice(i));
      if (!m) throw new Error('bad symbol name');
      out.push({ t: 'i', v: m[0] });
      i += m[0].length;
      continue;
    }
    const two = s.substr(i, 2);
    if (two === '<<' || two === '>>') {
      out.push({ t: 'o', v: two });
      i += 2;
      continue;
    }
    if ('+-*/&|^()<>'.includes(c)) {
      out.push({ t: 'o', v: c });
      i++;
      continue;
    }
    throw new Error(`unexpected character '${c}'`);
  }
  return out;
}

/** Precedence levels, lowest first. Unary operators bind tighter than all of them. */
const LEVELS: readonly (readonly string[])[] = [['|'], ['^'], ['&'], ['<<', '>>'], ['+', '-'], ['*', '/']];

class Parser {
  private p = 0;
  constructor(private readonly toks: Tok[], private readonly scope: string) {}

  parseAll(): Expr {
    if (this.toks.length === 0) throw new Error('missing expression');
    const e = this.level(0);
    if (this.p < this.toks.length) throw new Error(`unexpected '${String(this.toks[this.p].v)}'`);
    return e;
  }

  private peekOp(ops: readonly string[]): string | undefined {
    const t = this.toks[this.p];
    if (t && t.t === 'o' && ops.includes(t.v as string)) return t.v as string;
    return undefined;
  }

  private level(idx: number): Expr {
    if (idx === LEVELS.length) return this.unary();
    let l = this.level(idx + 1);
    for (;;) {
      const op = this.peekOp(LEVELS[idx]);
      if (op === undefined) return l;
      this.p++;
      const r = this.level(idx + 1);
      l = { k: 'bin', op, l, r };
    }
  }

  private unary(): Expr {
    const op = this.peekOp(['-', '+', '<', '>']);
    if (op !== undefined) {
      this.p++;
      const e = this.unary();
      return op === '+' ? e : { k: 'un', op, e };
    }
    return this.primary();
  }

  private primary(): Expr {
    const t = this.toks[this.p];
    if (!t) throw new Error('unexpected end of expression');
    if (t.t === 'n') {
      this.p++;
      return { k: 'num', v: t.v as number };
    }
    if (t.t === 'i') {
      this.p++;
      const name = t.v as string;
      return { k: 'sym', name, key: keyFor(name, this.scope) };
    }
    if (t.v === '*') {
      this.p++;
      return { k: 'pc' };
    }
    if (t.v === '(') {
      this.p++;
      const e = this.level(0);
      if (this.peekOp([')']) === undefined) throw new Error("missing ')'");
      this.p++;
      return e;
    }
    throw new Error(`unexpected '${String(t.v)}'`);
  }
}

function parseExpr(text: string, scope: string): Expr {
  return new Parser(lex(text), scope).parseAll();
}

interface Env {
  table: ReadonlyMap<string, number>;
  pc: number;
  /** true: unknown symbols throw. false: they yield null (forward reference in pass 1). */
  strict: boolean;
}

function evaluate(e: Expr, env: Env): number | null {
  switch (e.k) {
    case 'num':
      return e.v;
    case 'pc':
      return env.pc;
    case 'sym': {
      const v = env.table.get(e.key);
      if (v === undefined) {
        if (env.strict) throw new Error(`unknown symbol '${e.name}'`);
        return null;
      }
      return v;
    }
    case 'un': {
      const v = evaluate(e.e, env);
      if (v === null) return null;
      if (e.op === '-') return -v;
      if (e.op === '<') return v & 0xff;
      return (v >> 8) & 0xff;
    }
    case 'bin': {
      const l = evaluate(e.l, env);
      const r = evaluate(e.r, env);
      if (l === null || r === null) return null;
      switch (e.op) {
        case '|': return l | r;
        case '^': return l ^ r;
        case '&': return l & r;
        case '<<': return l << r;
        case '>>': return l >> r;
        case '+': return l + r;
        case '-': return l - r;
        case '*': return l * r;
        case '/':
          if (r === 0) throw new Error('division by zero');
          return Math.trunc(l / r);
      }
      throw new Error(`unknown operator '${e.op}'`);
    }
  }
}

// ---------------------------------------------------------------------------
// Lines and statements

type Form = 'none' | 'imm' | 'ind' | 'izx' | 'izy' | 'idx' | 'plain';

type Body =
  | { k: 'org'; e: Expr }
  | { k: 'const'; key: string; e: Expr }
  | { k: 'data'; word: boolean; items: Expr[] }
  | { k: 'fill'; count: Expr; value: Expr | null }
  | { k: 'align'; n: Expr }
  | {
      k: 'instr';
      mn: string;
      suffix: 'b' | 'w' | null;
      form: Form;
      reg: 'X' | 'Y' | null;
      /** Operand expression for the form (for 'ind' the inner expression). */
      e?: Expr;
      /** For 'ind' forms: the whole operand as a plain expression (used when JMP (..) is not valid). */
      plain?: Expr;
    };

interface Item {
  line: number;
  text: string;
  /** Symbol key defined at this item's address. */
  label?: string;
  body?: Body;
  // Filled in by pass 1
  addr: number;
  size: number;
  opcode: number;
  mode?: Mode;
  expr?: Expr;
}

function keyFor(name: string, scope: string): string {
  return name.startsWith('.') ? scope + name : name;
}

function stripComment(s: string): string {
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "'" && s[i + 2] === "'") { i += 2; continue; }
    if (c === ';') return s.slice(0, i);
  }
  return s;
}

/** Splits at top level commas (outside parentheses and character literals). */
function splitTop(s: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "'" && s[i + 2] === "'") {
      cur += s.slice(i, i + 3);
      i += 2;
      continue;
    }
    if (c === '(') depth++;
    else if (c === ')') depth--;
    if (c === ',' && depth === 0) {
      parts.push(cur.trim());
      cur = '';
      continue;
    }
    cur += c;
  }
  parts.push(cur.trim());
  return parts;
}

type InstrBody = Extract<Body, { k: 'instr' }>;

function parseInstr(mn: string, suffix: 'b' | 'w' | null, rest: string, scope: string): InstrBody {
  const base = { k: 'instr' as const, mn, suffix, reg: null as 'X' | 'Y' | null };
  if (rest === '' || (SHIFT_MNEMONICS.has(mn) && rest.toUpperCase() === 'A')) {
    return { ...base, form: 'none' };
  }

  let m: RegExpExecArray | null;
  if (rest.startsWith('#')) {
    return { ...base, form: 'imm', e: parseExpr(rest.slice(1), scope) };
  }
  if ((m = /^\((.*),\s*[xX]\s*\)$/.exec(rest))) {
    return { ...base, form: 'izx', e: parseExpr(m[1], scope) };
  }
  if ((m = /^\((.*)\)\s*,\s*[yY]$/.exec(rest))) {
    return { ...base, form: 'izy', e: parseExpr(m[1], scope) };
  }
  if ((m = /^\((.*)\)$/.exec(rest))) {
    // "(expr)": JMP indirect, or a parenthesised plain expression for other mnemonics.
    const plain = parseExpr(rest, scope);
    try {
      return { ...base, form: 'ind', e: parseExpr(m[1], scope), plain };
    } catch {
      return { ...base, form: 'plain', e: plain };
    }
  }
  if ((m = /^(.*),\s*([xXyY])$/.exec(rest))) {
    return { ...base, form: 'idx', reg: m[2].toUpperCase() as 'X' | 'Y', e: parseExpr(m[1], scope) };
  }
  return { ...base, form: 'plain', e: parseExpr(rest, scope) };
}

/** Parses one source line. Returns undefined for blank and comment-only lines. */
function parseItem(raw: string, state: { scope: string }, line: number): Item | undefined {
  let text = stripComment(raw).trim();
  if (text === '') return undefined;
  const item: Item = { line, text: raw.trim(), addr: 0, size: 0, opcode: 0 };
  const scope = state.scope;

  let m = /^\*\s*=\s*(.+)$/.exec(text);
  if (m) {
    item.body = { k: 'org', e: parseExpr(m[1], scope) };
    return item;
  }

  m = /^(\.?[A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/.exec(text);
  if (m) {
    item.body = { k: 'const', key: keyFor(m[1], scope), e: parseExpr(m[2], scope) };
    return item;
  }

  m = /^(\.?[A-Za-z_][A-Za-z0-9_]*)\s*:/.exec(text);
  if (m) {
    const name = m[1];
    item.label = keyFor(name, scope);
    if (!name.startsWith('.')) state.scope = name;
    text = text.slice(m[0].length).trim();
    if (text === '') return item;
  }

  m = /^([A-Za-z][A-Za-z0-9]*|\.[A-Za-z]+)(?:\.([bBwW]))?(?![A-Za-z0-9_])\s*(.*)$/.exec(text);
  if (!m) throw new Error(`cannot parse '${text}'`);
  const name = m[1];
  const suffix = m[2] ? (m[2].toLowerCase() as 'b' | 'w') : null;
  const rest = m[3].trim();
  const lname = name.toLowerCase();

  if (DIRECTIVES.has(lname)) {
    if (lname === 'org' || lname === '.org') {
      item.body = { k: 'org', e: parseExpr(rest, scope) };
    } else if (lname === '.byte' || lname === '.word') {
      item.body = { k: 'data', word: lname === '.word', items: splitTop(rest).map((p) => parseExpr(p, scope)) };
    } else if (lname === '.fill') {
      const parts = splitTop(rest);
      if (parts.length < 1 || parts.length > 2) throw new Error('.fill needs count[, value]');
      item.body = {
        k: 'fill',
        count: parseExpr(parts[0], scope),
        value: parts.length === 2 ? parseExpr(parts[1], scope) : null,
      };
    } else {
      item.body = { k: 'align', n: parseExpr(rest, scope) };
    }
    return item;
  }

  const mn = MNEMONIC_ALIASES[name.toUpperCase()] ?? name.toUpperCase();
  if (!KNOWN_MNEMONICS.has(mn)) throw new Error(`unknown mnemonic '${name}'`);
  item.body = parseInstr(mn, suffix, rest, scope);
  return item;
}

function parseLines(source: string): Item[] {
  const items: Item[] = [];
  const state = { scope: '' };
  source.split(/\r?\n/).forEach((raw, idx) => {
    const line = idx + 1;
    try {
      const it = parseItem(raw, state, line);
      if (it) items.push(it);
    } catch (e) {
      throw lineError(line, raw, e);
    }
  });
  return items;
}

function lineError(line: number, raw: string, e: unknown): Error {
  const msg = e instanceof Error ? e.message : String(e);
  return new Error(`Line ${line}: ${msg} -- "${raw.trim()}"`);
}

function define(table: Map<string, number>, key: string, value: number): void {
  if (table.has(key)) throw new Error(`duplicate symbol '${key}'`);
  table.set(key, value);
}

// ---------------------------------------------------------------------------
// Pass 1: addresses, symbols, instruction sizes

function pass1(items: Item[], table: Map<string, number>): void {
  let pc = 0;
  for (const it of items) {
    try {
      it.addr = pc;
      if (it.label !== undefined) define(table, it.label, pc);
      const b = it.body;
      if (!b) continue;
      switch (b.k) {
        case 'org': {
          const v = evaluate(b.e, { table, pc, strict: true })!;
          checkRange(v, 0, 0xffff, 'address');
          pc = v;
          break;
        }
        case 'const': {
          const v = evaluate(b.e, { table, pc, strict: true })!;
          define(table, b.key, v);
          break;
        }
        case 'data':
          it.size = b.items.length * (b.word ? 2 : 1);
          pc += it.size;
          break;
        case 'fill': {
          const n = evaluate(b.count, { table, pc, strict: true })!;
          checkRange(n, 0, 0x10000, '.fill count');
          it.size = n;
          pc += n;
          break;
        }
        case 'align': {
          const n = evaluate(b.n, { table, pc, strict: true })!;
          if (n <= 0) throw new Error('.align needs a positive value');
          it.size = (n - (pc % n)) % n;
          pc += it.size;
          break;
        }
        case 'instr': {
          const r = resolveInstr(b, table, pc);
          it.opcode = r.opcode;
          it.mode = r.mode;
          it.expr = r.expr;
          it.size = MODE_LENGTH[r.mode];
          pc += it.size;
          break;
        }
      }
    } catch (e) {
      throw lineError(it.line, it.text, e);
    }
  }
}

function resolveInstr(
  b: Extract<Body, { k: 'instr' }>,
  table: ReadonlyMap<string, number>,
  pc: number,
): { opcode: number; mode: Mode; expr?: Expr } {
  const { mn } = b;
  const has = (m: Mode): boolean => OPCODE_MAP.has(`${mn}|${m}`);
  let form = b.form;
  let expr = b.e;
  if (form === 'ind' && !has('ind')) {
    form = 'plain';
    expr = b.plain;
  }
  const value = (): number | null => (expr ? evaluate(expr, { table, pc, strict: false }) : null);
  let mode: Mode;
  switch (form) {
    case 'none':
      if (!has('imp')) throw new Error(`${mn} needs an operand`);
      mode = 'imp';
      break;
    case 'imm':
    case 'izx':
    case 'izy':
    case 'ind':
      mode = form;
      if (!has(mode)) throw new Error(`${mn} has no ${form === 'imm' ? 'immediate' : form} addressing mode`);
      break;
    case 'idx':
      mode = pickMode(mn, b.suffix, value(), b.reg === 'X' ? ['zpx', 'abx'] : ['zpy', 'aby'], has);
      break;
    case 'plain':
      if (has('rel')) {
        mode = 'rel';
      } else {
        mode = pickMode(mn, b.suffix, value(), ['zp', 'abs'], has);
      }
      break;
  }
  const opcode = OPCODE_MAP.get(`${mn}|${mode!}`);
  if (opcode === undefined) throw new Error(`${mn} does not support this addressing mode`);
  return { opcode, mode: mode!, expr: mode! === 'imp' ? undefined : expr };
}

/**
 * Chooses zero page or absolute addressing. Zero page is used if the value is known and < 256,
 * unless the suffix forces one. Pass 1 and pass 2 use the same choice because it is stored.
 */
function pickMode(
  mn: string,
  suffix: 'b' | 'w' | null,
  v: number | null,
  [zpMode, absMode]: [Mode, Mode],
  has: (m: Mode) => boolean,
): Mode {
  if (suffix === 'b') {
    if (has(zpMode)) return zpMode;
    throw new Error(`${mn} has no zero page form`);
  }
  if (suffix === 'w') {
    if (has(absMode)) return absMode;
    throw new Error(`${mn} has no absolute form`);
  }
  const small = v !== null && v >= 0 && v < 256;
  const order = small ? [zpMode, absMode] : [absMode, zpMode];
  for (const m of order) if (has(m)) return m;
  throw new Error(`${mn} does not support this addressing mode`);
}

// ---------------------------------------------------------------------------
// Pass 2: code and data

function checkRange(v: number, lo: number, hi: number, what: string): void {
  if (v < lo || v > hi) throw new Error(`${what} ${v} out of range (${lo}..${hi})`);
}

function pass2(items: Item[], table: ReadonlyMap<string, number>): Map<number, number> {
  const mem = new Map<number, number>();
  const put = (addr: number, byte: number): void => {
    if (addr < 0 || addr > 0xffff) throw new Error(`address $${addr.toString(16)} out of range`);
    if (mem.has(addr)) throw new Error(`address $${addr.toString(16).toUpperCase()} written twice`);
    mem.set(addr, byte & 0xff);
  };

  for (const it of items) {
    try {
      const b = it.body;
      if (!b) continue;
      const env: Env = { table, pc: it.addr, strict: true };
      switch (b.k) {
        case 'org':
        case 'const':
        case 'align':
          break; // sizes already fixed in pass 1; padding is left as gaps
        case 'data':
          b.items.forEach((e, i) => {
            const v = evaluate(e, env)!;
            if (b.word) {
              checkRange(v, -32768, 0xffff, '.word value');
              put(it.addr + i * 2, v & 0xff);
              put(it.addr + i * 2 + 1, (v >> 8) & 0xff);
            } else {
              checkRange(v, -128, 0xff, '.byte value');
              put(it.addr + i, v);
            }
          });
          break;
        case 'fill': {
          const v = b.value ? evaluate(b.value, env)! : 0;
          checkRange(v, -128, 0xff, '.fill value');
          for (let i = 0; i < it.size; i++) put(it.addr + i, v);
          break;
        }
        case 'instr': {
          const bytes = [it.opcode];
          if (it.mode !== 'imp' && it.expr && it.mode) {
            const v = evaluate(it.expr, env)!;
            switch (it.mode) {
              case 'imm':
                checkRange(v, -128, 0xff, 'immediate value');
                bytes.push(v & 0xff);
                break;
              case 'zp':
              case 'zpx':
              case 'zpy':
              case 'izx':
              case 'izy':
                checkRange(v, 0, 0xff, 'zero page address');
                bytes.push(v);
                break;
              case 'abs':
              case 'abx':
              case 'aby':
              case 'ind':
                checkRange(v, 0, 0xffff, 'address');
                bytes.push(v & 0xff, (v >> 8) & 0xff);
                break;
              case 'rel': {
                const offset = v - (it.addr + 2);
                checkRange(offset, -128, 127, 'branch offset (target out of range)');
                bytes.push(offset & 0xff);
                break;
              }
              default:
                break;
            }
          }
          if (bytes.length !== it.size) throw new Error('internal error: size mismatch');
          bytes.forEach((byte, i) => put(it.addr + i, byte));
          break;
        }
      }
    } catch (e) {
      throw lineError(it.line, it.text, e);
    }
  }
  return mem;
}
