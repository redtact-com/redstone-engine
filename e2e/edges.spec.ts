/**
 * 1 本の流れの外の確かめ (#19)。PR #18 が 7 本目に回した、アプリの画面で起きる物と、連続・止めるのつなぎ。
 *
 * - (5) と (6) の失敗は、init script で包んだ wasm の書き出しが投げる**疑似の失敗**で、wasm の中の本物の trap や
 *   本物の読み込みの失敗ではない (PR の本文の UNVERIFIED に書く)
 * - wasm の取得は page.route で止める・塞ぐ (手元の外は、起動の引数で全部の test について塞いである)
 * - (8) の寄りは、窓口の blockToClient の点から逆算する (support.ts の zoom2D・zoom3D。窓口に口は足さない)
 */

import { test, expect, type Page } from '@playwright/test'
import {
  appRoot, armFault, callsOf, canvasOf, clickCell, diffPixels, expectTick, failWasm, holdWasm, openReady, pointOf,
  probeWasm, readCell, readPng, twoFrames, viewer, wasmProbe, watchPage, zoom2D, zoom3D, type P3,
} from './support'

const DUST = 'redstone_wire'
const LAMP_OFF = 'redstone_lamp[lit=false]'
const LEVER_OFF = 'lever[face=floor,facing=north,powered=false]'

const statusLine = (page: Page) => page.getByTestId('status-line')

/** 描く側の準備 (エンジンを待たない) */
async function viewerReady(page: Page): Promise<void> {
  await expect(viewer(page)).toHaveAttribute('data-viewer-status', 'ready', { timeout: 30_000 })
}

test('(1) 2D の右ボタン: 右ドラッグ 60 px はパンして消さない・動かさない右クリックは消す・手ぶれ 4 px の右クリックは押したマスを消し、隣は残す', async ({ page }) => {
  const log = watchPage(page)
  await openReady(page)
  // contextmenu と pointerup の順を、ページの中で記録する (右ボタンの押しごと)
  await page.evaluate(() => {
    const canvas = document.querySelector('[data-viewer-status] canvas')
    if (canvas === null) throw new Error('canvas が無い')
    const order: string[] = []
    ;(window as unknown as { __order: string[] }).__order = order
    for (const type of ['pointerdown', 'contextmenu', 'pointerup'] as const) {
      canvas.addEventListener(type, e => {
        if (type === 'contextmenu' || (e as PointerEvent).button === 2) order.push(type)
      }, { capture: true })
    }
  })
  const takeOrder = () => page.evaluate(() => {
    const w = window as unknown as { __order: string[] }
    return w.__order.splice(0)
  })

  await page.getByTestId('tool-dust').click()
  const row: P3[] = [[6, 1, 7], [7, 1, 7], [8, 1, 7], [9, 1, 7]]
  for (const pos of row) await clickCell(page, pos)
  for (const pos of row) expect(await readCell(page, 'designAt', pos)).toContain(DUST)

  // 右ドラッグ 60 px: 盤面がパンし (描く点が動く)、ダストは消えない
  const p = await pointOf(page, [7, 1, 7])
  await page.mouse.move(p.x, p.y)
  await page.mouse.down({ button: 'right' })
  await page.mouse.move(p.x + 60, p.y, { steps: 6 })
  await page.mouse.up({ button: 'right' })
  expect(await takeOrder()).toEqual(['pointerdown', 'contextmenu', 'pointerup'])
  const moved = await pointOf(page, [7, 1, 7])
  expect(Math.abs(moved.x - p.x)).toBeGreaterThan(30)
  for (const pos of row) expect(await readCell(page, 'designAt', pos)).toContain(DUST)

  // 動かさない右クリック: 消える
  await clickCell(page, [9, 1, 7], 'right')
  expect(await takeOrder()).toEqual(['pointerdown', 'contextmenu', 'pointerup'])
  await expect.poll(() => readCell(page, 'designAt', [9, 1, 7])).toBeNull()

  // 手ぶれのある右クリック: (7,1,7) と (8,1,7) の中心の中点から右へ 1 px を押し、右へ 4 px 動かして離す → (8,1,7) が消え、(7,1,7) は残る。
  // 中心は段の上の高さ (y+0.5) で写るので、中点は引く面のマスの境とずれる (見直しの測りでは、中点 +3 px が引く面の約 4.4 px 内側)。
  // +1 px にしたので、押した座標をパンの後のカメラで引き直す形 (PR #18 の 9b5f6de より前) は (7,1,7) を引いて落ちる (変異で確かめた)。
  // 離した時の座標で引き直す形 (IsometricView の pointerup で引く) は、この盤面 (y 0〜1・層 1) では押したマスと同じになり、e2e で見分けられない。
  // SecondaryPress の単体の試験も、クラスが引き直さないことだけを見て、IsometricView のつなぎは見ない。いまはどの試験でも落ちない (PR の「後で」)
  const c8 = await pointOf(page, [8, 1, 7])
  const c7 = await pointOf(page, [7, 1, 7])
  const x0 = c8.x - (c8.x - c7.x) / 2 + 1
  await page.mouse.move(x0, c8.y)
  await page.mouse.down({ button: 'right' })
  await page.mouse.move(x0 + 4, c8.y, { steps: 4 })
  await page.mouse.up({ button: 'right' })
  expect(await takeOrder()).toEqual(['pointerdown', 'contextmenu', 'pointerup'])
  await expect.poll(() => readCell(page, 'designAt', [8, 1, 7])).toBeNull()
  expect(await readCell(page, 'designAt', [7, 1, 7])).toContain(DUST)
  expect(await readCell(page, 'designAt', [6, 1, 7])).toContain(DUST)
  expect(log.errors).toEqual([])
})

