/**
 * 棚 (#50)。編集の間の、道具・向き・開始の行は、折り返さない 1 行。道具や向きを替えても、棚の高さも canvas の場所も変わらない。
 *
 * 1 本目 (準備済みの棚):
 * - T1 準備を待つ間 (右の組が一番広い): 幅 320 でも頁があふれず、canvas の場所が同じ。編集に戻ると開始は画面の中で、編集に戻るは欠けない。
 *   余りのある幅 (600・760) では「準備を待っている」も欠けない
 * - T2 場所: 幅ごとに、道具 7 つと向きの全部を回して、canvas・道具の箱・開始の場所と大きさが全部同じ
 * - T3 1 行: ボタンの上の端が 1 通り・ボタン 27・棚 40 (字を 2 倍では 44 と 57)。ボタンの行の高さは書体に任せない (計算値が normal でない)。
 *   頁のあふれが縦も横も 0
 * - T4 隠れない: 選んだ道具が端の覆いに掛からない。向きと開始は、左・真ん中・右の 3 点で押しを受けるのが自分。
 *   向きの前置きは全部出るか全く出ないかで、名前と矢印が入る幅では名前が欠けず、矢印はいつも縮まない。余りのある幅では何も欠けない。
 *   向きは 92 px 以上で、中身より伸びない
 * - T5 書いてある値: スクロールバーが場所を取らない・overscroll-behavior-x・道具の間 8・左の空き 10・右の空き 20・覆いの色と場所・scroll-padding。
 *   余りのある幅では、箱は動かない
 * - T6 横に動く: 縦の wheel (Ctrl では動かない・Shift と斜めはブラウザのまま)・指の横のなぞり。棚から盤面への縦のなぞりは、
 *   頁に取られず (pointercancel 0)、盤面に何も入らない。動かした棚は、盤面の押しでも、全部見えている道具の押しでも戻らない
 * - T7 続きの印は、端で切れている道具がある側にだけ出る。右端のぼかし (覆いと印を隠した絵と比べる)。
 *   16 px だけ見えている道具を押す (押している時間 120 ms) と、選ばれて全部見える
 * - T8 Tab: 頁の頭から 7 つを順に回り、Shift+Tab で戻る。毎回、覆いに掛からない。箱そのものには止まらない
 * - T9 動かす時の行は今のまま (幅 320 でも 5 つとも画面の中・ボタンは 1 行の高さ)。1 段に収まる幅では、開始の前後で canvas が同じ。
 *   編集に戻ると、選んだ道具が見える
 * 2 本目 (失敗の時): 幅 320 でも、読み直すと開始が画面の中で、canvas の場所も頁の幅も変わらない。
 *
 * - CI の書体 (DejaVu だけ) では、今の症状 (折り返し) が出る幅が少ない。それで、字の間を広げる・狭める・字を 2 倍にする仕込みで、
 *   どの書体でも同じことを見る
 * - Playwright は headless でスクロールバーを隠すので、この 1 本だけ隠さない起動にする (設定の起動の引数は広げて残す)
 * - 数は board の TOOLS と ORIENTATIONS から作る (道具を足す PR は、ここを直さなくてよい)
 */

import { expect, test, type Page } from '@playwright/test'
import { ORIENTATIONS, TOOLS } from '@redstone-engine/board'
import { appRoot, callsOf, canvasOf, failWasm, holdWasm, hostsOf, pointOf, probeWasm, readPng, twoFrames, viewer, watchPage } from './support'

test.use({
  hasTouch: true,
  // 横のスクロールバーを隠さない起動 (設定の引数 (外を塞ぐ物ほか) は残す。最後に、外の取得が名前を引けずに落ちたことを見る)
  launchOptions: [async ({ launchOptions }, use) => {
    await use({ ...launchOptions, ignoreDefaultArgs: ['--hide-scrollbars'] })
  }, { scope: 'worker' }],
})

