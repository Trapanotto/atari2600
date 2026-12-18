import { Console, detectRegion } from '../core/console';
import { detectMapper } from '../core/cart';
import { getPalette } from '../core/palette';
import {
  CPU_HZ, KEYPAD_KEYS, VIEWPORT, LINE_PIXELS, createInputState,
  type ControllerType, type InputState, type MapperType, type Region, type TiaRevision,
} from '../core/types';
import { TIA_REVISIONS } from '../core/tia/revisions';
import { AudioEngine } from './audio';
import { loadBreakpoints, saveBreakpoints } from './breakpoint-store';
import { DebuggerPanel, type StepKind } from './debugger';
import { $, el } from './dom';
import { FullscreenController } from './fullscreen';
import { InputManager } from './input';
import {
  CONTROLLER_OPTIONS, controllerLabel, effectiveControllers, isNeeded, isRelativeMouse, neededTokens,
} from './controllers';
import {
  ACTIONS, actionGroup, bindKey, cloneKeyMap, DEFAULT_KEYMAP, findConflicts, groupEnabled, keyLabel, setKeyLayout,
  type Action, type ActionGroup,
} from './keymap';
import { MAPPER_GROUPS, mapperOptionText } from './mappers';
import { frameDurationMs, Pacer } from './pacing';
import { resolveRegion, type RegionOrigin } from './region-hint';
import { emptyPrefs, RomPrefsStore, type RomPrefs } from './rom-prefs';
import { Renderer } from './renderer';
import { RewindBuffer } from './rewind';
import { RomLibrary, type RecentRom } from './rom-library';
import { loadSettings, saveSettings, type Settings } from './settings';
import { describeCoreError, describeStateError, MAX_STATE_BYTES, sniffRomProblem, stateFileName } from './state-utils';
import { fnv1aHex, SLOT_COUNT, StateStore, type StateRecord } from './storage';
import { composeBeamView, frameToTexels, toTexelPalette } from './video-convert';

interface Detected { mapper: MapperType | null; region: Region }

