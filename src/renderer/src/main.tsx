import { createRoot } from 'react-dom/client'
import { App } from './App'
import { Tooltip } from './controls'
import { Popup } from './Popup'
import './styles.css'

const root = document.documentElement
root.dataset.platform = window.platform
// 用键盘切换时才显示焦点框。浏览器自带的判断会把截图、切换窗口等快捷键也算进去，点过的按钮会突然多出一圈边框
window.addEventListener('keydown', (e) => { if (e.key === 'Tab' || e.key.startsWith('Arrow')) root.dataset.keys = '' }, true)
window.addEventListener('pointerdown', () => { delete root.dataset.keys }, true)
createRoot(document.getElementById('root')!).render(<>{location.hash === '#popup' ? <Popup /> : <App />}<Tooltip /></>)