test('(2) wasm を取れない → failed・読み直す・「エンジン: 失敗」→ 盤面を押しても置かれず理由が出る → 取得を通して読み直す → 準備済み', async ({ page }) => {
  const log = watchPage(page, { allowLocalLoadErrors: true })
  const wasm = await failWasm(page)
  await page.goto('/')
  const root = appRoot(page)
  await expect(root).toHaveAttribute('data-engine-state', 'failed')
  await expect(page.getByTestId('btn-retry')).toBeVisible()
  await expect(page.getByTestId('engine-state')).toHaveText('エンジン: 失敗')
  await expect(statusLine(page)).toContainText('エンジンを読み込めない')
  expect(wasm.failed()).toBe(1)

  // 盤面 (床) は描けていて押せるが、置かれない。理由が出る
  await viewerReady(page)
  await page.getByTestId('tool-lamp').click()
  await clickCell(page, [5, 1, 5])
  // 文の継ぎ目 (「読み込めなかったなので」) は見ない。理由 (読み込めなかった) と、受けない道具を見る
  await expect(statusLine(page)).toContainText('エンジンを読み込めなかった')
  await expect(statusLine(page)).toContainText('ランプを受けない')
  expect(await readCell(page, 'designAt', [5, 1, 5])).toBeNull()

  wasm.open()
  await page.getByTestId('btn-retry').click()
  await expect(root).toHaveAttribute('data-engine-state', 'ready')
  await expect(page.getByTestId('btn-retry')).toHaveCount(0)
  await expect(page.getByTestId('engine-state')).toHaveText('エンジン: 準備済み')
  await clickCell(page, [5, 1, 5])
  await expect.poll(() => readCell(page, 'designAt', [5, 1, 5])).toBe(LAMP_OFF)
  expect(log.errors).toEqual([])
})

test('(3) 失敗の間に開始を押す →「始められない」→ 読み直して準備済みになると、その理由が消える (dismiss)', async ({ page }) => {
  const log = watchPage(page, { allowLocalLoadErrors: true })
  const wasm = await failWasm(page)
  await page.goto('/')
  const root = appRoot(page)
  await expect(root).toHaveAttribute('data-engine-state', 'failed')
  await page.getByTestId('btn-start').click()
  await expect(statusLine(page)).toContainText('始められない')
  await expect(root).toHaveAttribute('data-player', 'idle')
  await expect(root).toHaveAttribute('data-mode', 'edit')

  wasm.open()
  await page.getByTestId('btn-retry').click()
  await expect(root).toHaveAttribute('data-engine-state', 'ready')
  await expect(statusLine(page)).not.toContainText('始められない')
  expect(log.errors).toEqual([])
})

