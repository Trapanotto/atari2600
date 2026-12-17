import { Console, detectRegion } from '../core/console';
import { detectMapper } from '../core/cart';
import { getPalette } from '../core/palette';
import {
  CPU_HZ, VIEWPORT, LINE_PIXELS, createInputState,
  type InputState, type MapperType, type Region,
} from '../core/types';
import { AudioEngine } from './audio';
import { DebuggerPanel, type StepKind } from './debugger';
import { $, el } from './dom';
import { InputManager } from './input';
import { ACTIONS, bindKey, cloneKeyMap, DEFAULT_KEYMAP, keyLabel, type Action } from './keymap';
import { frameDurationMs, Pacer } from './pacing';
import { Renderer } from './renderer';
import { RewindBuffer } from './rewind';
import { loadSettings, saveSettings, type Settings } from './settings';
import { fnv1aHex, SLOT_COUNT, StateStore, type StateRecord } from './storage';
import { composeBeamView, frameToTexels, toTexelPalette } from './video-convert';

const MAPPERS: MapperType[] = ['2K', '4K', 'CV', 'F8', 'F8SC', 'F6', 'F6SC', 'F4', 'F4SC', 'FA', 'FE', 'E0', 'E7', '3F', '3E', 'UA', 'DPC'];
const MAX_ROM = 1024 * 1024;

interface Detected { mapper: MapperType; region: Region }

export class App {
  private settings: Settings = loadSettings();
  private readonly inputState: InputState = createInputState();
  private con: Console | null = null;
  private rom: Uint8Array | null = null;
  private romName = '';
  private romKey = '';
  private detected: Detected | null = null;
  private mapperOverride: MapperType | 'auto' = 'auto';
  private regionOverride: Region | 'auto' = 'auto';
  private region: Region = 'NTSC';
  private texels = new Uint32Array(LINE_PIXELS * VIEWPORT.NTSC.height);
  private pal = toTexelPalette(new Uint32Array(128));

  private readonly renderer: Renderer;
  private readonly audio = new AudioEngine();
  private readonly input: InputManager;
  private readonly rewind = new RewindBuffer();
  private readonly store = new StateStore();
  private readonly pacer = new Pacer();
  private readonly rewindPacer = new Pacer();
  private dbg: DebuggerPanel | null = null;

  private paused = false;
  private wasRewinding = false;
  private framesRun = 0;
  private lastNow = 0;
  private fpsFrames = 0;
  private fpsStart = 0;
  private fpsText = '';
  private toastTimer = 0;
  private saveTimer = 0;

  constructor() {
    const stage = $('stage');
    this.renderer = new Renderer($<HTMLCanvasElement>('screen'));
    this.input = new InputManager(this.settings, {
      onAction: (a) => this.onAction(a),
      onNotice: (m) => this.toast(m),
      onGesture: () => this.gesture(),
    }, stage);
  }

