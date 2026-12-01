import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Engine } from '../src/engine'
import { loadEngineFromFiles } from '../src/node'
import { type Build, formatReport, parseFixture, passed, runFixture, runFixtureJson } from './fixture'

/**
 * conformance/fixtures の全部を wasm で回す (#9)。native の実行器 (rse-cli) と同じく、毎 tick・領域の全マスで比べる。
 * 実機の正解は conformance/fixtures/SOURCES.md。expect は書き換えない (読んだ写しを変えるテストだけがある)。
 */

const root = fileURLToPath(new URL('../../../', import.meta.url))
const fixtureDir = join(root, 'conformance', 'fixtures')
const FIXTURES = readdirSync(fixtureDir)
  .filter(f => f.endsWith('.json'))
  .sort()
  .map(f => ({ name: f.replace(/\.json$/, ''), path: join(fixtureDir, f), json: readFileSync(join(fixtureDir, f), 'utf-8') }))
const fixture = (name: string) => FIXTURES.find(f => f.name === name)?.json ?? ''
const LEVER_WIRE_LAMP = fixture('lever-wire-lamp')
const LAMP_OFF_DELAY = fixture('lamp-off-delay')

/** SOURCES.md の表の 1 列目に書いた fixture の名前 (`.json` を除く。名前の順。native の listed_in_sources と同じ読み方) */
const LISTED = readFileSync(join(fixtureDir, 'SOURCES.md'), 'utf-8')
  .split('\n')
  .flatMap(line => (line.startsWith('| ') ? [line.slice(2).split(' |')[0]] : []))
  .flatMap(cell => (cell.endsWith('.json') ? [cell.slice(0, -'.json'.length)] : []))
  .sort()

/** lamp-off-delay の期待から t14 の消灯を抜いた JSON。合わない写しで、t14 から最後までランプの 1 マスが合わない (ファイルには触れない) */
function withoutT14(): string {
  const json = JSON.parse(LAMP_OFF_DELAY)
  json.expect = json.expect.filter((e: { tick: number }) => e.tick !== 14)
  return JSON.stringify(json)
}

/** 0〜ticks */
const ticksOf = (ticks: number) => Array.from({ length: ticks + 1 }, (_, t) => t)

type Hole = 'TICKS' | 'FROM' | 'POS' | 'INPUTS' | 'EXPECT'
const SMALL_DEFAULTS: Record<Hole, string> = {
  TICKS: '2',
  FROM: '[0,0,0]',
  POS: '[0,0,0]',
  INPUTS: '[{"tick":1,"pos":[1,0,0],"action":"use"}]',
  EXPECT: '[{"tick":2,"changes":[]}]',
}
/**
 * 小さな fixture の JSON を、穴の一部だけ替えて作る。替えない穴は既定の値で、既定のままなら一致する
 * (石が 1 つ・t1 に空気を使う・t2 の期待は変化なし)。native の試験の small と同じ形
 */
function small(holes: Partial<Record<Hole, string>> = {}): string {
  let json =
    '{"name":"x","mcVersion":"26.3","ticks":TICKS,"region":{"from":FROM,"to":[1,0,0]},' +
    '"blocks":[{"pos":POS,"block":"stone"}],"inputs":INPUTS,"expect":EXPECT}'
  for (const [hole, value] of Object.entries({ ...SMALL_DEFAULTS, ...holes })) json = json.replaceAll(hole, () => value)
  return json
}

/** 断った時の文。断らなければ空の文字列 */
function refusal(json: string): string {
  try {
    runFixtureJson(json, engine)
    return ''
  } catch (e) {
    return (e as Error).message
  }
}

/** 0〜n−1 の並べ替えの全部 */
function permutations(n: number): number[][] {
  if (n === 0) return [[]]
  return permutations(n - 1).flatMap(rest => Array.from({ length: n }, (_, at) => rest.toSpliced(at, 0, n - 1)))
}