test('(4) wasm の取得を止める → 準備の前に盤面を押すと理由を出して置かない → 開始 → starting (押せない「準備を待っている」・盤面は理由を出して置かない) → 編集に戻る → 取得を通しても始まらない → もう一度開始すると tick 0', async ({ page }) => {
  const log = watchPage(page)
  const wasm = await holdWasm(page)
  await page.goto('/')
  const root = appRoot(page)
  await viewerReady(page)
  await expect(root).toHaveAttribute('data-engine-state', 'loading')
  expect(wasm.held()).toBe(1)

  // 開始の前 (idle) に、準備の前の盤面を押す: 編集の流れが断り、理由を出す (再生器の notifyBusy の道とは別)
  await page.getByTestId('tool-lamp').click()
  await clickCell(page, [3, 1, 3])
  await expect(statusLine(page)).toContainText('エンジンの準備の前なので、ランプを受けない')
  expect(await readCell(page, 'designAt', [3, 1, 3])).toBeNull()
  await expect(root).toHaveAttribute('data-player', 'idle')

  await page.getByTestId('btn-start').click()
  await expect(root).toHaveAttribute('data-player', 'starting')
  await expect(page.getByTestId('btn-start')).toBeDisabled()
  await expect(page.getByTestId('btn-start')).toHaveText('準備を待っている')
  await clickCell(page, [3, 1, 3])
  await expect(statusLine(page)).toContainText('盤面は受けない')
  expect(await readCell(page, 'designAt', [3, 1, 3])).toBeNull()

  // 待っている開始を取り消す
  await page.getByTestId('btn-edit').click()
  await expect(root).toHaveAttribute('data-player', 'idle')
  await expect(page.getByTestId('btn-start')).toBeEnabled()

  // 取得を通す: 準備済みになっても、取り消した開始は始まらない
  wasm.open()
  await expect(root).toHaveAttribute('data-engine-state', 'ready')
  await twoFrames(page)
  await expect(root).toHaveAttribute('data-player', 'idle')
  await expect(root).toHaveAttribute('data-mode', 'edit')
  await expect(page.getByTestId('tick-counter')).toHaveCount(0)

  await page.getByTestId('btn-start').click()
  await expect(root).toHaveAttribute('data-mode', 'run')
  await expectTick(page, 0)
  expect(log.errors).toEqual([])
})

test('(5) 動かす間の trap (疑似) → 編集に戻り、Engine を読み直す (2 つ目のインスタンス)。設計図が残り、続けて置ける', async ({ page }) => {
  const log = watchPage(page)
  await probeWasm(page)
  await openReady(page)
  const root = appRoot(page)
  await page.getByTestId('tool-lamp').click()
  await clickCell(page, [5, 1, 5])
  await expect.poll(() => readCell(page, 'designAt', [5, 1, 5])).toBe(LAMP_OFF)
  await page.getByTestId('btn-start').click()
  await expect(root).toHaveAttribute('data-mode', 'run')
  expect((await wasmProbe(page)).instances).toBe(1)

  // 読み直しの wasm の取得を止めておき、trap の文を見る (準備ができると dismiss で消えるため)
  const reload = await holdWasm(page)
  await armFault(page, { name: 'rse_step', kind: 'trap' })
  await page.getByTestId('btn-step').click()
  await expect(root).toHaveAttribute('data-mode', 'edit')
  await expect(root).toHaveAttribute('data-player', 'idle')
  await expect(root).toHaveAttribute('data-engine-state', 'loading')
  await expect(statusLine(page)).toContainText('stepで wasm の中の trap が起きたので止めた')
  await expect.poll(() => reload.held()).toBe(1)

  reload.open()
  await expect(root).toHaveAttribute('data-engine-state', 'ready')
  await expect(statusLine(page)).not.toContainText('trap')
  expect((await wasmProbe(page)).instances).toBe(2)
  expect(await readCell(page, 'designAt', [5, 1, 5])).toBe(LAMP_OFF)
  // 読み直した後も置けて、開始できる
  await page.getByTestId('tool-lever').click()
  await clickCell(page, [6, 1, 5])
  await expect.poll(() => readCell(page, 'designAt', [6, 1, 5])).toBe(LEVER_OFF)
  await page.getByTestId('btn-start').click()
  await expect(root).toHaveAttribute('data-mode', 'run')
  await expectTick(page, 0)
  expect(await readCell(page, 'runAt', [5, 1, 5])).toBe(LAMP_OFF)
  expect(log.errors).toEqual([])
})

