/**
 * 1 本の流れ (#19。PR #2 の「正解と確かめ方」のアプリの行): 置く → 開始 → レバー → ランプが点く → 戻す → 4 tick 後に消える。
 *
 * - 時間割と期待は fixture lamp-off-delay の blocks・inputs・expect から作る (t2 でレバーを入れて点く・t10 で戻す・t14 で消える)
 * - 2D で本物のマウスで置き (押す点は窓口の blockToClient)、tick は btn-step で進め、tick-counter の文で見る (連続は使わない)
 * - 手元の外は起動の引数で塞いである (playwright.config.ts)。描く側は簡易表示になる
 * - 時計を読む回数は、wasm の書き出しの rse_game_time を init script で包んで数える (描画の中で読んでいないことの確かめ)
 */

import { test, expect } from '@playwright/test'
import {
  appRoot, blockName, callsOf, canvasOf, clickCell, colorAt, countNotBackground, diffPixels, expectTick, expectedAt, grab,
  hookKeys, hostsOf, keyOf, openReady, placementsOf, pointOf, probeWasm, readCell, readCells, readFixture, readPng,
  regionCells, sameHue, solidColor, viewer, watchPage, type P3,
} from './support'

const FIXTURE = readFixture('lamp-off-delay')
const REGION = regionCells(FIXTURE)
const PLACEMENTS = placementsOf(FIXTURE)
/** 最後の期待の tick (14) */
const LAST = Math.max(...FIXTURE.expect.map(e => e.tick))
/** tick ごとの入力 (使う) */
const INPUT_AT = new Map(FIXTURE.inputs.map(i => [i.tick, i]))
/** 盤面の 2 隅 (素子の段) */
const CORNERS: P3[] = [[0, 1, 0], [15, 1, 15]]
/** 素子の段 (y=1) の 16 × 16 のマス (置いた所のほかは何も無いこと) */
const EDIT_LAYER: P3[] = Array.from({ length: 256 }, (_, i) => [i % 16, 1, Math.floor(i / 16)])

