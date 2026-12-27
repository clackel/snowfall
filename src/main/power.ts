import { execFile } from 'node:child_process'
import { join } from 'node:path'
import type { FinishAction } from '@shared/types'

export type Run = (file: string, args: string[]) => Promise<void>
const run: Run = (file, args) =>
  new Promise((resolve, reject) => execFile(file, args, { windowsHide: true, timeout: 120_000 }, (e) => (e ? reject(e) : resolve())))

const system32 = (...p: string[]): string => join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', ...p)
const script = (line: string): string[] => ['-e', `tell application "System Events" to ${line}`]

/**
 * macOS 要用户允许后，应用才能让电脑关机。选择“关机”时就先问，
 * 否则等到夜里下载完成才弹出询问，没有人在电脑前，也就关不了机。
 */
export async function preparePower(action: FinishAction, platform = process.platform, exec = run): Promise<void> {
  if (action !== 'shutdown' || platform !== 'darwin') return
  try {
    await exec('/usr/bin/osascript', script('get name'))
  } catch {
    throw new Error('未获得关机所需的权限。请在“系统设置 > 隐私与安全性 > 自动化”中，允许 Snowfall 控制“System Events”，然后重试。')
  }
}

export async function power(action: 'sleep' | 'shutdown', platform = process.platform, exec = run): Promise<void> {
  if (platform === 'darwin') {
    return action === 'sleep' ? exec('/usr/bin/pmset', ['sleepnow']) : exec('/usr/bin/osascript', script('shut down'))
  }
  if (action === 'shutdown') return exec(system32('shutdown.exe'), ['/s', '/t', '0'])
  // 常见的 rundll32 写法传不了参数，开着休眠功能时会变成休眠，所以用系统自带的 .NET 接口
  return exec(system32('WindowsPowerShell', 'v1.0', 'powershell.exe'), [
    '-NoProfile', '-NonInteractive', '-Command',
    "Add-Type -AssemblyName System.Windows.Forms; if (-not [System.Windows.Forms.Application]::SetSuspendState('Suspend', $false, $false)) { exit 1 }"
  ])
}
