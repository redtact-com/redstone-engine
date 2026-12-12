/**
 * レッドストーンブロック (#71): 編集で隣が点き、開始で動き出す。
 *
 * - 期待は conformance/fixtures の blocks と expect から作り、手で書かない (エンジンの値を期待にしない)。
 *   redstone-block-static (26.3 の写し) は、RB → ダスト 3 → ランプの静的通電で、入力も expect も無い (8 tick 変わらない)
 * - 2D で本物のマウスで置き (押す点は窓口の blockToClient)、tick は btn-step で進め、tick-counter の文で見る (連続は使わない)
 * - 編集の間に隣のダストとランプが点くことは、置いた直後の設計図 (窓口の designAt) が初めの盤面と字まで同じことで見る
 *   (簡易表示では、ランプの点灯もダストの強さも絵に出ない)
 * - 手元の外は起動の引数で塞いである (playwright.config.ts)
 */

import { test, expect } from '@playwright/test'
import {
  appRoot, blockName, clickCell, enterInputs, expectTick, expectedAt, openReady, placementsOf, readCell, readCells, readFixture, regionCells,
  watchPage,
} from './support'

const STATIC = readFixture('redstone-block-static')

test('redstone-block-static: 棚のレッドストーンブロック・ダスト・ランプをマウスで置くと、編集の間に隣が点く。開始して 8 tick 変わらない', async ({ page }) => {
  expect(STATIC.inputs).toEqual([])
  expect(STATIC.expect).toEqual([])
  const region = regionCells(STATIC)
  const placements = placementsOf(STATIC)
  expect(placements[0].tool).toBe('redstone_block')

  const log = watchPage(page)
  await openReady(page)
  const root = appRoot(page)
  await expect(page.getByTestId('tool-redstone_block')).toHaveText('レッドストーンブロック')

  // ── 2D でマウスで置く (fixture の素子の段の順) ──
  for (const { pos, tool, block } of placements) {
    await page.getByTestId(`tool-${tool}`).click()
    await clickCell(page, pos)
    await expect.poll(async () => blockName((await readCell(page, 'designAt', pos)) ?? 'air')).toBe(blockName(block))
    await expect(root).toHaveAttribute('data-engine-status', '0')
    if (tool === 'redstone_block') {
      await expect(page.getByTestId('status-message')).toHaveText(`(${pos.join(', ')}) にレッドストーンブロックを置いた`)
    }
  }
  // 編集の間に、ダストは 15・14・13、ランプは点いている (初めの盤面と字まで同じ)。予約は残らない
  const initial = expectedAt(STATIC, -1)
  await expect.poll(() => readCells(page, 'designAt', region)).toEqual(initial)
  await expect(page.getByTestId('status-message')).not.toContainText('予約')

  // ── 開始して 8 tick ──
  await page.getByTestId('btn-start').click()
  await expect(root).toHaveAttribute('data-player', 'paused')
  await expectTick(page, 0)
  expect(await readCells(page, 'runAt', region)).toEqual(initial)
  for (let t = 1; t <= STATIC.ticks; t++) {
    await page.getByTestId('btn-step').click()
    await expectTick(page, t)
    expect(await readCells(page, 'runAt', region), `t${t}`).toEqual(expectedAt(STATIC, t))
  }
  await expect(root).toHaveAttribute('data-engine-status', '0')
  expect(log.errors).toEqual([])
  expect(log.outsideResponded).toEqual([])
})

/**
 * #76 が写した hand-* のうち入力が全部 tick 0 の 6 本から、完了条件 (#71) の 3 つの姿を 1 本ずつ持つ 3 本。
 * 残りの 3 本 (hand-order-lamp-first・hand-order-repeater-first・hand-repeater-then-block) は、同じ道具と流れなので、
 * apps/web/src/player.test.ts に任せる
 */
const HANDS = [
  'hand-block-then-repeater',   // RB → リピーターは、開始の 1 tick 後に点く
  'hand-break-lamp-source',     // 点いたランプの電源 (RB) を壊すと、4 gt 後に消える
  'hand-repeater-ring',         // 輪は押さずに回り続ける
]

test('hand の 3 本: 道具をマウスで同じ順に置く・押す・消すと、編集の間はリピーターが点かず、点いたランプは点いたまま。開始すると毎 tick 26.3 の expect と同じ', async ({ page }) => {
  const log = watchPage(page)
  for (const name of HANDS) {
    const f = readFixture(name)
    expect(f.inputs.every(i => i.tick === 0), name).toBe(true)
    const region = regionCells(f)
    await openReady(page)
    const root = appRoot(page)
    await enterInputs(page, f, 0)
    // 編集の盤面は tick 0 の expect と同じ (区間 A の入力の後で、時計は 0)。開始の後に動く予約が残っている
    await expect.poll(() => readCells(page, 'designAt', region), name).toEqual(expectedAt(f, 0))
    await expect(page.getByTestId('status-message'), name).toContainText('は、開始の後に動く (編集の間は時間が止まっている)')
    await page.getByTestId('btn-start').click()
    await expect(root).toHaveAttribute('data-player', 'paused')
    await expectTick(page, 0)
    expect(await readCells(page, 'runAt', region), `${name} t0`).toEqual(expectedAt(f, 0))
    for (let t = 1; t <= f.ticks; t++) {
      await page.getByTestId('btn-step').click()
      await expectTick(page, t)
      expect(await readCells(page, 'runAt', region), `${name} t${t}`).toEqual(expectedAt(f, t))
    }
    await expect(root).toHaveAttribute('data-engine-status', '0')
  }
  expect(log.errors).toEqual([])
  expect(log.outsideResponded).toEqual([])
})