  start(): void {
    this.input.attach();
    this.input.bindTouch($('touch'));
    this.bindUi();
    this.populateMapperSelect();
    this.syncSettingsUi();
    this.applySettings();
    const stage = $('stage');
    new ResizeObserver(() => this.renderer.setAvailable(stage.clientWidth, stage.clientHeight)).observe(stage);
    this.renderer.setAvailable(stage.clientWidth, stage.clientHeight);
    $('rendererNote').textContent = this.renderer.backend === 'webgl2'
      ? 'Darstellung: WebGL 2.'
      : 'Darstellung: Canvas 2D (WebGL 2 nicht verfügbar; Lochmaske und Wölbung entfallen).';
    if (!this.audio.supported) this.toast('Dieser Browser unterstützt AudioWorklet nicht. Ton ist deaktiviert.');
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) void this.audio.suspend();
      else { this.pacer.reset(); void this.audio.resume(); }
    });
    void this.refreshSlots();
    requestAnimationFrame(this.tick);
  }

  // --- ROM loading -------------------------------------------------------------
  private async loadFile(file: File): Promise<void> {
    if (/\.a26state$/i.test(file.name)) { await this.importState(file); return; }
    let bytes: Uint8Array;
    try { bytes = new Uint8Array(await file.arrayBuffer()); } catch { this.showError('Die Datei konnte nicht gelesen werden.'); return; }
    this.loadRom(bytes, file.name);
  }

  private loadRom(bytes: Uint8Array, name: string, keepOverrides = false): boolean {
    if (!keepOverrides) { this.mapperOverride = 'auto'; this.regionOverride = 'auto'; }
    if (bytes.length === 0) { this.showError(`„${name}“ ist leer.`); return false; }
    if (bytes.length > MAX_ROM) { this.showError(`„${name}“ ist mit ${(bytes.length / 1024).toFixed(0)} KB zu groß für ein Atari-2600-Modul.`); return false; }
    if (bytes[0] === 0x50 && bytes[1] === 0x4b) { this.showError('ZIP-Archive werden nicht unterstützt. Bitte die ROM-Datei zuerst entpacken.'); return false; }
    if (bytes[0] === 0x3c) { this.showError(`„${name}“ sieht nach einer Webseite aus, nicht nach einem ROM.`); return false; }
    try {
      const mapperDetected = detectMapper(bytes);
      const mapper = this.mapperOverride === 'auto' ? mapperDetected : this.mapperOverride;
      const regionDetected = detectRegion(bytes, mapper);
      const region = this.regionOverride === 'auto' ? regionDetected : this.regionOverride;
      const con = new Console(bytes, { mapper, region, input: this.inputState });
      this.detected = { mapper: mapperDetected, region: regionDetected };
      this.con = con;
      this.rom = bytes;
      this.romName = name;
      this.romKey = fnv1aHex(bytes);
      this.region = region;
    } catch (e) {
      this.showError(`„${name}“ konnte nicht gestartet werden: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
    this.clearError();
    const con = this.con as Console;
    this.pal = toTexelPalette(getPalette(this.region));
    const h = VIEWPORT[this.region].height;
    if (this.texels.length !== LINE_PIXELS * h) this.texels = new Uint32Array(LINE_PIXELS * h);
    this.audio.setSourceRate((CPU_HZ[this.region] * 3) / 114);
    this.audio.clear();
    this.rewind.clear();
    this.pacer.reset();
    this.framesRun = 0;
    this.dbg?.setConsole(con);
    this.setPaused(false);
    $('overlay').hidden = true;
    for (const id of ['btnPause', 'btnRewind', 'btnExport', 'btnImport']) $<HTMLButtonElement>(id).disabled = false;
    this.updateRomInfo();
    void this.refreshSlots();
    this.gesture();
    $<HTMLCanvasElement>('screen').focus({ preventScroll: true });
    return true;
  }

  private async loadDemo(): Promise<void> {
    try {
      const res = await fetch(new URL('demo.a26', document.baseURI));
      const type = res.headers.get('content-type') ?? '';
      if (!res.ok || type.includes('text/html')) throw new Error('Datei nicht gefunden');
      this.loadRom(new Uint8Array(await res.arrayBuffer()), 'Demo (demo.a26)');
    } catch (e) {
      this.showError('Die Demo konnte nicht geladen werden: ' + (e instanceof Error ? e.message : String(e)));
    }
  }

  private reloadWithOverrides(): void {
    if (this.rom && !this.loadRom(this.rom, this.romName, true)) this.updateRomInfo();
  }

  private updateRomInfo(): void {
    const d = this.detected;
    if (!d || !this.rom || !this.con) return;
    $('romName').textContent = this.romName;
    const m = this.con.cart.type;
    const mapperNote = this.mapperOverride === 'auto' ? 'erkannt' : 'manuell';
    const regionNote = this.regionOverride === 'auto' ? 'erkannt' : 'manuell';
    const kb = this.rom.length / 1024;
    const banks = this.con.cart.bankCount;
    $('romMeta').textContent = `${Number.isInteger(kb) ? kb : kb.toFixed(1)} KB · Mapper ${m} (${mapperNote}) · ${this.region} (${regionNote}) · ${banks} ${banks === 1 ? 'Bank' : 'Banks'}`;
    const ms = $<HTMLSelectElement>('mapperSelect');
    ms.disabled = false;
    ms.options[0].textContent = `Automatisch (erkannt: ${d.mapper})`;
    ms.value = this.mapperOverride;
    const rs = $<HTMLSelectElement>('regionSelect');
    rs.disabled = false;
    rs.options[0].textContent = `Automatisch (erkannt: ${d.region})`;
    rs.value = this.regionOverride;
    document.title = `${this.romName} – Atari 2600 Emulator`;
  }

  private populateMapperSelect(): void {
    const ms = $<HTMLSelectElement>('mapperSelect');
    ms.append(el('option', { value: 'auto' }, 'Automatisch'));
    for (const m of MAPPERS) ms.append(el('option', { value: m }, m));
  }

  // --- Main loop ---------------------------------------------------------------
  private readonly tick = (now: number): void => {
    requestAnimationFrame(this.tick);
    const con = this.con;
    if (!con || document.hidden) return;
    const dt = this.lastNow ? now - this.lastNow : 16;
    this.lastNow = now;
    this.input.apply(this.inputState, dt);
    const frameMs = frameDurationMs(this.region, con.frame.lines);

    if (this.input.rewinding && this.settings.rewind) {
      this.wasRewinding = true;
      this.stepRewind(now, frameMs);
      return;
    }
    if (this.wasRewinding) {
      this.wasRewinding = false;
      this.audio.clear();
      this.pacer.reset();
      this.rewindPacer.reset();
      $('btnRewind').classList.remove('active');
    }
    if (this.paused) {
      this.dbg?.update();
      return;
    }
    const n = this.pacer.advance(now, frameMs);
    let ran = false;
    for (let i = 0; i < n; i++) {
      if (!this.runOneFrame(con)) { ran = false; break; }
      ran = true;
    }
    if (ran) {
      this.showFrame(con);
      this.countFps(now);
    }
    if (this.dbg?.isVisible) this.dbg.update();
  };

  private runOneFrame(con: Console): boolean {
    const r = con.runFrame();
    this.framesRun++;
    this.audio.pump(con.tia.audio, false);
    if (r === 'breakpoint') {
      this.setPaused(true);
      this.toggleDebugger(true);
      this.toast(`Breakpoint bei $${((con.cpu.pc & 0x1fff) | 0x1000).toString(16).toUpperCase()}`);
      return false;
    }
    if (this.settings.rewind && (this.framesRun & 1) === 0) this.rewind.push(con.saveState());
    return true;
  }

  private stepRewind(now: number, frameMs: number): void {
    const con = this.con as Console;
    $('btnRewind').classList.add('active');
    this.audio.pump(con.tia.audio, true);
    const n = this.rewindPacer.advance(now, frameMs);
    if (n === 0) return;
    let state: Uint8Array | null = null;
    for (let i = 0; i < n; i++) state = this.rewind.pop() ?? state;
    if (!state) { this.toast('Rückspul-Puffer ist leer.'); return; }
    try {
      con.loadState(state);
      con.runFrame();
      this.audio.pump(con.tia.audio, true);
    } catch (e) {
      this.showError('Zurückspulen fehlgeschlagen: ' + (e instanceof Error ? e.message : String(e)));
      return;
    }
    this.showFrame(con);
    this.dbg?.update();
  }

  private showFrame(con: Console): void {
    frameToTexels(con.frame, this.region, this.pal, this.texels);
    this.renderer.present(this.texels, VIEWPORT[this.region].height, true);
  }

  /** Paused picture; with the debugger open the half-drawn frame and beam marker are shown. */
  private showPausedView(): void {
    const con = this.con;
    if (!con) return;
    if (this.dbg?.isVisible) {
      const t = con.tia;
      composeBeamView(t.frame, t.current, t.scanline, t.hpos, this.region, this.pal, this.texels);
    } else {
      frameToTexels(con.frame, this.region, this.pal, this.texels);
    }
    this.renderer.present(this.texels, VIEWPORT[this.region].height, false);
  }

  private countFps(now: number): void {
    this.fpsFrames++;
    if (now - this.fpsStart < 1000) return;
    const fps = (this.fpsFrames * 1000) / (now - this.fpsStart);
    this.fpsFrames = 0;
    this.fpsStart = now;
    const text = `${fps.toFixed(1)} Bilder/s${this.audio.running ? ` · Ton-Puffer ${this.audio.bufferedMs.toFixed(0)} ms` : ''}`;
    if (text !== this.fpsText) { this.fpsText = text; $('status').textContent = text; }
  }

  // --- Pause, stepping, debugger -----------------------------------------------
  private setPaused(p: boolean): void {
    this.paused = p;
    const b = $('btnPause');
    b.textContent = p ? 'Weiter' : 'Pause';
    b.setAttribute('aria-pressed', String(p));
    this.dbg?.setPausedLabel(p);
    this.pacer.reset();
    if (p) {
      this.showPausedView();
      this.dbg?.update(true);
    } else {
      this.audio.clear();
      if (this.con) this.showFrame(this.con);
    }
  }

  private step(kind: StepKind): void {
    const con = this.con;
    if (!con) return;
    if (!this.paused) this.setPaused(true);
    switch (kind) {
      case 'clock': con.stepColorClock(); break;
      case 'cycle': con.stepCycle(); break;
      case 'instruction': con.stepInstruction(); break;
      case 'scanline': con.stepScanline(); break;
      case 'frame': if (con.runFrame() === 'breakpoint') this.toast('Breakpoint erreicht.'); break;
    }
    this.audio.pump(con.tia.audio, true);
    this.showPausedView();
    this.dbg?.update(true);
  }

  private ensureDbg(): DebuggerPanel {
    if (!this.dbg) {
      this.dbg = new DebuggerPanel($('debugger'), {
        isPaused: () => this.paused,
        setPaused: (p) => this.setPaused(p),
        step: (k) => this.step(k),
      });
      this.dbg.setPausedLabel(this.paused);
      this.dbg.setConsole(this.con);
    }
    return this.dbg;
  }

  private toggleDebugger(on?: boolean): void {
    const v = on ?? !this.settings.debugger;
    this.settings.debugger = v;
    this.ensureDbg().setVisible(v);
    $('btnDebug').setAttribute('aria-pressed', String(v));
    if (this.paused) this.showPausedView();
    this.persist();
  }

  // --- Actions -------------------------------------------------------------------
  private onAction(a: Action): void {
    switch (a) {
      case 'quicksave': void this.saveSlot(0); break;
      case 'quickload': void this.loadSlot(0); break;
      case 'pause': if (this.con) this.setPaused(!this.paused); break;
      case 'mute': this.settings.muted = !this.settings.muted; this.afterSettingsChange(); break;
      case 'debugger': this.toggleDebugger(); break;
      default: break;
    }
  }

  private gesture(): void {
    if (this.audio.supported && (!this.audio.started || !this.audio.running)) {
      void this.audio.start().then(() => {
        this.audio.setVolume(this.settings.volume, this.settings.muted);
        if (this.audio.error) this.toast(this.audio.error);
      });
    }
  }

  // --- Savestates ----------------------------------------------------------------
  private async saveSlot(slot: number): Promise<void> {
    const con = this.con;
    if (!con) return;
    try {
      await this.store.put(this.romKey, slot, this.renderer.thumbnail(), con.saveState());
      this.toast(slot === 0 ? 'Schnellspeicherung erfolgt.' : `Slot ${slot} gespeichert.`);
      void this.refreshSlots();
    } catch (e) {
      this.showError(e instanceof Error ? e.message : 'Speichern fehlgeschlagen.');
    }
  }

  private async loadSlot(slot: number): Promise<void> {
    if (!this.con) return;
    try {
      const rec = await this.store.get(this.romKey, slot);
      if (!rec) { this.toast(slot === 0 ? 'Kein Schnellspeicherstand vorhanden.' : `Slot ${slot} ist leer.`); return; }
      this.applyState(rec.data);
      this.toast(slot === 0 ? 'Schnellspeicherstand geladen.' : `Slot ${slot} geladen.`);
    } catch (e) {
      this.showError('Laden fehlgeschlagen: ' + (e instanceof Error ? e.message : String(e)));
    }
  }

  private applyState(data: Uint8Array): void {
    const con = this.con;
    if (!con) return;
    con.loadState(data);
    this.rewind.clear();
    this.audio.clear();
    this.pacer.reset();
    this.audio.pump(con.tia.audio, true);
    if (this.paused) this.showPausedView();
    this.dbg?.update(true);
  }

  private async refreshSlots(): Promise<void> {
    const list = $('slots');
    let recs: StateRecord[] = [];
    if (this.romKey && this.store.available) {
      try { recs = await this.store.list(this.romKey); } catch { /* the error is shown when saving */ }
    }
    list.textContent = '';
    for (let slot = 0; slot <= SLOT_COUNT; slot++) {
      const rec = recs.find((r) => r.slot === slot);
      const name = slot === 0 ? 'Schnellspeicher' : `Slot ${slot}`;
      const thumb = rec?.thumb
        ? el('img', { class: 'thumb', src: rec.thumb, alt: `Vorschau ${name}`, width: 80, height: 60 })
        : el('span', { class: 'thumb empty', 'aria-hidden': 'true' });
      const save = el('button', { type: 'button', class: 'btn small', disabled: !this.con, 'aria-label': `${name} speichern` }, 'Speichern');
      const load = el('button', { type: 'button', class: 'btn small', disabled: !rec || !this.con, 'aria-label': `${name} laden` }, 'Laden');
      const del = el('button', { type: 'button', class: 'btn small', disabled: !rec, 'aria-label': `${name} löschen` }, 'Löschen');
      save.addEventListener('click', () => void this.saveSlot(slot));
      load.addEventListener('click', () => void this.loadSlot(slot));
      del.addEventListener('click', () => { void this.store.remove(this.romKey, slot).then(() => this.refreshSlots()); });
      list.append(el('li', { class: 'slot-row' }, thumb,
        el('div', { class: 'slot-info' }, el('strong', null, name),
          el('span', { class: 'muted' }, rec ? new Date(rec.time).toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'medium' }) : 'leer')),
        el('div', { class: 'slot-btns' }, save, load, del)));
    }
  }

  private exportState(): void {
    if (!this.con) return;
    const blob = new Blob([this.con.saveState() as BlobPart], { type: 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const a = el('a', { href: url, download: `${this.romName.replace(/\.[^.]+$/, '') || 'atari2600'}.a26state` });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  private async importState(file: File): Promise<void> {
    if (!this.con) { this.showError('Bitte zuerst das passende ROM laden, dann den Spielstand importieren.'); return; }
    try {
      this.applyState(new Uint8Array(await file.arrayBuffer()));
      this.toast('Spielstand importiert.');
    } catch (e) {
      this.showError('Spielstand konnte nicht importiert werden: ' + (e instanceof Error ? e.message : String(e)));
    }
  }

  // --- Settings ------------------------------------------------------------------
  private persist(): void {
    window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => saveSettings(this.settings), 200);
  }

  private afterSettingsChange(): void {
    this.applySettings();
    this.syncSettingsUi();
    this.persist();
  }

  private applySettings(): void {
    const s = this.settings;
    this.renderer.setOptions({ sharp: s.sharp, crt: s.crt, scanlines: s.scanlines, mask: s.mask, curvature: s.curvature, phosphor: s.phosphor });
    this.audio.setVolume(s.volume, s.muted);
    this.input.setSettings(s);
    this.inputState.color = s.color;
    this.inputState.difficultyA = [s.difficultyA[0], s.difficultyA[1]];
    const coarse = window.matchMedia?.('(pointer: coarse)').matches ?? false;
    $('touch').hidden = !(s.touch === 'on' || (s.touch === 'auto' && coarse));
    const lever = (id: string, on: boolean): void => $(id).setAttribute('aria-checked', String(on));
    lever('swColor', s.color);
    lever('swDiffL', s.difficultyA[0]);
    lever('swDiffR', s.difficultyA[1]);
    const snd = $('btnSound');
    snd.textContent = s.muted ? 'Ton aus' : 'Ton an';
    snd.setAttribute('aria-pressed', String(!s.muted));
    $('btnDebug').setAttribute('aria-pressed', String(s.debugger));
    if (s.debugger) this.ensureDbg().setVisible(true);
    else this.dbg?.setVisible(false);
    if (this.con && this.paused) this.showPausedView();
  }

  private getPath(path: string): unknown {
    let o: unknown = this.settings;
    for (const k of path.split('.')) o = (o as Record<string, unknown>)[k];
    return o;
  }

  private setPath(path: string, v: unknown): void {
    const keys = path.split('.');
    let o = this.settings as unknown as Record<string, unknown>;
    for (let i = 0; i < keys.length - 1; i++) o = o[keys[i]] as Record<string, unknown>;
    o[keys[keys.length - 1]] = v;
  }

  private syncSettingsUi(): void {
    for (const e of document.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-setting]')) {
      const v = this.getPath(e.dataset.setting as string);
      if (e instanceof HTMLInputElement && e.type === 'checkbox') e.checked = e.dataset.on ? v === e.dataset.on : !!v;
      else e.value = String(v);
    }
    this.refreshKeymapUi();
  }

  private bindSettingsDialog(): void {
    const dlg = $<HTMLDialogElement>('settings');
    $('btnSettings').addEventListener('click', () => { this.syncSettingsUi(); dlg.showModal(); });
    dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
    dlg.addEventListener('close', () => { this.input.capture = null; $('btnSettings').focus(); });
    dlg.addEventListener('input', (e) => {
      const t = e.target as HTMLInputElement | HTMLSelectElement;
      const path = t.dataset?.setting;
      if (!path) return;
      let v: unknown;
      if (t instanceof HTMLInputElement && t.type === 'checkbox') v = t.dataset.on ? (t.checked ? t.dataset.on : t.dataset.off) : t.checked;
      else if (t instanceof HTMLInputElement && t.type === 'range') v = parseFloat(t.value);
      else if (t.dataset.number) v = Number(t.value);
      else v = t.value;
      this.setPath(path, v);
      this.applySettings();
      this.persist();
    });
    $('btnKeysReset').addEventListener('click', () => {
      this.settings.keymap = cloneKeyMap(DEFAULT_KEYMAP);
      this.afterSettingsChange();
    });
  }

  private refreshKeymapUi(): void {
    const box = $('keymapList');
    box.textContent = '';
    for (const a of ACTIONS) {
      const b = el('button', { type: 'button', class: 'keybtn', 'aria-label': `${a.label}: Taste ändern` },
        this.settings.keymap[a.id].map(keyLabel).join(' / ') || '–');
      b.addEventListener('click', () => {
        b.textContent = 'Taste drücken …';
        this.input.capture = (code) => {
          if (code !== 'Escape') this.settings.keymap = bindKey(this.settings.keymap, a.id, code);
          this.afterSettingsChange();
        };
      });
      box.append(el('div', { class: 'keyrow' }, el('span', null, a.label), b));
    }
  }

  // --- UI wiring -----------------------------------------------------------------
  private bindUi(): void {
    const file = $<HTMLInputElement>('fileInput');
    $('btnLoad').addEventListener('click', () => file.click());
    file.addEventListener('change', () => { const f = file.files?.[0]; file.value = ''; if (f) void this.loadFile(f); });
    $('btnDemo').addEventListener('click', () => void this.loadDemo());
    $('btnPause').addEventListener('click', () => { if (this.con) this.setPaused(!this.paused); });
    $('btnSound').addEventListener('click', () => { this.settings.muted = !this.settings.muted; this.gesture(); this.afterSettingsChange(); });
    $('btnDebug').addEventListener('click', () => this.toggleDebugger());
    $('btnFull').addEventListener('click', () => this.toggleFullscreen());
    $('btnExport').addEventListener('click', () => this.exportState());
    const stateIn = $<HTMLInputElement>('stateInput');
    $('btnImport').addEventListener('click', () => stateIn.click());
    stateIn.addEventListener('change', () => { const f = stateIn.files?.[0]; stateIn.value = ''; if (f) void this.importState(f); });

    $<HTMLSelectElement>('mapperSelect').addEventListener('change', (e) => {
      this.mapperOverride = (e.target as HTMLSelectElement).value as MapperType | 'auto';
      this.reloadWithOverrides();
    });
    $<HTMLSelectElement>('regionSelect').addEventListener('change', (e) => {
      this.regionOverride = (e.target as HTMLSelectElement).value as Region | 'auto';
      this.reloadWithOverrides();
    });

    const toggle = (id: string, get: () => boolean, set: (v: boolean) => void): void => {
      $(id).addEventListener('click', () => { set(!get()); this.afterSettingsChange(); });
    };
    toggle('swColor', () => this.settings.color, (v) => { this.settings.color = v; });
    toggle('swDiffL', () => this.settings.difficultyA[0], (v) => { this.settings.difficultyA[0] = v; });
    toggle('swDiffR', () => this.settings.difficultyA[1], (v) => { this.settings.difficultyA[1] = v; });
    this.holdButton($('swSelect'), (v) => { this.input.ui.select = v; });
    this.holdButton($('swReset'), (v) => { this.input.ui.reset = v; });
    this.holdButton($('btnRewind'), (v) => { this.input.ui.rewind = v; });
    this.bindSettingsDialog();

    // Drag and drop
    let depth = 0;
    const body = document.body;
    window.addEventListener('dragenter', (e) => { if (e.dataTransfer?.types.includes('Files')) { depth++; body.classList.add('dragging'); } });
    window.addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; body.classList.remove('dragging'); } });
    window.addEventListener('dragover', (e) => { if (e.dataTransfer?.types.includes('Files')) e.preventDefault(); });
    window.addEventListener('drop', (e) => {
      e.preventDefault();
      depth = 0;
      body.classList.remove('dragging');
      const f = e.dataTransfer?.files?.[0];
      if (f) void this.loadFile(f);
    });
    document.addEventListener('fullscreenchange', () => { $('btnFull').textContent = document.fullscreenElement ? 'Vollbild beenden' : 'Vollbild'; });
  }

  /** Momentary control: held while pointer or Enter/Space is down. */
  private holdButton(b: HTMLElement, set: (v: boolean) => void): void {
    const apply = (v: boolean): void => {
      set(v);
      b.classList.toggle('active', v);
      if (b.hasAttribute('aria-pressed')) b.setAttribute('aria-pressed', String(v));
    };
    b.addEventListener('pointerdown', (e) => { b.setPointerCapture(e.pointerId); apply(true); this.gesture(); });
    for (const t of ['pointerup', 'pointercancel', 'lostpointercapture']) b.addEventListener(t, () => apply(false));
    b.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); apply(true); } });
    b.addEventListener('keyup', (e) => { if (e.key === 'Enter' || e.key === ' ') apply(false); });
    b.addEventListener('blur', () => apply(false));
  }

  private toggleFullscreen(): void {
    const area = $('screenArea') as HTMLElement & { webkitRequestFullscreen?: () => void };
    if (document.fullscreenElement) { void document.exitFullscreen(); return; }
    if (area.requestFullscreen) area.requestFullscreen().catch(() => this.toast('Vollbild wurde vom Browser abgelehnt.'));
    else if (area.webkitRequestFullscreen) area.webkitRequestFullscreen();
    else this.toast('Vollbild wird von diesem Browser nicht unterstützt.');
  }

  private toast(msg: string): void {
    const t = $('toast');
    t.textContent = msg;
    t.classList.add('show');
    window.clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => t.classList.remove('show'), 3200);
  }

  private showError(msg: string): void {
    const e = $('errorBox');
    e.textContent = msg;
    e.hidden = false;
    this.toast(msg);
  }

  private clearError(): void { $('errorBox').hidden = true; }
}
