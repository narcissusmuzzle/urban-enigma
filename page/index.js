/**
 * Ration для часов: девять кнопок еды (по три в ряд) и сверху шкала калорий за сегодня.
 *   греча   овощи     чай
 *   суп     бутерброд сладкое
 *   таблетки 1   2   3
 * Нажатие на кнопку = то же, что нажатие на кнопку блюда в приложении Ration на телефоне: блюдо добавляется в историю (за сегодня).
 * Шкала: цвет такой же, как у строки дня в истории (цель по калориям из настроек на телефоне), длина — доля калорий от высшего порога цели,
 * по центру — калории за сегодня. Цвет, длину и число присылает телефон (в ответе на каждое событие и на «sync»).
 * Связь: часы -> приложение Zepp на телефоне (app-side/index.js) -> служба «Связь с часами» в Ration (127.0.0.1:28614) -> ответ обратно.
 * Нажатие не теряется: оно кладётся в очередь с уникальным id (хранится в памяти часов) и повторяется, пока телефон не подтвердит;
 * повтор с тем же id телефон второй раз не записывает.
 */
import { BasePage } from '@zeppos/zml/base-page'
import { createWidget, widget, prop, align, text_style, setStatusBarVisible } from '@zos/ui'
import { setScrollLock } from '@zos/page'
import { Vibrator } from '@zos/sensor'
import * as sensor from '@zos/sensor'
import { LocalStorage } from '@zos/storage'

// ---------- положение на экране ----------
// Экран 432×514. Как в приложениях U613: системная полоска скрыта, весь экран поднят на LIFT px (DOWN = 33).
// Сверху обрезано — DOWN больше; снизу обрезано — DOWN меньше (допустимо 0…64).
const DOWN = 33
const DY = -(64 - DOWN)
const LEFT = 8              // левый край сетки (сетка 380 px: 8…388, середина CX = 198)
const CX = 198
const GRID_W = 380
const BAR_Y = 6             // шкала сверху
const BAR_H = 58
const TILE_W = 122
const TILE_H = 130
const GAP_X = 7
const GAP_Y = 8
const TILE_Y0 = 74
// какое блюдо на каком месте (номера блюд в Ration: 0 греча, 1 овощи, 2 чай, 3 сладкое, 4 суп, 5 бутерброд, 6/7/8 таблетки 1/2/3);
// картинки d<номер>.png (обычная) и p<номер>.png (нажатая)
const ORDER = [0, 1, 2, 4, 5, 3, 6, 7, 8]

const BAR_TRACK = 0x1e1e1e
const BAR_GRAY = 0x8c8c8c   // цвет шкалы, пока цель по калориям на телефоне не задана
const TEXT_LIGHT = 0xffffff
const TEXT_DARK = 0x1f1f1f

const RESEND_GAP = 15000    // как часто повторять неподтверждённые нажатия, мс
const SYNC_GAP = 20000      // как часто спрашивать у телефона шкалу, мс
const PEND_MAX = 60

// ---------- хранилище ----------
let ls = null
const mem = {}
const store = {
  getItem(k, d) {
    try { if (ls) { const v = ls.getItem(k); return v === undefined || v === null ? d : v } } catch (e) { fail('getItem ' + e) }
    return k in mem ? mem[k] : d
  },
  setItem(k, v) {
    mem[k] = v
    try { if (ls) ls.setItem(k, v) } catch (e) { fail('setItem ' + k + ' ' + e) }
  }
}

// Ошибки показываем на экране (иначе на часах их не увидеть)
let failed = 0
function fail(msg) {
  failed++
  if (failed > 3) return
  try {
    createWidget(widget.FILL_RECT, { x: 0, y: 0 + DY, w: 432, h: 514, color: 0x300000 })
    createWidget(widget.TEXT, {
      x: 12, y: 12 + DY + (failed - 1) * 150, w: 408, h: 140, color: 0xffffff, text_size: 22,
      align_h: align.LEFT, align_v: align.TOP, text_style: text_style.WRAP, text: 'Ошибка ' + failed + ': ' + String(msg).slice(0, 160)
    })
  } catch (e) { /* больше показать нечем */ }
}
function guard(name, f) {
  try { return f() } catch (e) { fail(name + ': ' + e); return undefined }
}
function setVisible(w, v) {
  try { if (w) w.setProperty(prop.VISIBLE, v) } catch (e) { /* не критично */ }
}

