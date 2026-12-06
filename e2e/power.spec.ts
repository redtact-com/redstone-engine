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
  appRoot, blockName, clickCell, expectTick, expectedAt, openReady, placementsOf, readCell, readCells, readFixture, regionCells, watchPage,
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
