/**
 * tools/fuzz の台本と変異の一覧の見張り (docs/random-circuits.md)。
 *
 * - T1: 変異の一覧 (mutations.json) の置き換えの「前の字」が、今の木に 1 回ずつある (CRLF は LF に直して比べる)。
 *   当て所の字を変えた PR は、同じ PR で一覧を直す (落ちた時の文に、件の名前・ファイル・直し方を出す)
 * - T2: 縮める台本の決まり (1 段目は手順と ticks だけを切る・tick の無い食い違いは切らない・候補の作り方の順・回をまたぐ添字・
 *   食い違いの素子の取り方)
 * - T3: tools/fuzz の台本に、手元の道筋とオラクルの EULA の印の書き込みが無い
 * - 変異の台本の段と行・束の台本の理由の拾い方
 */
import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { failedTests, isGoldenOrGen, recordsOf, row, stages } from './mutate'
import { byName, reasonsFrom } from './replay'
import { candidates, cutPlan, elementOf, type Found, firstStage, firstTick, type Plan, shrinkLoop, signature, sizeOf } from './shrink'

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
    // CARGO_TARGET_DIR が絶対の道筋の時の Running の行も読む
    const absolute = '     Running unittests src/lib.rs (/work/copy/target/debug/deps/rse_core-0123abcd)\ntest a::b ... FAILED'
    expect(failedTests(absolute)).toEqual(['rse_core::a::b'])
  })

  it('段の並びは 組む (--no-run) → 既定 (--no-fail-fast) → trace ありの 3 crate (--no-fail-fast)', () => {
    const s = stages()
    expect(s.map(x => x.name)).toEqual(['build', 'plain', 'trace'])
    expect(s[0].args).toEqual(['test', '--workspace', '--no-run'])
    expect(s[1].args).toEqual(['test', '--workspace', '--no-fail-fast'])
    expect(s[2].args.slice(-1)).toEqual(['--no-fail-fast'])
    expect(s[2].args).toContain('rse-core/trace,rse-engine/trace,rse-cli/trace')
  })

  it('記録の段が落ちた (rse が無くて 127・合計の行が無い・組めない) 時は、0 本と数えず「落ちた」と出す', () => {
    const tally = '合計: 3 本・一致 2・合わない 1 ((ア) だけ 1・(イ) だけ 0・両方 0)・撮れなかった 0・読めない 0・対でない 0・手順の無い F 0'
    const good = recordsOf(0, 1, `a-61-00001: 合わない (ア)\n${tally}`)
    expect(good.failed).toBe(false)
    expect([good.notSame, good.a]).toEqual([1, 1])
    // 合計の行を出した後に時間切れ (124) で終わった物も、落ちたに数える
    for (const [built, code, text] of [[0, 127, ''], [0, 1, 'x: 合わない (ア)'], [101, 101, tally], [0, 124, tally]] as const) {
      const r = recordsOf(built, code, text)
      expect(r.failed).toBe(true)
      expect(row({ name: 'm', group: 'g', applied: true, build: { code: 0, failed: [] }, records: r })).toContain('記録の段が落ちた')
    }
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
  it('1 段目は、手順と ticks を t* で切る (F は切らない。t* + 1 の手は残さない)', () => {
    const cut = cutPlan(plan([0, 2, 5, 6, 9]), 5)
    expect(cut.ticks).toBe(5)
    expect(cut.inputs.map(i => i.tick)).toEqual([0, 2, 5])
  })

  it('1 段目: tick の行がある本は t* で切り、番号の合計か基準だけの本は切らずに返す', () => {
    const withTick = ['x: 合わない (イ)', '  (イ) 盤面が 1 マス違う (最初: tick 5 (1, 1, 1): 記録 a / 手順 b)']
    const cut = firstStage(plan([0, 2, 5, 6, 9]), withTick)
    expect([cut.cut, cut.plan.ticks, cut.plan.inputs.length]).toEqual([5, 5, 3])
    const totals = ['x: 合わない (ア)', 'x: 不一致 0 マス・状態コード 0 件・番号の合計が違う\n  番号の合計: 期待 2 / 実際 1']
    const kept = firstStage(plan([0, 2, 5, 6, 9]), totals)
    expect([kept.cut, kept.plan.ticks, kept.plan.inputs.length]).toEqual([undefined, 40, 5])
  })

  it('2 段目の輪は、前の回で落とせた手の添字を新しい基に持ち直す (10 手で 2 手が要る本が 3 回以内に 2 手)', () => {
    const base = plan([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
    const need = [base.inputs[2], base.inputs[7]]
    let calls = 0
    const judge = (plans: Plan[]): Found[] => {
      calls++
      return plans.filter(p => need.every(n => p.inputs.includes(n))).map(p => ({ plan: p, f: '{}', lines: [] }))
    }
    const r = shrinkLoop({ plan: base, f: '{}', lines: [] }, judge, 20, false, 'x')
    expect(r.best.plan.inputs).toEqual(need)
    expect(r.rounds).toBeLessThanOrEqual(3)
    expect(r.capped).toBe(false)
    expect(calls).toBeLessThanOrEqual(4)
  })

  it('食い違いの素子は、行の形ごとに取る (予約の行・(イ) の手の並びの行・盤面の行)', () => {
    expect(elementOf('  tick 33 の予約 (13, 1, 10) redstone_lamp: 期待 残り 4・優先度 0・番号 1 / 実際 残り 4・優先度 0・番号 2')).toBe('redstone_lamp')
    expect(elementOf('  tick 6 の予約 (-3, 1, 0) repeater: 期待 なし / 実際 残り 2・優先度 -1・番号 0')).toBe('repeater')
    expect(elementOf('  (イ) 置けた手の並びが 5 手目から違う (手順 tick 25 (1, 1, 1) place redstone_wire[x] / 記録 tick 25 (2, 1, 1) place repeater[y])')).toBe('repeater')
    expect(elementOf('  (イ) 置けた手の並びが 2 手目から違う (手順 tick 0 (1, 1, 1) place stone / 記録 tick 3 (1, 1, 1) use)')).toBe('use')
    expect(elementOf('  (イ) 置けた手の並びが 9 手目から違う (手順 tick 0 (1, 1, 1) place stone / 記録 なし)')).toBe('なし')
    expect(elementOf('  tick 9 (1, 1, 1): 期待 redstone_lamp[lit=true] / 実際 redstone_lamp[lit=false]')).toBe('redstone_lamp')
    const lamp = ['x: 合わない (ア)', 'x: 不一致 0 マス・状態コード 0 件・合わない予約 1 件\n  tick 33 の予約 (13, 1, 10) redstone_lamp: 期待 残り 4 / 実際 なし']
    const repeater = ['x: 合わない (ア)', 'x: 不一致 0 マス・状態コード 0 件・合わない予約 1 件\n  tick 33 の予約 (13, 1, 10) repeater: 期待 残り 4 / 実際 なし']
    expect(signature(lamp)).toBe('(ア)|redstone_lamp|盤面か列')
    expect(signature(lamp)).not.toBe(signature(repeater))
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
  it('手元の道筋と、オラクルの EULA の印の書き込みが無い (シェルの書き方も、環境の object に書く形も)', () => {
    const banned = ['~' + '/', '$' + 'HOME', '/' + 'tmp' + '/', 'process.env' + '.HOME', 'homedir' + '(']
    // 「GT_ORACLE_ACCEPT_EULA=true」「GT_ORACLE_ACCEPT_EULA: 'true'」ほか。試験の中では字を分けて組む
    const eula = new RegExp(['GT_ORACLE_ACCEPT', '_EULA'].join('') + `['"]?\\s*[:=]\\s*['"]?true`)
    const found: string[] = []
    for (const name of readdirSync(here).filter(n => n.endsWith('.ts') && n !== 'fuzz.test.ts')) {
      const text = readFileSync(join(here, name), 'utf-8')
      for (const b of banned) if (text.includes(b)) found.push(`${name}: ${b}`)
      if (eula.test(text)) found.push(`${name}: EULA の印`)
    }
    expect(found).toEqual([])
    const write = ['GT_ORACLE_ACCEPT', '_EULA'].join('')
    expect(eula.test(`env: { ${write}: 'true' }`)).toBe(true)
    expect(eula.test(`${write}=true`)).toBe(true)
    expect(eula.test(`EULA の印 (${write}) は呼ぶ人の環境から渡す`)).toBe(false)
  })
})

describe('束の台本 (replay.ts)', () => {
  // to-fixture (redstone-sim の tools/gt-oracle) が出す字の形
  const run = [
    '### rest-61-00001',
    '1.21.1 の生成済みの fixture が無い。',
    'rest-61-00001: fixture を書いた (変化のあった tick: なし)',
    'rest-61-00002: tick -1 の列が空でない (前の 1 本の残りか、settle が積んだ物): 全体で 1 件・読んだ物 なし',
    'rest-61-00003: 範囲の外の予約がある (最初は tick 0: (9, 1, 9) repeater)',
    'rest-61-00004: settle 照合が合わない (定義を直すか、版差として仕分ける):',
    '  (2, 1, 11): 定義=redstone_lamp[lit=false] → 実機=redstone_lamp[lit=true]',
    '  (3, 1, 11): 定義=a → 実機=b',
    'rest-61-00005: fixture を書いた (変化のあった tick: 0)',
    '結果の name が rest-61-00006 で、定義の rest-61-00007 と違う',
  ].join('\n')
  const names = ['rest-61-00001', 'rest-61-00002', 'rest-61-00003', 'rest-61-00004', 'rest-61-00005', 'rest-61-00006', 'rest-61-00007']

  it('撮れなかった理由は、名前で始まる行と続く字下げの行をまとめて拾い、書けた本と見出しは拾わない', () => {
    const r = reasonsFrom(run, names)
    expect(r.has('rest-61-00001')).toBe(false)
    expect(r.has('rest-61-00005')).toBe(false)
    expect(r.get('rest-61-00002')).toEqual(['tick -1 の列が空でない (前の 1 本の残りか、settle が積んだ物): 全体で 1 件・読んだ物 なし'])
    expect(r.get('rest-61-00003')?.[0]).toMatch(/^範囲の外の予約がある/)
    expect(r.get('rest-61-00004')).toEqual([
      'settle 照合が合わない (定義を直すか、版差として仕分ける):',
      '(2, 1, 11): 定義=redstone_lamp[lit=false] → 実機=redstone_lamp[lit=true]',
      '(3, 1, 11): 定義=a → 実機=b',
    ])
    expect(r.get('rest-61-00006')?.[0]).toMatch(/^結果の name が/)
    expect(r.get('rest-61-00007')?.[0]).toMatch(/^結果の name が/)
  })

  it('native と wasm の全文を名前ごとに分ける (断りの文の道筋は名前に直す)', () => {
    const m = byName('a-61-00001: 一致 (tick 0〜8)\nb-61-00002: 不一致 1 マス\n  tick 1 (0, 1, 0): 期待 x / 実際 y\nF/c-61-00003.json: 欄 expect が無い')
    expect([...m.keys()]).toEqual(['a-61-00001', 'b-61-00002', 'c-61-00003'])
    expect(m.get('b-61-00002')).toBe('b-61-00002: 不一致 1 マス\n  tick 1 (0, 1, 0): 期待 x / 実際 y')
    expect(m.get('c-61-00003')).toBe('c-61-00003: 欄 expect が無い')
  })
})