/** native の実行器に JSON を渡して回す。ファイルは OS の一時フォルダに書き、終わったら消す */
const work = mkdtempSync(join(tmpdir(), 'rse-fixture-'))
afterAll(() => rmSync(work, { recursive: true, force: true }))
function native(files: string[]): { status: number | null; stdout: string; stderr: string } {
  const run = spawnSync('cargo', ['run', '-q', '-p', 'rse-cli', '--', 'fixture', ...files], { cwd: root, encoding: 'utf-8' })
  return { status: run.status, stdout: run.stdout, stderr: run.stderr }
}
function nativeJson(name: string, json: string): ReturnType<typeof native> {
  return native(writeCases([[name, json]]))
}
/** 名前つきの JSON を一時フォルダに `<名前>.json` で書き、道筋を返す */
function writeCases(cases: readonly (readonly [string, string])[]): string[] {
  return cases.map(([name, json]) => {
    const file = join(work, `${name}.json`)
    writeFileSync(file, json)
    return file
  })
}
/**
 * native の実行器にまとめて 1 回で渡し、ファイルごとに断った文を返す (標準エラーの「<ファイル>: <文>」の行から読む)。
 * 断らなかったファイルは空の文字列
 */
function nativeRefusals(cases: readonly (readonly [string, string])[]): Map<string, string> {
  const files = writeCases(cases)
  const lines = native(files).stderr.split('\n')
  return new Map(
    cases.map(([name], i) => {
      const head = `${files[i]}: `
      return [name, lines.find(l => l.startsWith(head))?.slice(head.length) ?? '']
    }),
  )
}

let engine: Engine
beforeAll(async () => {
  engine = await loadEngineFromFiles()
})