test('(6) 編集の世界の読み込みが trap でない例外を投げる (疑似) → failed・作った世界を 1 回捨てる (#attach の dispose) → 読み直すで準備済み', async ({ page }) => {
  const log = watchPage(page)
  await probeWasm(page, [{ name: 'rse_load', kind: 'error' }])
  await page.goto('/')
  const root = appRoot(page)
  await expect(root).toHaveAttribute('data-engine-state', 'failed')
  await expect(statusLine(page)).toContainText('編集の世界を作れない')
  await expect(page.getByTestId('btn-retry')).toBeVisible()
  const probe = await wasmProbe(page)
  expect(probe.calls.rse_world_new).toBe(1)
  expect(probe.calls.rse_load).toBe(1)
  expect(probe.calls.rse_world_free).toBe(1)

  await page.getByTestId('btn-retry').click()
  await expect(root).toHaveAttribute('data-engine-state', 'ready')
  const after = await wasmProbe(page)
  expect(after.instances).toBe(2)
  expect(after.calls.rse_world_new).toBe(2)
  expect(after.calls.rse_world_free).toBe(1)
  await viewerReady(page)
  await page.getByTestId('tool-lamp').click()
  await clickCell(page, [2, 1, 2])
  await expect.poll(() => readCell(page, 'designAt', [2, 1, 2])).toBe(LAMP_OFF)
  expect(log.errors).toEqual([])
})

test('(7) 連続を押す → tick が進む → 止める → それ以上進まない (時計は 1 tick に 1 回だけ読む)', async ({ page }) => {
  const log = watchPage(page)
  // ページの時刻を Playwright の偽の時計にする (install の後も、止めるまでは時が普通に流れる)
  await page.clock.install()
  await probeWasm(page)
  await openReady(page)
  const root = appRoot(page)
  await page.getByTestId('tool-lamp').click()
  await clickCell(page, [5, 1, 5])
  await page.getByTestId('btn-start').click()
  await expect(root).toHaveAttribute('data-player', 'paused')
  await expectTick(page, 0)

  const tick = async () => Number((await page.getByTestId('tick-counter').textContent())?.replace(/^tick /, ''))
  await page.getByTestId('btn-play').click()
  await expect(root).toHaveAttribute('data-player', 'playing')
  await expect(page.getByTestId('btn-step')).toBeDisabled()
  await expect(page.getByTestId('btn-pause')).toBeEnabled()
  await expect.poll(tick).toBeGreaterThanOrEqual(3)

  // 時計を止めてから「止める」を押し、偽の時計で 5 秒 (連続の間隔の 50 回分) 進める。連続の timer が残っていれば進む。
  // 待つ長さにも機械の速さにも依らない (pauseAt は過去の時刻を断るので、ページの今の時刻の 1 秒先で止める)
  await page.clock.pauseAt(await page.evaluate(() => Date.now()) + 1000)
  await page.getByTestId('btn-pause').click()
  await expect(root).toHaveAttribute('data-player', 'paused')
  const stopped = await tick()
  await page.clock.runFor(5000)
  expect(await tick()).toBe(stopped)
  await expect(page.getByTestId('btn-step')).toBeEnabled()
  await expect(root).toHaveAttribute('data-engine-status', '0')
  // 時計を読んだのは、開始 1 と、進めた tick ごとに 1 回だけ
  expect(await callsOf(page, 'rse_step')).toBe(stopped)
  expect(await callsOf(page, 'rse_game_time')).toBe(1 + stopped)
  expect(log.errors).toEqual([])
})

