import { type ReactNode, useEffect, useState } from 'react'
import type { AppInfo, Settings } from '@shared/types'
import { Select, TimeField } from './controls'

interface Props {
  info: AppInfo | null
  settings: Settings
  patch: (p: Partial<Settings>) => Promise<void>
  reload: () => void
}
const MB = 1024 * 1024
const FORMAT = '多个网站请用逗号或换行分隔。输入 example.com 时，同时包含其所有子域名。'
const WHEN: Record<Settings['proxyWhen'], { label: string; note: string }> = {
  fallback: { label: '仅在无法直接连接时', note: '优先直接连接，连接失败时自动使用代理，可减少代理流量消耗。' },
  always: { label: '所有连接', note: '除下列网站外，所有下载均通过代理。' },
  listed: { label: '仅指定网站', note: '仅下列网站通过代理，其他网站直接连接。' }
}

export function SettingsPage({ info, settings: s, patch, reload }: Props) {
  const [update, setUpdate] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [cleared, setCleared] = useState(false)
  const [magnets, setMagnets] = useState<string | null>(null)
  useEffect(reload, []) // 系统代理可能刚改过
  const toggle = (key: keyof Settings, title: string, note?: string) => (
    <Row title={title} note={note} toggle>
      <input type="checkbox" role="switch" checked={s[key] as boolean} onChange={(e) => void patch({ [key]: e.target.checked })} />
    </Row>
  )
  const choose = <K extends 'connections' | 'maxConcurrent' | 'limitWhen' | 'videoCodec' | 'cookiesFrom' | 'proxyMode' | 'proxyWhen' | 'theme'>(
    key: K, title: string, options: [Settings[K], string][], note?: string
  ) => (
    <Row title={title} note={note}>
      <Select<Settings[K]> label={title} value={s[key]} options={options} onChange={(v) => void patch({ [key]: v } as Partial<Settings>)} />
    </Row>
  )
  const updateNow = async (): Promise<void> => {
    setBusy(true)
    setUpdate(null)
    const before = info?.ytdlp
    const r = await window.api.updateYtdlp()
    setBusy(false)
    setUpdate(!r.ok ? r.error : r.value === before ? '当前已是最新版本。' : `已更新至 ${r.value}。`)
    reload()
  }
  return (
    <div className="page">
      <header className="drag"><h1>设置</h1></header>
      <section>
        <h2>下载</h2>
        <Row title="保存位置" note={s.dir}>
          <button onClick={async () => { const dir = await window.api.pickDir(); if (dir) void patch({ dir }) }}>更改</button>
        </Row>
        {toggle('sortIntoFolders', '按类型分类保存', '自动保存到 Video、Music、Documents、Compressed、Programs 子文件夹。图片及其他文件直接保存到上述位置。')}
        {choose('connections', '单个任务的线程数', [1, 2, 4, 8, 16, 24, 32].map((n) => [n, n === 16 ? '16（推荐）' : String(n)]), '增加线程数通常可以提高下载速度。如果某个网站频繁下载失败，请减少线程数。')}
        {choose('maxConcurrent', '同时下载的任务数', [1, 2, 3, 4, 5, 8, 10].map((n) => [n, String(n)]))}
        <Row title="下载速度限制" note="限制所有任务的总下载速度，0 表示不限制。">
          <NumberField label="下载速度限制" value={s.speedLimit / MB} unit="MB/s" onCommit={(v) => void patch({ speedLimit: v * MB })} />
        </Row>
        {s.speedLimit > 0 && choose('limitWhen', '限速时段', [['always', '全天'], ['period', '指定时段']], s.limitWhen === 'always' ? undefined : '仅在下列时段内限制速度，其余时间不限制。')}
        {s.speedLimit > 0 && s.limitWhen === 'period' && (
          <Row title="限速时间" note={s.limitTo < s.limitFrom ? '结束时间为次日。' : s.limitTo === s.limitFrom ? '开始和结束时间相同，将全天限速。' : undefined}>
            <span className="fields">
              <TimeField label="限速开始时间" value={s.limitFrom} onChange={(limitFrom) => void patch({ limitFrom })} />至
              <TimeField label="限速结束时间" value={s.limitTo} onChange={(limitTo) => void patch({ limitTo })} />
            </span>
          </Row>
        )}
      </section>
      <section>
        <h2>视频</h2>
        {choose('videoCodec', '视频编码', [['compat', '兼容性优先'], ['small', '文件体积优先']], 'H.264 兼容性更好；AV1 和 HEVC 在相同画质下文件更小。')}
        {choose(
          'cookiesFrom', '读取浏览器登录状态',
          [['', '不读取'], ['chrome', 'Chrome'], ['edge', 'Edge'], ['firefox', 'Firefox'], ['brave', 'Brave'], ...(window.platform === 'darwin' ? [['safari', 'Safari'] as [Settings['cookiesFrom'], string]] : [])],
          '用于解析需要登录的视频，登录信息仅在本机读取。推荐使用浏览器扩展的“下载本页视频”功能。'
        )}
        <Row title="视频解析组件" note={update ?? `${info?.ytdlp ? `当前版本：yt-dlp ${info.ytdlp}` : '未安装'}。如果视频解析失败，请尝试更新此组件。`}>
          <button disabled={busy} onClick={() => void updateNow()}>{busy ? '正在更新…' : '检查更新'}</button>
        </Row>
      </section>
      <section>
        <h2>网络</h2>
        {choose(
          'proxyMode', '代理模式', [['system', '使用系统代理'], ['none', '不使用代理'], ['custom', '手动配置']],
          s.proxyMode !== 'system' ? undefined : info?.systemProxy ? `当前系统代理：${info.systemProxy.replace(/^\w+:\/\//, '')}` : '系统未启用代理，当前为直接连接。'
        )}
        {s.proxyMode === 'custom' && <ProxyServer value={s.proxyUrl} onCommit={(proxyUrl) => void patch({ proxyUrl })} />}
        {s.proxyMode !== 'none' && (
          <>
            {choose('proxyWhen', '代理使用范围', (Object.keys(WHEN) as Settings['proxyWhen'][]).map((k) => [k, WHEN[k].label]), WHEN[s.proxyWhen].note)}
            {s.proxyWhen !== 'always' && (
              <Sites title={s.proxyWhen === 'listed' ? '使用代理的网站' : '始终使用代理的网站'} note={FORMAT} value={s.proxySites} onCommit={(proxySites) => void patch({ proxySites })} />
            )}
            {s.proxyWhen !== 'listed' && <Sites title="始终直接连接的网站" note={s.proxyWhen === 'always' ? FORMAT : '连接失败时也不使用代理。填写格式同上。'} value={s.directSites} onCommit={(directSites) => void patch({ directSites })} />}
          </>
        )}
        {toggle('torrentDirect', 'BT 下载不使用代理', '代理软件启用 TUN（虚拟网卡）模式时，BT 下载仍直接使用本机网络，不消耗代理流量。')}
      </section>
      <section>
        <h2>常规</h2>
        {choose('theme', '外观', [['system', '跟随系统'], ['light', '浅色'], ['dark', '深色']])}
        {toggle('notify', '下载通知', '任务完成或失败时显示系统通知。')}
        {toggle('resumeOnLaunch', '启动时继续未完成的任务')}
        {info && info.opensMagnets !== null && (
          <Row title="默认打开磁力链接" note={magnets ?? '在浏览器中点击磁力链接时，使用 Snowfall 打开。'} toggle>
            <input type="checkbox" role="switch" checked={info.opensMagnets} onChange={(e) => void window.api.openMagnets(e.target.checked).then((r) => { setMagnets(r.ok ? null : r.error); reload() })} />
          </Row>
        )}
        {toggle('openAtLogin', '开机时自动启动', '登录系统后自动运行，以便随时接管浏览器下载。')}
        <Row title="清除已完成的记录" note="仅清除下载记录，不会删除已下载的文件。">
          <button disabled={cleared} onClick={() => void window.api.clearHistory().then(() => setCleared(true))}>{cleared ? '已清除' : '清除'}</button>
        </Row>
      </section>
      <section>
        <h2>关于</h2>
        <Version info={info} reload={reload} />
        {toggle('checkUpdates', '自动检查更新', '发现新版本时显示提示，不会自动下载或安装。')}
      </section>
    </div>
  )
}