describe('fixture を wasm で回す', () => {
  // 読むフォルダの顔ぶれは、SOURCES.md の表と同じ (native の every_fixture_is_listed_in_sources と同じ)。
  it('conformance/fixtures の顔ぶれが SOURCES.md の表と同じ', () => {
    expect(FIXTURES.map(f => f.name).sort()).toEqual(LISTED)
    expect(LISTED.length).toBeGreaterThanOrEqual(4)
  })

  // lever-wire-lamp: レバー → ダスト 3 本 → ランプ。t2 に入れると、同じ tick にダストが 15・14・13 になり、ランプが点く。
  // lamp-off-delay: 同じ回路。t2 に入れ、t10 に戻す。ダストは t10 に 0 へ戻り、ランプは 4gt 後の t14 に消える。
  // attenuation-15-16: レバーに続くダスト 16 本。t2 に入れると、同じ tick に x=1〜15 が 15〜1 になり、x=16 は 0 のまま (V06 §4.10)。
  // instant-wire: レバーに続くダスト 15 本。t2 に入れると、同じ tick に全部が最後の値になる (予約 tick を使わない。V06 §4.12)。
  // attenuation-15-16 と instant-wire は、t8 に戻すと同じ tick に全部 0 へ戻る。
  // stone-button: 床置きの石のボタン → ダスト 3 本。t2 に押すと、同じ tick にダストが 15・14・13 になり、20 gt 後の予約 tick の t22 に
  // ボタンが戻って、同じ tick に全部 0 へ戻る (V09 §4.2)。[実機 fixture。SOURCES.md]
  for (const f of FIXTURES) {
    it(`${f.name} が毎 tick 一致する`, () => {
      const report = runFixtureJson(f.json, engine)
      expect(passed(report), formatReport(report)).toBe(true)
      // step を呼ぶのは t ≥ 1 だけ。比べるのは tick 0〜ticks の毎回、領域の全マス。
      expect(report.stepped).toBe(report.ticks)
      expect(report.compared % (report.ticks + 1)).toBe(0)
      // 世界の時計 (L5 のゲーム時刻) は fixture の t と同じ。初めの盤面 (tick −1 の状態) を置いた後は 0 で、
      // t = 0 では進めず、t ≥ 1 で 1 つずつ進む。入力 (t2 などの use) では進まない。
      expect(report.times).toEqual(ticksOf(report.ticks))
    })
  }

  it('数は native のテストと同じ', () => {
    // tick 0〜8 の 9 回 × 領域 5 × 2 × 2 = 20 マス。lamp-off-delay は tick 0〜18 の 19 回。
    // attenuation-15-16 は tick 0〜12 の 13 回 × 領域 17 × 2 × 2 = 68 マス。instant-wire は tick 0〜14 の 15 回 × 16 × 2 × 2 = 64 マス。
    for (const [name, count] of [
      ['lever-wire-lamp', 9 * 20],
      ['lamp-off-delay', 19 * 20],
      ['attenuation-15-16', 13 * 68],
      ['instant-wire', 15 * 64],
    ] as const) {
      const report = runFixtureJson(fixture(name), engine)
      expect(passed(report), formatReport(report)).toBe(true)
      expect(report.compared, name).toBe(count)
    }
  })

  // native の実行器 (cargo run -p rse-cli -- fixture) に全部を渡し、報告の文が 1 字まで同じになる。
  it('native の実行器と同じ報告になる', () => {
    const run = native(FIXTURES.map(f => f.path))
    expect(run.status, run.stderr).toBe(0)
    const wasm = FIXTURES.map(f => formatReport(runFixtureJson(f.json, engine)))
    expect(run.stdout.trimEnd().split('\n')).toEqual(wasm)
  })

  // 合わない時も、報告の全文 (不一致の見出しと不一致の行) が native と同じになる。
  // 状態コードの行は、今の fixture では立たないので比べていない (状態コードを立てる fixture が入ったら足す)。
  it('合わない fixture でも native と同じ報告になる', () => {
    const text = withoutT14()
    const run = nativeJson('no-t14', text)
    expect(run.status).toBe(1)
    const report = runFixtureJson(text, engine)
    expect(passed(report)).toBe(false)
    expect(run.stdout.trimEnd()).toBe(formatReport(report))
  })

  // 断る時の文も native と同じ (置けないマス・オブジェクトでない入力・読まない欄・表に無いブロック)。
  it('断る時の文が native と同じ', () => {
    const base = JSON.parse(LEVER_WIRE_LAMP)
    const cases: [string, (j: Record<string, unknown[]>) => void][] = [
      ['too-high', j => j.blocks.push({ pos: [0, 400, 0], block: 'stone' })],
      ['too-far', j => j.blocks.push({ pos: [4096, 0, 0], block: 'stone' }, { pos: [9000, 0, 0], block: 'stone' })],
      ['not-object', j => j.inputs.push(1)],
      ['unknown-block', j => j.blocks.push({ pos: [0, 2, 0], block: 'no_such_block' })],
      ['unread', j => j.inputs.push({ tick: 1, pos: [0, 1, 0], action: 'use', face: 'up' })],
    ]
    for (const [name, edit] of cases) {
      const json = structuredClone(base)
      edit(json)
      const text = JSON.stringify(json)
      const run = nativeJson(name, text)
      expect(run.status, name).toBe(1)
      const message = run.stderr.trimEnd().replace(/^.*?\.json: /, '')
      expect(() => runFixtureJson(text, engine), name).toThrow(message)
      let thrown = ''
      try {
        runFixtureJson(text, engine)
      } catch (e) {
        thrown = (e as Error).message
      }
      expect(thrown, name).toBe(message)
    }
  })

  // 数の字面・ticks を超える tick・skip の欄・2 か所の崩れで断る文も native と同じ。native にはまとめて 1 回で渡す。
  // どの行も、その文であることも見る (2 つが同じように間違っていても通らない)。
  it('数の字面・ticks を超える tick・skip の欄・2 か所の崩れで断る文が native と同じ', () => {
    // 数の字面は JSON.stringify では書けない (8.0 は 8 になる) ので、文字列で替える。
    const replaced = (from: string, to: string) => {
      expect(LEVER_WIRE_LAMP).toContain(from)
      return LEVER_WIRE_LAMP.replace(from, to)
    }
    const NOT_TICK = '欄 ticks が 0 以上の整数でない'
    const NOT_INPUT_TICK = '欄 tick が 0 以上の整数でない'
    const over = (tick: number) => `{"tick": ${tick}, "pos": [0, 1, 0], "action": "use"},`
    const cases: [string, string, string][] = [
      ['ticks-8.0', replaced('"ticks": 8,', '"ticks": 8.0,'), NOT_TICK],
      ['ticks-minus-0', replaced('"ticks": 8,', '"ticks": -0,'), NOT_TICK],
      ['ticks-8e0', replaced('"ticks": 8,', '"ticks": 8e0,'), NOT_TICK],
      ['input-tick-2.0', replaced('"tick": 2,', '"tick": 2.0,'), NOT_INPUT_TICK],
      ['expect-tick-1e0', small({ EXPECT: '[{"tick":1e0,"changes":[]}]' }), NOT_INPUT_TICK],
      ['pos-minus-0', small({ POS: '[0,-0,0]' }), '欄 pos が整数 3 つの配列でない'],
      ['from-0.0', small({ FROM: '[0.0,0,0]' }), '欄 from が整数 3 つの配列でない'],
      [
        'input-over-ticks',
        replaced('"inputs": [', '"inputs": [{"tick": 9, "pos": [0, 1, 0], "action": "use"},'),
        'inputs の tick 9 が ticks (8) を超える',
      ],
      ['expect-over-ticks', small({ EXPECT: '[{"tick":3,"changes":[]}]' }), 'expect の tick 3 が ticks (2) を超える'],
      ['skip-until-number', replaced('"ticks": 8,', '"ticks": 8, "skipUntil": 146,'), '欄 skipUntil が文字列でない'],
      [
        'trust-authored',
        replaced('"ticks": 8,', '"ticks": 8, "skipReason": "x", "trustAuthored": true,'),
        'fixture に読まない欄がある: trustAuthored',
      ],
      // 2 か所が崩れた写しは、読む順で先に当たる方の文を出す (native の two_broken_spots_report_the_first_in_reading_order と同じ写し)。
      ['two-skip-numbers', LEVER_WIRE_LAMP.replace('{', '{"skipUntil": 1, "skipReason": 2, '), '欄 skipUntil が文字列でない'],
      ['ticks-2.0-and-skip-until', replaced('"ticks": 8,', '"ticks": 2.0, "skipUntil": 1,'), NOT_TICK],
      [
        'name-and-ticks',
        replaced('"name": "lever-wire-lamp",', '"name": 1,').replace('"ticks": 8,', '"ticks": 8.0,'),
        '欄 name が文字列でない',
      ],
      ['two-over-inputs', replaced('"inputs": [', `"inputs": [${over(10)}${over(9)}`), 'inputs の tick 10 が ticks (8) を超える'],
      [
        'over-input-and-too-high',
        replaced('"inputs": [', `"inputs": [${over(9)}`).replace('"blocks": [', '"blocks": [{"pos": [0, 400, 0], "block": "stone"},'),
        'inputs の tick 9 が ticks (8) を超える',
      ],
    ]
    const fromNative = nativeRefusals(cases.map(([name, json]) => [name, json]))
    for (const [name, json, message] of cases) {
      expect(refusal(json), name).toBe(message)
      expect(fromNative.get(name), name).toBe(message)
    }
  })

  // f64 に収まらない数は、どの欄でも JSON を読む所で断る。文の頭の「JSON が読めない:」は同じで、後ろは native が serde_json の文と
  // 位置、wasm が字面を書く (fixture.ts の parseJson の注)。0 に潰れる数 (1e-400) は、読まない欄なら両方とも通す。
  it('f64 に収まらない数は、native と同じく JSON を読む所で断る', () => {
    const values = ['1e400', '2e308', '-1e400', '9'.repeat(309)]
    const cases = values.flatMap(v => [
      [`range-ticks-${v.slice(0, 8)}`, small({ TICKS: v }), v] as const,
      [`range-description-${v.slice(0, 8)}`, small().replace('{', `{"description": ${v}, `), v] as const,
    ])
    const fromNative = nativeRefusals(cases.map(([name, json]) => [name, json]))
    for (const [name, json, v] of cases) {
      expect(refusal(json), name).toBe(`JSON が読めない: 数が f64 に収まらない (${v})`)
      expect(fromNative.get(name), name).toMatch(/^JSON が読めない: number out of range at line \d+ column \d+$/)
    }
    const underflow = small().replace('{', '{"description": 1e-400, ')
    const run = nativeJson('underflow-description', underflow)
    expect(run.status, run.stderr).toBe(0)
    expect(run.stdout.trimEnd()).toBe(formatReport(runFixtureJson(underflow, engine)))
    expect(refusal(small({ TICKS: '1e-400' }))).toBe('欄 ticks が 0 以上の整数でない')
  })

  // skipUntil と skipReason を足しても、native と wasm の報告は 1 字も変わらない (比べ方を変えない)。
  // 足した写しは一時フォルダに書き、conformance/fixtures のファイルには触れない。
  // 一致する全部に、合わない写し (lamp-off-delay から t14 を抜いた物) を足して見る。印があっても、合わない物は合わないと出す
  // (TS の CI の「付けると飛ばす」を持ち込まない)。合わない物があるので、native は終了コード 1 で終わる。
  it('skipUntil と skipReason を足しても、報告は native と wasm で変わらない', () => {
    const marks = '{"skipUntil": "I2", "skipReason": "TS の sim は不一致", '
    const sources = [...FIXTURES.map(f => [f.name, f.json] as const), ['lamp-off-delay-without-t14', withoutT14()] as const]
    const marked = sources.map(([name, json]) => [`marked-${name}`, json.replace('{', marks)] as const)
    const plain = sources.map(([, json]) => runFixtureJson(json, engine))
    const got = marked.map(([, json]) => runFixtureJson(json, engine))
    expect(got.map(formatReport)).toEqual(plain.map(formatReport))
    expect(got.map(passed)).toEqual([...FIXTURES.map(() => true), false])
    const run = native(writeCases(marked))
    expect(run.status, run.stderr).toBe(1)
    expect(run.stdout.trimEnd()).toBe(plain.map(formatReport).join('\n'))
  })
})

