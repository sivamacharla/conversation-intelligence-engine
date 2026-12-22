import { defineConfig } from 'tsup';

// Bundles the workspace packages (TypeScript source) into one ESM file; third-party packages stay external.
export default defineConfig({
  entry: ['src/main.ts'],
  format: ['esm'],
  platform: 'node',
  target: 'node22',
  outDir: 'dist',
  clean: true,
  sourcemap: true,
  noExternal: [/^@cie\//],
});
