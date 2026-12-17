import { LINE_PIXELS } from '../core/types';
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

const FRAG = `#version 300 es
precision highp float;
uniform sampler2D uTex;
uniform vec2 uSrc;
uniform float uCrt;
uniform float uScan;
uniform float uMask;
uniform float uCurve;
in vec2 vUv;
out vec4 outColor;
void main() {
  vec2 uv = vUv;
  float edge = 1.0;
  vec3 col;
  if (uCrt > 0.5) {
    vec2 c = uv * 2.0 - 1.0;
    c *= 1.0 + uCurve * vec2(c.y * c.y, c.x * c.x);
    uv = c * 0.5 + 0.5;
    vec2 d = min(uv, 1.0 - uv);
    edge = smoothstep(0.0, 0.006, min(d.x, d.y));
    float y = uv.y * uSrc.y;
    float f = fract(y);
    vec2 suv = vec2(uv.x, (floor(y) + 0.5) / uSrc.y);
    col = texture(uTex, suv).rgb;
    float beam = 0.5 + 0.5 * cos((f - 0.5) * 6.2831853);
    beam = pow(beam, 0.7);
    col *= mix(1.0, beam, uScan) * (1.0 + uScan * 0.3);
    float t = mod(floor(gl_FragCoord.x), 3.0);
    vec3 m = vec3(t < 0.5 ? 1.0 : 0.0, (t > 0.5 && t < 1.5) ? 1.0 : 0.0, t > 1.5 ? 1.0 : 0.0);
    col *= (1.0 - uMask) + uMask * 3.0 * m;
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
      for (const n of ['uTex', 'uSrc', 'uCrt', 'uScan', 'uMask', 'uCurve']) this.uni[n] = gl.getUniformLocation(p, n);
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

  private layout(): void {
    const dpr = window.devicePixelRatio || 1;
    const fit = fitPicture(this.avail.w, this.avail.h, this.srcH, this.opts.sharp && !this.opts.crt, dpr);
    if (this.canvas.width !== fit.pxW || this.canvas.height !== fit.pxH) {
      this.canvas.width = fit.pxW;
      this.canvas.height = fit.pxH;
    }
    this.canvas.style.width = `${fit.cssW}px`;
    this.canvas.style.height = `${fit.cssH}px`;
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
      gl.uniform1f(this.uni.uMask, this.opts.mask);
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
      const rh = H / this.srcH;
      ctx.fillStyle = `rgba(0,0,0,${(this.opts.scanlines * 0.6).toFixed(3)})`;
      for (let y = 0; y < this.srcH; y++) ctx.fillRect(0, y * rh + rh * 0.62, W, rh * 0.38);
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
