import { LINE_PIXELS } from '../core/types';
import {
  BEAM_MEAN, CRT_EXPOSURE, SCAN_FADE_HI, SCAN_FADE_LO, bandFade, maskAmount, maskPitch,
} from './crt-math';
import { blendPhosphor, fitPicture } from './video-convert';

export interface RenderOptions {
  sharp: boolean;
  crt: boolean;
  scanlines: number;
  mask: number;
  curvature: number;
  phosphor: number;
}

const VERT = `#version 300 es
out vec2 vUv;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  vUv = vec2(p.x, 1.0 - p.y);
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const f = (n: number): string => (Number.isInteger(n) ? n.toFixed(1) : String(n));

/** GLSL mirror of crt-math.ts; the constants are shared so shader and tests cannot drift apart. */
const FRAG = `#version 300 es
precision highp float;
uniform sampler2D uTex;
uniform vec2 uSrc;
uniform float uCrt;
uniform float uScan;
uniform float uMaskAmt;
uniform float uPitch;
uniform float uCurve;
in vec2 vUv;
out vec4 outColor;

const float PI = 3.14159265;
const float SCAN_LO = ${f(SCAN_FADE_LO)};
const float SCAN_HI = ${f(SCAN_FADE_HI)};
const float BEAM_MEAN = ${f(BEAM_MEAN)};
const float EXPOSURE = ${f(CRT_EXPOSURE)};

float sinc(float x) { float a = PI * x; return a < 1e-4 ? 1.0 : sin(a) / a; }

// scanlineGain(): beam profile integrated over the pixel footprint of w rows, faded at Nyquist.
float scanGain(float y, float w) {
  float amp = uScan * smoothstep(SCAN_LO, SCAN_HI, 1.0 / max(w, 1e-4));
  float t = 2.0 * PI * (fract(y) - 0.5);
  float beam = BEAM_MEAN + 0.5 * cos(t) * sinc(w) + 0.125 * cos(2.0 * t) * sinc(2.0 * w);
  return (1.0 - amp + amp * beam) / (1.0 - amp * (1.0 - BEAM_MEAN)) * EXPOSURE;
}

// sharpBilinear(): sample position for a LINEAR sampler, per axis.
vec2 sharpBilinear(vec2 p, vec2 w) {
  w = clamp(w, 1e-4, 1.0);
  vec2 b = floor(p + 0.5);
  vec2 wr = clamp((p - b) / w + 0.5, 0.0, 1.0);
  return b - 0.5 + wr;
}