// ---------- состояние ----------
let st = { k: 0, c: -1, f: 0, at: 0 }   // k — калории за сегодня, c — цвет шкалы (0xRRGGBB, -1 — цели нет), f — длина шкалы 0…1, at — когда получено
let pend = []                            // неподтверждённые нажатия: { id, d, ts }
let inflight = false
let inflightAt = 0
let syncing = false
let syncAt = 0
let vib = null
let timer = null
let bar = null                           // { fill, label }
let me = null

function sameDay(a, b) {
  try {
    const x = new Date(a)
    const y = new Date(b)
    return x.getFullYear() === y.getFullYear() && x.getMonth() === y.getMonth() && x.getDate() === y.getDate()
  } catch (e) { return false }
}

function loadState() {
  try {
    const raw = store.getItem('st', '')
    if (raw) {
      const o = JSON.parse(raw)
      if (o && typeof o.k === 'number') st = { k: o.k, c: typeof o.c === 'number' ? o.c : -1, f: typeof o.f === 'number' ? o.f : 0, at: o.at || 0 }
    }
  } catch (e) { /* пустое состояние */ }
  // число из вчерашнего дня сегодня не показываем: до ответа телефона шкала пустая
  if (!sameDay(st.at, Date.now())) st = { k: 0, c: st.c, f: 0, at: 0 }
  try {
    const raw = store.getItem('pd', '')
    if (raw) { const a = JSON.parse(raw); if (Array.isArray(a)) pend = a.filter((e) => e && e.id && typeof e.d === 'number') }
  } catch (e) { pend = [] }
}
function saveState() { store.setItem('st', JSON.stringify(st)) }
function savePend() { store.setItem('pd', JSON.stringify(pend)) }

function vibrate(kind) {
  try {
    const m = kind === 'tap' ? sensor.VIBRATOR_SCENE_SHORT_LIGHT : sensor.VIBRATOR_SCENE_DURATION
    if (m === undefined) return
    if (!vib) vib = new Vibrator()
    vib.start({ mode: m })
  } catch (e) { /* не критично */ }
}

// ---------- шкала ----------
function redraw() {
  if (!bar) return
  const col = st.c >= 0 ? st.c : BAR_GRAY
  const f = Math.max(0, Math.min(1, st.f))
  const w = Math.round(GRID_W * f)
  try { bar.fill.setProperty(prop.MORE, { x: LEFT, y: BAR_Y + DY, w: Math.max(w, 1), h: BAR_H, color: col }) } catch (e) { /* не критично */ }
  setVisible(bar.fill, w > 0)
  // число по центру: на светлой заливке тёмное, на тёмной дорожке белое
  try { bar.label.setProperty(prop.MORE, { text: String(Math.round(st.k)), color: f >= 0.5 ? TEXT_DARK : TEXT_LIGHT }) } catch (e) { /* не критично */ }
}

function applyState(r) {
  if (!r || typeof r.k !== 'number') return
  st = { k: r.k, c: typeof r.c === 'number' ? r.c : -1, f: typeof r.f === 'number' ? r.f : 0, at: Date.now() }
  saveState()
  redraw()
}

function newId() {
  return 'w' + Date.now().toString(36) + Math.floor(Math.random() * 46656).toString(36)
}

