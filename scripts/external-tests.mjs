// Runs external accuracy tests that are not part of this repository (tests/external is git-ignored):
//   sst/NN.part      first bytes of SingleStepTests/65x02 6502/v1/NN.json (per-cycle bus traces)
//   missingno/...    prebuilt ROMs of ajoneil/missingno-vcs-tests (self tests and reference images)
// Usage: node scripts/external-tests.mjs [sst|vcs] [filter]
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { inflateSync } from 'node:zlib';
import { runnerImport } from 'vite';

const root = resolve(import.meta.dirname, '..');
const ext = join(root, 'tests/external');
const load = async (file) => (await runnerImport(join(root, file), { root, configFile: false })).module;
const [, , which = 'all', filter = ''] = process.argv;
let failed = 0;

if (which !== 'vcs' && existsSync(join(ext, 'sst'))) {
  const { Cpu6507 } = await load('src/core/cpu.ts');
  const bad = {};
  let total = 0;
  for (const file of readdirSync(join(ext, 'sst')).filter((f) => f.endsWith('.part') && f.startsWith(filter))) {
    const text = readFileSync(join(ext, 'sst', file), 'utf8');
    for (const line of text.split('\n')) {
      let t;
      try { t = JSON.parse(line.trim().replace(/,$/, '')); } catch { continue; }
      if (!t?.cycles) continue;
      total++;
      const mem = new Map(t.initial.ram);
      const log = [];
      const cpu = new Cpu6507({
        read: (a) => { const v = mem.get(a & 0xffff) ?? 0; log.push([a & 0xffff, v, 'read']); return v; },
        write: (a, v) => { mem.set(a & 0xffff, v); log.push([a & 0xffff, v, 'write']); },
      });
      cpu.reset();
      while (!cpu.atInstructionStart) cpu.tick(true);
      const i = t.initial;
      cpu.pc = i.pc; cpu.sp = i.s; cpu.a = i.a; cpu.x = i.x; cpu.y = i.y; cpu.p = i.p;
      log.length = 0;
      for (let n = 0; n < 12; n++) { cpu.tick(true); if (cpu.atInstructionStart || cpu.jammed) break; }
      const f = t.final;
      const problems = [];
      const jam = cpu.jammed;
      if (!jam && cpu.pc !== f.pc) problems.push(`pc ${cpu.pc} statt ${f.pc}`);
      for (const [k, v] of [['sp', f.s], ['a', f.a], ['x', f.x], ['y', f.y]]) if (cpu[k] !== v) problems.push(`${k} ${cpu[k]} statt ${v}`);
      if ((cpu.p | 0x30) !== (f.p | 0x30)) problems.push(`p ${(cpu.p | 0x30).toString(2)} statt ${(f.p | 0x30).toString(2)}`);
      for (const [a, v] of f.ram) if ((mem.get(a) ?? 0) !== v) problems.push(`ram[${a}] ${mem.get(a)} statt ${v}`);
      if (!jam && JSON.stringify(log) !== JSON.stringify(t.cycles)) problems.push(`bus ${JSON.stringify(log)} statt ${JSON.stringify(t.cycles)}`);
      if (problems.length) (bad[file.slice(0, 2)] ??= []).push(`${t.name}: ${problems.join('; ')}`);
    }
  }
  console.log(`SingleStepTests: ${total} Fälle, Opcodes mit Abweichung: ${Object.keys(bad).length}`);
  for (const [op, list] of Object.entries(bad)) console.log(`  $${op}: ${list.length}x, z. B. ${list[0]}`);
  failed += Object.keys(bad).length;
}