export class App {
  private settings: Settings = loadSettings();
  private readonly inputState: InputState = createInputState();
  private con: Console | null = null;
  private rom: Uint8Array | null = null;
  private romName = '';
  private romKey = '';
  private detected: Detected | null = null;
  /** ROM that could not be started with the detected mapper; the next manual mapper choice applies to it. */
  private pending: { bytes: Uint8Array; name: string } | null = null;
  private mapperOverride: MapperType | 'auto' = 'auto';
  private regionOverride: Region | 'auto' = 'auto';
  private regionOrigin: RegionOrigin = 'erkannt';
  private readonly library = new RomLibrary();
  private readonly prefStore = new RomPrefsStore();
  /** The module's own controller and TIA choices (null = global default). */
  private prefs: RomPrefs = emptyPrefs();
  private ctlKey = '';
  private halted = false;
  private recents: RecentRom[] = [];
  private fs: FullscreenController | null = null;
  private lastAudioError = '';
  private rewindHint = false;
  private rewindEmptyShown = false;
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
    this.populateDialogSelects();
    this.buildKeypads();
    this.ensureDbg();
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
      if (document.hidden) { this.flushSettings(); void this.audio.suspend(); }
      else { this.pacer.reset(); void this.audio.resume(); }
    });
    window.addEventListener('pagehide', () => this.flushSettings());
    const kb = (navigator as Navigator & { keyboard?: { getLayoutMap?: () => Promise<{ get(code: string): string | undefined }> } }).keyboard;
    kb?.getLayoutMap?.().then((m) => { setKeyLayout(m); this.refreshKeymapUi(); }, () => undefined);
    void this.refreshSlots();
    void this.refreshRecents();
    requestAnimationFrame(this.tick);
  }

  // --- ROM loading -------------------------------------------------------------
  private async loadFile(file: File): Promise<void> {
    if (/\.a26state$/i.test(file.name)) { await this.importState(file); return; }
    let bytes: Uint8Array;
    try { bytes = new Uint8Array(await file.arrayBuffer()); } catch { this.showError('Die Datei konnte nicht gelesen werden.'); return; }
    this.loadRom(bytes, file.name);
  }

  /**
   * Starts a ROM. Overrides are applied only if the ROM starts; a failed attempt (bad file, forced mapper
   * that does not work) leaves the running game and its settings untouched.
   */
  private loadRom(bytes: Uint8Array, name: string, o: { mapper?: MapperType | 'auto'; region?: Region | 'auto'; remember?: boolean } = {}): boolean {
    const mapperOv = o.mapper ?? 'auto';
    const regionOv = o.region ?? 'auto';
    const problem = sniffRomProblem(bytes, name);
    if (problem) { this.showError(problem); return false; }
    let choice: { region: Region; origin: RegionOrigin };
    try {
      let mapperDetected: MapperType | null = null;
      // Boards without a reliable signature cannot be detected; a manual choice must still work.
      try { mapperDetected = detectMapper(bytes); } catch (e) { if (mapperOv === 'auto') throw e; }
      const mapper = mapperOv === 'auto' ? (mapperDetected as MapperType) : mapperOv;
      const regionDetected = detectRegion(bytes, mapper);
      choice = resolveRegion(regionOv, name, regionDetected);
      const con = new Console(bytes, { mapper, region: choice.region, input: this.inputState });
      this.detected = { mapper: mapperDetected, region: regionDetected };
      this.con = con;
      this.rom = bytes;
      this.romName = name;
      this.romKey = fnv1aHex(bytes);
      this.region = choice.region;
      this.regionOrigin = choice.origin;
      this.mapperOverride = mapperOv;
      this.regionOverride = regionOv;
    } catch (e) {
      this.showError(`„${name}“ konnte nicht gestartet werden: ${e instanceof Error ? e.message : String(e)}`);
      this.offerManualMapper(bytes, name);
      return false;
    }
    this.pending = null;
    this.clearError();
    this.halted = false;
    this.prefs = this.prefStore.get(this.romKey);
    const con = this.con as Console;
    this.pal = toTexelPalette(getPalette(this.region));
    const h = VIEWPORT[this.region].height;
    if (this.texels.length !== LINE_PIXELS * h) this.texels = new Uint32Array(LINE_PIXELS * h);
    this.audio.setSourceRate((CPU_HZ[this.region] * 3) / 114);
    this.audio.clear();
    this.rewind.clear();
    this.pacer.reset();
    this.framesRun = 0;
    const dbg = this.ensureDbg();
    dbg.setConsole(con);
    dbg.setBreakpoints(loadBreakpoints(this.romKey));
    this.setPaused(false);
    this.input.setAim(this.region, this.gunCurvature());
    this.applyControllers(true);
    $('overlay').hidden = true;
    for (const id of ['btnPause', 'btnRewind', 'btnExport', 'btnImport']) $<HTMLButtonElement>(id).disabled = false;
    this.updateRomInfo();
    void this.refreshSlots();
    this.gesture();
    if (o.remember !== false) void this.remember();
    $<HTMLCanvasElement>('screen').focus({ preventScroll: true });
    return true;
  }

  private async loadDemo(): Promise<void> {
    try {
      const res = await fetch(new URL('demo.a26', document.baseURI));
      const type = res.headers.get('content-type') ?? '';
      if (!res.ok || type.includes('text/html')) throw new Error('Datei nicht gefunden');
      this.loadRom(new Uint8Array(await res.arrayBuffer()), 'Demo (demo.a26)', { remember: false });
    } catch (e) {
      this.showError('Die Demo konnte nicht geladen werden: ' + (e instanceof Error ? e.message : String(e)));
    }
  }

  /** After a failed start: the mapper select now refers to the rejected file. */
  private offerManualMapper(bytes: Uint8Array, name: string): void {
    if (bytes === this.rom) return; // override of the running game failed, nothing new to offer
    this.pending = { bytes, name };
    const ms = $<HTMLSelectElement>('mapperSelect');
    ms.disabled = false;
    ms.options[0].textContent = `Von Hand wählen für „${name}“`;
    ms.value = 'auto';
  }

  private reloadWithOverrides(mapper: MapperType | 'auto', region: Region | 'auto'): void {
    if (!this.rom) return;
    const demo = this.romName.startsWith('Demo (');
    // On failure the old overrides stay and the selects snap back.
    if (!this.loadRom(this.rom, this.romName, { mapper, region, remember: !demo })) this.updateRomInfo();
  }

  private updateRomInfo(): void {
    const d = this.detected;
    if (!d || !this.rom || !this.con) return;
    $('romName').textContent = this.romName;
    const m = this.con.cart.type;
    const mapperNote = this.mapperOverride === 'auto' ? 'erkannt' : 'manuell';
    const regionNote = this.regionOrigin;
    const kb = this.rom.length / 1024;
    const banks = this.con.cart.bankCount;
    $('romMeta').textContent = `${Number.isInteger(kb) ? kb : kb.toFixed(1)} KB · Mapper ${m} (${mapperNote}) · ${this.region} (${regionNote}) · ${banks} ${banks === 1 ? 'Bank' : 'Banks'}`;
    const ms = $<HTMLSelectElement>('mapperSelect');
    ms.disabled = false;
    ms.options[0].textContent = d.mapper ? `Automatisch (erkannt: ${d.mapper})` : 'Automatisch (nicht erkannt)';
    ms.value = this.mapperOverride;
    const rs = $<HTMLSelectElement>('regionSelect');
    rs.disabled = false;
    const auto = resolveRegion('auto', this.romName, d.region);
    rs.options[0].textContent = `Automatisch (${auto.origin === 'erkannt' ? 'erkannt' : 'laut Dateiname'}: ${auto.region})`;
    rs.value = this.regionOverride;
    document.title = `${this.romName} – Atari 2600 Emulator`;
  }

  /** Selects in the settings dialog whose options come from code (controller types, TIA presets). */
  private populateDialogSelects(): void {
    for (const sel of document.querySelectorAll<HTMLSelectElement>('select[data-fill]')) {
      sel.textContent = '';
      if (sel.dataset.fill === 'controllers') for (const o of CONTROLLER_OPTIONS) sel.append(el('option', { value: o.id, title: o.desc }, o.label));
      else if (sel.dataset.fill === 'tia') for (const [id, label] of Object.entries(TIA_REVISIONS)) sel.append(el('option', { value: id }, label));
    }
  }

  private populateMapperSelect(): void {
    const ms = $<HTMLSelectElement>('mapperSelect');
    ms.append(el('option', { value: 'auto' }, 'Automatisch'));
    for (const g of MAPPER_GROUPS) {
      const og = el('optgroup', { label: g.label });
      for (const m of g.items) og.append(el('option', { value: m }, mapperOptionText(m)));
      ms.append(og);
    }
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

    if (this.input.rewinding && !this.settings.rewind && !this.rewindHint) {
      this.rewindHint = true;
      this.toast('Zurückspulen ist in den Einstellungen ausgeschaltet.');
    }
    if (!this.input.rewinding) { this.rewindHint = false; this.rewindEmptyShown = false; }
    if (this.input.rewinding && this.settings.rewind && !this.halted) {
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
    let r: ReturnType<Console['runFrame']>;
    try { r = con.runFrame(); } catch (e) { this.haltOnError(e); return false; }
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
    if (!state) {
      if (!this.rewindEmptyShown) { this.rewindEmptyShown = true; this.toast('Rückspul-Puffer ist leer.'); }
      return;
    }
    try {
      con.loadState(state);
      con.runFrame();
      this.audio.pump(con.tia.audio, true);
    } catch (e) {
      this.haltOnError(e);
      return;
    }
    this.showFrame(con);
    this.dbg?.update();
  }

  /** An exception from the core (for example an ARM program over its budget) stops the emulation once, with a readable message. */
  private haltOnError(e: unknown): void {
    this.halted = true;
    this.input.rewinding = false;
    this.wasRewinding = false;
    $('btnRewind').classList.remove('active');
    this.setPaused(true);
    this.showError(describeCoreError(e));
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
    try {
      switch (kind) {
        case 'clock': con.stepColorClock(); break;
        case 'cycle': con.stepCycle(); break;
        case 'instruction': con.stepInstruction(); break;
        case 'scanline': con.stepScanline(); break;
        case 'frame': if (con.runFrame() === 'breakpoint') this.toast('Breakpoint erreicht.'); break;
      }
    } catch (e) { this.haltOnError(e); return; }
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
        breakpointsChanged: (addrs) => { saveBreakpoints(this.romKey, addrs); },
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
        const err = this.audio.error;
        if (err && err !== this.lastAudioError) this.toast(err);
        this.lastAudioError = err ?? '';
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
      this.showError('Laden fehlgeschlagen: ' + describeStateError(e));
    }
  }

  private applyState(data: Uint8Array): void {
    const con = this.con;
    if (!con) return;
    con.loadState(data);
    this.halted = false;
    this.clearError();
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
      del.addEventListener('click', () => {
        void this.store.remove(this.romKey, slot).then(() => this.refreshSlots(), (e: unknown) => this.showError(e instanceof Error ? e.message : 'Löschen fehlgeschlagen.'));
      });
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
    const a = el('a', { href: url, download: stateFileName(this.romName) });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }

  private async importState(file: File): Promise<void> {
    if (!this.con) { this.showError('Bitte zuerst das passende ROM laden, dann den Spielstand importieren.'); return; }
    if (file.size > MAX_STATE_BYTES) { this.showError('Die Datei ist zu groß für einen Spielstand.'); return; }
    try {
      this.applyState(new Uint8Array(await file.arrayBuffer()));
      this.clearError();
      this.toast('Spielstand importiert.');
    } catch (e) {
      this.showError('Spielstand konnte nicht importiert werden: ' + describeStateError(e));
    }
  }

  // --- Settings ------------------------------------------------------------------
  private savePrefs(): void {
    if (this.romKey) this.prefStore.set(this.romKey, this.prefs);
  }

  private persist(): void {
    window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => { this.saveTimer = 0; saveSettings(this.settings); }, 200);
  }

  private flushSettings(): void {
    if (this.saveTimer) { window.clearTimeout(this.saveTimer); this.saveTimer = 0; saveSettings(this.settings); }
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
    this.input.setAim(this.region, this.gunCurvature());
    this.applyControllers();
    this.applyTia();
    this.inputState.color = s.color;
    this.inputState.difficultyA = [s.difficultyA[0], s.difficultyA[1]];
    const coarse = window.matchMedia?.('(pointer: coarse)').matches ?? false;
    const touchType = this.controllers()[s.touchPort];
    const touchUseful = touchType !== 'keypad' && touchType !== 'none' && touchType !== 'lightgun';
    $('touch').hidden = !(touchUseful && (s.touch === 'on' || (s.touch === 'auto' && coarse)));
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

  // --- Controllers and TIA ---------------------------------------------------------
  private controllers(): [ControllerType, ControllerType] {
    return effectiveControllers(this.settings.controllers, this.prefs.controllers);
  }

  /** Curvature the picture is really drawn with: the shader only warps in the WebGL CRT view. */
  private gunCurvature(): number {
    return this.renderer.backend === 'webgl2' && this.settings.crt ? this.settings.curvature : 0;
  }

  private effectiveTia(): TiaRevision { return this.prefs.tia ?? this.settings.tiaRevision; }

  /** Applies the revision to the running console (live). */
  private applyTia(): void {
    const tia = this.con?.tia as unknown as { revision: TiaRevision } | undefined;
    const rev = this.effectiveTia();
    if (tia && tia.revision !== rev) tia.revision = rev;
  }

  /** Hands the attached controllers to the input and updates everything that depends on them (only when they changed). */
  private applyControllers(force = false): void {
    const eff = this.controllers();
    const key = `${eff.join(',')}|${this.settings.controllers.join(',')}|${this.effectiveTia()}|${this.settings.tiaRevision}|${this.con ? 1 : 0}`;
    if (!force && key === this.ctlKey) return;
    this.ctlKey = key;
    this.input.setControllers(eff);
    this.refreshControllerUi(eff);
  }

  private refreshControllerUi(eff: [ControllerType, ControllerType]): void {
    const has = this.con !== null;
    // Quick choice in the module panel
    for (let p = 0; p < 2; p++) {
      const sel = $<HTMLSelectElement>(`ctlSelect${p}`);
      sel.textContent = '';
      sel.append(el('option', { value: 'default' }, `Voreinstellung (${controllerLabel(this.settings.controllers[p])})`));
      for (const o of CONTROLLER_OPTIONS) sel.append(el('option', { value: o.id, title: o.desc }, o.label));
      sel.value = this.prefs.controllers[p] ?? 'default';
      sel.disabled = !has;
    }
    const ts = $<HTMLSelectElement>('tiaSelect');
    ts.textContent = '';
    ts.append(el('option', { value: 'default' }, `Voreinstellung (${TIA_REVISIONS[this.settings.tiaRevision] ?? this.settings.tiaRevision})`));
    for (const [id, label] of Object.entries(TIA_REVISIONS)) ts.append(el('option', { value: id }, label));
    ts.value = this.prefs.tia ?? 'default';
    ts.disabled = !has;
    // Settings dialog: only what matters for the attached controllers (this module's and the defaults).
    const tokens = neededTokens([...eff, ...this.settings.controllers]);
    for (const n of document.querySelectorAll<HTMLElement>('[data-needs]')) n.hidden = !isNeeded(n.dataset.needs ?? '', tokens);
    this.refreshKeymapUi();
    this.refreshKeypads(eff);
    const kind = this.input.pointerKind;
    $('stage').dataset.aim = kind ?? '';
    $('stage').dataset.ctl = eff.join(' ');
  }

  /** Warns when keys are bound twice among controllers that are attached at the same time. */
  private refreshKeyConflict(): void {
    const c = findConflicts(this.settings.keymap, this.controllers());
    const box = $('keyConflict');
    box.hidden = c.length === 0;
    box.textContent = c.length === 0 ? '' : `Doppelt belegte Taste: ${c.slice(0, 3).map((x) => keyLabel(x.code)).join(', ')}. Beide Anschlüsse reagieren darauf. Unter Einstellungen > Tastenbelegung ändern.`;
  }

  private buildKeypads(): void {
    const box = $('keypads');
    box.textContent = '';
    for (let p = 0; p < 2; p++) {
      const side = p === 0 ? 'links' : 'rechts';
      const pad = el('div', { class: 'keypad', role: 'group', 'aria-label': `Tastenfeld ${side}`, 'data-port': p });
      KEYPAD_KEYS.forEach((k, i) => {
        const b = el('button', { type: 'button', class: 'kp-key', 'aria-label': `Tastenfeld ${side}: Taste ${k}`, 'data-key': i }, k);
        this.holdButton(b, (v) => { this.input.ui.keypad[p][i] = v; });
        pad.append(b);
      });
      box.append(pad);
    }
  }

  private refreshKeypads(eff: readonly ControllerType[]): void {
    const box = $('keypads');
    let any = false;
    box.querySelectorAll<HTMLElement>('.keypad').forEach((pad) => {
      const on = eff[Number(pad.dataset.port)] === 'keypad';
      pad.hidden = !on;
      any ||= on;
    });
    box.hidden = !any;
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
    this.refreshKeyConflict();
  }

  private bindSettingsDialog(): void {
    const dlg = $<HTMLDialogElement>('settings');
    $('btnSettings').addEventListener('click', () => { this.syncSettingsUi(); dlg.showModal(); });
    // Close only if press and release both happened on the backdrop (dragging a slider out of the dialog must not close it).
    let downOnBackdrop = false;
    dlg.addEventListener('pointerdown', (e) => { downOnBackdrop = e.target === dlg; });
    dlg.addEventListener('click', (e) => { if (e.target === dlg && downOnBackdrop) dlg.close(); downOnBackdrop = false; });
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
    const eff = this.controllers();
    const glob = this.settings.controllers;
    const shown = (g: ActionGroup): boolean => groupEnabled(g, eff) || groupEnabled(g, glob);
    const titles: Record<ActionGroup, string> = {
      global: 'Konsole und Emulator', stick0: 'Linker Anschluss: Richtung und Feuer', stick1: 'Rechter Anschluss: Richtung und Feuer',
      keypad0: 'Tastenfeld links', keypad1: 'Tastenfeld rechts',
    };
    let last: ActionGroup | null = null;
    for (const a of ACTIONS) {
      const g = actionGroup(a.id);
      if (!shown(g)) continue;
      if (g !== last) { box.append(el('h3', { class: 'keygroup' }, titles[g])); last = g; }
      const b = el('button', { type: 'button', class: 'keybtn', 'aria-label': `${a.label}: Taste ändern` },
        this.settings.keymap[a.id].map(keyLabel).join(' / ') || '–');
      b.addEventListener('click', () => {
        b.textContent = 'Taste drücken …';
        this.input.capture = (code) => {
          if (code !== 'Escape') this.settings.keymap = bindKey(this.settings.keymap, a.id, code, this.controllers());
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
    $('btnFull').addEventListener('click', () => { void this.fs?.toggle().then((m) => { if (m) this.toast(m); }); });
    $('btnExport').addEventListener('click', () => this.exportState());
    const stateIn = $<HTMLInputElement>('stateInput');
    $('btnImport').addEventListener('click', () => stateIn.click());
    stateIn.addEventListener('change', () => { const f = stateIn.files?.[0]; stateIn.value = ''; if (f) void this.importState(f); });

    $<HTMLSelectElement>('mapperSelect').addEventListener('change', (e) => {
      const mapper = (e.target as HTMLSelectElement).value as MapperType | 'auto';
      if (this.pending) this.loadRom(this.pending.bytes, this.pending.name, { mapper });
      else this.reloadWithOverrides(mapper, this.regionOverride);
    });
    $<HTMLSelectElement>('regionSelect').addEventListener('change', (e) => {
      this.reloadWithOverrides(this.mapperOverride, (e.target as HTMLSelectElement).value as Region | 'auto');
    });

    for (const p of [0, 1] as const) {
      $<HTMLSelectElement>(`ctlSelect${p}`).addEventListener('change', (e) => {
        const v = (e.target as HTMLSelectElement).value;
        this.prefs.controllers[p] = v === 'default' ? null : (v as ControllerType);
        this.savePrefs();
        this.applyControllers();
        this.syncSettingsUi();
        const c = this.controllers()[p];
        this.toast(`${p === 0 ? 'Links' : 'Rechts'}: ${controllerLabel(c)}${isRelativeMouse(c) && !this.settings.pointerLock ? ' (Tipp: Mauszeiger einfangen in den Einstellungen)' : ''}`);
      });
    }
    $<HTMLSelectElement>('tiaSelect').addEventListener('change', (e) => {
      const v = (e.target as HTMLSelectElement).value;
      this.prefs.tia = v === 'default' ? null : (v as TiaRevision);
      this.savePrefs();
      this.applyTia();
      this.applyControllers();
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
      if (!e.dataTransfer?.types.includes('Files')) return;
      e.preventDefault();
      depth = 0;
      body.classList.remove('dragging');
      const f = e.dataTransfer?.files?.[0];
      if (f) void this.loadFile(f);
    });
    this.fs = new FullscreenController(document, $('screenArea'), () => {
      $('btnFull').textContent = this.fs?.active ? 'Vollbild beenden' : 'Vollbild';
      this.renderer.setAvailable($('stage').clientWidth, $('stage').clientHeight);
      $<HTMLCanvasElement>('screen').focus({ preventScroll: true });
    });
    this.bindRecents();
  }

  /** Momentary control: held while pointer or Enter/Space is down. */
  private holdButton(b: HTMLElement, set: (v: boolean) => void): void {
    const apply = (v: boolean): void => {
      set(v);
      b.classList.toggle('active', v);
      if (b.hasAttribute('aria-pressed')) b.setAttribute('aria-pressed', String(v));
    };
    b.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      try { b.setPointerCapture(e.pointerId); } catch { /* pointer already gone */ }
      apply(true);
      this.gesture();
    });
    b.addEventListener('contextmenu', (e) => e.preventDefault());
    for (const t of ['pointerup', 'pointercancel', 'lostpointercapture']) b.addEventListener(t, () => apply(false));
    b.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); apply(true); } });
    b.addEventListener('keyup', (e) => { if (e.key === 'Enter' || e.key === ' ') apply(false); });
    b.addEventListener('blur', () => apply(false));
  }

  // --- Recently played ----------------------------------------------------------
  private async remember(): Promise<void> {
    if (!this.rom || !this.con) return;
    await this.library.remember({
      key: this.romKey, name: this.romName, size: this.rom.length, bytes: this.rom,
      mapper: this.mapperOverride, region: this.regionOverride, lastUsed: Date.now(),
    });
    await this.refreshRecents();
  }

  private async refreshRecents(): Promise<void> {
    this.recents = await this.library.list();
    this.renderRecents();
  }

  private playRecent(r: RecentRom): void {
    this.loadRom(r.bytes, r.name, { mapper: r.mapper, region: r.region });
  }

  private renderRecents(): void {
    const list = $('recentList');
    list.textContent = '';
    const usable = this.library.available;
    $('recentNote').textContent = usable
      ? 'Die Module bleiben nur in diesem Browser gespeichert (IndexedDB) und werden nicht hochgeladen.'
      : 'In diesem Browser kann die Liste nicht gespeichert werden (zum Beispiel im privaten Modus). Spielen funktioniert trotzdem.';
    $<HTMLButtonElement>('btnRecentClear').hidden = this.recents.length === 0;
    for (const r of this.recents) {
      const play = el('button', { type: 'button', class: 'recent-play', 'aria-label': `${r.name} laden` }, r.name);
      play.addEventListener('click', () => this.playRecent(r));
      const del = el('button', { type: 'button', class: 'btn small', 'aria-label': `${r.name} aus der Liste entfernen` }, 'Entfernen');
      del.addEventListener('click', () => { void this.library.remove(r.key).then(() => this.refreshRecents()); });
      const kb = r.size / 1024;
      const meta = `${Number.isInteger(kb) ? kb : kb.toFixed(1)} KB${r.region !== 'auto' ? ` · ${r.region}` : ''}${r.mapper !== 'auto' ? ` · ${r.mapper}` : ''} · ${new Date(r.lastUsed).toLocaleDateString('de-DE')}`;
      list.append(el('li', { class: 'recent-row' }, el('div', { class: 'recent-info' }, play, el('span', { class: 'muted' }, meta)), del));
    }
    const cont = $<HTMLButtonElement>('btnContinue');
    const first = this.recents[0];
    cont.hidden = !first || this.con !== null;
    if (first) cont.textContent = `Weiterspielen: ${first.name}`;
  }

  private bindRecents(): void {
    $('btnContinue').addEventListener('click', () => { const r = this.recents[0]; if (r) this.playRecent(r); });
    $('btnRecentClear').addEventListener('click', () => {
      void this.library.clear().then(() => this.refreshRecents());
    });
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
