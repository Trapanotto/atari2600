import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  assetsInclude: ['**/*.bin'],
  build: {
    target: 'es2022',
    // The AudioWorklet module must stay a real file: addModule() with a tiny inlined data: URL is unreliable.
    assetsInlineLimit: (file: string) => (/audio-worklet\.js$/.test(file) ? false : undefined),
  },
  test: {
    include: ['tests/**/*.test.ts'],
  },
});