function Version({ info, reload }: { info: AppInfo | null; reload: () => void }) {
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<string | null>(null)
  const check = async (): Promise<void> => {
    setBusy(true)
    setResult(null)
    const r = await window.api.checkUpdate()
    setBusy(false)
    setResult(r.ok ? `当前版本：${info?.version}，已是最新版本。` : r.error)
    reload()
  }
  const current = info ? `当前版本：${info.version}` : undefined
  return (
    <Row title="Snowfall" note={info?.update ? `${current}，新版本 ${info.update} 现已发布。` : (result ?? current)}>
      {info?.update
        ? <button className="primary" onClick={() => void window.api.openUpdate()}>前往下载</button>
        : <button disabled={busy} onClick={() => void check()}>{busy ? '正在检查…' : '检查更新'}</button>}
    </Row>
  )
}

/** 只有开关能点整行切换。带按钮的行不能用 label：点到说明文字也会触发按钮。 */
function Row({ title, note, toggle, children }: { title: string; note?: string; toggle?: boolean; children: ReactNode }) {
  const content = <><span><b>{title}</b>{note && <small>{note}</small>}</span>{children}</>
  return toggle ? <label className="row">{content}</label> : <div className="row" role="group" aria-label={title}>{content}</div>
}

function NumberField({ label, value, unit, onCommit }: { label: string; value: number; unit: string; onCommit: (v: number) => void }) {
  const [text, setText] = useState(String(value))
  useEffect(() => setText(String(Math.round(value * 100) / 100)), [value])
  return (
    <span className="number">
      <input inputMode="decimal" aria-label={label} value={text} onChange={(e) => /^\d*\.?\d*$/.test(e.target.value) && setText(e.target.value)} onBlur={() => { setText(String(Number(text) || 0)); onCommit(Number(text) || 0) }}
        onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()} />{unit}
    </span>
  )
}