test('(8) wheel は 1 回で 1 回分だけ動く: 2D は寄りが 1.1 倍 (+100)・0.9 倍 (−100)。開始して 3D では +5・−5 (2 つの道で 2 回分動かない) で、絵も描き直す', async ({ page }) => {
  const log = watchPage(page)
  await openReady(page)
  const root = appRoot(page)
  // canvas に届いた wheel の deltaY を、ページの中で記録する (1 回の wheel で 1 つ届くこと)
  await page.evaluate(() => {
    const canvas = document.querySelector('[data-viewer-status] canvas')
    if (canvas === null) throw new Error('canvas が無い')
    const got: number[] = []
    ;(window as unknown as { __wheels: number[] }).__wheels = got
    canvas.addEventListener('wheel', e => { got.push((e as WheelEvent).deltaY) }, { capture: true, passive: true })
  })
  const takeWheels = () => page.evaluate(() => (window as unknown as { __wheels: number[] }).__wheels.splice(0))
  /**
   * canvas の中央にマウスを置いて wheel を 1 回回し、canvas に 1 つ届くまで待つ。毎回、中央へ置き直す
   * (開始を押した後のマウスは上の帯のボタンの所に残り、そのまま回すと wheel は canvas に届かない)
   */
  const wheelOnce = async (dy: number) => {
    const box = await canvasOf(page).boundingBox()
    if (box === null) throw new Error('canvas が無い')
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.wheel(0, dy)
    await expect.poll(takeWheels).toEqual([dy])
    await twoFrames(page)
  }
  /** 素子の段の 4 隅。どの点 (2D は 2 点の組) から出しても同じ寄りになる (逆算の形が描く側と合っている) */
  const corners: P3[] = [[0, 1, 0], [15, 1, 0], [0, 1, 15], [15, 1, 15]]
  const settled = <Z extends { spread: number }>(z: Z, what: string): Z => {
    expect(z.spread, `${what}: 点ごとの寄りがばらける`).toBeLessThan(1e-3)
    return z
  }
  const shot = async () => readPng(await canvasOf(page).screenshot())

  // ── 2D (編集) ──
  const z0 = settled(await zoom2D(page, corners), '2D の初め')
  await wheelOnce(100)
  const z1 = settled(await zoom2D(page, corners), '2D の +100 の後')
  expect(z1.distance / z0.distance).toBeCloseTo(1.1, 3)
  await wheelOnce(-100)
  const z2 = settled(await zoom2D(page, corners), '2D の −100 の後')
  expect(z2.distance / z1.distance).toBeCloseTo(0.9, 3)

  // ── 開始 (3D) ──
  await page.getByTestId('btn-start').click()
  await expect(root).toHaveAttribute('data-mode', 'run')
  await expectTick(page, 0)
  // 開始は寄りを引き継ぐ (2D の逆算と 3D の逆算が同じ値になる)
  const z3 = settled(await zoom3D(page, corners), '3D の初め')
  expect(z3.distance).toBeCloseTo(z2.distance, 2)

  // 止まっている間は絵が変わらない (描く予約が無ければ描かない。frameLoop="demand")
  const still = await shot()
  await twoFrames(page)
  const before = await shot()
  expect(diffPixels(still, before)).toBe(0)
  const pixels = before.width * before.height

  await wheelOnce(100)
  const z4 = settled(await zoom3D(page, corners), '3D の +100 の後')
  expect(z4.distance - z3.distance).toBeCloseTo(5, 2)
  // 1 回で描き直す (canvas の listener の requestDraw)。手元の 1280 × 618 では 6 % ほどの画素が変わる
  const out = await shot()
  expect(diffPixels(before, out)).toBeGreaterThan(pixels * 0.01)

  await wheelOnce(-100)
  const z5 = settled(await zoom3D(page, corners), '3D の −100 の後')
  expect(z5.distance - z4.distance).toBeCloseTo(-5, 2)
  const back = await shot()
  expect(diffPixels(out, back)).toBeGreaterThan(pixels * 0.01)
  expect(log.errors).toEqual([])
})
