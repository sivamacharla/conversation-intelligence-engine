import { defineConfig } from 'tsup';

// Bundles the workspace packages (which are TypeScript source) into one ESM file.
// Third-party dependencies stay external and are resolved from node_modules at runtime.
export default defineConfig({
  entry: ['src/server.ts'],
  format: ['esm'],
  platform: 'node',
  target: 'node22',
  outDir: 'dist',
  clean: true,
  sourcemap: true,
  noExternal: [/^@cie\//],
});
