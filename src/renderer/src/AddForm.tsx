import { ChevronDown, FileUp, Folder, LoaderCircle } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { parseHash } from '@shared/hash'
import { categoryOf, extractUrls, folderFor, isAnimation, isStream, isVideoPage, mainCategory, mediaCategory } from '@shared/names'
import { nextTime } from '@shared/time'
import type { AddRequest, Inspection, PopupState, Settings, Subtitle, VideoOption } from '@shared/types'
import { Select, TimeField } from './controls'
import { bytes, duration, host, when } from './format'
import { readTorrents } from './torrents'
import { CATEGORY_ICON } from './icons'
import { Threads } from './TaskList'

type State = { step: 'idle' } | { step: 'busy'; what: 'file' | 'video' | 'magnet' } | { step: 'error'; message: string } | { step: 'ready'; data: Inspection }

interface Props {
  initial: string
  /** 打开窗口时就要显示的错误 */
  trouble?: string
  /** 浏览器送来的文件，已经查过信息，不用再问一遍 */
  found: PopupState['found']
  settings: Settings
  onTitle: (s: string) => void
  onAdded: (id: string) => void
}

export function AddForm({ initial, trouble, found, settings, onTitle, onAdded }: Props) {
  const [text, setText] = useState(initial)
  const [all, setAll] = useState(false)
  const [state, setState] = useState<State>(found ? { step: 'ready', data: found } : { step: 'idle' })
  /** 自己选的位置；没选就用默认的 */
  const [picked, setPicked] = useState<string | null>(null)
  const [name, setName] = useState(found?.name ?? '')
  const [quality, setQuality] = useState('best')
  const [chosen, setChosen] = useState<Set<string>>(new Set())
  /** 种子里选中的文件序号 */
  const [parts, setParts] = useState<Set<number>>(new Set(found?.type === 'torrent' ? found.files.map((f) => f.index) : []))
  /** 有没下完的同一个文件，但选择了重新下载 */
  const [again, setAgain] = useState(false)
  const [problem, setProblem] = useState<string | null>(trouble ?? null)
  const [subs, setSubs] = useState<Set<string>>(new Set())
  const [embed, setEmbed] = useState<'file' | 'embed'>('file')
  /** 更多选项：定时开始（一天里的第几分钟，null 为不定时）和校验值 */
  const [more, setMore] = useState(false)
  const [later, setLater] = useState<number | null>(null)
  const [sum, setSum] = useState('')
  const picker = useRef<HTMLInputElement>(null)
  const urls = extractUrls(text)
  const single = urls.length === 1 ? urls[0] : null
  const magnet = !!single?.startsWith('magnet:')

  useEffect(() => {
    onTitle(found ? '下载文件' : '新建下载')
    document.title = found?.name ?? '新建下载'
    if (found) return
    const drop = (e: DragEvent): void => {
      const files = [...(e.dataTransfer?.files ?? [])]
      if (!files.length) return // 拖入文字由输入框自己处理
      e.preventDefault()
      void load(files)
    }
    const over = (e: DragEvent): void => { if (e.dataTransfer?.types.includes('Files')) e.preventDefault() }
    window.addEventListener('drop', drop)
    window.addEventListener('dragover', over)
    return () => {
      window.removeEventListener('drop', drop)
      window.removeEventListener('dragover', over)
    }
  }, [])
  const load = async (files: File[]): Promise<void> => {
    const r = await readTorrents(files)
    if (r.urls.length) setText(r.urls.join('\n'))
    setProblem(r.problem)
  }
  useEffect(() => {
    if (found) return
    if (!single) return setState({ step: 'idle' })
    let stale = false
    setAgain(false)
    setSubs(new Set())
    setSum('')
    setState({ step: 'busy', what: magnet ? 'magnet' : all || isVideoPage(single) || isAnimation(single) ? 'video' : 'file' })
    const t = setTimeout(async () => {
      const r = await window.api.inspect(single, all)
      if (stale) return
      if (!r.ok) return setState({ step: 'error', message: r.error })
      setState({ step: 'ready', data: r.value })
      if (r.value.type === 'file') setName(r.value.name)
      else if (r.value.type === 'torrent') setParts(new Set(r.value.files.map((f) => f.index)))
      else setQuality(r.value.options[0].id)
      if (r.value.type === 'playlist') setChosen(new Set(r.value.entries.map((e) => e.url)))
    }, 250)
    return () => {
      stale = true
      clearTimeout(t)
    }
  }, [single, all])

  const data = state.step === 'ready' ? state.data : null
  const unfinished = data?.type === 'file' ? data.unfinished : null
  const old = again ? null : unfinished
  const ratio = old?.size ? old.received / old.size : 0
  const torrentFiles = data?.type === 'torrent' ? data.files.filter((f) => parts.has(f.index)) : []
  const wanted = torrentFiles.reduce((n, f) => n + f.size, 0)
  const subtitles = data?.type === 'video' && mediaCategory(quality) === 'video' ? data.subtitles : []
  const hash = data?.type === 'file' ? parseHash(sum) : null
  const requests = (): AddRequest[] => {
    const at = { ...(picked ? { dir: picked } : {}), ...(later === null ? {} : { startAt: nextTime(later) }) }
    if (urls.length > 1) return urls.map((url) => ({ url, ...at }))
    // 还没查到种子信息也可以先开始，默认下载全部文件
    if (!data) return magnet ? [{ url: single!, ...at }] : []
    if (data.type === 'torrent') {
      const whole = parts.size === data.files.length
      return [{ url: data.url, kind: 'torrent', name: data.name, size: wanted, files: whole ? undefined : [...parts], ...at }]
    }
    if (old) return [{ url: data.url, kind: 'file', name: old.name, dir: old.dir, size: old.size, mime: data.type === 'file' ? data.mime : undefined, resume: old.id, startAt: at.startAt, hash: hash?.value }]
    if (data.type === 'file') return [{ url: data.url, kind: 'file', name, size: data.size, mime: data.mime, hash: hash?.value, ...at }]
    if (data.type === 'video') {
      const size = data.options.find((o) => o.id === quality)?.size
      return [{ url: data.url, kind: 'video', name: data.title, quality, size, ...(subtitles.length && subs.size ? { subtitles: [...subs], embed: embed === 'embed' } : {}), ...at }]
    }
    return data.entries.filter((e) => chosen.has(e.url)).map((e) => ({ url: e.url, kind: 'video', name: e.title, quality, ...at }))
  }
  const count = urls.length > 1 ? urls.length : data?.type === 'playlist' ? chosen.size : data?.type === 'torrent' ? Math.min(1, parts.size) : magnet && !data ? 1 : !data || (data.type === 'file' && !name.trim()) ? 0 : 1
  const submit = async (): Promise<void> => {
    const r = await window.api.add(requests())
    if (!r.ok) return setProblem(r.error)
    if (r.value.length === 1) onAdded(r.value[0]) // 一次加了多个时，主进程会关掉这个窗口、回到列表
  }
  const category = old ? old.category : data?.type === 'file' ? categoryOf(name) : data?.type === 'torrent' ? mainCategory(torrentFiles) : data ? mediaCategory(quality) : null
  const dir = old?.dir ?? picked ?? (category && settings.sortIntoFolders ? folderFor(settings.dir, category) : settings.dir)
  const Icon = CATEGORY_ICON[category ?? 'other']

  return (
    <form onSubmit={(e) => { e.preventDefault(); void submit() }}>
      {!found && (
        <div className="source">
          <textarea
            aria-label="下载链接" autoFocus rows={Math.min(6, Math.max(2, text.split('\n').length))} spellCheck={false}
            placeholder="输入文件链接、视频页面地址或磁力链接，多个链接请分行输入" value={text} onChange={(e) => { setText(e.target.value); setProblem(null) }}
          />
          <input ref={picker} type="file" accept=".torrent" multiple hidden onChange={(e) => { void load([...(e.target.files ?? [])]); e.target.value = '' }} />
          <button type="button" className="quiet" onClick={() => picker.current?.click()}><FileUp size={15} />打开种子文件</button>
        </div>
      )}
      {state.step === 'busy' && (
        <p className="hint"><LoaderCircle size={15} className="spin" />{BUSY[state.what]}</p>
      )}
      {magnet && state.step === 'busy' && <p className="hint">您也可以直接开始下载，届时将下载全部文件。</p>}
      {state.step === 'error' && <p className="hint bad" role="alert">{state.message}</p>}
      {urls.length > 1 && <p className="hint">共 {urls.length} 个链接，其中的视频将以最高画质下载{urls.some((u) => u.startsWith('magnet:')) ? '，种子将下载全部文件' : ''}。</p>}
      {text.trim() && !urls.length && <p className="hint">未识别到有效链接，请输入以 http://、https:// 或 magnet: 开头的地址。</p>}

      {old && data && (
        <>
          <div className="file">
            <div className="glyph" data-cat={category}><Icon size={18} strokeWidth={1.7} /></div>
            <strong className="title" data-tip={old.name}>{old.name}</strong>
            <p className="meta"><span>已下载 {bytes(old.received)} / {bytes(old.size)}</span><span>{host(data.url)}</span>{data.type === 'file' && data.proxied && <span className="via">将通过代理下载</span>}</p>
          </div>
          <Threads ratio={ratio} busy={false} />
          <p className="hint">该文件此前未下载完成。经抽样核对内容一致，可从 {Math.floor(ratio * 100)}% 处继续下载。</p>
        </>
      )}
      {data?.type === 'file' && !old && (
        <div className="file">
          <div className="glyph" data-cat={category}><Icon size={18} strokeWidth={1.7} /></div>
          <input aria-label="文件名" aria-invalid={!name.trim()} value={name} onChange={(e) => setName(e.target.value)} />
          <p className="meta"><span>{bytes(data.size)}</span><span>{host(data.url)}</span>{data.proxied && <span className="via">将通过代理下载</span>}{!data.resumable && <span>不支持断点续传，仅限单线程下载</span>}</p>
        </div>
      )}
      {data?.type === 'video' && (
        <>
          <div className="video">
            {data.thumbnail && <img src={data.thumbnail} alt="" referrerPolicy="no-referrer" />}
            <div>
              <strong>{data.title}</strong>
              <p className="meta">
                {data.uploader && <span>{data.uploader}</span>}<span>{data.site}</span>{data.duration && <span>{duration(data.duration)}</span>}
                {data.proxied && <span className="via">可能通过代理下载</span>}
              </p>
            </div>
          </div>
          <Options options={data.options} value={quality} onChange={setQuality} />
          {subtitles.length > 0 && <Subtitles list={subtitles} chosen={subs} onChange={setSubs} mode={embed} onMode={setEmbed} />}
        </>
      )}
      {data?.type === 'torrent' && (
        <>
          <div className="file">
            <div className="glyph" data-cat={category}><Icon size={18} strokeWidth={1.7} /></div>
            <strong className="title" data-tip={data.name}>{data.name}</strong>
            <p className="meta"><span>{bytes(wanted)}</span><span>BT 下载</span>{data.files.length > 1 && <span>已选 {parts.size} / {data.files.length} 个文件</span>}</p>
          </div>
          {data.files.length > 1 && (
            <div className="playlist">
              <label className="check">
                <input
                  type="checkbox" checked={parts.size === data.files.length}
                  ref={(el) => { if (el) el.indeterminate = parts.size > 0 && parts.size < data.files.length }}
                  onChange={(e) => setParts(new Set(e.target.checked ? data.files.map((f) => f.index) : []))}
                />
                <strong>全部文件</strong><span>{bytes(data.size)}</span>
              </label>
              <ul>
                {data.files.map((f) => (
                  <li key={f.index}>
                    <label className="check">
                      <input type="checkbox" checked={parts.has(f.index)} onChange={() => {
                        const next = new Set(parts)
                        if (!next.delete(f.index)) next.add(f.index)
                        setParts(next)
                      }} />
                      <span className="title" data-tip={f.path}>{f.path}</span><span>{bytes(f.size)}</span>
                    </label>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
      {data?.type === 'playlist' && (
        <>
          <div className="playlist">
            <label className="check">
              <input
                type="checkbox" checked={chosen.size === data.entries.length}
                ref={(el) => { if (el) el.indeterminate = chosen.size > 0 && chosen.size < data.entries.length }}
                onChange={(e) => setChosen(new Set(e.target.checked ? data.entries.map((x) => x.url) : []))}
              />
              <strong>{data.title}</strong><span>已选 {chosen.size} / {data.entries.length}</span>
            </label>
            <ul>
              {data.entries.map((x) => (
                <li key={x.url}>
                  <label className="check">
                    <input type="checkbox" checked={chosen.has(x.url)} onChange={() => {
                      const next = new Set(chosen)
                      if (!next.delete(x.url)) next.add(x.url)
                      setChosen(next)
                    }} />
                    <span className="title">{x.title}</span><span>{duration(x.duration)}</span>
                  </label>
                </li>
              ))}
            </ul>
          </div>
          <Options options={data.options} value={quality} onChange={setQuality} />
        </>
      )}
      {single && !isStream(single) && !isAnimation(single) && (all || data?.type === 'video') && (
        <label className="check">
          <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} />
          下载整个合集或播放列表
        </label>
      )}
      {unfinished && (
        <label className="check">
          <input type="checkbox" checked={again} onChange={(e) => setAgain(e.target.checked)} />
          不使用原进度，重新下载
        </label>
      )}
      {data && data.type !== 'playlist' && data.duplicate && !unfinished && (
        <p className="hint">该{data.type === 'torrent' ? '种子' : '链接'}已于{when(data.duplicate.createdAt)} 添加，文件名：{data.duplicate.name}</p>
      )}
      {count > 0 && (
        <button type="button" className="quiet more-toggle" aria-expanded={more} onClick={() => setMore(!more)}>更多选项<ChevronDown size={14} strokeWidth={2.2} /></button>
      )}
      {count > 0 && more && (
        <div className="extra">
          <div className="row">
            <label className="check"><input type="checkbox" checked={later !== null} onChange={(e) => setLater(e.target.checked ? 23 * 60 : null)} />定时开始</label>
            {later !== null && <TimeField label="开始时间" value={later} onChange={setLater} />}
          </div>
          {later !== null && <p className="hint">将于{when(nextTime(later))} 开始下载。届时 Snowfall 需保持运行；等待期间，电脑不会自动进入睡眠。</p>}
          {data?.type === 'file' && (
            <>
              <label className="sum"><span>校验值</span><input value={sum} spellCheck={false} aria-invalid={!!sum.trim() && !hash} placeholder="可选，MD5、SHA-1、SHA-256 或 SHA-512" onChange={(e) => setSum(e.target.value)} /></label>
              {sum.trim() && <p className={hash ? 'hint' : 'hint bad'}>{hash ? `已识别为 ${hash.label}，下载完成后将自动核对。` : '校验值无效，请粘贴完整的 MD5、SHA-1、SHA-256 或 SHA-512 校验值。'}</p>}
            </>
          )}
        </div>
      )}
      {problem && <p className="hint bad" role="alert">{problem}</p>}
      <footer>
        {old ? <span className="path" data-tip={dir}><Folder size={15} /><span className="tail"><bdi>{dir}</bdi></span></span> : <button type="button" className="path" data-tip={`${dir}\n点击更改保存位置`} aria-description="点击更改保存位置" onClick={async () => setPicked((await window.api.pickDir()) ?? picked)}>
          <Folder size={15} /><span className="tail"><bdi>{dir}</bdi></span>
        </button>}
        <button type="button" onClick={() => window.close()}>取消</button>
        <button className="primary" disabled={!count || (data?.type === 'file' && !!sum.trim() && !hash)} autoFocus={!!found}>{later !== null ? '定时下载' : count > 1 ? `下载 ${count} 项` : old ? '继续下载' : '开始下载'}</button>
      </footer>
    </form>
  )
}

const BUSY = { file: '正在获取文件信息…', video: '正在解析视频，请稍候…', magnet: '正在获取种子信息，通常需要几秒至一分钟…' }

function Options({ options, value, onChange }: { options: VideoOption[]; value: string; onChange: (id: string) => void }) {
  return (
    <fieldset className="options">
      <legend>{options[0].id === 'gif' ? '格式' : '画质'}</legend>
      {options.map((o) => (
        <label key={o.id}>
          <input type="radio" name="quality" checked={value === o.id} onChange={() => onChange(o.id)} />
          <b>{o.label}</b>
          <span>{[o.note, o.size ? `约 ${bytes(o.size)}` : ''].filter(Boolean).join(' · ')}</span>
        </label>
      ))}
    </fieldset>
  )
}

function Subtitles({ list, chosen, onChange, mode, onMode }: {
  list: Subtitle[]; chosen: Set<string>; onChange: (s: Set<string>) => void; mode: 'file' | 'embed'; onMode: (m: 'file' | 'embed') => void
}) {
  return (
    <fieldset className="subs">
      <legend>字幕</legend>
      <div className="options">
        {list.map((s) => (
          <label key={s.id}>
            <input type="checkbox" checked={chosen.has(s.id)} onChange={() => {
              const next = new Set(chosen)
              if (!next.delete(s.id)) next.add(s.id)
              onChange(next)
            }} />
            <b data-tip={s.label}>{s.label}</b>
            {s.auto && <span>自动生成</span>}
          </label>
        ))}
      </div>
      {chosen.size > 0 && (
        <div className="row">
          <span>保存方式</span>
          <Select label="字幕保存方式" value={mode} options={[['file', '单独保存（SRT）'], ['embed', '嵌入视频']]} onChange={onMode} />
        </div>
      )}
    </fieldset>
  )
}
