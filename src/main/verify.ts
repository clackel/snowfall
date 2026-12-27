import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import type { Hash } from '@shared/hash'
import { StoppedError } from './engine/errors'

/** 文件内容是否与校验值一致 */
export async function matches(file: string, hash: Hash, signal?: AbortSignal): Promise<boolean> {
  const sum = createHash(hash.algorithm)
  try {
    await pipeline(createReadStream(file, { highWaterMark: 1 << 20 }), sum, { signal })
  } catch (e) {
    throw signal?.aborted ? new StoppedError('stopped') : e
  }
  return sum.digest('hex') === hash.value
}
