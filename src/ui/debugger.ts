import type { Console } from '../core/console';
import { disassemble } from '../tools/disasm';
import { Cell, el } from './dom';
import {
  disasmWindow, flattenState, fmtValue, formatFlags, hex, parseAddress, type FlatEntry,
} from './debugger-logic';

export type StepKind = 'clock' | 'cycle' | 'instruction' | 'scanline' | 'frame';

export interface DebuggerHost {
  isPaused(): boolean;
  setPaused(paused: boolean): void;
  step(kind: StepKind): void;
  /** The set of breakpoints changed through the panel (13 bit addresses, sorted). */
  breakpointsChanged?(addrs: number[]): void;
}

/** Renders a nested plain object generically as a definition list; values update in place. */
class TreeView {
  private sig = '';
  private cells = new Map<string, Cell>();
  constructor(private readonly root: HTMLElement) {}

  update(obj: unknown): void {
    const flat = flattenState(obj);
    const sig = flat.map((f) => f.path + (f.group ? '/' : '')).join('|');
    if (sig !== this.sig) this.rebuild(flat, sig);
    for (const f of flat) if (!f.group) this.cells.get(f.path)?.set(fmtValue(f.value));
  }

  private rebuild(flat: FlatEntry[], sig: string): void {
    this.sig = sig;
    this.cells.clear();
    this.root.textContent = '';
    for (const f of flat) {
      const row = el('div', { class: f.group ? 'tree-row tree-group' : 'tree-row' });
      row.style.paddingLeft = `${f.depth * 0.9}rem`;
      row.append(el('span', { class: 'tree-key' }, f.label));
      if (!f.group) {
        const v = el('span', { class: 'tree-val' });
        row.append(v);
        this.cells.set(f.path, new Cell(v));
      }
      this.root.append(row);
    }
  }
}

export class DebuggerPanel {
  readonly root: HTMLElement;
  private con: Console | null = null;
  private readonly bps = new Set<number>();
  private lastUpdate = 0;
  private visible = false;
  private readonly regs: Record<string, Cell> = {};
  private readonly beam: Record<string, Cell> = {};
  private readonly disEl = el('div', { class: 'dis', role: 'list', 'aria-label': 'Disassembly' });
  private disSig = '';
  private readonly bpList = el('ul', { class: 'bp-list', 'aria-label': 'Breakpoints' });
  private readonly ramGrid = el('div', { class: 'ram', role: 'group', 'aria-label': 'RAM $80 bis $FF' });
  private ramCells: HTMLButtonElement[] = [];
  private ramPrev = new Uint8Array(128);
  private ramAge = new Uint8Array(128);
  private ramSel = 0;
  private readonly ramAddr = el('span', { class: 'mono' }, '$80');
  private readonly ramInput = el('input', { type: 'text', class: 'mono', size: 3, maxlength: 2, 'aria-label': 'RAM-Wert (hex)', autocomplete: 'off', spellcheck: false });
  private readonly tiaRoot = el('div', { class: 'tree' });
  private readonly riotRoot = el('div', { class: 'tree' });
  private readonly tia = new TreeView(this.tiaRoot);
  private readonly riot = new TreeView(this.riotRoot);
  private readonly runBtn = el('button', { type: 'button', class: 'btn' }, 'Pause');
  private readonly jam = el('p', { class: 'warn', hidden: true, role: 'status' }, 'Die CPU ist durch einen ungültigen Befehl (JAM) stehen geblieben.');

  constructor(root: HTMLElement, private readonly host: DebuggerHost) {
    this.root = root;
    this.build();
  }

