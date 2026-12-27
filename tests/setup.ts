import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import { torrentAlias } from '../scripts/torrent-alias'
import { bundles } from './swarm'

const at = (path: string): string => fileURLToPath(new URL(path, import.meta.url))

/** BT 进程要打包后才能运行，测试前先打包一份，连同扮演“其他用户”的做种程序 */
export default async function setup(): Promise<void> {
  await build({
    configFile: false, logLevel: 'error',
    resolve: { alias: { '@shared': at('../src/shared'), ...torrentAlias } },
    ssr: { noExternal: true },
    build: { ssr: true, outDir: bundles, emptyOutDir: true, rollupOptions: { input: { worker: at('../src/torrent/worker.ts'), seeder: at('./seeder.ts') } } }
  })
}
