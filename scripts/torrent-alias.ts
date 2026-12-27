import { fileURLToPath } from 'node:url'

const at = (path: string): string => fileURLToPath(new URL(path, import.meta.url))
const blank = at('../src/torrent/blank.ts')
/** 打包 WebTorrent 时替换掉的组件：用不到的换成空的，存盘用自己写的 */
export const torrentAlias: Record<string, string> = {
  'webrtc-polyfill': blank, 'utp-native': blank, '@silentbot1/nat-api': blank, 'load-ip-set': blank, '@thaunknown/simple-websocket': blank,
  'cross-fetch-ponyfill': at('../src/torrent/fetch.ts'),
  'fs-chunk-store': at('../src/torrent/store.ts')
}