Page(
  BasePage({
    onInit() {
      try { if (!ls) ls = new LocalStorage() } catch (e) { /* ошибка покажется в build */ }
      try { setStatusBarVisible(false) } catch (e) { /* не квадратный экран — полоски нет */ }
      try { setScrollLock({ lock: true }) } catch (e) { /* не критично */ }
    },

    build() {
      me = this
      guard('старт', () => { if (!ls) ls = new LocalStorage() })
      try { setStatusBarVisible(false) } catch (e) { /* не критично */ }
      try { setScrollLock({ lock: true }) } catch (e) { /* не критично */ }
      loadState()

      // чёрный фон на весь экран
      guard('фон', () => createWidget(widget.FILL_RECT, { x: 0, y: DY, w: 432, h: 514, color: 0x000000 }))

      // шкала: дорожка, заливка (длина и цвет от телефона), число по центру
      guard('шкала', () => {
        createWidget(widget.FILL_RECT, { x: LEFT, y: BAR_Y + DY, w: GRID_W, h: BAR_H, color: BAR_TRACK })
        const fill = createWidget(widget.FILL_RECT, { x: LEFT, y: BAR_Y + DY, w: 1, h: BAR_H, color: BAR_GRAY })
        const label = createWidget(widget.TEXT, {
          x: LEFT, y: BAR_Y + DY, w: GRID_W, h: BAR_H, color: TEXT_LIGHT, text_size: 34,
          align_h: align.CENTER_H, align_v: align.CENTER_V, text: '0'
        })
        bar = { fill: fill, label: label }
      })
      redraw()

      // девять кнопок
      for (let k = 0; k < ORDER.length; k++) {
        const d = ORDER[k]
        const col = k % 3
        const row = Math.floor(k / 3)
        guard('кнопка ' + d, () => {
          createWidget(widget.BUTTON, {
            x: LEFT + col * (TILE_W + GAP_X), y: TILE_Y0 + row * (TILE_H + GAP_Y) + DY, w: TILE_W, h: TILE_H,
            text: '', normal_src: 'd' + d + '.png', press_src: 'p' + d + '.png',
            click_func: () => { guard('нажатие', () => this.tap(d)) }
          })
        })
      }

      // связь: сразу спросить шкалу и отправить то, что не ушло; дальше повторять
      guard('связь', () => {
        this.sync(true)
        this.sendDue()
        timer = setInterval(() => {
          guard('таймер', () => {
            this.sendDue()
            this.sync(false)
          })
        }, 5000)
      })
    },

    onDestroy() {
      try { if (timer) clearInterval(timer) } catch (e) { /* не критично */ }
      timer = null
    },

    /** Нажатие на кнопку блюда d: в очередь, потом отправка. */
    tap(d) {
      const now = Date.now()
      pend.push({ id: newId(), d: d, ts: now, tried: 0 })
      if (pend.length > PEND_MAX) pend = pend.slice(pend.length - PEND_MAX)
      savePend()
      vibrate('tap')
      this.sendDue(true)
    },

    /** Отправить телефону первое неподтверждённое нажатие (по одному за раз). */
    sendDue(force) {
      const now = Date.now()
      if (inflight && now - inflightAt < 20000) return
      if (!pend.length) return
      const ev = pend[0]
      if (!force && ev.tried && now - ev.tried < RESEND_GAP) return
      ev.tried = now
      inflight = true
      inflightAt = now
      this.request({ method: 'ration.send', params: { t: 'add', id: ev.id, d: ev.d, ts: ev.ts } })
        .then((res) => {
          inflight = false
          const r = res && res.ok ? res.reply : null
          if (r && r.t === 'ack' && r.id === ev.id) {
            pend = pend.filter((e) => e.id !== ev.id)
            savePend()
            applyState(r)
            this.sendDue(true)
          }
        })
        .catch(() => { inflight = false })
    },

    /** Спросить у телефона шкалу за сегодня (раз в SYNC_GAP, если не ждём отправки нажатий). */
    sync(force) {
      const now = Date.now()
      if (!force && (pend.length || (syncing && now - syncAt < 30000) || now - syncAt < SYNC_GAP)) return
      syncing = true
      syncAt = now
      this.request({ method: 'ration.send', params: { t: 'sync' } })
        .then((res) => {
          syncing = false
          const r = res && res.ok ? res.reply : null
          if (r && r.t === 'state') applyState(r)
        })
        .catch(() => { syncing = false })
    }
  })
)