/** 道具の箱 (棚の中の、横に動く箱) */
const BOX = '[role="group"][aria-label="道具"]'
const WIDTHS = [1280, 320, 360, 375, 414, 600, 760]
/** 箱の端の覆いの幅 (左 10・右 20) */
const FADE = { left: 10, right: 20 }
/** 道具ごとに、向きのボタンを押す回数 (向きの数。向きの無い道具は 1 回見るだけ) */
const TURNS: Record<string, number> = Object.fromEntries(TOOLS.map(t => [`tool-${t}`, t === 'eraser' ? 1 : Math.max(1, ORIENTATIONS[t].length)]))
/** 1 つの幅で見る組の数 (開いた時 + 道具と向きの全部) */
const SEEN = 1 + Object.values(TURNS).reduce((a, b) => a + b, 0)
/** 書いてある値: 道具の間・覆いの色 (棚の背景色から透明へ)・mask が無い・scroll-padding */
const LOOK = ['8px', 'linear-gradient(toright,rgb(38,38,42),rgba(0,0,0,0)10px,rgba(0,0,0,0)calc(100%-20px),rgb(38,38,42))', 'none', '10px 20px']

/**
 * 今の幅で、道具 7 つと向きの全部を回し、canvas の場所・道具の箱と開始の場所・棚の高さ・隠れた物・欠けた字を集める。
 * 道具と向きは、ページの中で押す (1 回ごとに、描いて、箱の幅の見張りが知らせるまで待つ)
 */
