/**
 * tools/fuzz の台本と変異の一覧の見張り (docs/random-circuits.md)。
 *
 * - T1: 変異の一覧 (mutations.json) の置き換えの「前の字」が、今の木に 1 回ずつある (CRLF は LF に直して比べる)。
 *   当て所の字を変えた PR は、同じ PR で一覧を直す (落ちた時の文に、件の名前・ファイル・直し方を出す)
 * - T2: 縮める台本の決まり (1 段目は手順と ticks だけを切る・tick の無い食い違いは切らない・候補の作り方の順)
 * - T3: tools/fuzz の台本に、手元の道筋とオラクルの EULA の印の書き込みが無い
 */
import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { failedTests, isGoldenOrGen } from './mutate'
import { candidates, cutPlan, firstTick, type Plan, signature, sizeOf } from './shrink'

const here = dirname(import.meta.filename)
const root = resolve(here, '..', '..')

interface Mutation {
  name: string
  group: string
  source: string
  edits: { file: string; before: string; after: string }[]
}
const list: Mutation[] = JSON.parse(readFileSync(join(here, 'mutations.json'), 'utf-8')).mutations

describe('変異の一覧 (T1)', () => {
  it('置き換えの前の字が、今の木に 1 回ずつある', () => {
    const wrong: string[] = []
    for (const m of list) {
      for (const e of m.edits) {
        const path = join(root, e.file)
        if (!existsSync(path)) {
          wrong.push(`変異「${m.name}」の当て所のファイル ${e.file} が無い`)
          continue
        }
        const n = readFileSync(path, 'utf-8').replace(/\r\n/g, '\n').split(e.before).length - 1
        if (n !== 1) {
          wrong.push(
            `変異「${m.name}」の当て所が ${e.file} に ${n} 回ある (1 回でなければならない)。` +
              '当て所の字を変えた PR は、同じ PR で tools/fuzz/mutations.json の前の字と後の字を直す。' +
              '変異の意味が変わるなら一覧から外し、本文の表に書く (docs/random-circuits.md)',
          )
        }
      }
    }
    expect(wrong).toEqual([])
  })

  it('名前は重ならず、群は 4 つのどれかで、置き換えは字を変える', () => {
    const groups = new Set(['骨格の順', '置く・壊す・使う', '素子', 'gen と実行器'])
    expect(new Set(list.map(m => m.name)).size).toBe(list.length)
    for (const m of list) {
      expect(groups.has(m.group), m.name).toBe(true)
      expect(m.edits.length, m.name).toBeGreaterThan(0)
      for (const e of m.edits) expect(e.before, m.name).not.toBe(e.after)
    }
    // 骨格の順は 10 種 (docs/random-circuits.md の表)
    expect(list.filter(m => m.group === '骨格の順')).toHaveLength(10)
  })

  it('cargo test の出力から、落ちた試験を crate ごとに拾い、golden と gen の試験を分ける', () => {
    const text = [
      '     Running unittests src/lib.rs (target/debug/deps/rse_core-0123abcd)',
      'test ticks::tests::merges_across_chunks ... FAILED',
      'test ticks::tests::ok ... ok',
      '     Running tests/placement.rs (target/debug/deps/placement-89ab)',
      'test r1_replays ... FAILED',
      '     Running unittests src/main.rs (target/debug/deps/rse-77)',
      'test golden::tests::golden_matches_every_fixture ... FAILED',
      'test generate::tests::d4_digest_of_a_fixed_seed ... FAILED',
    ].join('\n')
    const failed = failedTests(text)
    expect(failed).toEqual([
      'rse_core::ticks::tests::merges_across_chunks',
      'placement::r1_replays',
      'rse::golden::tests::golden_matches_every_fixture',
      'rse::generate::tests::d4_digest_of_a_fixed_seed',
    ])
    expect(failed.map(isGoldenOrGen)).toEqual([false, false, true, true])
  })
})

const plan = (inputs: number[], blocks: number[][] = []): Plan => ({
  name: 'rest-61-00001',
  description: 'x',
  ticks: 40,
  region: { from: [0, 0, 0], to: [3, 2, 3] },
  blocks: [{ pos: [0, 0, 0], block: 'stone' }, ...blocks.map(pos => ({ pos, block: 'stone' }))],
  inputs: inputs.map(tick => ({ tick, pos: [1, 1, 1], action: 'use' })),
})

describe('縮める台本 (T2)', () => {
  it('1 段目は、手順と ticks を t* で切る (F は切らない)', () => {
    const cut = cutPlan(plan([0, 2, 5, 9]), 5)
    expect(cut.ticks).toBe(5)
    expect(cut.inputs.map(i => i.tick)).toEqual([0, 2, 5])
  })

  it('最初に食い違った tick を、(ア) と (イ) の行から拾う。番号の合計か基準だけなら無い', () => {
    const a = ['live-61-00010: 合わない (ア)・(イ)', 'live-61-00010: 不一致 1 マス・状態コード 0 件\n  tick 9 (1, 1, 1): 期待 x / 実際 y', '  (イ) 盤面が 3 マス違う (最初: tick 7 (1, 1, 1): 記録 a / 手順 b)']
    expect(firstTick(a)).toBe(7)
    const totals = ['live-61-00010: 合わない (ア)', 'live-61-00010: 不一致 0 マス・状態コード 0 件・番号の合計が違う\n  番号の合計: 期待 2 / 実際 1']
    expect(firstTick(totals)).toBeUndefined()
    expect(signature(totals)).toBe('(ア)|-|番号だけ')
    expect(signature(a)).toBe('(ア)・(イ)|x|盤面か列')
  })

  it('候補は「前の回で落とせた手をまとめて」→ 前半 → 後半 → 1 手ずつ → (rest なら) 床でないブロックの順', () => {
    const p = plan([0, 1, 2, 3], [[1, 1, 1], [2, 2, 2]])
    const labels = candidates(p, [0, 2], true).map(c => c.label)
    expect(labels).toEqual([
      '前の回で落とせた 2 手',
      '前半を落とす',
      '後半を落とす',
      '手 0 を落とす',
      '手 1 を落とす',
      '手 2 を落とす',
      '手 3 を落とす',
      '盤面 1 を落とす',
      '盤面 2 を落とす',
    ])
    const c = candidates(p, [0, 2], true)
    expect(c[0].plan.inputs.map(i => i.tick)).toEqual([1, 3])
    expect(c[1].plan.inputs.map(i => i.tick)).toEqual([2, 3])
    expect(c[2].plan.inputs.map(i => i.tick)).toEqual([0, 1])
    expect(c[8].plan.blocks).toHaveLength(2)
    expect(candidates(p, [], false).map(x => x.label)).not.toContain('盤面 1 を落とす')
    expect(sizeOf(p)).toBe(6)
  })
})

describe('台本の字 (T3)', () => {
  it('手元の道筋と、オラクルの EULA の印の書き込みが無い', () => {
    const banned = ['~' + '/', '$' + 'HOME', '/' + 'tmp' + '/', 'GT_ORACLE_ACCEPT_EULA' + '=true']
    const found: string[] = []
    for (const name of readdirSync(here).filter(n => n.endsWith('.ts') && n !== 'fuzz.test.ts')) {
      const text = readFileSync(join(here, name), 'utf-8')
      for (const b of banned) if (text.includes(b)) found.push(`${name}: ${b}`)
    }
    expect(found).toEqual([])
  })
})