  private build(): void {
    const btn = (label: string, title: string, fn: () => void): HTMLButtonElement => {
      const b = el('button', { type: 'button', class: 'btn', title }, label);
      b.addEventListener('click', fn);
      return b;
    };
    this.runBtn.addEventListener('click', () => this.host.setPaused(!this.host.isPaused()));
    const bpInput = el('input', { type: 'text', class: 'mono', size: 6, placeholder: '$F000', 'aria-label': 'Breakpoint-Adresse (hex)', autocomplete: 'off', spellcheck: false });
    const addBp = (): void => {
      const a = parseAddress(bpInput.value);
      if (a === null) return;
      this.toggleBp(a, true);
      bpInput.value = '';
    };
    bpInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addBp(); } });
    const toolbar = el('div', { class: 'dbg-toolbar', role: 'toolbar', 'aria-label': 'Debugger-Steuerung' },
      this.runBtn,
      btn('Takt', 'Einen Farbtakt (TIA-Clock) ausführen', () => this.host.step('clock')),
      btn('Zyklus', 'Einen CPU-Zyklus ausführen', () => this.host.step('cycle')),
      btn('Befehl', 'Einen Befehl ausführen', () => this.host.step('instruction')),
      btn('Zeile', 'Bis zur nächsten Scanline', () => this.host.step('scanline')),
      btn('Bild', 'Bis zum Bildende (stoppt bei Breakpoint)', () => this.host.step('frame')),
      el('span', { class: 'dbg-sep' }),
      el('label', { class: 'dbg-bp' }, 'Breakpoint ', bpInput),
      btn('Setzen', 'Breakpoint hinzufügen', addBp),
    );

    const regRow = (label: string, key: string): HTMLElement => {
      const v = el('span', { class: 'mono val' });
      this.regs[key] = new Cell(v);
      return el('div', { class: 'kv' }, el('span', { class: 'k' }, label), v);
    };
    const beamRow = (label: string, key: string): HTMLElement => {
      const v = el('span', { class: 'mono val' });
      this.beam[key] = new Cell(v);
      return el('div', { class: 'kv' }, el('span', { class: 'k' }, label), v);
    };
    const cpu = el('section', { class: 'dbg-box', 'aria-label': 'CPU-Register' }, el('h3', null, 'CPU'),
      regRow('PC', 'pc'), regRow('A', 'a'), regRow('X', 'x'), regRow('Y', 'y'), regRow('SP', 'sp'),
      regRow('P', 'p'), regRow('Flags', 'flags'), regRow('Zyklen', 'cycles'), this.jam);
    const beam = el('section', { class: 'dbg-box', 'aria-label': 'Strahlposition' }, el('h3', null, 'Strahl'),
      beamRow('Zeile', 'line'), beamRow('Farbtakt', 'hpos'), beamRow('Bild', 'frame'), beamRow('Zeilen/Bild', 'lines'));
    const dis = el('section', { class: 'dbg-box dbg-dis', 'aria-label': 'Disassembly' }, el('h3', null, 'Disassembly'), this.disEl,
      el('h4', null, 'Breakpoints'), this.bpList);

    for (let i = 0; i < 128; i++) {
      const c = el('button', { type: 'button', class: 'ram-cell mono', 'aria-label': `RAM $${hex(0x80 + i, 2)}`, tabindex: i === 0 ? 0 : -1 }, '00');
      c.addEventListener('click', () => this.selectRam(i));
      c.addEventListener('keydown', (e) => this.ramKey(e, i));
      this.ramCells.push(c);
      this.ramGrid.append(c);
    }
    this.ramInput.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      const v = parseInt(this.ramInput.value.replace(/^\$|^0x/i, ''), 16);
      if (this.con && Number.isFinite(v)) { this.con.riot.ram[this.ramSel] = v & 0xff; this.update(true); }
    });
    const ram = el('section', { class: 'dbg-box dbg-ram', 'aria-label': 'RAM' }, el('h3', null, 'RAM $80–$FF'), this.ramGrid,
      el('div', { class: 'ram-edit' }, el('span', null, 'Adresse '), this.ramAddr, el('label', null, ' Wert $', this.ramInput),
        el('small', null, 'Eingabetaste schreibt den Wert.')));
    const tia = el('section', { class: 'dbg-box dbg-tree', 'aria-label': 'TIA-Zustand' }, el('h3', null, 'TIA'), this.tiaRoot);
    const riot = el('section', { class: 'dbg-box dbg-tree', 'aria-label': 'RIOT-Zustand' }, el('h3', null, 'RIOT'), this.riotRoot);
    // The listing is rebuilt several times a second while the game runs; a click needs mousedown and
    // mouseup on the same element, which a rebuild in between destroys. So the mouse toggles on pointerdown
    // (delegated), and click only serves keyboard activation (detail 0).
    this.disEl.addEventListener('pointerdown', (e) => {
      const g = (e.target as HTMLElement).closest?.<HTMLElement>('.gutter');
      if (!g || (e.pointerType === 'mouse' && e.button !== 0)) return;
      e.preventDefault();
      this.toggleBp(Number(g.dataset.addr));
    });
    this.disEl.addEventListener('click', (e) => {
      const g = (e.target as HTMLElement).closest?.<HTMLElement>('.gutter');
      if (g && e.detail === 0) this.toggleBp(Number(g.dataset.addr));
    });
    this.root.append(toolbar, el('div', { class: 'dbg-grid' }, cpu, beam, dis, ram, tia, riot));
  }

  private ramKey(e: KeyboardEvent, i: number): void {
    const d = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowDown' ? 16 : e.key === 'ArrowUp' ? -16 : 0;
    if (!d) return;
    e.preventDefault();
    e.stopPropagation();
    const n = Math.min(127, Math.max(0, i + d));
    this.selectRam(n);
    this.ramCells[n].focus();
  }

  private selectRam(i: number): void {
    this.ramCells[this.ramSel].tabIndex = -1;
    this.ramCells[this.ramSel].classList.remove('sel');
    this.ramSel = i;
    this.ramCells[i].tabIndex = 0;
    this.ramCells[i].classList.add('sel');
    this.ramAddr.textContent = `$${hex(0x80 + i, 2)}`;
    this.ramInput.value = hex(this.con?.riot.ram[i] ?? 0, 2);
  }

  /** Replaces all breakpoints (e.g. when another ROM is loaded) without reporting a change. */
  setBreakpoints(addrs: Iterable<number>): void {
    this.bps.clear();
    for (const a of addrs) this.bps.add(a & 0x1fff);
    if (this.con) { this.con.breakpoints.clear(); for (const a of this.bps) this.con.breakpoints.add(a); }
    this.renderBps();
    this.disSig = '';
    if (this.visible) this.update(true);
  }

  setConsole(con: Console | null): void {
    this.con = con;
    if (con) { con.breakpoints.clear(); for (const a of this.bps) con.breakpoints.add(a); }
    this.disSig = '';
    this.ramAge.fill(0);
    if (con) this.ramPrev.set(con.riot.ram);
    if (this.visible) this.update(true);
  }

  setVisible(v: boolean): void {
    this.visible = v;
    this.root.hidden = !v;
    if (v) this.update(true);
  }

  get isVisible(): boolean { return this.visible; }

  setPausedLabel(paused: boolean): void { this.runBtn.textContent = paused ? 'Weiter' : 'Pause'; }

  toggleBp(addr: number, forceOn = false): void {
    addr &= 0x1fff;
    const on = forceOn || !this.bps.has(addr);
    if (on) { this.bps.add(addr); this.con?.breakpoints.add(addr); }
    else { this.bps.delete(addr); this.con?.breakpoints.delete(addr); }
    this.renderBps();
    this.disSig = '';
    this.update(true);
    this.host.breakpointsChanged?.([...this.bps].sort((x, y) => x - y));
  }

  private renderBps(): void {
    this.bpList.textContent = '';
    if (this.bps.size === 0) { this.bpList.append(el('li', { class: 'muted' }, 'Keine')); return; }
    for (const a of [...this.bps].sort((x, y) => x - y)) {
      const b = el('button', { type: 'button', class: 'chip', 'aria-label': `Breakpoint $${hex(a | 0x1000, 4)} entfernen` }, `$${hex(a | 0x1000, 4)} ×`);
      b.addEventListener('click', () => this.toggleBp(a));
      this.bpList.append(el('li', null, b));
    }
  }

  /** Refreshes the panel. Unforced calls are throttled to 10 Hz so running emulation stays cheap. */
  update(force = false): void {
    if (!this.visible || !this.con) return;
    const now = performance.now();
    if (!force && now - this.lastUpdate < 100) return;
    this.lastUpdate = now;
    const c = this.con;
    const cpu = c.cpu;
    const r = this.regs;
    r.pc.set(`$${hex(cpu.instructionAddress, 4)}`);
    r.a.set(`$${hex(cpu.a, 2)}  ${cpu.a}`);
    r.x.set(`$${hex(cpu.x, 2)}  ${cpu.x}`);
    r.y.set(`$${hex(cpu.y, 2)}  ${cpu.y}`);
    r.sp.set(`$${hex(cpu.sp, 2)}`);
    r.p.set(`$${hex(cpu.p, 2)}`);
    r.flags.set(formatFlags(cpu.p));
    r.cycles.set(String(c.cycles));
    this.jam.hidden = !cpu.jammed;
    const t = c.tia;
    this.beam.line.set(String(t.scanline));
    this.beam.hpos.set(`${t.hpos}  (sichtbar ab 68)`);
    this.beam.frame.set(String(t.frame.number));
    this.beam.lines.set(String(t.frame.lines));
    this.updateDis();
    this.updateRam();
    this.tia.update(t.debug());
    this.riot.update(c.riot.debug());
  }

  private updateDis(): void {
    const c = this.con;
    if (!c) return;
    const pc = c.cpu.instructionAddress;
    const read = (a: number): number => c.peek(a);
    const { lines, pcIndex } = disasmWindow(read, disassemble, pc, 6, 12);
    const sig = `${pc}|${[...this.bps].join(',')}|` + lines.map((l) => l.bytes.join(',')).join(';');
    if (sig === this.disSig) return;
    this.disSig = sig;
    this.disEl.textContent = '';
    lines.forEach((l, i) => {
      const key = l.addr & 0x1fff;
      const on = this.bps.has(key);
      const gut = el('button', { type: 'button', class: 'gutter', 'data-addr': key, 'aria-pressed': String(on), 'aria-label': `Breakpoint bei ${hex(l.addr, 4)}` }, on ? '●' : '');
      const row = el('div', { class: `dis-row${i === pcIndex ? ' pc' : ''}${on ? ' bp' : ''}`, role: 'listitem' },
        gut,
        el('span', { class: 'mono addr' }, hex(l.addr, 4)),
        el('span', { class: 'mono bytes' }, l.bytes.map((b) => hex(b, 2)).join(' ')),
        el('span', { class: 'mono text' }, l.text));
      this.disEl.append(row);
    });
  }

  private updateRam(): void {
    const c = this.con;
    if (!c) return;
    const ram = c.riot.ram;
    for (let i = 0; i < 128; i++) {
      const v = ram[i];
      if (v !== this.ramPrev[i]) { this.ramPrev[i] = v; this.ramAge[i] = 12; }
      else if (this.ramAge[i] > 0) this.ramAge[i]--;
      const cell = this.ramCells[i];
      const txt = hex(v, 2);
      if (cell.textContent !== txt) cell.textContent = txt;
      const hot = this.ramAge[i] > 8 ? '2' : this.ramAge[i] > 0 ? '1' : '';
      if ((cell.dataset.hot ?? '') !== hot) { if (hot) cell.dataset.hot = hot; else delete cell.dataset.hot; }
    }
    if (document.activeElement !== this.ramInput) this.ramInput.value = hex(ram[this.ramSel], 2);
  }
}