// 実行器が素通りしていないことを、読んだ写しを変えて確かめる (ファイルの expect には触れない)。
describe('wasm の実行器の数え方 (native と同じ)', () => {
  // 期待から t14 の消灯を抜くと、t14 から最後まで、ランプの 1 マスだけが合わない。
  it('合わない tick と座標を出す', () => {
    const f = parseFixture(LAMP_OFF_DELAY, engine)
    f.expect = f.expect.filter(e => e.tick !== 14)
    const report = runFixture(f, engine)
    expect(passed(report)).toBe(false)
    expect(report.mismatches.map(m => m.tick)).toEqual([14, 15, 16, 17, 18])
    for (const m of report.mismatches) {
      expect(m.pos).toEqual({ x: 4, y: 1, z: 0 })
      expect(m.expect).toBe('redstone_lamp[lit=true]')
      expect(m.actual).toBe('redstone_lamp[lit=false]')
    }
    expect(formatReport(report)).toContain(
      'tick 14 (4, 1, 0): 期待 redstone_lamp[lit=true] / 実際 redstone_lamp[lit=false]',
    )
  })

  // 入力を 1 tick 遅らせると、その tick の全部の変化 (レバー・ダスト 3 本・ランプ) が合わなくなる (入力の位相を見ている)。
  it('遅れた入力を見つける', () => {
    const f = parseFixture(LEVER_WIRE_LAMP, engine)
    f.inputs[0].tick = 3
    const report = runFixture(f, engine)
    expect(report.mismatches.map(m => [m.tick, m.pos.x, m.pos.y, m.pos.z])).toEqual(
      [0, 1, 2, 3, 4].map(x => [2, x, 1, 0]),
    )
  })

  // tick 0 と、領域の端の面 (z の上端・y の下端) も比べる (native の tick_zero_and_region_edges_are_compared と同じ)。
  // 比べたマスの数は比べる前に数えるので、数だけでは、端を比べ損ねても分からない。不一致が出る所を直に見る。
  // - 入力を t0 に動かすと、期待 (t2 に変わる) と、tick 0・1 にレバー・ダスト 3 本・ランプの 5 マスが合わない。
  // - 期待に z の上端 (2, 1, 1) を石に、y の下端 (2, 0, 0) を空気にする変化を t2 に足すと、t2 から最後まで、その 2 マスが合わない。
  // x の両端・y の上端・z の下端は、上の「遅れた入力を見つける」と「合わない tick と座標を出す」が見る。
  it('tick 0 と、領域の端の面 (z の上端・y の下端) も比べる', () => {
    const at = (f: Parameters<typeof runFixture>[0]) => runFixture(f, engine).mismatches.map(m => [m.tick, m.pos.x, m.pos.y, m.pos.z])
    const early = parseFixture(LEVER_WIRE_LAMP, engine)
    early.inputs[0].tick = 0
    expect(at(early)).toEqual([0, 1].flatMap(t => [0, 1, 2, 3, 4].map(x => [t, x, 1, 0])))
    const edges = parseFixture(LEVER_WIRE_LAMP, engine)
    edges.expect.push({
      tick: 2,
      changes: [
        { pos: { x: 2, y: 1, z: 1 }, block: 'stone' },
        { pos: { x: 2, y: 0, z: 0 }, block: 'air' },
      ],
    })
    expect(at(edges)).toEqual([2, 3, 4, 5, 6, 7, 8].flatMap(t => [[t, 2, 0, 0], [t, 2, 1, 1]]))
  })

  // 初めの盤面は tick −1 の状態で、t = 0 では step を呼ばない。t0 に入れて ticks = 0 なら、1 回も進めずに比べる。
  it('t = 0 では step を呼ばない', () => {
    const f = parseFixture(LEVER_WIRE_LAMP, engine)
    f.inputs[0].tick = 0
    f.expect[0].tick = 0
    f.ticks = 0
    const report = runFixture(f, engine)
    expect(passed(report), formatReport(report)).toBe(true)
    expect(report.stepped).toBe(0)
    expect(report.compared).toBe(20)
  })

  // 19 §4.2 の点検: 初めの盤面を置き、入力なしで 8 tick 空回ししても何も変わらない。conformance/fixtures の全部で見る。
  it('初めの盤面は 8 tick 静か', () => {
    for (const { name, json } of FIXTURES) {
      const f = parseFixture(json, engine)
      const cells = (f.to.x - f.from.x + 1) * (f.to.y - f.from.y + 1) * (f.to.z - f.from.z + 1)
      f.inputs = []
      f.expect = []
      f.ticks = 8
      const report = runFixture(f, engine)
      expect(passed(report), formatReport(report)).toBe(true)
      expect(report.stepped, name).toBe(8)
      expect(report.compared, name).toBe(9 * cells)
    }
  })

  it('読まない欄があれば断る', () => {
    const run = (from: string, to: string) => {
      expect(LEVER_WIRE_LAMP).toContain(from)
      return () => runFixtureJson(LEVER_WIRE_LAMP.replace(from, to), engine)
    }
    expect(run('"ticks": 8,', '"ticks": 8, "trustAuthored": true, "scheduled": [],')).toThrow(
      'fixture に読まない欄がある: scheduled, trustAuthored',
    )
    expect(run('"block": "stone"', '"block": "stone", "items": []')).toThrow('blocks の項目 に読まない欄がある: items')
    expect(run('"action": "use"', '"action": "use", "face": "up"')).toThrow('inputs の項目 (use) に読まない欄がある: face')
    for (const extra of ['trustAuthored', 'scheduled', 'comparators', 'cooldowns']) {
      expect(run('"ticks": 8,', `"ticks": 8, "${extra}": [],`)).toThrow(`fixture に読まない欄がある: ${extra}`)
    }
  })

  // skipUntil と skipReason は読むが、比べ方を変えない (native の skip_fields_do_not_change_the_report と同じ)。
  // 中身は文字列であることだけを確かめる。足した fixture でも、読まない欄 (trustAuthored) は今のまま断る。
  // 一致する全部と、合わない写し (lamp-off-delay から t14 を抜いた物) で見る。合否も変わらない。
  it('skipUntil と skipReason は報告を変えず、文字列でなければ断る', () => {
    const sources = [...FIXTURES, { name: 'lamp-off-delay から t14 を抜いた写し', json: withoutT14() }]
    for (const { name, json } of sources) {
      const plain = runFixtureJson(json, engine)
      const marked = json.replace('{', '{"skipUntil": "I2", "skipReason": "TS の sim は不一致", ')
      for (const copy of [marked, json.replace('{', '{"skipReason": "x", ')]) {
        const got = runFixtureJson(copy, engine)
        expect(formatReport(got), name).toBe(formatReport(plain))
        expect(passed(got), name).toBe(passed(plain))
      }
      expect(refusal(marked.replace('{', '{"trustAuthored": true, ')), name).toBe('fixture に読まない欄がある: trustAuthored')
    }
    // 合わない写しは、本当に合わない (上の比べが一致どうしの比べにならない)。
    const broken = runFixtureJson(withoutT14().replace('{', '{"skipUntil": "I2", "skipReason": "x", '), engine)
    expect(passed(broken)).toBe(false)
    expect(broken.mismatches).toHaveLength(5)
    for (const [field, value] of [
      ['skipUntil', '146'],
      ['skipUntil', 'null'],
      ['skipReason', '[]'],
    ]) {
      expect(refusal(LEVER_WIRE_LAMP.replace('{', `{"${field}": ${value}, `))).toBe(`欄 ${field} が文字列でない`)
    }
  })

  // 数は整数の字面だけを読む。8.0・-0・1e1 は、tick にも座標にも使わずに断る (native の numbers_must_be_integer_literals と同じ)。
  it('数は整数の字面だけを読む', () => {
    expect(passed(runFixtureJson(small(), engine))).toBe(true)
    for (const ticks of ['2.0', '-0', '2e0', '-1', '4294967296']) {
      expect(refusal(small({ TICKS: ticks })), ticks).toBe('欄 ticks が 0 以上の整数でない')
    }
    const input = (tick: string) => `[{"tick":${tick},"pos":[1,0,0],"action":"use"}]`
    const expected = (tick: string) => `[{"tick":${tick},"changes":[]}]`
    for (const tick of ['1.0', '-0', '1e0']) {
      expect(refusal(small({ INPUTS: input(tick) })), tick).toBe('欄 tick が 0 以上の整数でない')
      expect(refusal(small({ EXPECT: expected(tick) })), tick).toBe('欄 tick が 0 以上の整数でない')
    }
    for (const pos of ['[0,-0,0]', '[0.0,0,0]', '[0,0,1e0]', '[0,0,2147483648]']) {
      expect(refusal(small({ POS: pos })), pos).toBe('欄 pos が整数 3 つの配列でない')
      expect(refusal(small({ FROM: pos })), pos).toBe('欄 from が整数 3 つの配列でない')
    }
    // 負の整数と 0 の字面は読む (領域の外の石は置くだけで、比べない)。
    expect(passed(runFixtureJson(small({ POS: '[-1,0,-2147483648]' }), engine))).toBe(true)
    expect(passed(runFixtureJson(small({ INPUTS: input('0') }), engine))).toBe(true)
  })

  // ticks を超える tick の入力と期待は、黙って読み飛ばさずに断る。ticks と同じ tick は読む (native の ticks_beyond_ticks_are_refused と同じ)。
  it('ticks を超える tick を断る', () => {
    const input = (tick: number) => `[{"tick":${tick},"pos":[1,0,0],"action":"use"}]`
    const expected = (tick: number) => `[{"tick":${tick},"changes":[]}]`
    expect(refusal(small({ INPUTS: input(3) }))).toBe('inputs の tick 3 が ticks (2) を超える')
    expect(refusal(small({ EXPECT: expected(3) }))).toBe('expect の tick 3 が ticks (2) を超える')
    // 両方が超える時は、入力の方を出す。
    expect(refusal(small({ INPUTS: input(4), EXPECT: expected(3) }))).toBe('inputs の tick 4 が ticks (2) を超える')
    expect(passed(runFixtureJson(small({ INPUTS: input(2) }), engine))).toBe(true)
    // 読んだ後に写しの ticks を縮めても、回す所で断る (t2 の入力を残したまま ticks を 1 にする)。
    const f = parseFixture(LEVER_WIRE_LAMP, engine)
    f.ticks = 1
    expect(() => runFixture(f, engine)).toThrow('inputs の tick 2 が ticks (1) を超える')
  })

  it('表に無いブロックと知らない入力は断る', () => {
    const base = (blocks: string, inputs: string) =>
      `{"name":"x","mcVersion":"26.3","ticks":1,"region":{"from":[0,0,0],"to":[0,0,0]},"blocks":${blocks},"inputs":${inputs},"expect":[]}`
    // 名前は出た順に並べ、重なりは 1 回 (名前順と逆に並べた盤面で見る)。
    const unknown = ['no_such_block', 'another_unknown', 'no_such_block'].map((block, y) => ({ pos: [0, y, 0], block }))
    expect(() => runFixtureJson(base(JSON.stringify(unknown), '[]'), engine)).toThrow(
      /^状態表に無いブロック: no_such_block, another_unknown$/,
    )
    expect(() => runFixtureJson(base('[]', '[{"tick":0,"pos":[0,0,0],"action":"place"}]'), engine)).toThrow(
      '対応していない入力: place',
    )
    expect(passed(runFixtureJson(base('[]', '[]'), engine))).toBe(true)
    expect(() => runFixtureJson('{', engine)).toThrow('JSON が読めない')
  })
})

