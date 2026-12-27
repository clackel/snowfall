export class HttpError extends Error {
  constructor(public status: number, public retryAfter = 0) {
    super(httpMessage(status))
  }
}
/** 用户主动暂停/取消 */
export class StoppedError extends Error {}
/** 服务器上的文件变了，已下载的部分作废 */
export class RestartError extends Error {}
/** 直连和代理都没连上 */
export class RouteError extends Error {
  code: string
  constructor(direct: unknown, proxy: unknown) {
    const cause = (e: unknown): string => describeError(e).split(/[，。]/)[0]
    super(`无法直接连接（${cause(direct)}），通过代理连接也失败（${cause(proxy)}）。请检查网络连接和代理设置。`)
    this.code = codeOf(proxy) || codeOf(direct)
  }
}
/** 重试也没有意义的错误 */
export class FatalError extends Error {}
/** 下载地址失效了，已下载的部分仍然有效 */
export class ExpiredError extends FatalError {}
/** 之前能下、现在被拒绝，多半是下载地址过期了。408、416、429 另有原因；200 是分段请求换来了别的内容 */
export const isExpired = (e: unknown): boolean =>
  e instanceof ExpiredError || (e instanceof HttpError && (e.status === 200 || e.status >= 400) && e.status < 500 && ![408, 416, 429].includes(e.status))

function httpMessage(s: number): string {
  if (s === 401 || s === 403) return `服务器拒绝访问（HTTP ${s}）。链接可能已过期，或需要登录后才能下载。`
  if (s === 404) return '文件不存在（HTTP 404）。请检查下载链接是否正确。'
  if (s === 410) return '链接已失效（HTTP 410）。请重新获取下载链接。'
  if (s === 429) return '请求过于频繁，服务器已限制访问（HTTP 429）。请稍后重试。'
  if (s >= 500) return `服务器发生错误（HTTP ${s}）。请稍后重试。`
  return `服务器返回了无法处理的状态（HTTP ${s}）。`
}

const codes: Record<string, string> = {
  ENOTFOUND: '无法解析服务器地址，请检查下载链接和网络连接。',
  EAI_AGAIN: '域名解析失败，请检查网络连接。',
  ECONNREFUSED: '服务器或代理拒绝连接，请稍后重试或检查代理设置。',
  ECONNRESET: '连接已中断，请检查网络连接后重试。',
  ETIMEDOUT: '连接超时，请检查网络连接后重试。',
  EHOSTUNREACH: '无法连接到服务器，请检查网络连接后重试。',
  ENETUNREACH: '网络不可用，请检查网络连接。',
  EPIPE: '连接已中断，请检查网络连接后重试。',
  ENOSPC: '磁盘空间不足，请清理磁盘或更改保存位置。',
  EACCES: '没有保存位置的写入权限，请更改保存位置或检查文件夹权限。',
  EPERM: '没有保存位置的写入权限，请更改保存位置或检查文件夹权限。',
  EROFS: '保存位置为只读，请更改保存位置。',
  ENOENT: '保存位置不存在，请重新选择保存位置。',
  EBUSY: '文件正被其他程序占用，请关闭相关程序后重试。',
  CERT_HAS_EXPIRED: '网站的安全证书已过期，无法建立安全连接。',
  DEPTH_ZERO_SELF_SIGNED_CERT: '网站的安全证书不受信任，无法建立安全连接。',
  SELF_SIGNED_CERT_IN_CHAIN: '网站的安全证书不受信任，无法建立安全连接。',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: '网站的安全证书不受信任，无法建立安全连接。',
  ERR_TLS_CERT_ALTNAME_INVALID: '网站的安全证书与域名不匹配，无法建立安全连接。'
}
const DISK = new Set(['ENOSPC', 'EACCES', 'EPERM', 'EROFS', 'ENOENT', 'EBUSY', 'EIO', 'EFBIG', 'EMFILE'])

const codeOf = (e: unknown): string => (e as NodeJS.ErrnoException)?.code ?? ''
export const isDiskError = (e: unknown): boolean => DISK.has(codeOf(e))
export const isCertError = (e: unknown): boolean => /CERT|SIGNATURE/.test(codeOf(e))

export function describeError(e: unknown): string {
  const code = codeOf(e)
  if (codes[code] && !(e instanceof RouteError)) return codes[code]
  const msg = e instanceof Error ? e.message : String(e)
  if (/[\u4e00-\u9fff]/.test(msg)) return msg
  if (e instanceof Error && e.name === 'TimeoutError') return codes.ETIMEDOUT
  // 没有对应说明的系统错误，保留原始信息以便排查
  return `发生未知错误${msg || code ? `（${msg || code}）` : ''}，请重试。`
}