void main() {
  vec2 uv = vUv;
  float edge = 1.0;
  vec3 col;
  if (uCrt > 0.5) {
    vec2 c = uv * 2.0 - 1.0;
    c *= 1.0 + uCurve * vec2(c.y * c.y, c.x * c.x);
    uv = c * 0.5 + 0.5;
    vec2 d = min(uv, 1.0 - uv);
    vec2 fw = max(fwidth(uv), 1e-5);
    edge = clamp(min(d.x / fw.x, d.y / fw.y) + 0.5, 0.0, 1.0);
    vec2 p = uv * uSrc;
    vec2 w = fwidth(p);
    col = texture(uTex, sharpBilinear(p, w) / uSrc).rgb;
    col *= scanGain(p.y, w.y);
    // maskGain(): whole-pixel triad, mean 1, strength already faded by size on the CPU side.
    float t = mod(floor(gl_FragCoord.x), uPitch);
    float stripe = floor(t * 3.0 / uPitch);
    vec3 m = vec3(stripe < 0.5 ? 1.0 : 0.0, (stripe > 0.5 && stripe < 1.5) ? 1.0 : 0.0, stripe > 1.5 ? 1.0 : 0.0);
    col *= (1.0 - uMaskAmt) + uMaskAmt * 3.0 * m;
  } else {
    col = texture(uTex, uv).rgb;
  }
  outColor = vec4(col * edge, 1.0);
}`;

export class Renderer {
  readonly backend: 'webgl2' | 'canvas2d';
  private gl: WebGL2RenderingContext | null = null;
  private ctx2d: CanvasRenderingContext2D | null = null;
  private prog: WebGLProgram | null = null;
  private tex: WebGLTexture | null = null;
  private uni: Record<string, WebGLUniformLocation | null> = {};
  private off: HTMLCanvasElement | null = null;
  private offCtx: CanvasRenderingContext2D | null = null;
  private texW = 0;
  private texH = 0;
  private acc = new Uint32Array(0);
  private srcH = 216;
  private opts: RenderOptions = { sharp: false, crt: true, scanlines: 0.35, mask: 0.15, curvature: 0.04, phosphor: 0.3 };
  private avail = { w: 320, h: 240 };
  private hasFrame = false;
  private cssW = 0;
  private cssH = 0;
  /** True once the browser reported devicePixelContentBoxSize (exact device pixels). */
  exact = false;
  private snap: { cssW: number; cssH: number; dpr: number; pxW: number; pxH: number } | null = null;
  onBackendNote: ((msg: string) => void) | null = null;

  constructor(private readonly canvas: HTMLCanvasElement, forceFallback = false) {
    const gl = forceFallback ? null : canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, stencil: false, powerPreference: 'low-power' });
    if (gl && this.initGL(gl)) {
      this.backend = 'webgl2';
      canvas.addEventListener('webglcontextlost', (e) => e.preventDefault());
      canvas.addEventListener('webglcontextrestored', () => {
        if (this.gl && this.initGL(this.gl)) { this.texW = 0; this.texH = 0; this.uploadAndDraw(); }
      });
    } else {
      this.backend = 'canvas2d';
      this.ctx2d = canvas.getContext('2d', { alpha: false });
    }
    this.observeDevicePixels();
  }

  private initGL(gl: WebGL2RenderingContext): boolean {
    try {
      const mk = (type: number, src: string): WebGLShader => {
        const s = gl.createShader(type) as WebGLShader;
        gl.shaderSource(s, src);
        gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? 'shader');
        return s;
      };
      const p = gl.createProgram() as WebGLProgram;
      gl.attachShader(p, mk(gl.VERTEX_SHADER, VERT));
      gl.attachShader(p, mk(gl.FRAGMENT_SHADER, FRAG));
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) ?? 'link');
      this.prog = p;
      for (const n of ['uTex', 'uSrc', 'uCrt', 'uScan', 'uMaskAmt', 'uPitch', 'uCurve']) this.uni[n] = gl.getUniformLocation(p, n);
      this.tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, this.tex);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      gl.useProgram(p);
      gl.uniform1i(this.uni.uTex, 0);
      this.gl = gl;
      return true;
    } catch {
      this.gl = null;
      return false;
    }
  }

  setOptions(o: RenderOptions): void {
    this.opts = { ...o };
    if (this.gl) this.applyFilter();
    this.layout();
    this.redraw();
  }

  private applyFilter(): void {
    const gl = this.gl;
    if (!gl) return;
    const f = this.opts.crt || !this.opts.sharp ? gl.LINEAR : gl.NEAREST;
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, f);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, f);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  /** Available space in CSS pixels; the picture is fitted at 4:3. */
  setAvailable(w: number, h: number): void {
    this.avail = { w, h };
    this.layout();
    this.redraw();
  }

  /**
   * Sizes the canvas so that its backing store has exactly one pixel per device pixel. Any CSS
   * rescaling of the canvas would resample the carefully band-limited picture and bring the moiré back.
   */
  private layout(): void {
    const dpr = window.devicePixelRatio || 1;
    const fit = fitPicture(this.avail.w, this.avail.h, this.srcH, this.opts.sharp && !this.opts.crt, dpr);
    let pxW = fit.pxW, pxH = fit.pxH;
    const s = this.snap;
    // The browser reported how many device pixels it really gives this CSS size (fractional zoom levels).
    if (s && s.cssW === fit.cssW && s.cssH === fit.cssH && s.dpr === dpr) { pxW = s.pxW; pxH = s.pxH; }
    this.cssW = fit.cssW;
    this.cssH = fit.cssH;
    if (this.canvas.width !== pxW || this.canvas.height !== pxH) {
      this.canvas.width = pxW;
      this.canvas.height = pxH;
    }
    this.canvas.style.width = `${fit.cssW}px`;
    this.canvas.style.height = `${fit.cssH}px`;
  }

  /** Reaction of the ResizeObserver on the canvas: adopt the size the browser really allots in device pixels. */
  private onCanvasResize(entry: ResizeObserverEntry): void {
    let w = 0, h = 0;
    const dp = (entry as ResizeObserverEntry & { devicePixelContentBoxSize?: readonly ResizeObserverSize[] }).devicePixelContentBoxSize;
    if (dp && dp.length > 0) { w = dp[0].inlineSize; h = dp[0].blockSize; this.exact = true; }
    else {
      // Safari has no devicePixelContentBox: derive the device size from the CSS size and the current ratio.
      const cb = entry.contentBoxSize?.[0];
      const dpr = window.devicePixelRatio || 1;
      w = Math.round((cb ? cb.inlineSize : entry.contentRect.width) * dpr);
      h = Math.round((cb ? cb.blockSize : entry.contentRect.height) * dpr);
    }
    if (w < 1 || h < 1 || !this.cssW) return;
    if (Math.abs(w - this.canvas.width) > 3 || Math.abs(h - this.canvas.height) > 3) return; // stale, mid-layout
    if (w === this.canvas.width && h === this.canvas.height) return;
    this.snap = { cssW: this.cssW, cssH: this.cssH, dpr: window.devicePixelRatio || 1, pxW: w, pxH: h };
    this.layout();
    this.redraw();
  }

  /** Observes the canvas (device-pixel box where available) and the devicePixelRatio (page zoom, moving between screens). */
  private observeDevicePixels(): void {
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver((entries) => { for (const e of entries) this.onCanvasResize(e); });
      try { ro.observe(this.canvas, { box: 'device-pixel-content-box' }); } catch { ro.observe(this.canvas); }
    }
    this.watchDpr();
  }

  private watchDpr(): void {
    if (typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    const changed = (): void => {
      if (mq.removeEventListener) mq.removeEventListener('change', changed); else mq.removeListener?.(changed);
      this.snap = null;
      this.layout();
      this.redraw();
      this.watchDpr();
    };
    if (mq.addEventListener) mq.addEventListener('change', changed); else mq.addListener?.(changed);
  }

  /** Texels of the current picture (after phosphor), LINE_PIXELS * height. */
  get texels(): Uint32Array { return this.acc; }
  get height(): number { return this.srcH; }

  /** Shows a picture. `blend` applies phosphor persistence; false resets the history (paused debugger views). */
  present(cur: Uint32Array, height: number, blend: boolean): void {
    if (height !== this.srcH || this.acc.length !== cur.length) {
      this.srcH = height;
      this.acc = new Uint32Array(cur.length);
      this.acc.set(cur);
      this.layout();
    } else if (blend && this.opts.phosphor > 0.01 && this.hasFrame) {
      blendPhosphor(cur, this.acc, this.opts.phosphor);
    } else {
      this.acc.set(cur);
    }
    this.hasFrame = true;
    this.uploadAndDraw();
  }

  redraw(): void { if (this.hasFrame) this.uploadAndDraw(); }

  private uploadAndDraw(): void {
    const gl = this.gl;
    if (gl && this.prog) {
      if (gl.isContextLost()) return;
      const bytes = new Uint8Array(this.acc.buffer, this.acc.byteOffset, this.acc.byteLength);
      gl.bindTexture(gl.TEXTURE_2D, this.tex);
      if (this.texW !== LINE_PIXELS || this.texH !== this.srcH) {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, LINE_PIXELS, this.srcH, 0, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
        this.texW = LINE_PIXELS;
        this.texH = this.srcH;
        this.applyFilter();
      } else {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, LINE_PIXELS, this.srcH, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
      }
      gl.viewport(0, 0, this.canvas.width, this.canvas.height);
      gl.useProgram(this.prog);
      gl.uniform2f(this.uni.uSrc, LINE_PIXELS, this.srcH);
      gl.uniform1f(this.uni.uCrt, this.opts.crt ? 1 : 0);
      gl.uniform1f(this.uni.uScan, this.opts.scanlines);
      const ppt = this.canvas.width / LINE_PIXELS;
      gl.uniform1f(this.uni.uMaskAmt, maskAmount(this.opts.mask, ppt));
      gl.uniform1f(this.uni.uPitch, maskPitch(ppt));
      gl.uniform1f(this.uni.uCurve, this.opts.curvature);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      return;
    }
    this.draw2d();
  }

  private draw2d(): void {
    const ctx = this.ctx2d;
    if (!ctx) return;
    if (!this.off || this.off.height !== this.srcH) {
      this.off = document.createElement('canvas');
      this.off.width = LINE_PIXELS;
      this.off.height = this.srcH;
      this.offCtx = this.off.getContext('2d');
    }
    if (!this.offCtx) return;
    const img = new ImageData(new Uint8ClampedArray(this.acc.buffer.slice(this.acc.byteOffset, this.acc.byteOffset + this.acc.byteLength)), LINE_PIXELS, this.srcH);
    this.offCtx.putImageData(img, 0, 0);
    const W = this.canvas.width, H = this.canvas.height;
    ctx.imageSmoothingEnabled = !this.opts.sharp || this.opts.crt;
    ctx.drawImage(this.off, 0, 0, W, H);
    if (this.opts.crt && this.opts.scanlines > 0) {
      // Same Nyquist fade as the shader, and whole-pixel bars so the bars do not beat against the pixel grid.
      const rh = H / this.srcH;
      const a = this.opts.scanlines * 0.6 * bandFade(rh, SCAN_FADE_LO, SCAN_FADE_HI);
      if (a > 0.004) {
        ctx.fillStyle = `rgba(0,0,0,${a.toFixed(3)})`;
        for (let y = 0; y < this.srcH; y++) {
          const y0 = Math.round(y * rh + rh * 0.62), y1 = Math.round((y + 1) * rh);
          if (y1 > y0) ctx.fillRect(0, y0, W, y1 - y0);
        }
      }
    }
  }

  /** Small JPEG data URL of the current picture (savestate thumbnail). */
  thumbnail(): string {
    if (!this.hasFrame) return '';
    try {
      const c = document.createElement('canvas');
      c.width = LINE_PIXELS;
      c.height = this.srcH;
      const x = c.getContext('2d');
      if (!x) return '';
      x.putImageData(new ImageData(new Uint8ClampedArray(this.acc.buffer.slice(this.acc.byteOffset, this.acc.byteOffset + this.acc.byteLength)), LINE_PIXELS, this.srcH), 0, 0);
      return c.toDataURL('image/jpeg', 0.7);
    } catch {
      return '';
    }
  }
}
