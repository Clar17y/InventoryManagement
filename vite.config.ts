import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import basicSsl from '@vitejs/plugin-basic-ssl'
import { viteStaticCopy } from 'vite-plugin-static-copy'
import path from 'path'
import { fileURLToPath } from 'url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

export default defineConfig({
  plugins: [
    react(),
    basicSsl(),
    // Tesseract selects a core at runtime. Serve the scanner from our own origin.
    viteStaticCopy({
      targets: [{
        src: [
          'node_modules/tesseract.js/dist/worker.min.js',
          'node_modules/tesseract.js/dist/worker.min.js.LICENSE.txt',
          'node_modules/tesseract.js-core/tesseract-core*-lstm.wasm.js',
          'node_modules/tesseract.js-core/LICENSE',
          'node_modules/@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz',
        ],
        dest: 'ocr',
      }],
    }),
  ],
  resolve: {
    alias: [
      {
        find: /^@\/(.*)$/,
        replacement: path.resolve(__dirname, 'src/$1'),
      },
      {
        find: /^#contracts\/(.*)$/,
        replacement: path.resolve(__dirname, 'contracts/$1'),
      },
    ],
  },
  server: {
    host: '0.0.0.0',
    port: 3000,
    proxy: {
      '/api': {
        target: 'http://localhost:3001',
        changeOrigin: true,
      },
    },
  },
})