const sweep = (page: Page) => page.evaluate(async ({ BOX, fade, TURNS }) => {
  const el = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`)
  const canvas = document.querySelector('[data-viewer-status] canvas')!
  const box = document.querySelector<HTMLElement>(BOX)!
  // 棚は、開始の組の親 (箱の親に依らない)
  const row = () => el('btn-start')!.parentElement!.parentElement!
  const frame = () => new Promise<void>(r => requestAnimationFrame(() => setTimeout(r, 0)))
  const rect = (e: Element) => { const b = e.getBoundingClientRect(); return [b.left, b.top, b.width, b.height] }
  const mine = (e: Element, x: number) => { const b = e.getBoundingClientRect(); return e.contains(document.elementFromPoint(x, (b.top + b.bottom) / 2)) }
  const textW = (e: Element) => { const r = document.createRange(); r.selectNodeContents(e); return r.getBoundingClientRect().width }
  /** 覆いの内側に見える幅が、min(道具の幅, 内側の幅) − 1 以上か (入らない道具は、内側いっぱいに見えていればよい) */
  const clear = (tool: Element) => {
    const [t, b] = [tool.getBoundingClientRect(), box.getBoundingClientRect()]
    const seen = Math.min(t.right, b.right - fade.right) - Math.max(t.left, b.left + fade.left)
    return seen >= Math.min(t.width, b.width - fade.left - fade.right) - 1
  }
  const look = (tool: HTMLElement) => {
    const o = el('btn-orientation')
    const start = el('btn-start')!
    const end = start.parentElement!
    const hidden: string[] = []
    if (!clear(tool)) hidden.push(tool.dataset.testid!)
    for (const e of [o, start]) {
      if (e === null) continue
      const b = e.getBoundingClientRect()
      if (![b.left + 3, (b.left + b.right) / 2, b.right - 3].every(x => mine(e, x))) hidden.push(e.dataset.testid!)
    }
    // 向きの中身: 前置き・名前・矢印の字の箱 (中に字だけを持つ span)。矢印は字で探す
    const parts = o === null ? [] : [...o.querySelectorAll('span')].filter(e => e.childElementCount === 0)
    const arrow = parts.find(e => /^ [↑→↓←]$/.test(e.textContent ?? '')) ?? null
    const name: string[] = []
    if (o !== null) {
      const pre = parts.find(e => e.textContent === '向き (R): ')!
      const label = parts.find(e => e !== pre && e !== arrow)!
      const b = o.getBoundingClientRect(), p = pre.getBoundingClientRect(), l = label.getBoundingClientRect()
      const arrowW = arrow === null ? 0 : textW(arrow)
      if (/[↑→↓←]$/.test(o.textContent ?? '')) {
        const a = arrow === null ? null : (() => { const r = document.createRange(); r.selectNodeContents(arrow); return r.getBoundingClientRect() })()
        if (a === null || a.right > b.right - 8 || arrowW > arrow!.getBoundingClientRect().width + 0.01 || !mine(o, (a.left + a.right) / 2)) name.push('矢印が欠ける')
      }
      // 前置きが見えるのは、名前と同じ段にある時だけ (段の箱は 1 行の高さで、ほかの段は隠れる)
      const preSeen = p.top < l.bottom - 1 && p.bottom > l.top + 1
      const lack = textW(label) - l.width > 0.01
      const inner = b.width - 22
      if (preSeen && (p.left < b.left + 10.9 || lack)) name.push('前置きが途中で切れる')
      if (lack && textW(label) + arrowW <= inner - 0.02) name.push('入るのに名前が欠ける')
      if (!preSeen && textW(pre) + textW(label) + arrowW <= inner - 0.02) name.push('入るのに前置きが出ない')
      if (end.getBoundingClientRect().left - b.right > 8.5 && (lack || !preSeen)) name.push('余りがあるのに欠ける')
      if (b.width < 92 - 0.01) name.push('92 px より狭い')
      if (b.width > Math.max(92, textW(pre) + textW(label) + arrowW + 22) + 1) name.push('中身より伸びる')
      if (getComputedStyle(label).textOverflow !== 'ellipsis') name.push('省略の印が無い')
    }
    const tools = [...document.querySelectorAll('[data-testid^="tool-"]')].map(e => e.getBoundingClientRect())
    const bb = box.getBoundingClientRect()
    const s = getComputedStyle(box)
    return {
      what: [tool.dataset.testid, o?.dataset.face, o?.dataset.facing].join(' '),
      canvas: rect(canvas), box: rect(box), start: rect(start),
      heights: [...new Set([...document.querySelectorAll<HTMLElement>('[data-testid^="tool-"], [data-testid="btn-orientation"], [data-testid="btn-start"]')].map(b => b.getBoundingClientRect().height))],
      rows: new Set([...row().querySelectorAll('button')].map(b => Math.round(b.getBoundingClientRect().top))).size,
      shelf: row().getBoundingClientRect().height,
      page: [document.documentElement.scrollWidth - innerWidth, document.documentElement.scrollHeight - innerHeight],
      bar: box.offsetHeight - box.clientHeight,
      over: s.overscrollBehaviorX,
      hidden, name,
      look: [s.columnGap, getComputedStyle(box.nextElementSibling!).backgroundImage.replace(/ /g, ''), s.maskImage, `${s.scrollPaddingLeft} ${s.scrollPaddingRight}`],
      // 覆いは箱と同じ場所と大きさ (ずれると、箱の端がぼけない。右端は続きの印が隠すので、絵の比べでは見えない)
      cover: (() => { const f = box.nextElementSibling!.getBoundingClientRect(); return [f.left - bb.left, f.top - bb.top, f.right - bb.right, f.bottom - bb.bottom].map(x => Math.round(x)) })(),
      // 左の空き・右の空き (最後の道具の右から、動かせる幅の終わりまで)・箱の右の余白・列の終わりの空きの幅
      ends: [tools[0].left - bb.left + box.scrollLeft, box.scrollWidth - (tools.at(-1)!.right - bb.left + box.scrollLeft), parseFloat(s.paddingRight), box.lastElementChild!.getBoundingClientRect().width].map(x => Math.round(x)),
      // 余りのある幅 (向きの場所と開始の組の間が空いている) では、箱は動かない
      slack: (() => {
        const spare = end.getBoundingClientRect().left - (o === null ? bb.right + 92 : o.getBoundingClientRect().right) - 8
        return spare > 0.5 ? box.scrollWidth - box.clientWidth : 0
      })(),
      line: [...new Set([...row().querySelectorAll('button')].map(b => (getComputedStyle(b).lineHeight === 'normal' ? 'normal' : 'set')))],
    }
  }
  await frame()
  const out = [look(document.querySelector<HTMLElement>('[aria-pressed="true"]')!)]
  for (const tool of [...document.querySelectorAll<HTMLElement>('[data-testid^="tool-"]')]) {
    tool.click()
    await frame()
    for (let i = 0; i < TURNS[tool.dataset.testid!]; i++) {
      out.push(look(tool))
      el('btn-orientation')?.click()
      await frame()
    }
  }
  return out
}, { BOX, fade: FADE, TURNS })

/** 仕込み (style を足す)。名前で選ぶ */
const SETUPS = {
  そのまま: '',
  // 字の幅は書体で変わる (日本語の書体の無い環境では狭い)。字の間を広げて、どの環境でも箱があふれる形を作る
  字の間を広げて: '[data-testid^="tool-"], [data-testid="btn-orientation"] { letter-spacing: 6px }',
  // 字の間を狭めて、向きの名前が、空けた 92 px より短い形を作る
  字の間を狭めて: '[data-testid^="tool-"], [data-testid="btn-orientation"] { letter-spacing: -5px !important }',
  // 字を 2 倍にする (ブラウザの字の大きさの設定)。字が切れずに、棚の高さも字に合わせて増える
  字を2倍にして: '[data-testid^="tool-"], [data-testid="btn-orientation"], [data-testid="btn-start"] { font-size: 26px }',
} as const

/** 足した style を覚えて、外す */
function styles(page: Page) {
  const added: Awaited<ReturnType<Page['addStyleTag']>>[] = []
  return {
    add: async (css: string) => { if (css !== '') added.push(await page.addStyleTag({ content: css })) },
    clear: async () => {
      for (const e of added.splice(0)) await e.evaluate(e => (e as Element).remove())
    },
  }
}

test('棚は 1 行: 幅 320〜1280 で、道具と向きを替えても、canvas・道具の箱・開始の場所が変わらない。棚は wheel・指・Tab で横に動き、盤面には入らない', async ({ page }) => {
  test.setTimeout(90_000)
  const log = watchPage(page)
  await probeWasm(page)
  const gate = await holdWasm(page)
  const css = styles(page)

  // ── T1 開始の準備を待つ間 (右の組が一番広い): 幅 320 でも頁があふれず、1 行のまま ──
  await page.setViewportSize({ width: 320, height: 780 })
  await page.goto('/')
  await expect(viewer(page)).toHaveAttribute('data-viewer-status', 'ready', { timeout: 30_000 })
  // 字の幅は書体で変わるので、字の間を広げて、どの環境でも収まらない形を作る
  await css.add('[data-testid="btn-edit"], [data-testid="btn-start"] { letter-spacing: 6px }')
  const idle = await canvasOf(page).boundingBox()
  await page.getByTestId('btn-start').click()
  await expect(appRoot(page)).toHaveAttribute('data-player', 'starting')
  for (const tool of ['lever', 'dust']) {
    await page.evaluate(t => document.querySelector<HTMLElement>(`[data-testid="tool-${t}"]`)!.click(), tool)
    await twoFrames(page)
    expect(await canvasOf(page).boundingBox()).toEqual(idle)
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0)
    await expect(page.getByTestId('btn-edit')).toBeInViewport({ ratio: 1 })
    await expect(page.getByTestId('btn-start')).toBeInViewport({ ratio: 1 })
  }
  /** ボタンの字が、字の場所 (幅 − 余白 20 − 枠 2) より何 px はみ出すか */
  const lackOf = (id: string) => page.evaluate(id => {
    const b = document.querySelector(`[data-testid="${id}"]`)!
    const r = document.createRange()
    r.selectNodeContents(b)
    return r.getBoundingClientRect().width - (b.getBoundingClientRect().width - 22)
  }, id)
  expect(await lackOf('btn-edit'), '編集に戻る (幅 320・字の間を広げて)').toBeLessThan(0.01)
  await css.clear()
  for (const width of [600, 760]) {
    await page.setViewportSize({ width, height: 780 })
    await twoFrames(page)
    expect(await lackOf('btn-start'), `準備を待っている (幅 ${width})`).toBeLessThan(0.01)
  }
  await page.setViewportSize({ width: 320, height: 780 })
  await page.getByTestId('btn-edit').click()
  gate.open()
  await expect(appRoot(page)).toHaveAttribute('data-engine-state', 'ready')

  // ── T2〜T5 幅と仕込みごとに、道具と向きの全部を回す ──
  for (const [name, setup] of Object.entries(SETUPS)) {
    await css.clear()
    await css.add(setup)
    const big = name === '字を2倍にして'
    const height = big ? 44 : 27
    for (const width of WIDTHS.filter(w => !big || w >= 600)) {
      await page.setViewportSize({ width, height: 780 })
      const seen = await sweep(page)
      expect(seen.length).toBe(SEEN)
      expect(new Set(seen.slice(1).map(s => s.what)).size, '見た組が全部違う').toBe(SEEN - 1)
      const { canvas, box, start } = seen[0]
      const want = {
        canvas, box: [box[0], box[1], box[2], height + 12], start, heights: [height], rows: 1, shelf: height + 13, page: [0, 0], bar: 0,
        over: 'contain', hidden: [], name: [], look: LOOK, cover: [0, 0, 0, 0], ends: [10, 20, 0, 12], slack: 0, line: ['set'],
      }
      // 違った所を題に出す (道具と向きの名前つき)
      const off = new Set<string>()
      for (const s of seen) {
        for (const [k, v] of Object.entries(want)) {
          const got = (s as Record<string, unknown>)[k]
          if (JSON.stringify(got) !== JSON.stringify(v)) off.add(['hidden', 'name', 'look', 'cover', 'ends', 'slack'].includes(k) ? `${k}(${JSON.stringify(got)})@${s.what}` : k)
        }
      }
      expect(seen, `${name}・幅 ${width}〔${[...off].slice(0, 6).join(',')}〕`).toEqual(seen.map(s => ({ what: s.what, ...want })))
    }
  }

  // ── T4 前置きが半分だけ入る幅 (壁付き・北向き): 前置きは出ず、名前と矢印は欠けない ──
  await css.clear()
  await page.setViewportSize({ width: 1280, height: 780 })
  await page.getByTestId('tool-lever').click()
  await page.keyboard.press('r')
  const half = await page.evaluate(() => {
    const o = document.querySelector('[data-testid="btn-orientation"]')!
    const spare = document.querySelector('[data-testid="btn-start"]')!.parentElement!.getBoundingClientRect().left - o.getBoundingClientRect().right - 8
    const pre = [...o.querySelectorAll('span')].find(e => e.textContent === '向き (R): ')!
    return Math.round(1280 - spare - pre.getBoundingClientRect().width / 2)
  })
  await page.setViewportSize({ width: half, height: 780 })
  expect((await sweep(page)).filter(s => s.name.length > 0).map(s => `${s.what}: ${s.name}`), `前置きが半分の幅 ${half}`).toEqual([])

  // ── T6 幅 360: 棚は横に動き、盤面には何も入らない (字の間を広げて、どの書体でもあふれる形で見る) ──
  await css.add(SETUPS.字の間を広げて)
  await page.setViewportSize({ width: 360, height: 780 })
  await page.getByTestId('tool-lever').click()
  const scroll = (to?: number) => page.evaluate(({ BOX, to }) => {
    const s = document.querySelector(BOX)!
    if (to !== undefined) s.scrollLeft = to
    return { left: s.scrollLeft, max: s.scrollWidth - s.clientWidth }
  }, { BOX, to })
  expect((await scroll(0)).max).toBeGreaterThan(100)
  const p = await pointOf(page, [7, 1, 7])
  const before = await callsOf(page, 'rse_input')
  const at = (await page.getByTestId('tool-lever').boundingBox())!
  const y = at.y + at.height / 2
  // 縦の wheel で横に動く (上へは戻る)。Ctrl では動かない。Shift と斜めは、ブラウザが横の分だけ動かす (2 倍にしない)
  await page.mouse.move(at.x + 10, y)
  await page.mouse.wheel(0, 60)
  await expect.poll(async () => (await scroll()).left, '縦の wheel 60').toBe(60)
  await page.mouse.wheel(0, -30)
  await expect.poll(async () => (await scroll()).left, '上へ 30').toBe(30)
  await page.keyboard.down('Control')
  await page.mouse.wheel(0, 60)
  await page.keyboard.up('Control')
  await twoFrames(page)
  expect((await scroll()).left, 'Ctrl + wheel では動かない').toBe(30)
  await page.keyboard.down('Shift')
  await page.mouse.wheel(0, 10)
  await page.keyboard.up('Shift')
  await expect.poll(async () => (await scroll()).left, 'Shift + wheel は 1 回分').toBe(40)
  await twoFrames(page)
  expect((await scroll()).left, 'Shift + wheel は 1 回分').toBe(40)
  await page.mouse.wheel(4, 8)
  await expect.poll(async () => (await scroll()).left, '斜めは横の分だけ').toBe(44)
  await twoFrames(page)
  expect((await scroll()).left, '斜めは横の分だけ').toBe(44)
  // 動かした棚は、盤面に置いて消しても戻らない
  await page.mouse.click(p.x, p.y)
  await expect.poll(() => callsOf(page, 'rse_input')).toBe(before + 1)
  await page.mouse.click(p.x, p.y, { button: 'right' })
  await twoFrames(page)
  expect((await scroll()).left, '盤面に置いて消しても棚は動かない').toBe(44)
  const after = await callsOf(page, 'rse_input')
  // 覆いの内側に全部見えている道具を押しても、棚は動かない
  const seenTool = await page.evaluate(({ BOX, fade }) => {
    const s = document.querySelector(BOX)!, b = s.getBoundingClientRect()
    const all = [...document.querySelectorAll<HTMLElement>('[data-testid^="tool-"]')]
    s.scrollLeft = 0
    s.scrollLeft = all[1].getBoundingClientRect().left - b.left - 22
    const t = all.find(e => e.getBoundingClientRect().left >= b.left + fade.left && e.getBoundingClientRect().right <= b.right - fade.right)
    return { id: t?.dataset.testid, left: s.scrollLeft }
  }, { BOX, fade: FADE })
  expect(seenTool.id, '全部見えている道具がある').toBeDefined()
  await page.getByTestId(seenTool.id!).click()
  await twoFrames(page)
  expect((await scroll()).left, '全部見えている道具を押しても棚は動かない').toBe(seenTool.left)
  await page.getByTestId('tool-lever').click()
  // 指で横になぞる
  await scroll(0)
  const cdp = await page.context().newCDPSession(page)
  const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', x = 0, ty = 0) =>
    cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y: ty }] })
  await touch('touchStart', 180, y)
  for (let x = 175; x >= 60; x -= 5) await touch('touchMove', x, y)
  await touch('touchEnd')
  await expect.poll(async () => (await scroll()).left, '指の横のなぞり').toBeGreaterThan(30)
  // 棚から盤面へ縦になぞっても、頁に取られず (pointercancel が来ない)、盤面に何も入らない
  await scroll(0)
  await page.evaluate(() => {
    const w = window as unknown as { cancels: number }
    w.cancels = 0
    window.addEventListener('pointercancel', () => { w.cancels++ }, true)
  })
  await touch('touchStart', 60, y)
  for (let ty = y; ty <= 400; ty += 20) await touch('touchMove', 60, ty)
  await touch('touchEnd')
  await twoFrames(page)
  expect(await page.evaluate(() => (window as unknown as { cancels: number }).cancels), '縦のなぞりの pointercancel').toBe(0)
  expect(await callsOf(page, 'rse_input')).toBe(after)
  expect(await pointOf(page, [7, 1, 7])).toEqual(p)
  await expect(page.getByTestId('tool-lever')).toHaveAttribute('aria-pressed', 'true')

  // ── T7 続きの印: 端で切れている道具がある側にだけ、箱の端に 10 px で出る (押しは通す) ──
  const marks = () => page.evaluate(BOX => {
    const b = document.querySelector(BOX)!.getBoundingClientRect()
    const t = document.querySelector('[data-testid="tool-lever"]')!.getBoundingClientRect()
    return [...document.querySelectorAll<HTMLElement>('[data-more]')].map(e => {
      const r = e.getBoundingClientRect()
      const edge = e.dataset.more === 'left' ? Math.abs(r.left - b.left) < 0.5 : Math.abs(r.right - b.right) < 0.5
      const fits = edge && Math.abs(r.width - 10) < 0.5 && r.top <= t.top && r.bottom >= t.bottom && getComputedStyle(e).pointerEvents === 'none'
      return `${e.dataset.more}${fits ? '' : '?'}`
    }).join(' ')
  }, BOX)
  await scroll(0)
  await expect.poll(marks, '左端').toBe('right')
  await scroll(60)
  await expect.poll(marks, '途中').toBe('left right')
  await scroll(99999)
  await expect.poll(marks, '右端').toBe('left')

  // ── T7 右端で切れている道具: 端は背景に溶け、印が描かれている。見えている端を押すと、選ばれて全部見える (押している間に動いて取りこぼさない) ──
  const cut = await page.evaluate(BOX => {
    const s = document.querySelector(BOX)!
    s.scrollLeft = 0
    const box = s.getBoundingClientRect()
    const b = [...document.querySelectorAll<HTMLElement>('[data-testid^="tool-"]')].find(e => e.getBoundingClientRect().left > box.right)!
    // 見えている幅を 16 にそろえる (書体で変わらないように)
    s.scrollLeft = b.getBoundingClientRect().left - (box.right - 16)
    return { id: b.dataset.testid!, x: box.right - 6, right: box.right, seen: box.right - b.getBoundingClientRect().left }
  }, BOX)
  expect(Math.abs(cut.seen - 16)).toBeLessThan(2)
  await expect.poll(marks).toBe('left right')
  await twoFrames(page)
  // 右端の 2 px の列: 覆いと印を隠すと道具が見え (背景との差が大きい)、隠さないと背景に近い
  const contrast = async (clip: { x: number; y: number; width: number; height: number }) => {
    const png = readPng(await page.screenshot({ clip }))
    let n = 0
    for (let i = 0; i < png.data.length; i += 4) n += Math.abs(png.data[i] - 38) + Math.abs(png.data[i + 1] - 38) + Math.abs(png.data[i + 2] - 42)
    return n
  }
  const edge = { x: Math.floor(cut.right) - 2, y: y - 16, width: 2, height: 32 }
  const faded = await contrast(edge)
  // 印の帯 (右端の 10 px) には、明るい線 (「›」) が描かれている
  const drawn = await contrast({ x: Math.floor(cut.right) - 10, y: y - 8, width: 10, height: 16 })
  const off = await page.addStyleTag({ content: `${BOX} ~ span { visibility: hidden !important }` })
  const plain = await contrast(edge)
  await off.evaluate(e => (e as Element).remove())
  expect(plain).toBeGreaterThan(500)
  expect(faded).toBeLessThan(plain / 4)
  expect(drawn, '印が描かれている').toBeGreaterThan(1000)
  await page.mouse.click(cut.x, y, { delay: 120 })
  await expect(page.getByTestId(cut.id)).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByTestId(cut.id)).toBeInViewport({ ratio: 1 })

  // ── T8 Tab: 頁の頭から 7 つを順に回り、帰りも、毎回覆いに掛からない (余分な停まりが無い) ──
  const unfaded = (t: string) => page.evaluate(({ BOX, fade, t }) => {
    const [a, b] = [document.querySelector(`[data-testid="tool-${t}"]`)!.getBoundingClientRect(), document.querySelector(BOX)!.getBoundingClientRect()]
    const seen = Math.min(a.right, b.right - fade.right) - Math.max(a.left, b.left + fade.left)
    return seen >= Math.min(a.width, b.width - fade.left - fade.right) - 1
  }, { BOX, fade: FADE, t })
  await expect(page.getByRole('group', { name: '道具' })).toHaveCount(1)
  // 箱には Tab が止まらない (tabIndex の値は付けなくても -1 なので、属性で見る)
  await expect(page.locator(BOX)).toHaveAttribute('tabindex', '-1')
  await scroll(0)
  await page.evaluate(() => {
    (document.activeElement as HTMLElement | null)?.blur()
    document.body.tabIndex = -1
    document.body.focus()
    document.body.removeAttribute('tabindex')
  })
  for (const t of TOOLS) {
    await page.keyboard.press('Tab')
    await expect(page.getByTestId(`tool-${t}`)).toBeFocused()
    await expect.poll(() => unfaded(t), `Tab ${t}`).toBe(true)
  }
  for (const t of [...TOOLS].reverse().slice(1)) {
    await page.keyboard.press('Shift+Tab')
    await expect(page.getByTestId(`tool-${t}`)).toBeFocused()
    await expect.poll(() => unfaded(t), `Shift+Tab ${t}`).toBe(true)
  }

  // ── T9 動かす時の行は今のまま (幅 320 でも 5 つとも画面の中)。編集に戻ると、選んだ道具が見える ──
  await css.clear()
  await page.setViewportSize({ width: 320, height: 780 })
  await page.getByTestId('tool-eraser').click()
  await page.getByTestId('btn-start').click()
  await expect(appRoot(page)).toHaveAttribute('data-player', 'paused')
  for (const id of ['btn-edit', 'tick-counter', 'btn-step', 'btn-play', 'btn-pause']) await expect(page.getByTestId(id)).toBeInViewport({ ratio: 1 })
  for (const id of ['btn-edit', 'btn-step', 'btn-play', 'btn-pause']) expect((await page.getByTestId(id).boundingBox())!.height, `${id} は 1 行の高さ`).toBeCloseTo(27, 1)
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0)
  await page.setViewportSize({ width: 600, height: 780 })
  await twoFrames(page)
  const run600 = (await canvasOf(page).boundingBox())!.height
  await page.getByTestId('btn-edit').click()
  await expect(page.getByTestId('btn-start')).toBeVisible()
  expect((await canvasOf(page).boundingBox())!.height, '1 段に収まる幅では、開始の前後で canvas が同じ').toBe(run600)
  await page.getByTestId('btn-start').click()
  await expect(appRoot(page)).toHaveAttribute('data-player', 'paused')
  await page.setViewportSize({ width: 320, height: 780 })
  await page.getByTestId('btn-edit').click()
  await expect(page.getByTestId('tool-eraser')).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByTestId('tool-eraser')).toBeInViewport({ ratio: 1 })

  expect(log.errors).toEqual([])
  // 外を塞ぐ起動の引数が残っている (この 1 本は起動の引数を差し替えるので、広げ忘れると、テクスチャの取得が外へ出る)
  expect(hostsOf(log.outside).length).toBeGreaterThan(0)
  await expect.poll(() => log.outsideFailed.length).toBe(log.outside.length)
  expect([...new Set(log.outsideFailed.map(f => f.error))]).toEqual(['net::ERR_NAME_NOT_RESOLVED'])
  expect(log.outsideResponded).toEqual([])
})

test('棚の失敗の時: 幅 320 でも、読み直すと開始が画面の中で、canvas の場所も頁の幅も変わらない', async ({ page }) => {
  const log = watchPage(page, { allowLocalLoadErrors: true })
  const wasm = await failWasm(page)
  await page.setViewportSize({ width: 320, height: 780 })
  await page.goto('/')
  await expect(appRoot(page)).toHaveAttribute('data-engine-state', 'failed')
  await expect(viewer(page)).toHaveAttribute('data-viewer-status', 'ready', { timeout: 30_000 })
  const failed = await canvasOf(page).boundingBox()
  for (const t of ['lever', 'dust']) {
    await page.evaluate(t => document.querySelector<HTMLElement>(`[data-testid="tool-${t}"]`)!.click(), t)
    await twoFrames(page)
    for (const id of ['btn-retry', 'btn-start']) await expect(page.getByTestId(id)).toBeInViewport({ ratio: 1 })
    expect(await canvasOf(page).boundingBox()).toEqual(failed)
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0)
  }
  wasm.open()
  await page.getByTestId('btn-retry').click()
  await expect(appRoot(page)).toHaveAttribute('data-engine-state', 'ready')
  await twoFrames(page)
  expect(await canvasOf(page).boundingBox()).toEqual(failed)
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0)
  await expect(page.getByTestId('btn-start')).toBeInViewport({ ratio: 1 })
  expect(log.errors).toEqual([])
})
