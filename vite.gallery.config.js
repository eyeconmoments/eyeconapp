import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The customer gallery is published on eyeconmoments.co.uk, not with this app. This builds
// dist-gallery/, whose files are added to the website's own (see gallery-public/_redirects).
export default defineConfig({
  plugins: [react()],
  publicDir: 'gallery-public',
  css: { postcss: {} },
  build: { outDir: 'dist-gallery', assetsDir: 'gallery-files', rollupOptions: { input: 'gallery.html' } },
  preview: { port: 4174, strictPort: true },
});
