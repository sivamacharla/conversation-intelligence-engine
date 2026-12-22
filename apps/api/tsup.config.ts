import { defineConfig } from 'tsup';

// Bundles the workspace packages (which are TypeScript source) into ESM files.
// Third-party dependencies stay external and are resolved from node_modules at runtime.
export default defineConfig({
  // `admin` creates an organization; it ships with the API so the image that can migrate need not run it.
  entry: { server: 'src/server.ts', admin: '../../packages/db/src/admin-cli.ts' },
  format: ['esm'],
  platform: 'node',
  target: 'node22',
  outDir: 'dist',
  clean: true,
  sourcemap: true,
  noExternal: [/^@cie\//],
});
