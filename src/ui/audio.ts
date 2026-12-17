
const workletUrl = new URL('./audio-worklet.js', import.meta.url).href;

/** Minimal shape of Tia.audio that we use (keeps this file independent of core class details). */
export interface SampleSource { drain(target: Float32Array): number }

export class AudioEngine {
  private ctx: AudioContext | null = null;
  private node: AudioWorkletNode | null = null;
  private gain: GainNode | null = null;
  private scratch = new Float32Array(8192);
  private srcRate = 31399.5;
  private volume = 0.7;
  private muted = false;
  private loading: Promise<void> | null = null;
  private attempts = 0;
  /** Buffered audio in ms as last reported by the worklet. */
  bufferedMs = 0;
  error: string | null = null;
  onStateChange: (() => void) | null = null;

  get supported(): boolean { return typeof AudioContext !== 'undefined' && typeof AudioWorkletNode !== 'undefined'; }
  get running(): boolean { return this.ctx?.state === 'running'; }
  get started(): boolean { return this.ctx !== null; }

  /** Must be called from a user gesture the first time. */
  async start(): Promise<void> {
    if (!this.supported) { this.error = 'Dieser Browser unterstützt AudioWorklet nicht; Ton ist deaktiviert.'; return; }
    if (this.ctx) {
      if (this.ctx.state === 'suspended') await this.ctx.resume().catch(() => undefined);
      return;
    }
    if (this.attempts >= 3 && !this.loading) return; // gave up: no endless retries (and error toasts) on every click
    if (!this.loading) { this.attempts++; this.loading = this.init(); }
    await this.loading;
  }

  private async init(): Promise<void> {
    try {
      const ctx = new AudioContext({ latencyHint: 'interactive' });
      this.ctx = ctx;
      ctx.onstatechange = () => this.onStateChange?.();
      // Safari only allows resume() inside the user gesture, which is over after the first await below.
      void ctx.resume().catch(() => undefined);
      await ctx.audioWorklet.addModule(workletUrl);
      const node = new AudioWorkletNode(ctx, 'a26-audio', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2] });
      node.port.onmessage = (e: MessageEvent) => { if (typeof e.data?.fill === 'number') this.bufferedMs = e.data.fill; };
      const gain = ctx.createGain();
      node.connect(gain).connect(ctx.destination);
      this.node = node;
      this.gain = gain;
      this.applyGain();
      this.setSourceRate(this.srcRate);
      await ctx.resume().catch(() => undefined);
      this.onStateChange?.();
    } catch (e) {
      this.error = 'Ton konnte nicht gestartet werden: ' + (e instanceof Error ? e.message : String(e));
      this.ctx?.close().catch(() => undefined);
      this.ctx = null;
      this.node = null;
      this.loading = null;
      return;
    }
    this.error = null;
  }

  setSourceRate(hz: number): void {
    this.srcRate = hz;
    this.node?.port.postMessage({ type: 'config', srcRate: hz, targetMs: 50 });
  }

  setVolume(v: number, muted: boolean): void {
    this.volume = v;
    this.muted = muted;
    this.applyGain();
  }

  private applyGain(): void {
    if (this.gain && this.ctx) this.gain.gain.setTargetAtTime(this.muted ? 0 : this.volume * this.volume, this.ctx.currentTime, 0.015);
  }

  /** Moves the samples the TIA produced since the last call to the worklet; `discard` throws them away. */
  pump(src: SampleSource, discard: boolean): void {
    for (;;) {
      const n = src.drain(this.scratch);
      if (n <= 0) break;
      if (!discard && this.node && this.running) {
        const copy = this.scratch.slice(0, n);
        this.node.port.postMessage({ type: 'samples', data: copy }, [copy.buffer]);
      }
      if (n < this.scratch.length) break;
    }
  }

  clear(): void { this.node?.port.postMessage({ type: 'clear' }); }

  async suspend(): Promise<void> { if (this.ctx?.state === 'running') await this.ctx.suspend().catch(() => undefined); }
  async resume(): Promise<void> {
    if (this.ctx?.state === 'suspended') { this.clear(); await this.ctx.resume().catch(() => undefined); }
  }
}
