import { pickName } from '@shared/names'
import type { Connector, OpenRequest } from './engine/connector'
import { HttpError } from './engine/errors'
import { parseContentRange } from './engine/segmented'

export interface Probe {
  url: string
  name: string
  size: number | null
  mime: string
  resumable: boolean
  etag?: string
  lastModified?: string
}

/** 只读响应头，拿到文件名、大小、类型。 */
export async function probe(connector: Connector, req: OpenRequest): Promise<Probe> {
  const ask = (h: Record<string, string>): ReturnType<Connector['open']> =>
    connector.open({ ...req, headers: { ...req.headers, ...h } })
  let { res, url } = await ask({ Range: 'bytes=0-' })
  if (res.statusCode === 416) {
    // 空文件，或服务器不接受这种范围
    res.destroy()
    ;({ res, url } = await ask({}))
  }
  res.destroy()
  const status = res.statusCode ?? 0
  if (status !== 200 && status !== 206) throw new HttpError(status)
  const h = res.headers
  const mime = h['content-type'] ?? ''
  const encoded = !!h['content-encoding'] && h['content-encoding'] !== 'identity'
  const range = status === 206 ? parseContentRange(h['content-range']) : null
  const length = h['content-length'] === undefined || encoded ? null : Number(h['content-length'])
  return {
    url,
    name: pickName(url, h['content-disposition'], mime),
    size: range ? range.total : length,
    mime,
    resumable: status === 206 || /bytes/i.test(h['accept-ranges'] ?? ''),
    etag: h.etag,
    lastModified: h['last-modified']
  }
}
