export interface Hash {
  algorithm: 'md5' | 'sha1' | 'sha256' | 'sha512'
  label: string
  value: string
}
const KINDS: Record<number, [Hash['algorithm'], string]> = { 32: ['md5', 'MD5'], 40: ['sha1', 'SHA-1'], 64: ['sha256', 'SHA-256'], 128: ['sha512', 'SHA-512'] }

/** 认出一段文字里的校验值，算法由长度决定。官网常见的“值  文件名”和“SHA256 (文件名) = 值”都可以整行粘贴 */
export function parseHash(text: string): Hash | null {
  const found = (text.match(/(?<![0-9a-z])[0-9a-f]+(?![0-9a-z])/gi) ?? []).filter((s) => KINDS[s.length])
  if (found.length !== 1) return null
  const [algorithm, label] = KINDS[found[0].length]
  return { algorithm, label, value: found[0].toLowerCase() }
}