test('置く → 開始 → レバー → ランプが点く → 戻す → 4 tick 後に消える (lamp-off-delay の時間割・簡易表示)', async ({ page }) => {
  expect(FIXTURE.inputs.every(i => i.action === 'use')).toBe(true)
  const lamp = PLACEMENTS.find(p => blockName(p.block) === 'redstone_lamp')
  const lever = PLACEMENTS.find(p => blockName(p.block) === 'lever')
  if (lamp === undefined || lever === undefined) throw new Error('fixture にランプとレバーが無い')

  const log = watchPage(page)
  await probeWasm(page)
  await openReady(page)
  const root = appRoot(page)

  // ── 最初の画面 ──
  expect(await hookKeys(page)).toEqual(['blockToClient', 'designAt', 'drawnAt', 'runAt'])
  await expect(page.getByTestId('disclaimer')).toHaveText('非公式。Mojang / Microsoft とは無関係')
  await expect(viewer(page)).toHaveAttribute('data-viewer-assets', 'solid')
  await expect(page.getByTestId('viewer-assets-note')).toHaveText('テクスチャを読み込めないため簡易表示中')
  await expect(root).toHaveAttribute('data-mode', 'edit')
  await expect(root).toHaveAttribute('data-player', 'idle')

  // 描けたか (2D・床だけ): 背景でない画素が、canvas の 5 % より多い (手元の 1280 × 618 では 2D で約 15 %・3D で約 13 %)
  const box = await canvasOf(page).boundingBox()
  if (box === null) throw new Error('canvas が無い')
  const enough = box.width * box.height * 0.05
  await expect.poll(async () => countNotBackground(readPng(await canvasOf(page).screenshot()))).toBeGreaterThan(enough)
  // 置く所から離れたマス (盤面の反対の角) の絵
  const farCell: P3 = [12, 1, 12]
  const far = await pointOf(page, farCell)
  const farBefore = await grab(page, far, 8)

  // ── 2D でマウスで置く (fixture の素子の段のとおり) ──
  // 置くたびに、置けたこと (設計図に入った) と状態コードが 0 であることを見る
  for (const { pos, tool, block } of PLACEMENTS) {
    await page.getByTestId(`tool-${tool}`).click()
    await clickCell(page, pos)
    await expect.poll(async () => blockName((await readCell(page, 'designAt', pos)) ?? 'air')).toBe(blockName(block))
    await expect(root).toHaveAttribute('data-engine-status', '0')
  }
  // 右クリックで消して、置き直す (道具はランプのまま)
  expect(PLACEMENTS.at(-1)?.tool).toBe('lamp')
  await clickCell(page, lamp.pos, 'right')
  await expect.poll(() => readCell(page, 'designAt', lamp.pos)).toBeNull()
  await expect(root).toHaveAttribute('data-engine-status', '0')
  await clickCell(page, lamp.pos)

  // 設計図が、fixture の初めの盤面と文字列まで同じ (region の全マス)。素子の段のほかのマスは空
  const initial = expectedAt(FIXTURE, -1)
  await expect.poll(() => readCells(page, 'designAt', REGION)).toEqual(initial)
  const layer = await readCells(page, 'designAt', EDIT_LAYER)
  expect(Object.entries(layer).filter(([, s]) => s !== null).map(([k]) => k).sort())
    .toEqual(PLACEMENTS.map(p => keyOf(p.pos)).sort())
  // 描く側の盤面も同じ
  expect(await readCells(page, 'drawnAt', REGION)).toEqual(initial)
  await expect(root).toHaveAttribute('data-engine-status', '0')

  // 描けたか: 置いたマスの中心が自前の色 (簡易表示の色の表。床の石の色とは見分けが付く)・離れたマスは床の色のままで、絵も変わらない。
  // 16 × 16 の盤面は 1 チャンクなので、置くたびに描く側は全部を作り直す (その道で描けていることの確かめ)
  const floor = solidColor('stone')
  for (const { pos, block } of PLACEMENTS) {
    const want = solidColor(blockName(block))
    expect(sameHue(want, floor), `${blockName(block)} の色が床と見分けられる`).toBe(false)
    const p = await pointOf(page, pos)
    await expect.poll(async () => sameHue(await colorAt(page, p), want), { message: `${keyOf(pos)} が ${blockName(block)} の色` }).toBe(true)
  }
  expect(sameHue(await colorAt(page, far), floor)).toBe(true)
  expect(diffPixels(farBefore, await grab(page, far, 8))).toBe(0)

  // 編集の間は時計を読まない
  expect(await callsOf(page, 'rse_game_time')).toBe(0)

  // 盤面の 2 隅が描かれている点 (カメラの確かめ。開始で 3D のカメラに替わり、編集に戻ると真上のカメラに戻る)
  const corners = async () => Promise.all(CORNERS.map(c => pointOf(page, c)))
  const near = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y)
  const topDown = await corners()

  // ── 開始 (3D) ──
  await page.getByTestId('btn-start').click()
  await expect(root).toHaveAttribute('data-mode', 'run')
  await expect(root).toHaveAttribute('data-player', 'paused')
  await expectTick(page, 0)
  // 3D のカメラに替わった: 2 隅とも、編集の時と違う点に描かれる (置き直さなければ、真上の絵のまま同じ点になる)
  const run = await corners()
  run.forEach((p, i) => expect(near(p, topDown[i]), `開始の後の ${keyOf(CORNERS[i])} の点`).toBeGreaterThan(20))

  /** tick t の盤面: 動かす盤面の写しと描く側が fixture の expect と合い、状態コードは 0 */
  const expectBoardAt = async (t: number) => {
    const want = expectedAt(FIXTURE, t)
    expect(await readCells(page, 'runAt', REGION), `t${t} の動かす盤面`).toEqual(want)
    expect(await readCells(page, 'drawnAt', REGION), `t${t} の描く盤面`).toEqual(want)
    await expect(root).toHaveAttribute('data-engine-status', '0')
  }
  await expectBoardAt(0)
  await expect.poll(async () => countNotBackground(readPng(await canvasOf(page).screenshot()))).toBeGreaterThan(enough)

  for (let t = 1; t <= LAST; t++) {
    await page.getByTestId('btn-step').click()
    await expectTick(page, t)
    // +1 tick の状態コード (入力のある tick では、入力の前に見る)
    await expect(root).toHaveAttribute('data-engine-status', '0')
    const input = INPUT_AT.get(t)
    if (input !== undefined) {
      // 3D でレバーを押す (tick は進まない)
      await clickCell(page, input.pos)
      await expect.poll(() => readCell(page, 'runAt', input.pos)).toBe(expectedAt(FIXTURE, t)[keyOf(input.pos)])
      await expectTick(page, t)
    }
    await expectBoardAt(t)
  }
  // ランプは t2 に点き、t13 まで点いたまま、t14 で消える (fixture の expect のとおり)
  const lampKey = keyOf(lamp.pos)
  expect(expectedAt(FIXTURE, 13)[lampKey]).not.toBe(expectedAt(FIXTURE, LAST)[lampKey])
  expect(expectedAt(FIXTURE, LAST)[lampKey]).toBe(lamp.block)

  // 時計を読んだのは、開始 1・+1 tick 14・入力 2 だけ
  const inputs = FIXTURE.inputs.filter(i => i.tick <= LAST).length
  expect(await callsOf(page, 'rse_game_time')).toBe(1 + LAST + inputs)
  expect(await callsOf(page, 'rse_step')).toBe(LAST)

  // ── 編集に戻る (ランプが点いた所から) ──
  // t14 の盤面は設計図と同じなので、レバーをもう一度入れて点けてから戻す
  await clickCell(page, lever.pos)
  const lit = expectedAt(FIXTURE, FIXTURE.inputs[0].tick)[lampKey]
  await expect.poll(() => readCell(page, 'runAt', lamp.pos)).toBe(lit)
  expect(await readCell(page, 'drawnAt', lamp.pos)).toBe(lit)
  expect(lit).not.toBe(initial[lampKey])
  const clock = await callsOf(page, 'rse_game_time')
  expect(clock).toBe(1 + LAST + inputs + 1)

  await page.getByTestId('btn-edit').click()
  await expect(root).toHaveAttribute('data-mode', 'edit')
  await expect(root).toHaveAttribute('data-player', 'idle')
  await expect(page.getByTestId('tick-counter')).toHaveCount(0)
  // 真上のカメラに戻った: 2 隅とも、編集の時と同じ点に描かれる (向きとパンは置き直し、寄りは引き継ぐ)
  const back = await corners()
  back.forEach((p, i) => expect(near(p, topDown[i]), `編集に戻った後の ${keyOf(CORNERS[i])} の点`).toBeLessThan(0.5))
  // 描く盤面は設計図 (レバーは切れ・ランプは消え) に戻り、動かす盤面の写しは無い
  await expect.poll(() => readCells(page, 'drawnAt', REGION)).toEqual(initial)
  expect(await readCells(page, 'designAt', REGION)).toEqual(initial)
  expect(Object.values(await readCells(page, 'runAt', REGION)).every(s => s === null)).toBe(true)
  // 戻っても時計を読まない
  expect(await callsOf(page, 'rse_game_time')).toBe(clock)

  // ── 取得と誤り ──
  // wasm と状態表の JSON は、それぞれ 1 回だけ取る
  expect(log.local.filter(p => /\/rse_wasm[^/]*\.wasm$/.test(p))).toHaveLength(1)
  expect(log.local.filter(p => /\/states[^/]*\.json$/.test(p))).toHaveLength(1)
  // 外へ出ようとした先は 2 つの取得先だけで、どちらにも出ようとし、全部失敗した (応答は無い)
  expect(hostsOf(log.outside)).toEqual(['cdn.jsdelivr.net', 'raw.githubusercontent.com'])
  expect(log.outsideFailed).toHaveLength(log.outside.length)
  expect(log.outsideResponded).toEqual([])
  expect(log.errors).toEqual([])
})
