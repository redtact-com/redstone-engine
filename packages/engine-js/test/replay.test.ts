/**
 * 26.3 との突き合わせの (ア) の wasm の側 (docs/random-circuits.md)。F のフォルダを wasm の実行器で回し、報告の全文を書く。
 *
 * - npm test の中では、試験の中に手で書いた queue つきの見本 (redstone-sim#461 §1 の見本 1) を一時フォルダに書いて回す。
 *   束を回す時と同じ道 (フォルダを読む・名前の順に回す・全文を書く) を、CI でも通すため。見本は conformance に置かない。
 * - 環境変数 RSE_REPLAY_DIR がある時だけ、そのフォルダの F を回し、全文を RSE_REPLAY_OUT に書く。
 *   tools/fuzz/replay.ts が、native の `rse fixture` の全文と 1 字ずつ比べる。
 * - 変異の当て直しでは回さない (RLIMIT_AS の上限の中では WebAssembly の Memory が取れず、起動しない。docs/random-circuits.md)。
 */
import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Engine } from '../src/engine'
import { loadEngineFromFiles } from '../src/node'
import { formatReport, runFixtureJson } from './fixture'

/** フォルダの *.json を名前の順に回し、1 本ずつ報告の全文か、断りの文を返す (native の `rse fixture` の出す形) */
function replayDir(dir: string, engine: Engine): string[] {
  return readdirSync(dir)
    .filter(n => n.endsWith('.json'))
    .sort()
    .map(n => {
      try {
        return formatReport(runFixtureJson(readFileSync(join(dir, n), 'utf-8'), engine))
      } catch (e) {
        return `${join(dir, n)}: ${(e as Error).message}`
      }
    })
}

/**
 * redstone-sim#461 §1 の見本 1。盤面・入力・expect は conformance/26.3/priority-on-vs-self-off-lock.json (928e805 の blob c5e82fd)
 * の写しで、queue と orderTotal は見本の値 (fixture.test.ts の SAMPLE1 と同じ)
 */
function sample1(): string {
  const floor = [-17, -16, -15, -14, -13].flatMap(x => [-4, -3, -2, -1].map(z => ({ pos: [x, 0, z], block: 'stone' })))
  const lever = (on: boolean) => `lever[face=floor,facing=north,powered=${on}]`
  const side = (on: boolean) => `repeater[delay=1,facing=west,locked=false,powered=${on}]`
  const body = (locked: boolean, on: boolean) => `repeater[delay=2,facing=south,locked=${locked},powered=${on}]`
  const s = (delay: number, priority: number, order: number) => ({ pos: [-15, 1, -3], block: 'repeater', delay, priority, order })
  const b = (delay: number) => ({ pos: [-14, 1, -3], block: 'repeater', delay, priority: -1, order: 2 })
  return JSON.stringify({
    name: 'priority-on-vs-self-off-lock',
    mcVersion: '26.3',
    ticks: 34,
    region: { from: [-17, 0, -4], to: [-13, 1, -1] },
    blocks: [
      ...floor,
      { pos: [-16, 1, -3], block: lever(false) },
      { pos: [-15, 1, -3], block: side(false) },
      { pos: [-14, 1, -3], block: body(false, false) },
      { pos: [-14, 1, -2], block: lever(false) },
    ],
    inputs: [
      { tick: 4, pos: [-16, 1, -3], action: 'use' },
      { tick: 4, pos: [-14, 1, -2], action: 'use' },
      { tick: 5, pos: [-16, 1, -3], action: 'use' },
    ],
    expect: [
      { tick: 4, changes: [{ pos: [-14, 1, -2], block: lever(true) }, { pos: [-16, 1, -3], block: lever(true) }] },
      { tick: 5, changes: [{ pos: [-16, 1, -3], block: lever(false) }] },
      { tick: 6, changes: [{ pos: [-14, 1, -3], block: body(true, false) }, { pos: [-15, 1, -3], block: side(true) }] },
      { tick: 8, changes: [{ pos: [-14, 1, -3], block: body(false, true) }, { pos: [-15, 1, -3], block: side(false) }] },
    ],
    queue: [
      { tick: 4, entries: [s(2, -3, 0), b(4)] },
      { tick: 5, entries: [s(1, -3, 0), b(3)] },
      { tick: 6, entries: [s(2, -2, 4), b(2)] },
      { tick: 7, entries: [s(1, -2, 4), b(1)] },
    ],
    orderTotal: 5,
  })
}

describe('F のフォルダを wasm の実行器で回す (26.3 との突き合わせの (ア))', () => {
  // J1: 見本を一時フォルダに書いて回す。名前の順に回り、合う本は 1 行、合わない本は全文、読めない本は断りの文
  it('一時フォルダの見本を、名前の順に回して全文を返す', async () => {
    const engine = await loadEngineFromFiles()
    const dir = mkdtempSync(join(tmpdir(), 'rse-replay-'))
    try {
      const good = sample1()
      const bad = JSON.parse(good)
      bad.name = 'priority-on-vs-self-off-lock-wrong'
      bad.orderTotal = 6
      writeFileSync(join(dir, 'b-wrong.json'), JSON.stringify(bad))
      writeFileSync(join(dir, 'a-sample-1.json'), good)
      writeFileSync(join(dir, 'c-broken.json'), '{')
      writeFileSync(join(dir, 'd-not-a-fixture.txt'), 'x')
      const lines = replayDir(dir, engine)
      expect(lines).toHaveLength(3)
      expect(lines[0]).toBe('priority-on-vs-self-off-lock: 一致 (tick 0〜34・1400 マス・予約 8 件・番号の合計 5)')
      expect(lines[1]).toBe(
        'priority-on-vs-self-off-lock-wrong: 不一致 0 マス・状態コード 0 件・番号の合計が違う\n  番号の合計: 期待 6 / 実際 5',
      )
      expect(lines[2]).toMatch(/c-broken\.json: /)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  const dir = process.env.RSE_REPLAY_DIR
  it.skipIf(dir === undefined)('RSE_REPLAY_DIR の束を回し、全文を RSE_REPLAY_OUT に書く', async () => {
    const out = process.env.RSE_REPLAY_OUT
    expect(out, 'RSE_REPLAY_OUT (全文を書く先)').toBeDefined()
    const engine = await loadEngineFromFiles()
    writeFileSync(out!, `${replayDir(dir!, engine).join('\n')}\n`)
  }, 1_800_000)
})
