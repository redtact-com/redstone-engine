/**
 * 26.3 との突き合わせの (ア) の wasm の側 (docs/random-circuits.md)。F のフォルダを wasm の実行器で回し、報告の全文を書く。
 *
 * - npm test の中では、queue つきの見本 (conformance/fixtures/priority-on-vs-self-off-lock.json。redstone-sim#461 §1 の
 *   見本 1 と字まで同じ) を一時フォルダに写して回す。束を回す時と同じ道 (フォルダを読む・名前の順に回す・全文を書く) を、
 *   CI でも通すため。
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
 * redstone-sim#461 §1 の見本 1。写した conformance/fixtures/priority-on-vs-self-off-lock.json
 * (redstone-sim の 66d531e の blob afa35cb) の字そのもの (fixture.test.ts の SAMPLE1 と同じファイル)
 */
function sample1(): string {
  return readFileSync(new URL('../../../conformance/fixtures/priority-on-vs-self-off-lock.json', import.meta.url), 'utf-8')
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
