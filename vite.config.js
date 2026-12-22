import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  // docs/ is both the Vite public folder and the GitHub Pages site root
  // (metadata and art for NFT wallets).
  publicDir: 'docs',
  plugins: [react()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
