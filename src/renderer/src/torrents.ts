/** 把拖入或选中的种子文件交给主进程，换成磁力链接 */
export async function readTorrents(files: File[]): Promise<{ urls: string[]; problem: string | null }> {
  const torrents = files.filter((f) => /\.torrent$/i.test(f.name))
  if (!torrents.length) return { urls: [], problem: files.length ? '仅支持打开扩展名为 .torrent 的种子文件。' : null }
  const urls: string[] = []
  let problem: string | null = null
  for (const f of torrents) {
    const r = await window.api.readTorrent(new Uint8Array(await f.arrayBuffer()))
    if (r.ok) urls.push(r.value)
    else problem = r.error
  }
  return { urls, problem }
}