// 初めの盤面を、置く入力 (RustWorld.place) で組む。native の rse-cli の試験と同じ組み方を、本物の wasm で回す。
// fixture 2 本とも、床 (y=0) の 10 マスを更新なしで置いてから、上 (y=1) の 5 個 (レバー・ダスト 3 本・ランプ) を
// 120 通りの順で置く。ダストとランプの要求は既定の状態で、形と lit は置いた時の規則と形状更新が決める。
// レバーは face と facing を運ぶので、fixture の状態のまま渡す。
// - どの順でも、置く入力は 0 を返し、組んだ後の時計は 0 のまま。
// - そこから fixture の入力で回すと、expect と毎 tick 全マスが一致する。tick 0 の比べは初めの盤面そのもの
//   (2 本とも、tick 0 の入力と期待は無い)。時計は毎 tick fixture の t と同じ。
// fixture のファイルは変えない。入力の action に置くを足さない (実機のハーネスに無い。断る試験はそのまま)。
describe('初めの盤面を置く入力で組む', () => {
  for (const name of ['lever-wire-lamp', 'lamp-off-delay']) {
    it(`${name}: 上の 5 個を 120 通りの順で置いて組み、そこから毎 tick 一致する`, () => {
      const f = parseFixture(fixture(name), engine)
      expect(f.inputs.every(i => i.tick > 0) && f.expect.every(e => e.tick > 0)).toBe(true)
      const floor = f.blocks.filter(b => b.pos.y === 0)
      const upper = f.blocks.filter(b => b.pos.y !== 0)
      expect([floor.length, upper.length]).toEqual([10, 5])
      const orders = permutations(upper.length)
      expect(orders).toHaveLength(120)
      expect(new Set(orders.map(o => o.join())).size).toBe(120)
      for (const order of orders) {
        const build: Build = world => {
          expect(world.load(floor.map(b => ({ ...b.pos, state: b.state })))).toBe(0)
          for (const i of order) {
            const { pos, state } = upper[i]
            const block = engine.states.block(state)
            // 周りで決まる値を捨てた要求にする。レバーは face と facing を運ぶので、そのまま。
            const requested = block.behavior === 'Lever' ? state : block.defaultState
            expect(world.place(pos.x, pos.y, pos.z, requested), `${name} ${order}`).toBe(0)
          }
          expect(world.gameTime()).toBe(0)
        }
        const report = runFixture(f, engine, build)
        expect(passed(report), `${name} ${order}\n${formatReport(report)}`).toBe(true)
        expect(report.times).toEqual(ticksOf(f.ticks))
      }
    })
  }

  // 素通りしていない: ダストを置かずに組むと、tick 0 (初めの盤面) から合わない。
  it('置き損ねた盤面は tick 0 から合わない', () => {
    const f = parseFixture(LEVER_WIRE_LAMP, engine)
    const report = runFixture(f, engine, world => {
      world.load(f.blocks.filter(b => b.pos.y === 0).map(b => ({ ...b.pos, state: b.state })))
      for (const { pos, state } of f.blocks.filter(b => b.pos.y !== 0 && engine.states.block(b.state).behavior !== 'Wire')) {
        world.place(pos.x, pos.y, pos.z, state)
      }
    })
    expect(report.mismatches.filter(m => m.tick === 0).map(m => m.pos.x)).toEqual([1, 2, 3])
  })
})