/** Minimal PNG reader (8 bit grey/RGB/RGBA/palette, 1-8 bit palette, not interlaced). Returns 0xRRGGBB pixels. */
function readPng(path) {
  const b = readFileSync(path);
  let p = 8, w = 0, h = 0, depth = 0, type = 0, plte = null;
  const idat = [];
  while (p < b.length) {
    const len = b.readUInt32BE(p);
    const id = b.toString('latin1', p + 4, p + 8);
    const d = b.subarray(p + 8, p + 8 + len);
    if (id === 'IHDR') { w = d.readUInt32BE(0); h = d.readUInt32BE(4); depth = d[8]; type = d[9]; }
    else if (id === 'PLTE') plte = d;
    else if (id === 'IDAT') idat.push(d);
    p += 12 + len;
  }
  const ch = { 0: 1, 2: 3, 3: 1, 6: 4 }[type];
  const bpp = Math.max(1, (ch * depth) >> 3);
  const stride = Math.ceil((w * ch * depth) / 8);
  const raw = inflateSync(Buffer.concat(idat));
  const out = new Uint32Array(w * h);
  let prev = new Uint8Array(stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    const line = Uint8Array.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? line[x - bpp] : 0, u = prev[x], c = x >= bpp ? prev[x - bpp] : 0;
      let add = 0;
      if (f === 1) add = a;
      else if (f === 2) add = u;
      else if (f === 3) add = (a + u) >> 1;
      else if (f === 4) { const q = a + u - c, pa = Math.abs(q - a), pb = Math.abs(q - u), pc = Math.abs(q - c); add = pa <= pb && pa <= pc ? a : pb <= pc ? u : c; }
      line[x] = line[x] + add;
    }
    for (let x = 0; x < w; x++) {
      let v;
      if (type === 3 || type === 0) {
        const s = depth === 8 ? line[x] : (line[(x * depth) >> 3] >> (8 - depth - ((x * depth) & 7))) & ((1 << depth) - 1);
        v = type === 3 ? (plte[s * 3] << 16) | (plte[s * 3 + 1] << 8) | plte[s * 3 + 2] : s * 0x010101;
      } else v = (line[x * ch] << 16) | (line[x * ch + 1] << 8) | line[x * ch + 2];
      out[y * w + x] = v;
    }
    prev = line;
  }
  return { w, h, px: out };
}

const roms = join(ext, 'missingno-roms');
if (which !== 'sst' && existsSync(roms)) {
  const { Console } = await load('src/core/console.ts');
  const { getPalette } = await load('src/core/palette.ts');
  const files = readdirSync(roms, { recursive: true }).map((f) => String(f).replaceAll('\\', '/')).filter((f) => f.endsWith('.a26') && f.includes(filter)).sort();
  let pass = 0;
  const problems = [];
  const byHand = new Set();
  const { detectMapper } = await load('src/core/cart/index.ts');
  for (const file of files) {
    const path = join(roms, file);
    const region = /_pal\.a26$/.test(file) ? 'PAL' : /_secam\.a26$/.test(file) ? 'SECAM' : 'NTSC';
    let c;
    try {
      const rom = new Uint8Array(readFileSync(path));
      // Some boards have no reliable signature and must be selected by hand: the source names the mapper.
      const asm = join(ext, 'suite/roms', file.replace(/_(ntsc|pal|secam)\.a26$/, '.asm'));
      const mapper = existsSync(asm) ? /^; mapper: (\S+)/m.exec(readFileSync(asm, 'utf8'))?.[1] : undefined;
      let found = '-';
      try { found = detectMapper(rom); } catch { /* not recognised */ }
      if (mapper && found !== mapper) byHand.add(`${mapper} (erkannt: ${found})`);
      c = new Console(rom, { region, mapper });
      for (let i = 0; i < 60; i++) c.runFrame();
    } catch (e) { problems.push(`${file}: ${e.message}`); continue; }
    const png = path.replace(/\.a26$/, '.png');
    if (existsSync(png)) {
      const ref = readPng(png);
      const palette = getPalette(region);
      // The palette differs between emulators: compare structure via a consistent colour mapping.
      const best = { diff: Infinity };
      for (let off = -4; off <= 4; off++) {
        const map = new Map(), back = new Map();
        let diff = 0, first = '';
        for (let y = 0; y < ref.h; y++) for (let x = 0; x < 160; x++) {
          const row = y + off;
          const v = palette[row < 0 ? 0 : c.frame.pixels[row * 160 + x] >> 1];
          const r = ref.px[y * ref.w + x];
          if (!map.has(v) && !back.has(r)) { map.set(v, r); back.set(r, v); }
          if (map.get(v) !== r) { diff++; first ||= `Zeile ${y}, Pixel ${x}`; }
        }
        if (diff < best.diff) Object.assign(best, { diff, off, first });
      }
      if (best.diff === 0) pass++;
      else problems.push(`${file}: Bild weicht in ${best.diff} Pixeln ab (zuerst ${best.first}, Versatz ${best.off}, Mapper ${c.cart.type})`);
      continue;
    }
    const r = c.riot.ram;
    const hex = (v) => '$' + v.toString(16).padStart(2, '0');
    if (r[0] === 0xa5) pass++;
    else problems.push(`${file}: ${r[0] === 0x5a ? 'FAIL' : 'kein Ergebnis ' + hex(r[0])} Code ${hex(r[1])}, gemessen ${hex(r[2])}, erwartet ${hex(r[3])}, Mapper ${c.cart.type}`);
  }
  console.log(`VCS-Tests: ${pass} von ${files.length} bestanden`);
  for (const p of problems) console.log('  ' + p);
  if (byHand.size) console.log('  Von Hand zu wählen: ' + [...byHand].join(', '));
  failed += problems.length;
}
if (process.env.OUT) writeFileSync(process.env.OUT, String(failed));
process.exitCode = failed ? 1 : 0;
