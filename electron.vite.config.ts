import react from '@vitejs/plugin-react'
import { defineConfig } from 'electron-vite'
import { fileURLToPath } from 'node:url'
import { torrentAlias } from './scripts/torrent-alias'

const at = (path: string): string => fileURLToPath(new URL(path, import.meta.url))
const shared = { '@shared': at('./src/shared') }
export default defineConfig({
  main: {
    resolve: { alias: { ...shared, ...torrentAlias } },
    // torrent 是单独的 BT 进程
    build: { rollupOptions: { input: { index: at('./src/main/index.ts'), torrent: at('./src/torrent/worker.ts') } } }
  },
  // 沙箱里的 preload 只能是 CommonJS
  preload: { resolve: { alias: shared }, build: { rollupOptions: { output: { format: 'cjs', entryFileNames: '[name].cjs' } } } },
  renderer: { resolve: { alias: shared }, plugins: [react()] }
})