/** http://用户名:密码@地址:端口 拆成几个格子来填；整段粘贴进地址栏也能识别 */
function ProxyServer({ value, onCommit }: { value: string; onCommit: (v: string) => void }) {
  const [f, setF] = useState(() => split(value))
  const [touched, setTouched] = useState(false)
  const url = join(f)
  const invalid = touched && url === null
  const set = (p: Partial<typeof f>): void => setF({ ...f, ...p })
  const commit = (next = url): void => {
    setTouched(true)
    if (next !== null && next !== value) onCommit(next)
  }
  const field = (key: 'host' | 'port' | 'user' | 'pass', label: string, placeholder: string, type = 'text') => (
    <input
      className={key} type={type} aria-label={label} placeholder={placeholder} value={f[key]} spellCheck={false} autoComplete="off"
      aria-invalid={invalid && (key === 'host' || key === 'port')}
      onChange={(e) => {
        const text = key === 'pass' ? e.target.value : e.target.value.trim()
        if (key === 'host' && /:/.test(text) && split(text).port) setF({ ...f, ...split(text) })
        else set({ [key]: text })
      }}
      onBlur={() => commit()} onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
    />
  )
  return (
    <>
      <div className="row">
        <span><b>服务器地址</b><small className={invalid ? 'bad' : undefined} role={invalid ? 'alert' : undefined}>{invalid ? '请输入有效的服务器地址和端口（1–65535）。' : '支持 HTTP 和 SOCKS5 代理。'}</small></span>
        <span className="fields">
          <Select
            label="代理类型" value={f.type} onChange={(type) => { const next = { ...f, type }; setF(next); commit(join(next)) }}
            options={[['http', 'HTTP'], ['socks5h', 'SOCKS5'], ...(/^(http|socks5h)$/.test(f.type) ? [] : [[f.type, f.type.toUpperCase()] as [string, string]])]}
          />
          {field('host', '代理地址', '127.0.0.1')}
          {field('port', '代理端口', '端口')}
        </span>
      </div>
      <div className="row">
        <span><b>身份验证</b><small>代理服务器需要验证时填写。密码仅保存在本机。</small></span>
        <span className="fields">{field('user', '用户名', '用户名')}{field('pass', '密码', '密码', 'password')}</span>
      </div>
    </>
  )
}
function split(value: string): { type: string; host: string; port: string; user: string; pass: string } {
  const none = { type: 'http', host: '', port: '', user: '', pass: '' }
  if (!value) return none
  const m = /^(?:([a-z0-9]+):\/\/)?(?:([^:@/]*)(?::([^@/]*))?@)?(\[[^\]]+\]|[^:/@]+):(\d+)\/?$/i.exec(value)
  if (!m) return { ...none, host: value }
  const type = (m[1] ?? 'http').toLowerCase()
  const plain = (s = ''): string => { try { return decodeURIComponent(s) } catch { return s } }
  return { type: type === 'socks5' || type === 'socks' ? 'socks5h' : type, host: m[4], port: m[5], user: plain(m[2]), pass: plain(m[3]) }
}
/** 填得不完整返回 null，全空返回空串 */
function join(f: ReturnType<typeof split>): string | null {
  if (!f.host && !f.port) return ''
  if (!/^(\[[\da-f:.]+\]|[^\s:/@?#[\]]+)$/i.test(f.host) || !/^\d+$/.test(f.port) || +f.port < 1 || +f.port > 65535) return null
  const login = f.user ? `${encodeURIComponent(f.user)}${f.pass ? ':' + encodeURIComponent(f.pass) : ''}@` : ''
  return `${f.type}://${login}${f.host}:${f.port}`
}

function Sites({ title, note, value, onCommit }: { title: string; note: string; value: string; onCommit: (v: string) => void }) {
  const [text, setText] = useState(value)
  return (
    <label className="sites">
      <span><b>{title}</b><small>{note}</small></span>
      <textarea rows={1} value={text} spellCheck={false} placeholder="未设置" onChange={(e) => setText(e.target.value)} onBlur={() => text.trim() !== value && onCommit(text.trim())} />
    </label>
  )
}
