import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type { Api } from '@shared/types'

const call = (name: string) => (...args: unknown[]) => ipcRenderer.invoke('api:' + name, ...args)
const on = (name: string) => (cb: (v: unknown) => void) => {
  const fn = (_: IpcRendererEvent, v: unknown): void => cb(v)
  ipcRenderer.on('on:' + name, fn)
  return () => ipcRenderer.off('on:' + name, fn)
}
const methods = [
  'query', 'inspect', 'add', 'readTorrent', 'task', 'openAdd', 'openTask', 'popup', 'fit', 'pause', 'resume', 'prioritize', 'verify', 'setFinish', 'finishNow', 'restart', 'remove', 'clearHistory', 'openFile', 'reveal', 'copy',
  'getSettings', 'setSettings', 'pickDir', 'info', 'updateYtdlp', 'checkUpdate', 'openUpdate', 'openMagnets', 'exportExtension'
] as const
const api = {
  ...Object.fromEntries(methods.map((m) => [m, call(m)])),
  onChanged: on('changed'),
  onLive: on('live'),
  onShowTasks: on('tasks'),
  onInfo: on('info')
} as unknown as Api

contextBridge.exposeInMainWorld('api', api)
contextBridge.exposeInMainWorld('platform', process.platform)
