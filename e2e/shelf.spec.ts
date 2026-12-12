/**
 * 棚 (#50)。編集の間の、道具・向き・開始の行は、折り返さない 1 行。道具や向きを替えても、棚の高さも canvas の場所も変わらない。
 *
 * 1 本目 (準備済みの棚):
 * - T1 準備を待つ間 (右の組が一番広い): 開いた直後の最初の Tab は先頭の道具へ行く。開始を押すと箱だけが縮み (文書の幅は同じ)、
 *   選んだ消しゴムは覆いに掛からず、続きの印も道具の形と合う。幅 320 でも頁があふれず、canvas の場所が同じ。編集に戻ると開始は画面の中で、
 *   編集に戻るは欠けない。余りのある幅 (600・760) では「準備を待っている」も欠けない
 * - T2 場所: 幅ごとに、道具の全部と向きの全部を回して、canvas・道具の箱・開始の場所と大きさが全部同じ。幅が変わった後 (箱は動かさない) の
 *   続きの印が、道具の形と合う
 * - T3 1 行: ボタンの上の端が 1 通り・ボタン 27・棚 40 (字を 2 倍では 44 と 57)。ボタンの行の高さは書体に任せない (計算値が normal でない)。
 *   頁のあふれが縦も横も 0
 * - T4 隠れない: 選んだ道具が端の覆いに掛からない。向きと開始は、左・真ん中・右の 3 点で押しを受けるのが自分。
 *   向きの前置きは全部出るか全く出ないかで、名前と矢印が入る幅では名前が欠けず、矢印はいつも縮まない。名前と矢印は字の段の中に見えている。
 *   余りのある幅では何も欠けない。向きは 92 px 以上で、中身より伸びない
 * - T5 書いてある値: スクロールバーが場所を取らない・overscroll-behavior-x・道具の間 8・左の空き 10・右の空き 20・覆いの色と場所・scroll-padding。
 *   余りのある幅では、箱は動かない
 * - T6 横に動く: 縦の wheel (Ctrl では動かない・Shift と左右の斜めはブラウザのまま・行の単位は 1 行 16 px)・指の横のなぞり。
 *   棚から盤面への縦のなぞりは、頁に取られず (pointercancel 0)、盤面に何も入らない。動かした棚は、盤面の押しでも、全部見えている道具の押しでも、
 *   向きを回しても戻らない
 * - T7 続きの印は、端で切れている道具がある側にだけ出る (閾の手前と先も、道具の形と合う)。矢じりは外を向く。端のぼかし (印を隠した絵と、
 *   覆いと印を隠した絵を比べる)。16 px だけ見えている道具を押す (押している時間 120 ms) と、選ばれて全部見え、箱は覆いの内側まで最小だけ動く。
 *   幅が変わった時も、選んだ道具の所へ最小だけ動く
 * - T8 Tab: 頁の頭から道具の全部を順に回り、Shift+Tab で戻る。毎回、覆いに掛からない。箱そのものには止まらない
 * - T9 動かす時の行は今のまま (幅 320 でも 5 つとも画面の中・ボタンは 1 行の高さ)。1 段に収まる幅では、開始の前後で canvas が同じ。
 *   編集に戻ると、選んだ道具が見え、次の Tab は先頭の道具へ行く
 * 2 本目 (失敗の時): 幅 320 でも、読み直すと開始が画面の中で、canvas の場所も頁の幅も変わらない。
 *
 * - CI の書体 (DejaVu だけ) では、今の症状 (折り返し) が出る幅が少ない。それで、字の間を広げる・狭める・字を 2 倍にする仕込みで、
 *   どの書体でも同じことを見る (ブラウザの最小の字の大きさは shelf-minfont.spec.ts が見る)
 * - Playwright は headless でスクロールバーを隠すので、このファイルは隠さない起動にする (設定の起動の引数は広げて残す)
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
 * 今の幅で、道具の全部と向きの全部を回し、canvas の場所・道具の箱と開始の場所・棚の高さ・隠れた物・欠けた字を集める。
 * 道具と向きは、ページの中で押す (1 回ごとに、描いて、箱の幅の見張りが知らせるまで待つ)。
 * 初めに、幅が変わった後の続きの印を見る (`more`。合えば 'ok')。前の幅の終わりに先頭の道具を選んでおくので、箱は動かず、
 * 印を見直すのは箱の幅の見張りだけになる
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
      // 名前と矢印は、字の段 (1 行の高さ) の中にあり、真ん中の点で一番上にある (段の外へ出て隠れていない)。前置きは見ない
      const line = o.firstElementChild!.getBoundingClientRect()
      for (const e of [label, arrow]) {
        if (e === null) continue
        const r = e.getBoundingClientRect()
        const inLine = r.top >= line.top - 0.5 && r.bottom <= line.bottom + 0.5
        if (!inLine || document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2) !== e) name.push(`見えない:${e.textContent}`)
      }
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
      // 左の空き・右の空き (最後の道具の右から、列の終わりの空きの右の端 (= 動かせる幅の終わり。箱の右の余白は 0) まで)・箱の右の余白・
      // 列の終わりの空きの幅。右の空きは小数の端どうしで測ってから丸める (整数に丸まった scrollWidth と比べると、道具の幅の和の端数で
      // 1 ずれる。#71 で、CI の書体の「レッドストーンブロック」の幅の端数で 20 が 21 になった)
      ends: [tools[0].left - bb.left + box.scrollLeft, box.lastElementChild!.getBoundingClientRect().right - tools.at(-1)!.right, parseFloat(s.paddingRight), box.lastElementChild!.getBoundingClientRect().width].map(x => Math.round(x)),
      // 余りのある幅 (向きの場所と開始の組の間が空いている) では、箱は動かない
      slack: (() => {
        const spare = end.getBoundingClientRect().left - (o === null ? bb.right + 92 : o.getBoundingClientRect().right) - 8
        return spare > 0.5 ? box.scrollWidth - box.clientWidth : 0
      })(),
      line: [...new Set([...row().querySelectorAll('button')].map(b => (getComputedStyle(b).lineHeight === 'normal' ? 'normal' : 'set')))],
    }
  }
  /** 続きの印が、道具の形から決まる側 (最初の道具が箱の左端・最後の道具が箱の右端で切れている側) と合うか */
  const more = () => {
    const b = box.getBoundingClientRect()
    const t = [...box.querySelectorAll('[data-testid^="tool-"]')].map(e => e.getBoundingClientRect())
    const want = [t[0].left < b.left - 0.5 ? 'left' : '', t.at(-1)!.right > b.right + 0.5 ? 'right' : ''].filter(Boolean).join(' ')
    const got = [...document.querySelectorAll<HTMLElement>('[data-more]')].map(e => e.dataset.more).join(' ')
    return got === want ? 'ok' : `印 ${got || 'なし'} / 形 ${want || 'なし'}`
  }
  for (let i = 0; i < 3; i++) await frame()
  const opened = more()
  const out = [look(document.querySelector<HTMLElement>('[aria-pressed="true"]')!)]
  const tools = [...document.querySelectorAll<HTMLElement>('[data-testid^="tool-"]')]
  for (const tool of tools) {
    tool.click()
    await frame()
    for (let i = 0; i < TURNS[tool.dataset.testid!]; i++) {
      out.push(look(tool))
      el('btn-orientation')?.click()
      await frame()
    }
  }
  // 次の幅で箱が動かないように、先頭の道具を選んでおく (押した直後の印は、描き直しの前の物なので比べない)
  tools[0].click()
  await frame()
  return { more: opened, seen: out }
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
  // 開いた直後の最初の Tab は、先頭の道具へ行く (箱の幅の見張りが、Tab の出発点を選んだ道具へ移さない)
  await page.keyboard.press('Tab')
  await expect(page.getByTestId(`tool-${TOOLS[0]}`), '開いた直後の Tab').toBeFocused()
  await page.evaluate(() => document.querySelector<HTMLElement>('[data-testid="tool-eraser"]')!.click())
  // 字の幅は書体で変わるので、字の間を広げて、どの環境でも収まらない形を作る
  await css.add('[data-testid="btn-edit"], [data-testid="btn-start"] { letter-spacing: 6px }')
  const idle = await canvasOf(page).boundingBox()
  await page.getByTestId('btn-start').click()
  await expect(appRoot(page)).toHaveAttribute('data-player', 'starting')
  // 開始を押すと、右の組に編集に戻るが増えて、箱だけが縮む (文書の幅は同じ)。選んだ消しゴムは覆いに掛からず、印も道具の形と合う
  await expect.poll(() => page.evaluate(({ BOX, fade }) => {
    const box = document.querySelector(BOX)!, b = box.getBoundingClientRect()
    const t = document.querySelector('[data-testid="tool-eraser"]')!.getBoundingClientRect()
    const seen = Math.min(t.right, b.right - fade.right) - Math.max(t.left, b.left + fade.left)
    const clear = seen >= Math.min(t.width, b.width - fade.left - fade.right) - 1
    const tools = [...box.querySelectorAll('[data-testid^="tool-"]')].map(e => e.getBoundingClientRect())
    const want = [tools[0].left < b.left - 0.5 ? 'left' : '', tools.at(-1)!.right > b.right + 0.5 ? 'right' : ''].filter(Boolean).join(' ')
    const got = [...document.querySelectorAll<HTMLElement>('[data-more]')].map(e => e.dataset.more).join(' ')
    return `${clear ? '' : '消しゴムが覆いに掛かる・'}印 ${got || 'なし'} / 形 ${want || 'なし'}`
  }, { BOX, fade: FADE }), '準備を待つ間に縮んだ箱').toMatch(/^印 (.+) \/ 形 \1$/)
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
      const { more, seen } = await sweep(page)
      expect(more, `${name}・幅 ${width}: 幅が変わった後の続きの印`).toBe('ok')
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
  expect((await sweep(page)).seen.filter(s => s.name.length > 0).map(s => `${s.what}: ${s.name}`), `前置きが半分の幅 ${half}`).toEqual([])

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
  // 縦の wheel で横に動く (上へは戻る)。Ctrl では動かない。Shift と左右の斜めは、ブラウザが横の分だけ動かす (縦の分を足さない)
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
  await expect.poll(async () => (await scroll()).left, '右への斜めは横の分だけ').toBe(44)
  await twoFrames(page)
  expect((await scroll()).left, '右への斜めは横の分だけ').toBe(44)
  await page.mouse.wheel(-4, 8)
  await expect.poll(async () => (await scroll()).left, '左への斜めは横の分だけ').toBe(40)
  await twoFrames(page)
  expect((await scroll()).left, '左への斜めは横の分だけ').toBe(40)
  // 行の単位 (deltaMode 1) の縦の wheel は、1 行 16 px (実機のブラウザがこの単位で送るかは確かめていないので、形をここで固める)
  await page.evaluate(BOX => {
    document.querySelector(BOX)!.dispatchEvent(new WheelEvent('wheel', { deltaY: 3, deltaMode: 1, bubbles: true, cancelable: true }))
  }, BOX)
  expect((await scroll()).left, '行の単位の 3 行は 48 px').toBe(88)
  // 動かした棚は、盤面に置いて消しても戻らない
  await page.mouse.click(p.x, p.y)
  await expect.poll(() => callsOf(page, 'rse_input')).toBe(before + 1)
  await page.mouse.click(p.x, p.y, { button: 'right' })
  await twoFrames(page)
  expect((await scroll()).left, '盤面に置いて消しても棚は動かない').toBe(88)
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
  // 動かした棚は、向きを回しても (R・向きのボタン) 選んだ道具の所へ戻らない
  await scroll(0)
  await page.mouse.move(at.x + 10, y)
  await page.mouse.wheel(0, 60)
  await expect.poll(async () => (await scroll()).left, '縦の wheel 60').toBe(60)
  await page.keyboard.press('r')
  await page.getByTestId('btn-orientation').click()
  await twoFrames(page)
  expect((await scroll()).left, '向きを回しても棚は動かない').toBe(60)

  // ── T7 続きの印: 端で切れている道具がある側にだけ、箱の端に 10 px で出る (押しは通す) ──
  /** 印 (場所と大きさが合わない物には ? を付ける) と、道具の形から決まる側 (最初の道具が箱の左端・最後の道具が右端で切れている側) */
  const marks = () => page.evaluate(BOX => {
    const box = document.querySelector(BOX)!, b = box.getBoundingClientRect()
    const t = document.querySelector('[data-testid="tool-lever"]')!.getBoundingClientRect()
    const got = [...document.querySelectorAll<HTMLElement>('[data-more]')].map(e => {
      const r = e.getBoundingClientRect()
      const edge = e.dataset.more === 'left' ? Math.abs(r.left - b.left) < 0.5 : Math.abs(r.right - b.right) < 0.5
      const fits = edge && Math.abs(r.width - 10) < 0.5 && r.top <= t.top && r.bottom >= t.bottom && getComputedStyle(e).pointerEvents === 'none'
      return `${e.dataset.more}${fits ? '' : '?'}`
    }).join(' ')
    const tools = [...box.querySelectorAll('[data-testid^="tool-"]')].map(e => e.getBoundingClientRect())
    const want = [tools[0].left < b.left - 0.5 ? 'left' : '', tools.at(-1)!.right > b.right + 0.5 ? 'right' : ''].filter(Boolean).join(' ')
    return `${got}|${want}`
  }, BOX)
  // 閾 (左は動いた量が 10 を超える・右は残りが 20 を超える) の手前と先も見る。どの点でも、印は道具の形と合う
  const max = (await scroll(0)).max
  for (const [to, want] of [[0, 'right'], [5, 'right'], [30, 'left right'], [60, 'left right'], [max - 30, 'left right'], [max - 16, 'left'], [max, 'left']] as const) {
    await scroll(to)
    await expect.poll(marks, `動いた量 ${to} (動かせる量 ${max})`).toBe(`${want}|${want}`)
  }
  // 矢じりは外を向く: 印の帯の明るい画素の x の平均を行ごとに取り、真ん中の行が上下の端の行より右なら「›」、左なら「‹」
  await scroll(60)
  await expect.poll(marks).toBe('left right|left right')
  const pointing = async (side: string) => {
    const r = (await page.locator(`[data-more="${side}"]`).boundingBox())!
    const png = readPng(await page.screenshot({ clip: { x: Math.round(r.x), y: Math.round(r.y), width: 10, height: Math.round(r.height) } }))
    const rows: number[] = []
    for (let yy = 0; yy < png.height; yy++) {
      const xs: number[] = []
      for (let xx = 0; xx < png.width; xx++) if (png.data[(yy * png.width + xx) * 4] > 150) xs.push(xx)
      if (xs.length > 0) rows.push(xs.reduce((a, b) => a + b, 0) / xs.length)
    }
    if (rows.length < 3) return '描かれていない'
    const mid = rows[Math.floor(rows.length / 2)], ends = (rows[0] + rows.at(-1)!) / 2
    return mid > ends ? '›' : mid < ends ? '‹' : '?'
  }
  expect([await pointing('left'), await pointing('right')], '矢じりの向き').toEqual(['‹', '›'])

  // ── T7 端のぼかし: 印を隠すと覆いのぼかしだけが残り (背景に近い)、覆いも隠すと道具が見える (背景との差が大きい) ──
  /** 列の画素の、背景 (棚の色) との差の和 */
  const contrast = async (clip: { x: number; y: number; width: number; height: number }) => {
    const png = readPng(await page.screenshot({ clip }))
    let n = 0
    for (let i = 0; i < png.data.length; i += 4) n += Math.abs(png.data[i] - 38) + Math.abs(png.data[i + 1] - 38) + Math.abs(png.data[i + 2] - 42)
    return n
  }
  /** 印だけを隠した絵と、覆いと印を隠した絵の、列の差の和 */
  const fadeOf = async (clip: { x: number; y: number; width: number; height: number }) => {
    const noMark = await page.addStyleTag({ content: '[data-more] { visibility: hidden !important }' })
    const faded = await contrast(clip)
    const off = await page.addStyleTag({ content: `${BOX} ~ span { visibility: hidden !important }` })
    const plain = await contrast(clip)
    for (const e of [off, noMark]) await e.evaluate(e => (e as Element).remove())
    return { faded, plain }
  }
  // 左端: 動いた量 10 (左の印は出ず、先頭の道具の縁が箱の左端に来る) の、左端の 2 px の列
  await scroll(10)
  await expect.poll(marks).toBe('right|right')
  const boxLeft = await page.evaluate(BOX => document.querySelector(BOX)!.getBoundingClientRect().left, BOX)
  const leftEdge = await fadeOf({ x: Math.ceil(boxLeft), y: y - 16, width: 2, height: 32 })
  expect(leftEdge.plain, '左端の列 (覆いと印を隠して)').toBeGreaterThan(500)
  expect(leftEdge.faded, `左端の列: 覆いだけ ${leftEdge.faded} / 何も無し ${leftEdge.plain}`).toBeLessThan(leftEdge.plain / 4)

  // ── T7 右端で切れている道具: 端は背景に溶け、印が描かれている。見えている端を押すと、選ばれて全部見え、箱は覆いの内側まで最小だけ動く ──
  const cut = await page.evaluate(({ BOX, fade }) => {
    const s = document.querySelector(BOX)!
    s.scrollLeft = 0
    const box = s.getBoundingClientRect()
    const b = [...document.querySelectorAll<HTMLElement>('[data-testid^="tool-"]')].find(e => e.getBoundingClientRect().left > box.right)!
    // 見えている幅を 16 にそろえる (書体で変わらないように)
    s.scrollLeft = b.getBoundingClientRect().left - (box.right - 16)
    const r = b.getBoundingClientRect()
    // 押した後の動いた量: その道具の右端が、覆いの内側の右端 (箱の右端 − 20) に来る値 (動かせる量で止まる)
    const to = Math.min(s.scrollLeft + r.right - (box.right - fade.right), s.scrollWidth - s.clientWidth)
    return { id: b.dataset.testid!, x: box.right - 6, right: box.right, seen: box.right - r.left, to }
  }, { BOX, fade: FADE })
  expect(Math.abs(cut.seen - 16)).toBeLessThan(2)
  await expect.poll(marks).toBe('left right|left right')
  await twoFrames(page)
  const rightEdge = await fadeOf({ x: Math.floor(cut.right) - 2, y: y - 16, width: 2, height: 32 })
  // 印の帯 (右端の 10 px) には、明るい線 (「›」) が描かれている
  const drawn = await contrast({ x: Math.floor(cut.right) - 10, y: y - 8, width: 10, height: 16 })
  expect(rightEdge.plain, '右端の列 (覆いと印を隠して)').toBeGreaterThan(500)
  expect(rightEdge.faded, `右端の列: 覆いだけ ${rightEdge.faded} / 何も無し ${rightEdge.plain}`).toBeLessThan(rightEdge.plain / 4)
  expect(drawn, '印が描かれている').toBeGreaterThan(1000)
  await page.mouse.click(cut.x, y, { delay: 120 })
  await expect(page.getByTestId(cut.id)).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByTestId(cut.id)).toBeInViewport({ ratio: 1 })
  expect(Math.abs((await scroll()).left - cut.to), `押した後の動いた量 (${cut.to} のはず)`).toBeLessThanOrEqual(1)

  // ── T7 幅が変わった時も、選んだ道具を覆いの内側へ動かす量は最小 (真ん中の道具で見る。端の道具は動かせる量の端で止まり、見分けられない) ──
  await page.getByTestId('tool-repeater').click()
  await page.setViewportSize({ width: 1280, height: 780 })
  await twoFrames(page)
  expect((await scroll()).max, '幅 1280 では箱が動かない').toBe(0)
  await page.setViewportSize({ width: 320, height: 780 })
  await twoFrames(page)
  await twoFrames(page)
  const shrunk = await page.evaluate(({ BOX, fade }) => {
    const s = document.querySelector(BOX)!, b = s.getBoundingClientRect()
    const t = document.querySelector('[data-testid="tool-repeater"]')!.getBoundingClientRect()
    // 幅が変わる前 (動いた量 0) から、右端を覆いの内側の右端へ寄せる値
    const want = Math.max(0, Math.min(t.right + s.scrollLeft - b.left - (b.width - fade.right), s.scrollWidth - s.clientWidth))
    return { left: s.scrollLeft, want }
  }, { BOX, fade: FADE })
  expect(Math.abs(shrunk.left - shrunk.want), `幅 1280 → 320 の後の動いた量 (${shrunk.want} のはず)`).toBeLessThanOrEqual(1)
  // 幅を戻す (箱の幅の見張りが選んだ道具の所へ動かし終えてから、次へ進む)
  await page.setViewportSize({ width: 360, height: 780 })
  await twoFrames(page)

  // ── T8 Tab: 頁の頭から道具の全部を順に回り、帰りも、毎回覆いに掛からない (余分な停まりが無い) ──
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
  // 編集に戻った直後の Tab も、先頭の道具へ行く (箱ができ直した時の見張りが、Tab の出発点を選んだ道具へ移さない)
  await page.keyboard.press('Tab')
  await expect(page.getByTestId(`tool-${TOOLS[0]}`), '編集に戻った直後の Tab').toBeFocused()

  expect(log.errors).toEqual([])
  // 外を塞ぐ起動の引数が残っている (このファイルは起動の引数を差し替えるので、広げ忘れると、テクスチャの取得が外へ出る)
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
