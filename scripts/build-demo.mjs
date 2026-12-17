// Assembles demo/demo.asm into public/demo.a26.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runnerImport } from 'vite';

const root = resolve(import.meta.dirname, '..');
const { module } = await runnerImport(resolve(root, 'src/tools/asm.ts'), { root, configFile: false });
const rom = module.assemble(readFileSync(resolve(root, 'demo/demo.asm'), 'utf8'));
if (rom.length !== 4096) throw new Error(`Expected 4096 bytes, got ${rom.length}`);
writeFileSync(resolve(root, 'public/demo.a26'), rom);
console.log('public/demo.a26 written');
