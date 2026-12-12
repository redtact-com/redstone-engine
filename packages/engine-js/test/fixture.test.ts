import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Engine } from '../src/engine'
import { loadEngineFromFiles } from '../src/node'
import { RustWorld } from '../src/world'
import {
  type Build,
  type Fixture,
  type Report,
  formatReport,
  loadBlocks,
  parseFixture,
  passed,
  requestOf,
  runFixture,
  runFixtureJson,
} from './fixture'

/**
 * conformance/fixtures の全部を wasm で回す (#9)。native の実行器 (rse-cli) と同じく、毎 tick・領域の全マスで比べる。
 * 実機の正解は conformance/fixtures/SOURCES.md。expect・queue・orderTotal は書き換えない (読んだ写しを変えるテストだけがある)。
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

/**
 * SOURCES.md の表の 1 列目に書いた fixture の名前 (`.json` を除く) と、「予約の列」の列が「あり」か (名前の順。native の
 * listed_in_sources と同じ読み方)。列は頭の行の名前で探す。値は「あり」か「なし」で、ほかの字なら読む所で落ちる
 */
const SOURCE_ROWS: [name: string, queued: boolean][] = (() => {
  const rows = readFileSync(join(fixtureDir, 'SOURCES.md'), 'utf-8')
    .split('\n')
    .flatMap(line => (line.startsWith('| ') && line.endsWith(' |') ? [line.slice(2, -2).split(' | ')] : []))
  const queue = rows.find(row => row[0] === 'ファイル')?.indexOf('予約の列') ?? -1
  return rows
    .flatMap(row => (row[0].endsWith('.json') ? [[row[0].slice(0, -'.json'.length), row[queue]] as const] : []))
    .map(([name, cell]): [string, boolean] => {
      if (cell !== 'あり' && cell !== 'なし') throw new Error(`${name}: 予約の列の値が「あり」か「なし」でない: ${cell}`)
      return [name, cell === 'あり']
    })
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
})()
const LISTED = SOURCE_ROWS.map(([name]) => name)

/** git の blob の名前の先頭 7 桁 (`git hash-object` と同じ。`sha1("blob <バイト数>\0" + バイト)`)。字は生のバイトのまま読む */
function blobOf(bytes: Uint8Array): string {
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex').slice(0, 7)
}

/**
 * SOURCES.md の表の行の、fixture の名前 (`.json` を除く) と「写した時の元の blob」の列。列は見出しの字で探す
 * (表の右に列が足されても読める)。見出しの行は、1 列目が「ファイル」の行
 */
function sourceRows(text: string): { name: string; blob: string }[] {
  const cells = (line: string) => line.replace(/^\| /, '').replace(/ \|$/, '').split(' | ')
  const lines = text.split('\n').filter(line => line.startsWith('| '))
  const head = lines.find(line => cells(line)[0] === 'ファイル')
  const col = head === undefined ? -1 : cells(head).indexOf('写した時の元の blob')
  if (col < 0) throw new Error('SOURCES.md の表に「写した時の元の blob」の見出しが無い')
  return lines
    .map(cells)
    .filter(row => row[0].endsWith('.json'))
    .map(row => ({ name: row[0].slice(0, -'.json'.length), blob: row[col] }))
}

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
    // 「予約の列」の列と、JSON の queue・orderTotal の有無が同じ。写しから 2 つが落ちても (足されても)、実行器は「比べない」
    // (「比べる」) として回り、ほかの試験と golden は気づかないため (native と同じ)。
    for (const [name, queued] of SOURCE_ROWS) {
      const json = JSON.parse(fixture(name))
      expect(['queue', 'orderTotal'].map(key => key in json), `${name}: SOURCES.md の予約の列と、queue・orderTotal の有無`).toEqual([queued, queued])
    }
  })

  // SOURCES.md の blob の列と name の見張り (#70・#21 の行)。写しの字 (盤面を変えない手も) が、表に書いた元の blob と同じで、JSON の name が
  // ファイルの名前と同じことを見る。blob は生のバイトから作る (CRLF を LF に直してから比べると、CRLF のまま commit した写しを通す。
  // 取り出しの行末は .gitattributes で LF に固定している)。
  it('SOURCES.md の表の blob の列がファイルの blob と同じで、JSON の name がファイルの名前と同じ', () => {
    const rows = sourceRows(readFileSync(join(fixtureDir, 'SOURCES.md'), 'utf-8'))
    expect(rows.map(r => r.name).sort()).toEqual(LISTED)
    for (const { name, blob } of rows) {
      const bytes = readFileSync(join(fixtureDir, `${name}.json`))
      expect(blobOf(bytes), `${name}: 表の blob の列とファイルの blob`).toBe(blob)
      expect((JSON.parse(bytes.toString('utf-8')) as { name: unknown }).name, `${name}: JSON の name`).toBe(name)
    }
  })

  it('blob は git hash-object と同じ形で、生のバイトから作る。表の blob の列は見出しで探す', () => {
    // git hash-object の値 (空のファイルと「hello」と改行)。CRLF の字は別の blob になる
    expect(blobOf(new Uint8Array())).toBe('e69de29')
    expect(blobOf(Buffer.from('hello\n'))).toBe('ce01362')
    expect(blobOf(Buffer.from('hello\r\n'))).not.toBe('ce01362')
    const table = [
      '| ファイル | 写した時の元の blob | 予約の列 | 見ている所 |',
      '|---|---|---|---|',
      '| a.json | 1234567 | あり | 右に列が足されても読む |',
      '| b.json | 89abcde | なし | 2 行目 |',
      '| c.md | 0000000 | なし | .json でない行は読まない |',
    ].join('\n')
    expect(sourceRows(table)).toEqual([
      { name: 'a', blob: '1234567' },
      { name: 'b', blob: '89abcde' },
    ])
    expect(() => sourceRows('| ファイル | blob |\n|---|---|\n| a.json | 1234567 |')).toThrow('見出しが無い')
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
  // 状態コードの行は、今の fixture では立たないので、ここでは比べない (行の字と、place・break の状態コードを捨てないことは、
  // 下の「入力の place・break と startGameTime」で見る)。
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
      f.queue = { columns: [], total: 0 }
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

  // ticks を超える tick の入力・期待・予約の列は、黙って読み飛ばさずに断る。ticks と同じ tick は読む (native の ticks_beyond_ticks_are_refused と同じ)。
  // 予約の列の分は、下の「予約の列」の断りで見る。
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
    expect(() => runFixtureJson(base('[]', '[{"tick":0,"pos":[0,0,0],"action":"setblock"}]'), engine)).toThrow(
      '対応していない入力: setblock',
    )
    expect(passed(runFixtureJson(base('[]', '[]'), engine))).toBe(true)
    expect(() => runFixtureJson('{', engine)).toThrow('JSON が読めない')
  })
})

/**
 * golden (conformance/golden.tsv) の「fixture tick」→ 状態の要約。列は頭の行の名前で引く (事象の種類を足すと列が増えるので、
 * 番号で引くと、ずれた時に黙って別の列を読む)
 */
function goldenStates(): Map<string, string> {
  const lines = readFileSync(join(root, 'conformance', 'golden.tsv'), 'utf-8').split('\n')
  const [head, ...rows] = lines.filter(l => l !== '' && !l.startsWith('#')).map(l => l.split('\t'))
  const [name, t, state] = ['fixture', 't', 'state'].map(column => head.indexOf(column))
  expect([name, t, state], `golden.tsv の頭の行: ${head.join(' ')}`).not.toContain(-1)
  return new Map(rows.map(r => [`${r[name]} ${r[t]}`, r[state]]))
}

// 窓口の状態の要約の口を、golden と native に合わせる (#58)。予約の一覧の口は、実行器が 26.3 の記録と比べる (下の「予約の列 (queue と orderTotal)」)。
describe('状態の要約', () => {
  // settled で読んだ点いていないコンパレーター (値 0 の BE が入る) の要約も、native と同じ。fixture の 6 本にコンパレーターがあり、
  // 下の golden の比べにも BE の節が出る。ここは、試験の中の盤面で native と直に比べる: wasm の毎 tick の値で golden の形の表を
  // 作り、native の `golden check` (trace なし = 状態の要約の列だけを比べる) に渡す。1 行の値を変えた表は、native がその tick を
  // 言って断る。
  it('点いていないコンパレーターを読んだ世界の毎 tick の要約が、native と同じ', () => {
    const name = 'be-summary'
    const board = {
      to: '1,1,0',
      ticks: 4,
      list: [['0,0,0', 'stone'], ['1,0,0', 'stone'], ['0,1,0', UNLIT_CMP], ['1,1,0', 'comparator[facing=west,mode=subtract,powered=false]']],
    } satisfies Board
    const [, json] = passes(name, board, 'tick 0〜4・20 マス')
    const states: string[] = []
    const report = runFixture(parseFixture(json, engine), engine, undefined, (_tick, world) => states.push(world.stateSummary()))
    expect(formatReport(report)).toBe(`${name}: 一致 (tick 0〜4・20 マス)`)
    expect(states).toHaveLength(5)
    for (const state of states) expect(state).toMatch(/^[0-9a-f]{16}$/)
    // 時刻が要約に入るので、tick ごとに値が違う。
    expect(new Set(states).size).toBe(5)

    const head = readFileSync(join(root, 'conformance', 'golden.tsv'), 'utf-8').split('\n').find(l => l.startsWith('fixture\t'))!
    const columns = head.split('\t')
    const table = (rows: readonly string[]) => {
      const lines = rows.map((state, tick) => columns.map(c => (c === 'fixture' ? name : c === 't' ? `${tick}` : c === 'state' ? state : '0')).join('\t'))
      return [head, ...lines, ''].join('\n')
    }
    const check = (file: string, rows: readonly string[]) => {
      const golden = join(work, file)
      writeFileSync(golden, table(rows))
      const args = ['run', '-q', '-p', 'rse-cli', '--', 'golden', 'check', golden, ...writeCases([[name, json]])]
      return spawnSync('cargo', args, { cwd: root, encoding: 'utf-8' })
    }
    const same = check('be-summary.tsv', states)
    expect([same.status, same.stderr]).toEqual([0, ''])
    expect(same.stdout).toContain('一致 (1 本・5 tick・')
    const flipped = states.with(3, states[3].replace(/.$/, c => (c === '0' ? '1' : '0')))
    const differs = check('be-summary-flipped.tsv', flipped)
    expect(differs.status).toBe(1)
    expect(differs.stderr).toContain(`${name}: tick 3 (golden の 5 行目) の状態の要約が違う: golden ${flipped[3]} / 実際 ${states[3]}`)
  })

  // 19 §7.1 の層 6 (native と wasm)。盤面の比べだけでは見えない差 (予約の優先度・番号・期限) も、要約には出る。
  it('全 fixture の毎 tick の要約が、golden の state 列と同じ', () => {
    const want = goldenStates()
    const got = new Map<string, string>()
    for (const { name, json } of FIXTURES) {
      const f = parseFixture(json, engine)
      runFixture(f, engine, undefined, (tick, world) => got.set(`${name} ${tick}`, world.stateSummary()))
    }
    // 行の顔ぶれを先に比べる (golden の書き忘れと、wasm だけの差を見分ける)。
    expect([...want.keys()].sort(), 'golden.tsv の行の顔ぶれ (fixture を足したら golden write)').toEqual([...got.keys()].sort())
    const wrong = [...got].filter(([row, state]) => want.get(row) !== state)
    expect(wrong.map(([row, state]) => `${row}: wasm ${state} / golden ${want.get(row)}`)).toEqual([])
  })
})

// 初めの盤面を、置く入力 (RustWorld.place) で組む。native の rse-cli の試験と同じ組み方を、本物の wasm で回す。
// fixture 2 本とも、床 (y=0) の 10 マスを更新なしで置いてから、上 (y=1) の 5 個 (レバー・ダスト 3 本・ランプ) を
// 120 通りの順で置く。ダストとランプの要求は既定の状態で、形と lit は置いた時の規則と形状更新が決める。
// レバーは face と facing を運ぶので、fixture の状態のまま渡す。
// - どの順でも、置く入力は 0 を返し、組んだ後の時計は 0 のまま。
// - そこから fixture の入力で回すと、expect と毎 tick 全マスが一致する。tick 0 の比べは初めの盤面そのもの
//   (2 本とも、tick 0 の入力と期待は無い)。時計は毎 tick fixture の t と同じ。
// fixture のファイルは変えない。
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

// ---- 入力の place・break と startGameTime (#51)。native の試験と同じ盤面・同じ文 ----
//
// 期待は自分で書いた物で、「実行器が崩れを見つけるか」だけに使う。26.3 の記録の fixture は conformance に入れる (#45 の PR 13 から)。
// 1 つの組は [名前, JSON, 報告の全文か断りの文]。名前は fixture の name にもする。wasm で 1 つずつ見て、最後に全部を native へ
// 1 回で渡し、同じ文になることを見る (どの組も、その文であることを見る。2 つが同じように間違っていても通らない)。

type Case = [name: string, json: string, text: string]
type Item = Record<string, unknown>
type Cells = Record<string, string>

const posOf = (pos: string) => pos.split(',').map(Number)
const cellsOf = (cells: Cells) => Object.entries(cells).map(([pos, block]) => ({ pos: posOf(pos), block }))
const place = (tick: number, pos: string, block: string): Item => ({ tick, pos: posOf(pos), action: 'place', block })
/** place 以外の入力 (use・break ほか) */
const act = (tick: number, pos: string, action: string): Item => ({ tick, pos: posOf(pos), action })
const changes = (tick: number, cells: Cells): Item => ({ tick, changes: cellsOf(cells) })
const wire = (east: string, north: string, power: number, south: string, west: string) =>
  `redstone_wire[east=${east},north=${north},power=${power},south=${south},west=${west}]`

const LIT = 'redstone_lamp[lit=true]'
const UNLIT = 'redstone_lamp[lit=false]'
const LEVER_OFF = 'lever[face=floor,facing=east,powered=false]'
const REPEATER = 'repeater[delay=1,facing=west,locked=false,powered=false]'
const CEILING_LEVER = 'lever[face=ceiling,facing=north,powered=false]'
const FLOOR: Cells = { '0,0,0': 'stone', '0,0,1': 'stone', '1,0,0': 'stone', '1,0,1': 'stone', '2,0,0': 'stone', '2,0,1': 'stone' }
const ON_FLOOR: Cells = { ...FLOOR, '0,1,0': 'lever[face=floor,facing=east,powered=true]' }

interface Board {
  version?: string
  ticks?: number
  /** 領域の to。from は (0,0,0) か、`from` */
  to?: string
  from?: string
  blocks?: Cells
  /** blocks を、並びのまま書く時 (同じマスを 2 度書く列。`blocks` より先に見る) */
  list?: [pos: string, block: string][]
  inputs?: Item[]
  expect?: Item[]
  /** 最上位に足す欄 (skipReason ほか) */
  extra?: Item
}
/** 石の床 (x 0〜2・y 0・z 0〜1) の (0, 1, 0) に入った床置きのレバー。領域は (0,0,0)〜(2,1,1)、ticks は 0 (native の board と同じ) */
function board(name: string, b: Board = {}): string {
  return JSON.stringify({
    ...b.extra,
    name,
    mcVersion: b.version ?? '26.3',
    ticks: b.ticks ?? 0,
    region: { from: posOf(b.from ?? '0,0,0'), to: posOf(b.to ?? '2,1,1') },
    blocks: b.list?.map(([pos, block]) => ({ pos: posOf(pos), block })) ?? cellsOf(b.blocks ?? ON_FLOOR),
    inputs: b.inputs ?? [],
    expect: b.expect ?? [],
  })
}
const passes = (name: string, b: Board, what = 'tick 0〜0・12 マス'): Case => [name, board(name, b), `${name}: 一致 (${what})`]
const refuses = (name: string, b: Board, text: string): Case => [name, board(name, b), text]
/** 盤面は合っていて、place だけが記録と違う */
const misplaces = (name: string, b: Board, ...lines: string[]): Case => [
  name,
  board(name, b),
  [`${name}: 不一致 0 マス・状態コード 0 件・記録と違う place ${lines.length} 件`, ...lines.map(l => `  ${l}`)].join('\n'),
]
const unchanged = (tick: number, pos: string, expect: string, actual: string) =>
  `tick ${tick} の place (${posOf(pos).join(', ')}) (マスが変わらない): 期待 ${expect} / 実際 ${actual}`
const readBack = (tick: number, pos: string, expect: string, actual: string) =>
  `tick ${tick} の place (${posOf(pos).join(', ')}): 期待 ${expect} / 実際 ${actual}`

// 同じ tick の入力は、書いてある順に当たる (順を替えると結果が変わる盤面。native の inputs_run_in_written_order と同じ)。
// ダスト (1,1,0) は入ったレバーの東。ランプ (2,1,0) はその東で、ダスト (1,1,1) が無い間は直線の延長に指される。
// ダスト (1,1,1) を置くと、1 本目の形が西と南になり、ランプを指さなくなる (V06 §2.1・§4.3)。
// 置く状態は、置く前の盤面で決まる (V04 §4.13 の手順 4・V11 §4.1)。点いて置かれたランプは 4 gt 後に消える (V11 §4.1)。
function orderCases(): Case[] {
  const bent = wire('none', 'none', 15, 'side', 'side')
  const second = wire('none', 'side', 14, 'side', 'none')
  const first = place(0, '1,1,0', wire('side', 'none', 15, 'none', 'side'))
  const last = place(0, '1,1,1', second)
  const lamp = (block: string) => place(0, '2,1,0', block)
  const dust = (at0: string, inputs: Item[]): Board => ({
    ticks: 4,
    inputs,
    expect: [changes(0, { '1,1,0': bent, '1,1,1': second, '2,1,0': at0 }), changes(4, { '2,1,0': UNLIT })],
  })
  const [lever, broken] = [act(0, '0,1,0', 'use'), act(0, '0,1,0', 'break')]
  const beside = (block: string) => place(0, '1,1,0', block)
  const after = (inputs: Item[], leverAfter: string, lampAfter: string): Board => ({
    inputs,
    expect: [changes(0, { '0,1,0': leverAfter, '1,1,0': lampAfter })],
  })
  const repeater = (block: string): Board => ({
    ticks: 1,
    inputs: [place(0, '1,1,0', block)],
    expect: [changes(0, { '1,1,0': REPEATER }), changes(1, { '1,1,0': REPEATER.replace('powered=false', 'powered=true') })],
  })
  const [wall, ceiling] = ['lever[face=wall,facing=south,powered=false]', 'stone_button[face=ceiling,facing=east,powered=false]']
  const swapped = [0, 1, 2, 3].map(t => `  tick ${t} (2, 1, 0): 期待 ${LIT} / 実際 ${UNLIT}`)
  return [
    passes('order-lamp-second', dust(LIT, [first, lamp(LIT), last]), 'tick 0〜4・60 マス'),
    passes('order-lamp-last', dust(UNLIT, [first, last, lamp(UNLIT)]), 'tick 0〜4・60 マス'),
    [
      'order-swapped',
      board('order-swapped', dust(LIT, [first, last, lamp(LIT)])),
      ['order-swapped: 不一致 4 マス・状態コード 0 件・記録と違う place 1 件', ...swapped, `  ${readBack(0, '2,1,0', LIT, UNLIT)}`].join('\n'),
    ],
    passes('use-place', after([lever, beside(UNLIT)], LEVER_OFF, UNLIT)),
    passes('place-use', after([beside(LIT), lever], LEVER_OFF, LIT)),
    passes('break-place', after([broken, beside(UNLIT)], 'air', UNLIT)),
    passes('place-break', after([beside(LIT), broken], 'air', LIT)),
    passes(
      'late-place',
      {
        ticks: 6,
        inputs: [place(1, '1,1,0', LIT), act(2, '0,1,0', 'use')],
        expect: [changes(1, { '1,1,0': LIT }), changes(2, { '0,1,0': LEVER_OFF }), changes(6, { '1,1,0': UNLIT })],
      },
      'tick 0〜6・84 マス',
    ),
    passes('repeater', repeater(REPEATER), 'tick 0〜1・24 マス'),
    // 1.21.1 の fixture でも place を読む。block は minecraft: つきで、値を省いてもよい (blocks と同じ読み方。省いた値は既定)。
    passes('repeater-1.21.1', { ...repeater(REPEATER), version: '1.21.1' }, 'tick 0〜1・24 マス'),
    passes('repeater-short', repeater('minecraft:repeater[facing=west]'), 'tick 0〜1・24 マス'),
    // 既定でない face と facing の物 (壁付きのレバー・天井付きのボタン)。
    passes(
      'wall-and-ceiling',
      {
        to: '2,2,1',
        blocks: { ...ON_FLOOR, '1,1,0': 'stone', '2,2,0': 'stone' },
        inputs: [place(0, '1,1,1', wall), place(0, '2,1,0', ceiling)],
        expect: [changes(0, { '1,1,1': wall, '2,1,0': ceiling })],
      },
      'tick 0〜0・18 マス',
    ),
  ]
}

// 置いた後のマスを記録と全部の値で比べる (native の place_result_is_compared_with_the_record と同じ)。
function recordCases(): Case[] {
  const cross = wire('side', 'side', 0, 'side', 'side')
  const straight = wire('side', 'none', 15, 'none', 'side')
  const bare = wire('none', 'none', 15, 'none', 'side')
  /** (1, 1, 0) に置いた記録と、エンジンの答え。盤面の期待は、エンジンの答えに合わせてある */
  const value = (name: string, record: string, actual: string): Case =>
    misplaces(
      name,
      { inputs: [place(0, '1,1,0', record)], expect: [changes(0, { '1,1,0': actual })] },
      readBack(0, '1,1,0', record, actual),
    )
  return [
    // マスが変わらない: 支えが無い・ほかのブロックがある・同じブロックがある・受けた物がその入力の連鎖で消える。
    misplaces('no-support', { blocks: {}, inputs: [place(0, '1,1,0', cross)] }, unchanged(0, '1,1,0', cross, 'air')),
    misplaces('occupied', { inputs: [place(0, '0,0,0', UNLIT)] }, unchanged(0, '0,0,0', UNLIT, 'stone')),
    misplaces('occupied-by-the-same', { inputs: [place(0, '0,0,0', 'stone')] }, unchanged(0, '0,0,0', 'stone', 'stone')),
    // 支えの無いリピーター (1, 2, 0) の真下に、天井付きのレバー。エンジンは受けるが、連鎖でリピーターが落ち、レバーも消える (V04 §4.13)。
    misplaces(
      'vanishing',
      {
        to: '2,2,1',
        blocks: { ...ON_FLOOR, '1,2,0': REPEATER },
        inputs: [place(0, '1,1,0', CEILING_LEVER)],
        expect: [changes(0, { '1,2,0': 'air' })],
      },
      unchanged(0, '1,1,0', CEILING_LEVER, 'air'),
    ),
    // 値が違う: ランプの lit・ダストの形・リピーターの delay・locked。種類は同じ。
    value('wrong-lit', UNLIT, LIT),
    value('wrong-shape', bare, straight),
    value('wrong-delay', REPEATER.replace('delay=1', 'delay=4'), REPEATER),
    value('wrong-locked', REPEATER.replace('locked=false', 'locked=true'), REPEATER),
    // 行には、その入力の tick と座標が出る。2 件あれば 2 行で、当てた順。盤面の不一致があれば、その後に出る。
    [
      'two-places',
      board('two-places', {
        ticks: 3,
        inputs: [place(3, '2,0,1', 'stone'), place(1, '1,0,0', UNLIT)],
        expect: [changes(3, { '2,1,1': 'stone' })],
      }),
      [
        'two-places: 不一致 1 マス・状態コード 0 件・記録と違う place 2 件',
        '  tick 3 (2, 1, 1): 期待 stone / 実際 air',
        `  ${unchanged(1, '1,0,0', UNLIT, 'stone')}`,
        `  ${unchanged(3, '2,0,1', 'stone', 'stone')}`,
      ].join('\n'),
    ],
    // 同じ tick の 2 件目からも、同じマスの 2 件目も、後の手に上書きされた手も、当てた順に全部出る (startGameTime があっても、1.21.1 でも同じ)。
    // 記録は、JSON に書いてある字でなく、状態の名前で書く。
    ...['26.3', '1.21.1'].map(version =>
      misplaces(
        `same-tick-${version}`,
        {
          version,
          extra: { startGameTime: 7 },
          inputs: [
            place(0, '1,1,0', 'minecraft:redstone_lamp'),
            act(0, '1,1,0', 'break'),
            place(0, '1,1,0', 'stone'),
            place(0, '1,0,0', UNLIT),
            place(0, '0,0,0', 'stone'),
            place(0, '0,0,0', UNLIT),
          ],
          expect: [changes(0, { '1,1,0': 'stone' })],
        },
        readBack(0, '1,1,0', UNLIT, LIT),
        unchanged(0, '1,0,0', UNLIT, 'stone'),
        unchanged(0, '0,0,0', 'stone', 'stone'),
        unchanged(0, '0,0,0', UNLIT, 'stone'),
      ),
    ),
    // 変わらない place の後も続けて回す (同じ tick の次の入力も、次の tick も)。
    misplaces(
      'goes-on',
      {
        ticks: 1,
        inputs: [place(0, '1,0,0', 'stone'), place(0, '1,1,0', 'stone'), place(1, '2,1,0', 'stone')],
        expect: [changes(0, { '1,1,0': 'stone' }), changes(1, { '2,1,0': 'stone' })],
      },
      unchanged(0, '1,0,0', 'stone', 'stone'),
    ),
  ]
}

// 空気を壊す break は、受けて何もしない (V04 §4.14)。高さの外でも、領域の中なら同じ。壊して同じ物を置くのは、置けた手である。
function breakCases(): Case[] {
  return [
    passes('break-air', { inputs: [act(0, '1,1,0', 'break')] }),
    passes(
      'break-outside-the-height',
      { from: '0,-70,0', to: '0,400,0', blocks: {}, inputs: [act(0, '0,320,0', 'break'), act(0, '0,-65,0', 'break')] },
      'tick 0〜0・471 マス',
    ),
    passes('break-and-place-the-same', { inputs: [act(0, '1,0,1', 'break'), place(0, '1,0,1', 'stone')] }),
    passes('late-break-place', { ticks: 2, inputs: [act(2, '1,0,1', 'break'), place(2, '1,0,1', 'stone')] }, 'tick 0〜2・36 マス'),
    passes('break-lever', { inputs: [act(0, '0,1,0', 'break')], expect: [changes(0, { '0,1,0': 'air' })] }),
  ]
}

const outside = (action: string, pos: string) => `inputs の ${action} (${posOf(pos).join(', ')}) が領域の外にある`
const noRoom = (pos: string) => `inputs の place (${posOf(pos).join(', ')}) に置けない (高さか格子の枠の外)`

// 領域の外の place と break は断る (6 面とも)。領域の外の use と blocks は、今のまま通る。
function regionCases(): Case[] {
  const faces = ['-1,0,0', '3,0,0', '0,-1,0', '0,2,0', '0,0,-1', '0,0,2']
  const [far, near] = [place(0, '8,0,0', 'stone'), act(0, '0,9,0', 'break')]
  return [
    ...faces.flatMap((pos, i): Case[] => [
      refuses(`place-outside-${i}`, { inputs: [place(0, pos, 'stone')] }, outside('place', pos)),
      refuses(`break-outside-${i}`, { inputs: [act(0, pos, 'break')] }, outside('break', pos)),
      passes(`use-outside-${i}`, { inputs: [act(0, pos, 'use')] }),
    ]),
    ...['0,0,0', '2,1,1'].map((pos, i) =>
      passes(`place-at-corner-${i}`, { blocks: {}, inputs: [place(0, pos, 'stone')], expect: [changes(0, { [pos]: 'stone' })] }),
    ),
    // 端が 0 でない領域。断るのは 3 手目。
    ...[place(0, '4,0,3', 'stone'), act(0, '5,0,2', 'break')].map((input, i) =>
      refuses(
        `offset-${i}`,
        { from: '5,0,3', to: '7,1,4', blocks: {}, inputs: [act(0, '5,0,3', 'use'), act(0, '7,1,4', 'break'), input] },
        outside(['place', 'break'][i], ['4,0,3', '5,0,2'][i]),
      ),
    ),
    passes('block-outside', { blocks: { ...ON_FLOOR, '9,9,9': 'stone' } }),
    // 2 つとも外なら、書いてある先の方 (種類にも tick にも依らない)。
    refuses('outside-break-place', { inputs: [near, far] }, outside('break', '0,9,0')),
    refuses('outside-place-break', { inputs: [far, near] }, outside('place', '8,0,0')),
    refuses('outside-by-tick', { ticks: 2, inputs: [place(2, '8,0,0', 'stone'), place(0, '7,0,0', 'stone')] }, outside('place', '8,0,0')),
  ]
}

// 高さの外・格子の枠 (1 辺 256 セクション) の外の place は断る。枠は、初めの盤面と、書いてある順に足した place のマスの箱で見る。
function roomCases(): Case[] {
  const tall: Board = { from: '0,-70,0', to: '0,400,0', blocks: {} }
  const wide: Board = { to: '4096,0,0', blocks: {} }
  const edge = (name: string, pos: string): Case =>
    passes(name, { ...tall, inputs: [place(0, pos, 'stone')], expect: [changes(0, { [pos]: 'stone' })] }, 'tick 0〜0・471 マス')
  const pair = (a: Item, b: Item): Board => ({ ...wide, ticks: 1, inputs: [a, b] })
  return [
    refuses('too-high', { ...tall, inputs: [place(0, '0,320,0', 'stone')] }, noRoom('0,320,0')),
    refuses('too-low', { ...tall, inputs: [place(0, '0,-65,0', 'stone')] }, noRoom('0,-65,0')),
    edge('highest', '0,319,0'),
    edge('lowest', '0,-64,0'),
    refuses('far-from-blocks', { ...wide, blocks: { '4096,0,0': 'stone' }, inputs: [place(0, '1,0,0', 'stone')] }, noRoom('1,0,0')),
    // 初めの盤面の空気は、枠に数えない。
    passes(
      'far-from-air',
      { ...wide, blocks: { '4096,0,0': 'air' }, inputs: [place(0, '1,0,0', 'stone')], expect: [changes(0, { '1,0,0': 'stone' })] },
      'tick 0〜0・4097 マス',
    ),
    passes(
      'just-fits',
      {
        ...wide,
        inputs: [place(0, '4095,0,0', 'stone'), place(0, '0,0,0', 'stone')],
        expect: [changes(0, { '0,0,0': 'stone', '4095,0,0': 'stone' })],
      },
      'tick 0〜0・4097 マス',
    ),
    // place どうしで超える。書いてある先から足して、初めて超えた物を言う (tick の順に足さない)。
    refuses('far-apart', pair(place(0, '4096,0,0', 'stone'), place(0, '0,0,0', 'stone')), noRoom('0,0,0')),
    refuses('far-apart-by-tick', pair(place(1, '0,0,0', 'stone'), place(0, '4096,0,0', 'stone')), noRoom('4096,0,0')),
    refuses('two-too-high', { ...tall, ticks: 1, inputs: [place(1, '0,320,0', 'stone'), place(0, '0,-65,0', 'stone')] }, noRoom('0,320,0')),
  ]
}

// 項目の検査。1 項目の中は pos → action → 読まない欄 → block → 空気 → tick の順に見る。
function itemCases(): Case[] {
  const item = (name: string, fields: Item, text: string): Case => refuses(name, { inputs: [fields] }, text)
  const of = (action: string, rest: Item = {}): Item => ({ ...act(0, '1,1,0', action), ...rest })
  const unread = (action: string, keys: string) => `inputs の項目 (${action}) に読まない欄がある: ${keys}`
  const hand = { hand: { on: [1, 0, 0], face: 'up', item: 'stone' } }
  const block = { block: 'stone' }
  const unknown = 'inputs の place に状態表に無いブロック: '
  const named = (names: string[]): Board => ({ inputs: names.map(n => place(0, '1,1,0', n)) })
  return [
    // 読まない欄。撮る側の欄 (hand)・ばらの撮る側の欄・断られた印・strict。
    item('place-hand', of('place', { ...block, ...hand }), unread('place', 'hand')),
    item('break-hand', of('break', { hand: { mode: 'creative' } }), unread('break', 'hand')),
    item('place-loose', of('place', { ...block, yaw: 0, on: [1, 0, 0], item: 'stone', face: 'up' }), unread('place', 'face, item, on, yaw')),
    item('break-loose', of('break', { mode: 'creative' }), unread('break', 'mode')),
    item('place-refused', of('place', { ...block, refused: true }), unread('place', 'refused')),
    item('place-strict', of('place', { ...block, strict: true }), unread('place', 'strict')),
    item('break-block', of('break', block), unread('break', 'block')),
    item('use-block', of('use', block), unread('use', 'block')),
    // block。
    item('no-block', of('place'), '欄 block が無い'),
    item('block-number', of('place', { block: 1 }), '欄 block が文字列でない'),
    item('air', of('place', { block: 'air' }), 'inputs の place の block が空気'),
    item('minecraft-air', of('place', { block: 'minecraft:air' }), 'inputs の place の block が空気'),
    // tick と pos。
    item('break-tick', of('break', { tick: -1 }), '欄 tick が 0 以上の整数でない'),
    ['place-tick', board('place-tick', { inputs: [of('place', block)] }).replace('"tick":0', '"tick":1.0'), '欄 tick が 0 以上の整数でない'],
    item('no-pos', { tick: 0, action: 'place', ...block }, '欄 pos が無い'),
    item('no-action', { tick: 0, pos: [1, 1, 0] }, '欄 action が無い'),
    // 知らない名前・プロパティ・値・形は、全部の入力を読んでから、出た順に 1 回ずつ。
    refuses('unknown', named(['no_such_block', 'another_unknown', 'no_such_block']), `${unknown}no_such_block, another_unknown`),
    refuses(
      'unknown-values',
      named(['stone[x=1]', 'redstone_lamp[lit=maybe]', 'lever[']),
      `${unknown}stone[x=1], redstone_lamp[lit=maybe], lever[`,
    ),
    // 読む入力は use・place・break だけ。
    ...['setblock', 'item', 'lectern', 'summon', 'kill', 'step', 'tp', 'fill', 'Place', ''].map((action, i) =>
      refuses(`action-${i}`, { inputs: [act(0, '1,1,0', action)] }, `対応していない入力: ${action}`),
    ),
  ]
}

// 2 か所が崩れた写しは、読む順で先に当たる方の文を出す (native の place_and_break_report_the_first_broken_spot と同じ写し)。
// 1 項目の中は pos → action → 読まない欄 → block → 空気 → tick。入力を読み終えた直後に知らない名前。その後に expect。
// 一番後が skipUntil → skipReason → startGameTime。回す前は ticks → 領域 → 初めの盤面 → 高さと枠。回してから領域の外の期待。
function twoBrokenCases(): Case[] {
  const one = (name: string, fields: Item, text: string): Case => refuses(name, { inputs: [fields] }, text)
  const unknown = place(0, '1,1,0', 'no_such_block')
  const stone = (pos: string) => place(0, pos, 'stone')
  const high: Cells = { '0,400,0': 'stone' }
  return [
    one('pos-action', { tick: 0, pos: [1, 1], action: 'setblock' }, '欄 pos が整数 3 つの配列でない'),
    one('action-hand', { ...act(0, '1,1,0', 'setblock'), hand: {} }, '対応していない入力: setblock'),
    one('hand-block', { ...act(0, '1,1,0', 'place'), hand: {} }, 'inputs の項目 (place) に読まない欄がある: hand'),
    one('hand-tick', { ...place(-1, '1,1,0', 'stone'), hand: {} }, 'inputs の項目 (place) に読まない欄がある: hand'),
    one('break-hand-tick', { ...act(-1, '1,1,0', 'break'), hand: {} }, 'inputs の項目 (break) に読まない欄がある: hand'),
    one('block-tick', act(-1, '1,1,0', 'place'), '欄 block が無い'),
    one('air-tick', place(-1, '1,1,0', 'air'), 'inputs の place の block が空気'),
    one('unknown-tick', place(-1, '1,1,0', 'no_such_block'), '欄 tick が 0 以上の整数でない'),
    refuses('unknown-air', { inputs: [unknown, place(0, '1,1,0', 'air')] }, 'inputs の place の block が空気'),
    refuses('unknown-setblock', { inputs: [unknown, act(0, '1,1,0', 'setblock')] }, '対応していない入力: setblock'),
    refuses(
      'unknown-expect',
      { inputs: [unknown], expect: [changes(-1, {})] },
      'inputs の place に状態表に無いブロック: no_such_block',
    ),
    refuses('blocks-unknown', { blocks: { '0,0,0': 'another_unknown' }, inputs: [unknown] }, '状態表に無いブロック: another_unknown'),
    refuses('ticks-region', { inputs: [stone('9,9,9'), place(1, '1,1,0', 'stone')] }, 'inputs の tick 1 が ticks (0) を超える'),
    refuses('expect-ticks-region', { inputs: [stone('9,9,9')], expect: [changes(1, {})] }, 'expect の tick 1 が ticks (0) を超える'),
    refuses('region-blocks', { to: '2,400,1', blocks: high, inputs: [stone('9,0,0')] }, outside('place', '9,0,0')),
    refuses('blocks-room', { to: '2,400,1', blocks: high, inputs: [stone('0,320,0')] }, '(0, 400, 0) に置けない (高さか格子の枠の外)'),
    refuses('room-region', { to: '2,400,1', inputs: [stone('0,320,0'), stone('9,0,0')] }, outside('place', '9,0,0')),
    refuses(
      'room-expect',
      { to: '2,400,1', inputs: [stone('0,320,0')], expect: [changes(0, { '9,9,9': 'stone' })] },
      noRoom('0,320,0'),
    ),
    refuses('skip-reason-time', { extra: { skipReason: 1, startGameTime: -1 } }, '欄 skipReason が文字列でない'),
  ]
}

/** startGameTime の値の字面 (JSON.stringify では書けない物もあるので、字で足す) */
const withTime = (name: string, value: string) => board(name).replace('{', `{"startGameTime": ${value}, `)
const GOOD_TIMES: [string, number][] = [
  ['0', 0],
  ['100', 100],
  ['4294967296', 2 ** 32],
  ['9007199254740991', Number.MAX_SAFE_INTEGER],
]
const BAD_TIMES = [
  '-1', '-0', '100.0', '1e2', 'null', '"100"', '[100]', 'true',
  '9007199254740992', '9007199254740993', '18446744073709551616',
]
/** 26.3 の fixture の形 (版・startGameTime・採取系の欄。redstone-sim#449) にした写し */
function shaped26(json: string): string {
  const generated = { at: '2026-12-01T00:00:00Z', mc: '26.3', carpet: 'none', oracle: { name: 'gt-oracle', commit: '0000000' } }
  return JSON.stringify({ ...JSON.parse(json), mcVersion: '26.3', startGameTime: 123, generated })
}

// startGameTime は読むが、持つだけ。
function timeCases(): Case[] {
  return [
    ...GOOD_TIMES.map(([value], i): Case => [`time-${i}`, withTime(`time-${i}`, value), `time-${i}: 一致 (tick 0〜0・12 マス)`]),
    ...BAD_TIMES.map((value, i): Case => [`bad-time-${i}`, withTime(`bad-time-${i}`, value), '欄 startGameTime が 0 以上の整数でない']),
  ]
}

// 読まない欄は、名前の UTF-8 のバイト順に並べて出す。BMP の外の字 (😀) は、UTF-16 の順では ～ (U+FF5E) より前になる。
function keyCases(): Case[] {
  return [
    refuses('keys', { extra: { '😀': 1, '～': 2, z: 3, 9: 4, 10: 5 } }, 'fixture に読まない欄がある: 10, 9, z, ～, 😀'),
    refuses(
      'item-keys',
      { inputs: [{ ...act(0, '1,1,0', 'break'), '😀': 1, '～': 2 }] },
      'inputs の項目 (break) に読まない欄がある: ～, 😀',
    ),
  ]
}

const LIT_CMP = 'comparator[facing=north,mode=compare,powered=true]'
const UNLIT_CMP = 'comparator[facing=north,mode=compare,powered=false]'
const unloadable = (pos: string) => `(${posOf(pos).join(', ')}) の点いたコンパレーターを読み込めない (BE の値を運ぶ欄がまだ無い)`
const unplaceable = (pos: string) => `(${posOf(pos).join(', ')}) に置けない (高さか格子の枠の外)`

// 初めの盤面の点いたコンパレーターは、盤面を進める前に断る。点いていない物は読み込めて、動かない。
// 断りの順は「ticks → 領域 → 初めの盤面 (置けないマス → 点いたコンパレーター) → place の高さと枠」
// (native の lit_comparator_in_blocks_is_refused_before_running・unplaceable_cell_is_reported_before_the_lit_comparator と同じ写し)。
function beCases(): Case[] {
  const small = { to: '0,1,0' }
  const lit: [string, string] = ['0,1,0', LIT_CMP]
  const of = (name: string, list: [string, string][], text: string, rest: Board = {}): Case =>
    refuses(name, { ...small, ticks: 1, ...rest, list }, text)
  const states = ['north', 'south', 'west', 'east'].flatMap(facing =>
    ['compare', 'subtract'].map(mode => `comparator[facing=${facing},mode=${mode},powered=true]`),
  )
  return [
    of('be-lit', [['0,0,0', 'stone'], lit], unloadable('0,1,0')),
    ...states.map((state, i) => of(`be-lit-${i}`, [['0,0,0', 'stone'], ['0,1,0', state]], unloadable('0,1,0'))),
    of('be-two', [['0,0,0', 'stone'], ['0,1,0', UNLIT_CMP], ['0,5,-3', LIT_CMP], lit], unloadable('0,5,-3')),
    passes(
      'be-unlit',
      { ...small, ticks: 8, list: [['0,0,0', 'stone'], ['0,1,0', UNLIT_CMP]] },
      'tick 0〜8・18 マス',
    ),
    // 置けないマスが先 (空気でも、高さの外は置けない)。2 つあれば、書いてある先の方。
    of('be-air-high', [['0,400,0', 'air']], unplaceable('0,400,0')),
    of('be-lit-air-high', [lit, ['0,400,0', 'air']], unplaceable('0,400,0')),
    of('be-air-low-lit', [['0,-65,0', 'air'], lit], unplaceable('0,-65,0')),
    of('be-lit-two-high', [lit, ['0,400,0', 'stone'], ['0,-65,0', 'stone']], unplaceable('0,400,0')),
    // ticks と領域が先。初めの盤面は、place の高さと枠より先。領域の外の blocks にある点いた物も断る。
    of('be-ticks', [lit], 'inputs の tick 5 が ticks (1) を超える', { inputs: [act(5, '0,0,0', 'use')] }),
    of('be-region', [lit], outside('break', '3,0,0'), { inputs: [act(0, '3,0,0', 'break')] }),
    of('be-room', [lit], unloadable('0,1,0'), { from: '0,-70,0', to: '0,400,0', inputs: [place(0, '0,320,0', 'stone')] }),
    of('be-outside-region', [['7,1,7', LIT_CMP]], unloadable('7,1,7')),
    // 枠の外: 点いた物が格子の端でも、置けないマスを見失わない。
    of('be-far', [['0,0,0', LIT_CMP], ['4096,0,0', 'stone']], unplaceable('4096,0,0')),
    of('be-far-left', [['-16,0,0', LIT_CMP], ['0,0,0', 'stone'], ['4080,0,0', 'stone']], unplaceable('4080,0,0')),
    of('be-far-both', [['0,0,0', LIT_CMP], ['4096,0,0', LIT_CMP]], unplaceable('4096,0,0')),
    // 何も無い所の空気は、枠に数えない (空気まで数えると、(8192, 0, 0) を言う)。
    of('be-airy', [['0,0,0', 'stone'], ['8192,0,0', 'air'], ['0,400,0', 'stone']], unplaceable('0,400,0')),
    // 同じマスに、点いていない物 → 点いた物。最後の読めないマスではなく、最初を言う。
    of('be-twice', [['0,1,0', UNLIT_CMP], lit], unloadable('0,1,0')),
    of('be-first', [['0,1,0', UNLIT_CMP], ['5,1,0', LIT_CMP], lit, lit], unloadable('5,1,0')),
  ]
}

const CMP_OFF = 'comparator[facing=west,mode=compare,powered=false]'
const CMP_ON = 'comparator[facing=west,mode=compare,powered=true]'
const CMP_SUBTRACT = 'comparator[facing=west,mode=subtract,powered=false]'
/** レッドストーンブロックの隣に置いた盤面の、tick 0〜2 の要約。native の側 (fixture/tests.rs の CMP_PLACED) と同じ字 */
const CMP_PLACED = ['4aed81b0d83eed91', 'deef34c8478d2dd6', 'a5e5ce16a37544c2']
/** 支えの無い所へ置いた盤面の、tick 0〜1 の要約。native の側 (CMP_REFUSED) と同じ字 */
const CMP_REFUSED = ['b7d7691326013bdb', '3d30fe6f59ac38b3']

// コンパレーターを置く手 (BE を作る手)。native の placed_comparator_matches_the_record_and_the_summaries と同じ盤面・同じ文・同じ 16 桁。
// 1. レッドストーンブロックの隣に置く。置いた所では消えていて値 0、1 tick 後に点く。
// 2. 記録の値を変えた place (mode=subtract の記録・powered=true の記録) は、盤面が合っていても「記録と違う place」で落ちる
//    (要求に残すのは face と facing だけ。世界は 1 と同じなので、要約も同じ)。
// 3. 支えの無い所 (真下が天井付きのレバー) への place は、マスが変わらないで落ちる。
function comparatorCases(): [Case, readonly string[]][] {
  const besideRb = (record: string): Board => ({
    ticks: 2,
    blocks: { ...FLOOR, '0,1,0': 'redstone_block' },
    inputs: [place(0, '1,1,0', record)],
    expect: [changes(0, { '1,1,0': CMP_OFF }), changes(1, { '1,1,0': CMP_ON })],
  })
  const noSupport: Board = {
    ticks: 1,
    list: [['0,0,0', 'stone'], ['1,0,0', CEILING_LEVER], ['2,0,0', 'stone'], ['0,1,0', 'redstone_block']],
    inputs: [place(0, '1,1,0', CMP_OFF)],
  }
  return [
    [passes('cmp-placed', besideRb(CMP_OFF), 'tick 0〜2・36 マス'), CMP_PLACED],
    [misplaces('cmp-subtract', besideRb(CMP_SUBTRACT), readBack(0, '1,1,0', CMP_SUBTRACT, CMP_OFF)), CMP_PLACED],
    [misplaces('cmp-lit', besideRb(CMP_ON), readBack(0, '1,1,0', CMP_ON, CMP_OFF)), CMP_PLACED],
    [misplaces('cmp-no-support', noSupport, unchanged(0, '1,1,0', CMP_OFF, 'air')), CMP_REFUSED],
  ]
}

/** 回した報告の全文か、断りの文 */
const textOf = (json: string) => {
  try {
    return formatReport(runFixtureJson(json, engine))
  } catch (e) {
    return (e as Error).message
  }
}

/** 全部を native へ 1 回で渡す。報告は標準出力に順に並び、断りは標準エラーにファイルごとに出る */
function expectNativeText(all: readonly Case[]): void {
  expect(new Set(all.map(([name]) => name)).size).toBe(all.length)
  const isReport = ([name, , text]: Case) => text.startsWith(`${name}: `)
  const run = native(writeCases(all.map(([name, json]) => [name, json] as const)))
  expect(run.status).toBe(1)
  expect(run.stdout.trimEnd()).toBe(all.filter(isReport).map(([, , text]) => text).join('\n'))
  const refused = run.stderr.split('\n').filter(line => line.startsWith(work)).map(line => line.slice(work.length + 1))
  expect(refused).toEqual(all.filter(c => !isReport(c)).map(([name, , text]) => `${name}.json: ${text}`))
  expect([all.filter(isReport).length, refused.length].every(n => n > 20)).toBe(true)
}

describe('入力の place・break と startGameTime', () => {
  afterEach(() => vi.restoreAllMocks())

  const groups: [string, Case[]][] = [
    ['同じ tick の入力は、書いてある順に当たる', orderCases()],
    ['置いた後のマスを、記録と全部の値で比べる', recordCases()],
    ['空気を壊す break は、受けて何もしない', breakCases()],
    ['領域の外の place と break を断る', regionCases()],
    ['高さの外・格子の枠の外の place を断る', roomCases()],
    ['place・break の項目を検査する', itemCases()],
    ['2 か所が崩れた写しは、先に当たる方の文を出す', twoBrokenCases()],
    ['startGameTime は 0 以上の整数の字面だけを読む', timeCases()],
    ['読まない欄を UTF-8 の順に並べる', keyCases()],
    ['初めの盤面の点いたコンパレーターを断る', beCases()],
    ['コンパレーターを置く', comparatorCases().map(([c]) => c)],
  ]
  const all = groups.flatMap(([, cases]) => cases)
  for (const [title, cases] of groups) {
    it(title, () => {
      for (const [name, json, text] of cases) expect(textOf(json), name).toBe(text)
    })
  }

  // 置いた時に作られる BE と、置いた後の予約が、要約の字に入る。native と同じ 16 桁になる。
  it('コンパレーターを置いた世界の毎 tick の要約が、native と同じ', () => {
    for (const [[name, json], want] of comparatorCases()) {
      const states: string[] = []
      runFixture(parseFixture(json, engine), engine, undefined, (_tick, world) => states.push(world.stateSummary()))
      expect(states, name).toEqual(want)
    }
  })

  // 上の全部を native へ 1 回で渡す。報告は標準出力に順に並び、断りは標準エラーにファイルごとに出る。
  it('native の実行器と、報告も断りも同じ文になる', () => {
    expectNativeText(all)
    // 盤面は合い、place だけが違う 1 本でも、後ろに一致する 1 本があっても、終了コードは 1。
    expect(native(['occupied', 'break-air'].map(name => join(work, `${name}.json`))).status).toBe(1)
  })

  // エンジンに渡す要求は、ブロックと face・facing だけが記録のとおりで、ほかは既定の値 (native の request_keeps_only_… と同じ)。
  it('要求は、ブロックと face・facing だけを記録から取る', () => {
    const { states } = engine
    for (let id = 0; id < states.size; id++) {
      const block = states.block(id)
      const value = (state: number, prop: string) => new RegExp(`[[,]${prop}=([^,\\]]*)`).exec(states.name(state))?.[1]
      const request = requestOf(id, engine)
      expect(states.block(request).name).toBe(block.name)
      for (const { name } of block.props) {
        const from = name === 'face' || name === 'facing' ? id : block.defaultState
        if (value(request, name) !== value(from, name)) throw new Error(`${states.name(id)} の ${name}: ${states.name(request)}`)
      }
    }
    for (const [record, request] of [
      [LIT, UNLIT],
      [wire('side', 'up', 15, 'side', 'side'), wire('none', 'none', 0, 'none', 'none')],
      ['repeater[delay=4,facing=east,locked=true,powered=true]', 'repeater[delay=1,facing=east,locked=false,powered=false]'],
      ['lever[face=ceiling,facing=south,powered=true]', 'lever[face=ceiling,facing=south,powered=false]'],
      ['stone', 'stone'],
    ]) {
      expect(states.name(requestOf(engine.resolve(record), engine))).toBe(request)
    }
  })

  // 実際に世界へ渡した物も、削った要求である。tick 1 からも同じで、区間はどれも A。
  it('世界に渡す place は、削った要求である', () => {
    const spy = vi.spyOn(RustWorld.prototype, 'place')
    const records = [wire('side', 'none', 15, 'none', 'side'), LIT, 'repeater[delay=4,facing=south,locked=true,powered=true]']
    const inputs = ['1,1,0', '2,1,0', '2,1,1'].map((pos, i) => place(i, pos, records[i]))
    runFixtureJson(board('given', { ticks: 2, inputs }), engine)
    expect(spy.mock.calls.map(([x, y, z, state, section]) => [x, y, z, engine.states.name(state), section])).toEqual([
      [1, 1, 0, wire('none', 'none', 0, 'none', 'none'), 'A'],
      [2, 1, 0, UNLIT, 'A'],
      [2, 1, 1, 'repeater[delay=1,facing=south,locked=false,powered=false]', 'A'],
    ])
  })

  // place と break が返した状態コードを捨てない (置けた手でも立つ。盤面が合っていれば、捨てると黙って一致になる)。
  // 今の素子と盤面では立たないので、答えを差し替えて見る。報告の行と、その並び (不一致 → 状態コード → place → 予約 → 合計) も見る。
  it('place と break の状態コードを捨てない', () => {
    vi.spyOn(RustWorld.prototype, 'place').mockReturnValue(16)
    vi.spyOn(RustWorld.prototype, 'breakBlock').mockReturnValue(1)
    const json = board('status', {
      ticks: 2,
      inputs: [place(0, '1,1,0', 'stone'), act(1, '2,0,0', 'break')],
      expect: [changes(0, { '1,1,0': 'stone' })],
      extra: { queue: [0, 1].map(tick => ({ tick, entries: [entry('0,1,0', 'stone', 1, 0, 0)] })), orderTotal: 1 },
    })
    const report = runFixtureJson(json, engine)
    expect(report.statuses).toEqual([
      [0, 16],
      [1, 1],
    ])
    expect(formatReport(report)).toBe(
      [
        'status: 不一致 3 マス・状態コード 2 件・記録と違う place 1 件・合わない予約 2 件・番号の合計が違う',
        ...[0, 1, 2].map(t => `  tick ${t} (1, 1, 0): 期待 stone / 実際 air`),
        '  tick 0: 状態コード UNIMPLEMENTED',
        '  tick 1: 状態コード CHAIN_LIMIT',
        `  ${unchanged(0, '1,1,0', 'stone', 'air')}`,
        ...[0, 1].map(t => `  tick ${t} の予約 (0, 1, 0) stone: 期待 残り 1・優先度 0・番号 0 / 実際 なし`),
        '  番号の合計: 期待 1 / 実際 0',
      ].join('\n'),
    )
  })

  // 置けた手 (盤面も記録も合う) が立てた分は、同じ tick の後の手が 0 を返しても残る。use が立てた分も残る。
  it('置けた手と use が立てた状態コードも捨てない', () => {
    const real = RustWorld.prototype.place
    vi.spyOn(RustWorld.prototype, 'place').mockImplementation(function (this: RustWorld, ...args) {
      real.apply(this, args)
      return 16
    })
    const placed = { inputs: [place(0, '1,1,0', LIT), act(0, '2,1,0', 'use')], expect: [changes(0, { '1,1,0': LIT })] }
    expect(formatReport(runFixtureJson(board('placed', placed), engine))).toBe(
      'placed: 不一致 0 マス・状態コード 1 件\n  tick 0: 状態コード UNIMPLEMENTED',
    )
    vi.spyOn(RustWorld.prototype, 'use').mockReturnValue(1)
    expect(runFixtureJson(board('used', { inputs: [act(0, '2,1,0', 'use')] }), engine).statuses).toEqual([[0, 1]])
  })

  // native の report_lines_are_in_the_order_of_the_head と同じ字。
  it('報告の 6 種の行は、頭の項と同じ並びで書く', () => {
    const pos = { x: 1, y: -2, z: 3 }
    const mismatch = { tick: 5, pos, expect: 'stone', actual: 'air' }
    const wrong = (tick: number, same: boolean) => ({ tick, pos, expect: LIT, actual: 'stone', unchanged: same })
    const clean = { name: 'r', ticks: 9, stepped: 9, compared: 120, mismatches: [], statuses: [], places: [], times: [] }
    const full: Report = { ...clean, mismatches: [mismatch], statuses: [[6, 33]], places: [wrong(7, false), wrong(8, true)] }
    expect(formatReport(full)).toBe(
      'r: 不一致 1 マス・状態コード 1 件・記録と違う place 2 件\n  tick 5 (1, -2, 3): 期待 stone / 実際 air\n  tick 6: 状態コード CHAIN_LIMIT | SAFETY\n  tick 7 の place (1, -2, 3): 期待 redstone_lamp[lit=true] / 実際 stone\n  tick 8 の place (1, -2, 3) (マスが変わらない): 期待 redstone_lamp[lit=true] / 実際 stone',
    )
    expect(formatReport({ ...full, places: [] })).toBe(
      'r: 不一致 1 マス・状態コード 1 件\n  tick 5 (1, -2, 3): 期待 stone / 実際 air\n  tick 6: 状態コード CHAIN_LIMIT | SAFETY',
    )
    expect(formatReport(clean)).toBe('r: 一致 (tick 0〜9・120 マス)')
    const due = { delay: 2, priority: -1, order: 3 }
    const queue = { compared: 4, wrong: [{ tick: 3, pos, kind: 'repeater', expect: due, actual: undefined }], base: 1, total: { expect: 5, actual: 6 } }
    expect(formatReport({ ...full, places: [wrong(7, false)], queue })).toBe(
      'r: 不一致 1 マス・状態コード 1 件・記録と違う place 1 件・合わない予約 1 件・番号の基準が違う・番号の合計が違う\n  tick 5 (1, -2, 3): 期待 stone / 実際 air\n  tick 6: 状態コード CHAIN_LIMIT | SAFETY\n  tick 7 の place (1, -2, 3): 期待 redstone_lamp[lit=true] / 実際 stone\n  tick 3 の予約 (1, -2, 3) repeater: 期待 残り 2・優先度 -1・番号 3 / 実際 なし\n  番号の基準: 期待 0 / 実際 1\n  番号の合計: 期待 5 / 実際 6',
    )
    // どの 1 種だけでも、合わないとする。
    const only: Partial<Report>[] = [{ mismatches: [mismatch] }, { statuses: [[0, 1]] }, { places: [wrong(0, false)] }]
    expect([clean, ...only.map(o => ({ ...clean, ...o }))].map(passed)).toEqual([true, false, false, false])
    const same = { ...queue, wrong: [], base: 0, total: { expect: 5, actual: 5 } }
    const texts = [same, { ...same, wrong: queue.wrong }, { ...same, base: -2 }, { ...same, base: 1 }, { ...same, total: queue.total }].map(q => formatReport({ ...clean, queue: q }))
    expect(texts).toEqual([
      'r: 一致 (tick 0〜9・120 マス・予約 4 件・番号の合計 5)',
      'r: 不一致 0 マス・状態コード 0 件・合わない予約 1 件\n  tick 3 の予約 (1, -2, 3) repeater: 期待 残り 2・優先度 -1・番号 3 / 実際 なし',
      'r: 不一致 0 マス・状態コード 0 件・番号の基準が違う\n  番号の基準: 期待 0 / 実際 -2',
      'r: 不一致 0 マス・状態コード 0 件・番号の基準が違う\n  番号の基準: 期待 0 / 実際 1',
      'r: 不一致 0 マス・状態コード 0 件・番号の合計が違う\n  番号の合計: 期待 5 / 実際 6',
    ])
  })

  // 領域と、高さと枠は、回す所 (runFixture) で見る。読んだ後に写しを変えても、黙って残さない。
  it('領域と、高さと枠は、回す所で見る', () => {
    const base = () => parseFixture(board('moved', { inputs: [place(0, '1,1,0', UNLIT), act(0, '1,1,0', 'break')] }), engine)
    const far = { x: 3, y: 1, z: 0 }
    const moved = (edit: (f: Fixture) => void) => {
      const f = base()
      edit(f)
      return () => runFixture(f, engine)
    }
    expect(moved(f => (f.inputs[0].pos = far))).toThrow(new Error(outside('place', '3,1,0')))
    expect(moved(f => (f.inputs[1].pos = far))).toThrow(new Error(outside('break', '3,1,0')))
    expect(
      moved(f => {
        f.to = { x: 2, y: 400, z: 1 }
        f.inputs[0].pos = { x: 0, y: 320, z: 0 }
      }),
    ).toThrow(new Error(noRoom('0,320,0')))
    expect(moved(() => {})).not.toThrow()
  })

  // 値を持ち、時計には足さない (世界の時計は 0 から)。
  it('startGameTime は持つだけで、時計に足さない', () => {
    for (const [value, number] of GOOD_TIMES) {
      const f = parseFixture(withTime('kept', value), engine)
      expect(f.startGameTime).toBe(number)
      f.ticks = 2
      expect(runFixture(f, engine).times).toEqual([0, 1, 2])
    }
    expect(parseFixture(board('none'), engine).startGameTime).toBeUndefined()
  })

  // 一致する全部と、合わない写し。26.3 の fixture の形 (版・startGameTime・採取系の欄) にしても、報告は 1 字も変わらない。
  it('26.3 の fixture の形にしても、報告は native と wasm で変わらない', () => {
    const sources = [...FIXTURES.map(f => [f.name, f.json] as const), ['lamp-off-delay-without-t14', withoutT14()] as const]
    const shaped = sources.map(([name, json]) => [`shaped-${name}`, shaped26(json)] as const)
    const plain = sources.map(([, json]) => runFixtureJson(json, engine))
    const got = shaped.map(([, json]) => runFixtureJson(json, engine))
    expect(got.map(formatReport)).toEqual(plain.map(formatReport))
    expect(got.map(passed)).toEqual([...FIXTURES.map(() => true), false])
    expect(got.map(r => r.times)).toEqual(plain.map(r => ticksOf(r.ticks)))
    const run = native(writeCases(shaped))
    expect(run.status, run.stderr).toBe(1)
    expect(run.stdout.trimEnd()).toBe(plain.map(formatReport).join('\n'))
  })
})

// ---- 予約の列 (queue と orderTotal。#59)。native の fixture/queue/tests.rs と同じ文 ----
//
// 期待は 26.3 の記録か redstone-sim#461 §1 の見本から取る。そうでない物 (名前に own- を付ける) は「実行器が崩れを見つけるか」だけに使う。

interface Entry {
  pos: number[]
  block?: string
  fluid?: string
  delay: number
  priority: number
  order: number
}
type Columns = { tick: number; entries: Entry[] }[]
const entry = (pos: string, block: string, delay: number, priority: number, order: number): Entry => ({ pos: posOf(pos), block, delay, priority, order })
const queued = (name: string, b: Board, queue: Columns, orderTotal: number): string => board(name, { ...b, extra: { ...b.extra, queue, orderTotal } })

/** fixture の JSON の欄のうち、Board と queue・orderTotal に分けて持つ物 (残りは Board の extra に入れる) */
const BOARD_KEYS = ['name', 'mcVersion', 'ticks', 'region', 'blocks', 'inputs', 'expect', 'queue', 'orderTotal']

/** conformance/fixtures の 1 本を、試験の Board (blocks は並びのまま list に・残りの欄は extra に) と、queue・orderTotal に分ける */
function boardOfFile(name: string): { board: Board; queue: Columns; total: number } {
  const json = JSON.parse(fixture(name))
  const at = (pos: number[]) => pos.join(',')
  const board: Board = {
    version: json.mcVersion,
    ticks: json.ticks,
    from: at(json.region.from),
    to: at(json.region.to),
    list: json.blocks.map((b: { pos: number[]; block: string }) => [at(b.pos), b.block]),
    inputs: json.inputs,
    expect: json.expect,
    extra: Object.fromEntries(Object.entries(json).filter(([key]) => !BOARD_KEYS.includes(key))),
  }
  return { board, queue: json.queue, total: json.orderTotal }
}

/**
 * redstone-sim#461 §1 の見本 1。写した conformance/fixtures/priority-on-vs-self-off-lock.json (redstone-sim の 66d531e の blob afa35cb) を読む
 * (列と orderTotal は見本と字まで同じ。redstone-sim#470)
 */
const SAMPLE1: { board: Board; queue: Columns; total: number; what: string } = {
  ...boardOfFile('priority-on-vs-self-off-lock'),
  what: 'tick 0〜34・1400 マス・予約 8 件・番号の合計 5',
}

const UPPER: Cells = { '0,0,0': 'stone', '1,0,0': 'stone', '0,1,0': 'lever[face=floor,facing=north,powered=false]', '1,1,0': UNLIT }
const LEVER_ON = 'lever[face=floor,facing=north,powered=true]'
/** redstone-sim#461 §1 の見本 2 の、setblock (air) の記録の入力を break に替えた物 (26.3 の記録そのものではない) */
const SAMPLE2: typeof SAMPLE1 = {
  board: {
    ticks: 10,
    to: '1,1,0',
    blocks: UPPER,
    inputs: [act(1, '0,1,0', 'use'), act(3, '0,1,0', 'use'), act(5, '1,1,0', 'break')],
    expect: [changes(1, { '0,1,0': LEVER_ON, '1,1,0': LIT }), changes(3, { '0,1,0': UPPER['0,1,0'] }), changes(5, { '1,1,0': 'air' })],
  },
  queue: [4, 3, 2, 1].map((delay, i) => ({ tick: 3 + i, entries: [entry('1,1,0', 'redstone_lamp', delay, 0, 0)] })),
  total: 2,
  what: 'tick 0〜10・44 マス・予約 4 件・番号の合計 2',
}
/** 同じマスに、種類の違う予約が 2 件 (自作)。今ある素子の 26.3 の記録に、これだけが違う物は無い */
const OWN_PAIR: typeof SAMPLE1 = (() => {
  const rep = (on: boolean) => `repeater[delay=1,facing=west,locked=false,powered=${on}]`
  const at = (tick: number, ...entries: Entry[]) => ({ tick, entries })
  const lamp = (delay: number) => entry('1,1,0', 'redstone_lamp', delay, 0, 0)
  const r = (delay: number) => entry('1,1,0', 'repeater', delay, -1, 2)
  return {
    board: {
      ticks: 4,
      to: '1,1,0',
      blocks: UPPER,
      inputs: [act(0, '0,1,0', 'use'), act(0, '0,1,0', 'use'), act(0, '1,1,0', 'break'), place(0, '1,1,0', rep(false)), act(0, '0,1,0', 'use')],
      expect: [changes(0, { '0,1,0': LEVER_ON, '1,1,0': rep(false) }), changes(2, { '1,1,0': rep(true) })],
    },
    queue: [at(0, r(2), lamp(4)), at(1, r(1), lamp(3)), at(2, lamp(2)), at(3, lamp(1))],
    total: 4,
    what: 'tick 0〜4・20 マス・予約 6 件・番号の合計 4',
  }
})()
/** redstone-sim#461 §1 の見本 3 (26.3 で撮った)。tick 0 と最後の tick の入力で番号を使う */
const SAMPLE3: typeof SAMPLE1 = (() => {
  const button = (on: boolean) => `stone_button[face=floor,facing=north,powered=${on}]`
  const pressed = (tick: number) => entry('4,1,0', 'stone_button', 20 - tick, 0, 0)
  return {
    board: {
      ticks: 2,
      to: '4,1,0',
      blocks: { ...UPPER, '2,0,0': 'stone', '3,0,0': 'stone', '4,0,0': 'stone', '4,1,0': button(false) },
      inputs: [act(0, '4,1,0', 'use'), act(0, '0,1,0', 'use'), act(2, '0,1,0', 'use')],
      expect: [changes(0, { '0,1,0': LEVER_ON, '1,1,0': LIT, '4,1,0': button(true) }), changes(2, { '0,1,0': UPPER['0,1,0'] })],
    },
    queue: [
      { tick: 0, entries: [pressed(0)] },
      { tick: 1, entries: [pressed(1)] },
      { tick: 2, entries: [entry('1,1,0', 'redstone_lamp', 4, 0, 1), pressed(2)] },
    ],
    total: 3,
    what: 'tick 0〜2・30 マス・予約 4 件・番号の合計 3',
  }
})()
const SAMPLES: [string, typeof SAMPLE1][] = [['sample-1', SAMPLE1], ['sample-2', SAMPLE2], ['sample-3', SAMPLE3], ['own-pair', OWN_PAIR]]

/** 素朴な比べ: 正しい列 (right) の物を、違う列 (wrong) で回した時の報告の全文 */
function naiveText(name: string, right: Columns, total: number, wrong: Columns, wrongTotal: number): string {
  const rows = (columns: Columns) => {
    const base = Math.min(...(columns[0]?.entries ?? []).map(e => e.order), Infinity)
    return columns.flatMap(c => c.entries.map(e => ({ tick: c.tick, pos: e.pos, kind: e.block as string, text: `残り ${e.delay}・優先度 ${e.priority}・番号 ${e.order - base}` })))
  }
  const [want, got] = [rows(wrong), rows(right)]
  const id = (r: (typeof want)[number]) => JSON.stringify([r.tick, r.pos, r.kind])
  const keys = [...new Map([...want, ...got].map(r => [id(r), r])).values()]
  keys.sort((p, q) => p.tick - q.tick || p.pos[1] - q.pos[1] || p.pos[2] - q.pos[2] || p.pos[0] - q.pos[0] || Number(p.kind > q.kind) - 0.5)
  const lines = keys.flatMap(r => {
    const of = (list: typeof want) => list.find(x => id(x) === id(r))?.text ?? 'なし'
    return of(want) === of(got) ? [] : [`  tick ${r.tick} の予約 (${r.pos.join(', ')}) ${r.kind}: 期待 ${of(want)} / 実際 ${of(got)}`]
  })
  const head = `${name}: 不一致 0 マス・状態コード 0 件${lines.length > 0 ? `・合わない予約 ${lines.length} 件` : ''}${total === wrongTotal ? '' : '・番号の合計が違う'}`
  return [head, ...lines, ...(total === wrongTotal ? [] : [`  番号の合計: 期待 ${wrongTotal} / 実際 ${total}`])].join('\n')
}

/** 1 か所だけ崩した列の全部: 欄ごとの ±1・位置・種類・1 件の抜けと余り・1 列の抜けとずれ・合計の ±1 */
function breaks({ board: b, queue, total }: typeof SAMPLE1): [Columns, number][] {
  const out: [Columns, number][] = [[queue, total - 1], [queue, total + 1]]
  const edit = (c: number, f: (entries: Entry[]) => Entry[]) => {
    const next = queue.map((q, i) => (i === c ? { tick: q.tick, entries: f(q.entries) } : q)).filter(q => q.entries.length > 0)
    out.push([next, total])
  }
  queue.forEach((q, c) => {
    q.entries.forEach((e, i) => {
      const put = (x: Partial<Entry>) => edit(c, es => es.map((y, k) => (k === i ? { ...y, ...x } : y)))
      put({ delay: e.delay + 1 })
      if (e.delay > 1) put({ delay: e.delay - 1 })
      put({ priority: e.priority + 1 })
      if (e.priority > -3) put({ priority: e.priority - 1 })
      if (e.priority !== 0) put({ priority: -e.priority })
      put({ order: e.order + 1 })
      if (e.order > 0) put({ order: e.order - 1 })
      for (const axis of [0, 1, 2]) for (const d of [-1, 1]) {
        const pos = e.pos.map((v, k) => (k === axis ? v + d : v))
        if (!q.entries.some(x => x.pos.join() === pos.join())) put({ pos })
      }
      for (const block of ['stone', 'air', 'stone_button']) if (block !== e.block) put({ block })
      edit(c, es => es.filter((_, k) => k !== i))
    })
    edit(c, es => [...es, entry('0,9,0', 'stone', 1, 0, 99)])
    // 余り 2 件 (行の並びが y・z・x の順であること)
    edit(c, es => [...es, entry('-20,9,1', 'stone', 1, 0, 98), entry('5,9,-1', 'stone', 1, 0, 99), entry('9,-3,9', 'stone', 1, 0, 97)])
    edit(c, () => [])
    const shifted = q.tick + 1
    if (shifted <= (b.ticks ?? 0) && !queue.some(x => x.tick === shifted)) out.push([queue.map((x, i) => (i === c ? { ...x, tick: shifted } : x)), total])
  })
  for (let n = 2; n < queue.length; n++) out.push([queue.slice(n), total], [queue.slice(0, -n), total])
  const last = queue[queue.length - 1]
  if (last.tick < (b.ticks ?? 0)) out.push([[...queue, { tick: last.tick + 1, entries: last.entries }], total])
  return out
}

function queueCases(): Case[] {
  const reversed = (queue: Columns) => queue.map(q => ({ ...q, entries: [...q.entries].reverse() }))
  const raw = (queue: Columns) => queue.map(q => ({ ...q, entries: q.entries.map(e => ({ ...e, order: e.order + 1000 })) }))
  const quiet: Board = { ticks: 3, inputs: [act(1, '2,1,1', 'use')] }
  return [
    ...SAMPLES.flatMap(([name, s]): Case[] => [
      [name, queued(name, s.board, s.queue, s.total), `${name}: 一致 (${s.what})`],
      [`${name}-reversed`, queued(`${name}-reversed`, s.board, reversed(s.queue), s.total), `${name}-reversed: 一致 (${s.what})`],
      [`${name}-raw`, queued(`${name}-raw`, s.board, raw(s.queue), s.total), `${name}-raw: 一致 (${s.what})`],
      [`${name}-none`, board(`${name}-none`, s.board), `${name}-none: 一致 (${s.what.replace(/・予約.*/, '')})`],
      [`${name}-empty`, queued(`${name}-empty`, s.board, [], 0), naiveText(`${name}-empty`, s.queue, s.total, [], 0)],
    ]),
    ['own-quiet', queued('own-quiet', quiet, [], 0), 'own-quiet: 一致 (tick 0〜3・48 マス・予約 0 件・番号の合計 0)'],
    ['own-quiet-total', queued('own-quiet-total', quiet, [], 1), naiveText('own-quiet-total', [], 0, [], 1)],
    // 2^32 だけ違う合計も違う (32 ビットに切って比べない)
    ['own-quiet-total-high', queued('own-quiet-total-high', quiet, [], 2 ** 32), naiveText('own-quiet-total-high', [], 0, [], 2 ** 32)],
    ['own-old', queued('own-old', { ...SAMPLE2.board, version: '1.21.1' }, [], 0), naiveText('own-old', SAMPLE2.queue, SAMPLE2.total, [], 0)],
    // 見本 1 を、次の tick に番号を使う所 (tick 6 に積む番号 4) の手前で切る。番号 1 と 3 は tick 4 に重複で捨てられた (redstone-sim#461 §1) ので、
    // tick 5 までの合計は 4。最後の tick の後に世界を進めてから合計を読む誤りが落ちる
    ['sample-1-cut-5', queued('sample-1-cut-5', { ...SAMPLE1.board, ticks: 5, expect: SAMPLE1.board.expect?.filter(e => (e.tick as number) <= 5) }, SAMPLE1.queue.slice(0, 2), 4), 'sample-1-cut-5: 一致 (tick 0〜5・240 マス・予約 4 件・番号の合計 4)'],
  ]
}
const breakCasesOfQueue = (): Case[] =>
  SAMPLES.flatMap(([base, s]) =>
    breaks(s).map(([queue, total], i): Case => {
      const name = `${base}-break-${i}`
      return [name, queued(name, s.board, queue, total), naiveText(name, s.queue, s.total, queue, total)]
    }),
  )

/** queue か orderTotal の字面を替えて断られる物 (JSON.stringify では書けない字面もあるので、字で替える) */
function queueRefusals(): Case[] {
  const one = { ...entry('0,1,0', 'repeater', 2, -1, 0) }
  const json = (name: string, queue: unknown, total: unknown) =>
    board(name, { ticks: 2, extra: { ...(queue === undefined ? {} : { queue }), ...(total === undefined ? {} : { orderTotal: total }) } })
  const column = (tick: number, ...entries: unknown[]) => ({ tick, entries })
  const cases: [unknown, unknown, string][] = [
    [[], undefined, 'queue があるのに orderTotal が無い'],
    [undefined, 0, 'orderTotal があるのに queue が無い'],
    [null, 0, '欄 queue が配列でない'],
    [{}, 0, '欄 queue が配列でない'],
    [[null], 0, 'queue の項目 がオブジェクトでない'],
    [[{}], 0, '欄 tick が無い'],
    [[{ tick: 1 }], 0, '欄 entries が無い'],
    [[{ tick: 1, entries: {} }], 0, '欄 entries が配列でない'],
    [[column(1)], 0, 'queue の tick 1 の entries が空 (0 件の tick は書かない)'],
    [[column(-1)], 0, 'queue に負の tick がある (初めの盤面に残る予約は、実行器が作れない)'],
    [[column(-1, one), column(1, one)], 1, 'queue に負の tick がある (初めの盤面に残る予約は、実行器が作れない)'],
    [[column(-2147483649)], 0, '欄 tick が 0 以上の整数でない'],
    [[column(4294967296)], 0, '欄 tick が 0 以上の整数でない'],
    [[{ ...column(1), count: 0 }], 0, 'queue の項目 に読まない欄がある: count'],
    [[column(1, one), column(1, one)], 1, 'queue の tick 1 が、前の 1 より大きくない'],
    [[column(2, one), column(1, one)], 1, 'queue の tick 1 が、前の 2 より大きくない'],
    [[column(1, 1)], 1, 'queue の予約 がオブジェクトでない'],
    [[column(1, { ...one, name: 1 })], 1, 'queue の予約 に読まない欄がある: name'],
    [[column(1, { ...one, pos: [0, 1] })], 1, '欄 pos が整数 3 つの配列でない'],
    [[column(1, { ...one, block: undefined })], 1, 'queue の予約が block か fluid の一方だけを持っていない'],
    [[column(1, { ...one, fluid: 'water' })], 1, 'queue の予約が block か fluid の一方だけを持っていない'],
    [[column(1, { ...one, block: 1 })], 1, '欄 block が文字列でない'],
    [[column(1, { ...one, block: undefined, fluid: 'water' }, { ...one, block: 'no_such_block' })], 1, 'queue に流体の予約がある: water'],
    [[column(1, { ...one, block: 'no_such_block' }, { ...one, block: 'another_unknown', pos: [1, 1, 0] }), column(2, { ...one, block: 'no_such_block' })], 1, 'queue に状態表に無いブロック: no_such_block, another_unknown'],
    [[column(1, { ...one, block: 'water' }, { ...one, block: undefined, fluid: 'water' })], 1, 'queue に流体の予約がある: water'],
    [[column(1, { ...one, block: undefined, fluid: 'water' }, { ...one, block: 'water' })], 1, 'queue に流体の予約がある: water'],
    [[column(1, { ...one, block: undefined, fluid: 'water' }, { ...one, block: undefined, fluid: 'water' })], 1, 'queue の tick 1 に、(0, 1, 0) の water の予約が 2 つある'],
    [[column(1, { ...one, block: 'minecraft:repeater' })], 1, 'queue に状態表に無いブロック: minecraft:repeater'],
    [[column(1, { ...one, block: 'repeater[delay=2]' })], 1, 'queue に状態表に無いブロック: repeater[delay=2]'],
    [[column(1, { ...one, delay: 0 })], 1, '欄 delay が 1 以上の整数でない'],
    [[column(1, { ...one, delay: 2147483648 })], 1, '欄 delay が 1 以上の整数でない'],
    [[column(1, { ...one, priority: 4 })], 1, '欄 priority が -3〜3 の整数でない'],
    [[column(1, { ...one, priority: -4 })], 1, '欄 priority が -3〜3 の整数でない'],
    [[column(1, { ...one, order: -1 })], 1, '欄 order が 0 以上の整数でない'],
    [[column(1, one, one)], 1, 'queue の tick 1 に、(0, 1, 0) の repeater の予約が 2 つある'],
    [[column(3, one)], 1, 'queue の tick 3 が ticks (2) を超える'],
    [[], -1, '欄 orderTotal が 0 以上の整数でない'],
    [[], null, '欄 orderTotal が 0 以上の整数でない'],
    [[column(1, { ...one, order: -1 })], -1, '欄 order が 0 以上の整数でない'],
    [[column(1, { ...one, pos: undefined })], 1, '欄 pos が無い'],
    [[column(1, { ...one, delay: undefined })], 1, '欄 delay が無い'],
    [[column(1, { ...one, priority: undefined })], 1, '欄 priority が無い'],
    [[column(1, { ...one, order: undefined })], 1, '欄 order が無い'],
    [[column(1, { ...one, block: '' })], 1, 'queue に状態表に無いブロック: '],
    [[column(1, { ...one, block: undefined, fluid: 1 })], 1, '欄 fluid が文字列でない'],
    [[column(1, { ...one, delay: '2' })], 1, '欄 delay が 1 以上の整数でない'],
    [[], '0', '欄 orderTotal が 0 以上の整数でない'],
  ]
  const literal = (from: string, to: string) => (name: string) => json(name, [column(1, one)], 1).replace(from, () => to)
  const literals: [(name: string) => string, string][] = [
    [literal('"tick":1', '"tick":1.0'), '欄 tick が 0 以上の整数でない'],
    [literal('"tick":1', '"tick":-0'), '欄 tick が 0 以上の整数でない'],
    [literal('"delay":2', '"delay":2e0'), '欄 delay が 1 以上の整数でない'],
    [literal('"priority":-1', '"priority":-0'), '欄 priority が -3〜3 の整数でない'],
    [literal('"order":0', '"order":9007199254740992'), '欄 order が 0 以上の整数でない'],
    [literal('"order":0', '"order":18446744073709551616'), '欄 order が 0 以上の整数でない'],
    [literal('"orderTotal":1', '"orderTotal":9007199254740993'), '欄 orderTotal が 0 以上の整数でない'],
    [literal('"orderTotal":1', '"orderTotal":1.0'), '欄 orderTotal が 0 以上の整数でない'],
  ]
  // 2 か所が崩れた写しは、先に当たる方の文を出す (expect の後・name の前。tick の上限は回す所)。
  const order: Case[] = [
    ['queue-after-expect', board('queue-after-expect', { expect: [{ tick: 0, changes: 1 }], extra: { queue: 1, orderTotal: 0 } }), '欄 changes が配列でない'],
    ['queue-before-skip', board('queue-before-skip', { extra: { queue: 1, orderTotal: 0, skipReason: 1 } }), '欄 queue が配列でない'],
    ['queue-over-after-expect', board('queue-over-after-expect', { ticks: 2, expect: [changes(3, {})], extra: { queue: [column(3, one)], orderTotal: 1 } }), 'expect の tick 3 が ticks (2) を超える'],
    ['queue-over-before-region', board('queue-over-before-region', { ticks: 2, inputs: [place(0, '9,1,0', 'stone')], extra: { queue: [column(3, one)], orderTotal: 1 } }), 'queue の tick 3 が ticks (2) を超える'],
  ]
  return [
    ...cases.map(([q, t, text], i): Case => [`queue-bad-${i}`, json(`queue-bad-${i}`, q, t), text]),
    ...literals.map(([make, text], i): Case => [`queue-literal-${i}`, make(`queue-literal-${i}`), text]),
    ...order,
  ]
}

/** はしご: 全部が崩れた写しを、断る順に 1 か所ずつ直す (断る順が、2 つの実行器で同じこと) */
function ladderCases(): Case[] {
  const one = { ...entry('0,1,0', 'repeater', 2, -1, 0) }
  const two = { ...entry('1,1,0', 'repeater', 2, -1, 1) }
  const steps: [Record<string, unknown>, string][] = []
  // 1 件の中
  const bad: Item = { zz: 1, pos: 1, block: 1, fluid: 1, delay: 0, priority: 9, order: -1 }
  const entrySteps: [Item, string][] = [
    [bad, 'queue の予約 に読まない欄がある: zz'],
    [{ zz: undefined }, '欄 pos が整数 3 つの配列でない'],
    [{ pos: [0, 1, 0] }, 'queue の予約が block か fluid の一方だけを持っていない'],
    [{ fluid: undefined }, '欄 block が文字列でない'],
    [{ block: 'repeater' }, '欄 delay が 1 以上の整数でない'],
    [{ delay: 2 }, '欄 priority が -3〜3 の整数でない'],
    [{ priority: -1 }, '欄 order が 0 以上の整数でない'],
    [{ order: 5 }, 'queue の tick 1 に、(0, 1, 0) の repeater の予約が 2 つある'],
  ]
  let now: Item = {}
  for (const [fix, text] of entrySteps) {
    now = { ...now, ...fix }
    // name も崩しておく (queue は name より前に読む)。間に別の鍵を挟む (隣でない重なり)
    steps.push([{ name: 1, queue: [{ tick: 1, entries: [one, two, now] }], orderTotal: -1 }, text])
  }
  // 項目の中 (前に、tick 1 の列がある)
  const itemSteps: [Item, string][] = [
    [{ zz: 1, tick: 'x', entries: 1 }, 'queue の項目 に読まない欄がある: zz'],
    [{ zz: undefined }, '欄 tick が 0 以上の整数でない'],
    [{ tick: -1 }, 'queue に負の tick がある (初めの盤面に残る予約は、実行器が作れない)'],
    [{ tick: 1 }, 'queue の tick 1 が、前の 1 より大きくない'],
    [{ tick: 2 }, '欄 entries が配列でない'],
    [{ entries: [] }, 'queue の tick 2 の entries が空 (0 件の tick は書かない)'],
  ]
  now = {}
  for (const [fix, text] of itemSteps) {
    now = { ...now, ...fix }
    steps.push([{ name: 1, queue: [{ tick: 1, entries: [one] }, now], orderTotal: -1 }, text])
  }
  // 列の後
  const water = { ...entry('0,1,0', '', 2, 0, 0), block: undefined, fluid: 'water' }
  const lava = { ...water, fluid: 'lava', pos: [1, 1, 0] }
  const missing = entry('2,1,0', 'no_such_block', 2, 0, 1)
  steps.push(
    [{ name: 1, queue: [{ tick: 1, entries: [missing, water, lava] }, { tick: 2, entries: [water] }], orderTotal: -1 }, 'queue に流体の予約がある: water, lava'],
    [{ name: 1, queue: [{ tick: 1, entries: [missing] }], orderTotal: -1 }, 'queue に状態表に無いブロック: no_such_block'],
    [{ name: 1, queue: [], orderTotal: -1 }, '欄 orderTotal が 0 以上の整数でない'],
    [{ name: 1, queue: [], orderTotal: 0 }, '欄 name が文字列でない'],
    // 列が 3 つ以上の時の、順と重なり・ticks を超える列
    [{ queue: [1, 2, 2].map(tick => ({ tick, entries: [one] })), orderTotal: 1 }, 'queue の tick 2 が、前の 2 より大きくない'],
    [{ queue: [0, 2, 1].map(tick => ({ tick, entries: [one] })), orderTotal: 1 }, 'queue の tick 1 が、前の 2 より大きくない'],
    [{ queue: [1, 3].map(tick => ({ tick, entries: [one] })), orderTotal: 1 }, 'queue の tick 3 が ticks (2) を超える'],
    [{ queue: [1, 3, 4].map(tick => ({ tick, entries: [one] })), orderTotal: 1 }, 'queue の tick 3 が ticks (2) を超える'],
    [{ queue: [{ tick: 4294967295, entries: [one] }], orderTotal: 1 }, 'queue の tick 4294967295 が ticks (2) を超える'],
    [{ queue: [{ tick: -2147483648, entries: [] }], orderTotal: 0 }, 'queue に負の tick がある (初めの盤面に残る予約は、実行器が作れない)'],
    // null も「書いてある」
    [{ queue: [{ tick: 1, entries: [{ ...one, fluid: null }] }], orderTotal: 1 }, 'queue の予約が block か fluid の一方だけを持っていない'],
    [{ queue: [{ tick: 1, entries: [{ ...one, block: null, fluid: 'water' }] }], orderTotal: 1 }, 'queue の予約が block か fluid の一方だけを持っていない'],
    [{ queue: [{ tick: 1, entries: [{ ...one, block: null }] }], orderTotal: 1 }, '欄 block が文字列でない'],
  )
  return steps.map(([x, text], i): Case => {
    const name = `queue-ladder-${i}`
    const j = { ...JSON.parse(board(name, { ticks: 2 })), ...x }
    return [name, JSON.stringify(j), text]
  })
}

/** 2 つのチャンクにまたがり、y が負で、ボタンとランプの予約が並ぶ盤面 */
function wideCase(): Case {
  const floor = [14, 15, 16, 17].flatMap(x => [0, 1, 2].map(z => [`${x},-3,${z}`, 'stone'] as const))
  const [off, down] = ['stone_button[face=floor,facing=north,powered=false]', 'stone_button[face=floor,facing=north,powered=true]']
  const lampAt = (z: number, delay: number, order: number) => entry(`16,-2,${z}`, 'redstone_lamp', delay, 0, order)
  const queue = Array.from({ length: 24 }, (_, tick) => ({
    tick,
    entries: [
      ...(tick < 4 ? [lampAt(0, 4 - tick, 0)] : []),
      ...(tick < 20 ? [entry('15,-2,2', 'stone_button', 20 - tick, 0, 2)] : [lampAt(2, 24 - tick, 3)]),
    ],
  }))
  const b: Board = {
    ticks: 26,
    from: '14,-3,0',
    to: '17,-1,2',
    blocks: { ...Object.fromEntries(floor), '15,-2,0': UPPER['0,1,0'], '16,-2,0': UNLIT, '15,-2,2': off, '16,-2,2': UNLIT },
    inputs: [act(0, '15,-2,0', 'use'), act(0, '15,-2,0', 'use'), act(0, '15,-2,2', 'use')],
    expect: [changes(0, { '15,-2,2': down, '16,-2,0': LIT, '16,-2,2': LIT }), changes(4, { '16,-2,0': UNLIT }), changes(20, { '15,-2,2': off }), changes(24, { '16,-2,2': UNLIT })],
  }
  return ['own-wide', queued('own-wide', b, queue, 5), 'own-wide: 一致 (tick 0〜26・972 マス・予約 28 件・番号の合計 5)']
}

/** 手の無い最後の tick の相で、番号を使う物 (レバー → リピーター 2 段 → ランプ) */
function lateCase(): Case {
  const rep = (on: boolean) => `repeater[delay=1,facing=west,locked=false,powered=${on}]`
  const b: Board = {
    ticks: 2,
    to: '3,1,0',
    blocks: { '0,0,0': 'stone', '1,0,0': 'stone', '2,0,0': 'stone', '3,0,0': 'stone', '0,1,0': UPPER['0,1,0'], '1,1,0': rep(false), '2,1,0': rep(false), '3,1,0': UNLIT },
    inputs: [act(0, '0,1,0', 'use')],
    expect: [changes(0, { '0,1,0': LEVER_ON }), changes(2, { '1,1,0': rep(true) })],
  }
  const queue = [
    { tick: 0, entries: [entry('1,1,0', 'repeater', 2, -3, 0)] },
    { tick: 1, entries: [entry('1,1,0', 'repeater', 1, -3, 0)] },
    { tick: 2, entries: [entry('2,1,0', 'repeater', 2, -1, 2)] },
  ]
  return ['own-late', queued('own-late', b, queue, 3), 'own-late: 一致 (tick 0〜2・24 マス・予約 3 件・番号の合計 3)']
}

/** 盤面・place・予約・合計が同時に違う (自作)。行と頭の項の並びを見る */
function ownAll(): Case {
  const rep = (on: boolean) => `repeater[delay=1,facing=west,locked=false,powered=${on}]`
  const b = structuredClone(OWN_PAIR.board)
  b.inputs = [act(0, '0,1,0', 'use'), act(0, '0,1,0', 'use'), act(0, '1,1,0', 'break'), place(0, '1,1,0', rep(true)), act(0, '0,1,0', 'use')]
  b.expect = [changes(0, { '0,1,0': LEVER_ON, '1,1,0': rep(false) }), changes(3, { '1,1,0': rep(true) })]
  const queue = structuredClone(OWN_PAIR.queue)
  queue[0].entries[0].priority = -2
  queue[2].entries.push(entry('-300,7,2', 'stone', 1, 0, 9))
  return [
    'own-all',
    queued('own-all', b, queue, 9),
    [
      'own-all: 不一致 1 マス・状態コード 0 件・記録と違う place 1 件・合わない予約 2 件・番号の合計が違う',
      `  tick 2 (1, 1, 0): 期待 ${rep(false)} / 実際 ${rep(true)}`,
      `  tick 0 の place (1, 1, 0): 期待 ${rep(true)} / 実際 ${rep(false)}`,
      '  tick 0 の予約 (1, 1, 0) repeater: 期待 残り 2・優先度 -2・番号 2 / 実際 残り 2・優先度 -1・番号 2',
      '  tick 2 の予約 (-300, 7, 2) stone: 期待 残り 1・優先度 0・番号 9 / 実際 なし',
      '  番号の合計: 期待 9 / 実際 4',
    ].join('\n'),
  ]
}

/** 領域の外の予約・最後の tick の手・値の端・盤面と place と一緒に出る物 */
function moreCases(): Case[] {
  const upper: Cells = UPPER
  const on = LEVER_ON
  const off = UPPER['0,1,0']
  const twice = [act(0, '0,1,0', 'use'), act(0, '0,1,0', 'use')]
  const lampAt = (delay: number, order = 0) => entry('1,1,0', 'redstone_lamp', delay, 0, order)
  const out: Board = { ticks: 2, to: '0,1,0', blocks: upper, inputs: twice }
  const last: Board = { ticks: 2, to: '1,1,0', blocks: upper, inputs: [act(0, '0,1,0', 'use'), act(2, '0,1,0', 'use')], expect: [changes(0, { '0,1,0': on, '1,1,0': LIT }), changes(2, { '0,1,0': off })] }
  const big = [entry('1,1,0', 'redstone_lamp', 2147483647, 3, 9007199254740991), entry('0,1,0', 'lever', 1, -3, 0)]
  const mixed: Board = { ticks: 1, to: '1,1,0', blocks: upper, inputs: [...twice, place(0, '0,0,0', UNLIT)], expect: [changes(0, { '1,1,0': LIT, '0,0,0': 'air' })] }
  return [
    ['own-outside-none', queued('own-outside-none', out, [], 0), ['own-outside-none: 不一致 0 マス・状態コード 0 件・合わない予約 3 件・番号の合計が違う', ...[0, 1, 2].map(t => `  tick ${t} の予約 (1, 1, 0) redstone_lamp: 期待 なし / 実際 残り ${4 - t}・優先度 0・番号 0`), '  番号の合計: 期待 0 / 実際 2'].join('\n')],
    wideCase(),
    ['own-twice', queued('own-twice', { ticks: 12, to: '1,1,0', blocks: upper, inputs: [0, 0, 7, 7].map(t => act(t, '0,1,0', 'use')), expect: [changes(0, { '1,1,0': LIT }), changes(4, { '1,1,0': UNLIT }), changes(7, { '1,1,0': LIT }), changes(11, { '1,1,0': UNLIT })] }, [0, 7].flatMap((t0, k) => [4, 3, 2, 1].map((d, i) => ({ tick: t0 + i, entries: [lampAt(d, 2 * k)] }))), 4), 'own-twice: 一致 (tick 0〜12・52 マス・予約 8 件・番号の合計 4)'],
    lateCase(),
    ownAll(),
    ['own-big', queued('own-big', { ticks: 0, to: '1,1,0', blocks: upper }, [{ tick: 0, entries: big }], 9007199254740991), ['own-big: 不一致 0 マス・状態コード 0 件・合わない予約 2 件・番号の合計が違う', '  tick 0 の予約 (0, 1, 0) lever: 期待 残り 1・優先度 -3・番号 0 / 実際 なし', '  tick 0 の予約 (1, 1, 0) redstone_lamp: 期待 残り 2147483647・優先度 3・番号 9007199254740991 / 実際 なし', '  番号の合計: 期待 9007199254740991 / 実際 0'].join('\n')],
  ]
}

describe('予約の列 (queue と orderTotal)', () => {
  // 見本 1 は写したファイルから取り出す。取り出しで欄を落としていれば、書き戻した物がファイルと違う
  it('写した見本 1 を Board と列に分けて書き戻すと、ファイルと JSON として同じ', () => {
    const file = JSON.parse(fixture('priority-on-vs-self-off-lock'))
    expect(JSON.parse(queued(file.name, SAMPLE1.board, SAMPLE1.queue, SAMPLE1.total))).toEqual(file)
  })

  const groups: [string, Case[]][] = [
    ['毎 tick の列と番号の合計を比べる', queueCases()],
    ['1 か所の崩れは、どれも合わない', breakCasesOfQueue()],
    ['崩れた字は断る', queueRefusals()],
    ['断る順', ladderCases()],
    ['領域の外・最後の tick・値の端・一緒に出る物', moreCases()],
  ]
  for (const [title, cases] of groups) {
    it(title, () => {
      for (const [name, json, text] of cases) expect(textOf(json), name).toBe(text)
    })
  }

  it('native の実行器と、報告も断りも同じ文になる', () => {
    expectNativeText(groups.flatMap(([, cases]) => cases))
    // 予約か合計だけが違う 1 本でも、終了コードは 1
    for (const name of ['sample-1-break-0', 'sample-1-break-2']) expect(native([join(work, `${name}.json`)]).status, name).toBe(1)
    expect(native([join(work, 'sample-1.json')]).status).toBe(0)
  })

  // 回し始めのカウンターは、初めの盤面を組んだ後に読む。組む間に番号を使い、最初の予約の番号が 0 でなく、最初の列が tick 1 になる盤面。
  it('番号の合計は、組み終えた所から数える', () => {
    const built: Board = {
      ticks: 5,
      to: '1,1,0',
      blocks: {},
      inputs: [act(1, '0,1,0', 'use')],
      expect: [changes(0, { ...UPPER, '1,1,0': LIT, '0,1,0': LEVER_ON }), changes(1, { '0,1,0': UPPER['0,1,0'] })],
    }
    const queue = [4, 3, 2, 1].map((d, i) => ({ tick: 1 + i, entries: [entry('1,1,0', 'redstone_lamp', d, 0, 7)] }))
    const f = parseFixture(queued('built', { ...built, expect: [...(built.expect ?? []), changes(5, { '1,1,0': UNLIT })] }, queue, 2), engine)
    const build: Build = world => {
      world.load(cellsOf(UPPER).map(({ pos: [x, y, z], block }) => ({ x, y, z, state: engine.resolve(block) })))
      const use = (n: number) => Array.from({ length: n }, () => world.use(0, 1, 0))
      use(2)
      world.step(4) // 積んだ消灯が走って、列が空になる
      use(1)
    }
    expect(formatReport(runFixture(f, engine, build))).toBe('built: 一致 (tick 0〜5・24 マス・予約 4 件・番号の合計 2)')
    // 組んだ時の予約が残っている盤面 (最初の番号は、回し始めのカウンターより小さい)。
    const rest = [4, 3, 2, 1].map((d, t) => ({ tick: t, entries: [entry('1,1,0', 'redstone_lamp', d, 0, 7)] }))
    const pending = parseFixture(queued('pending', { ticks: 4, to: '1,1,0', blocks: {}, expect: [changes(0, { ...UPPER, '1,1,0': LIT }), changes(4, { '1,1,0': UNLIT })] }, rest, 0), engine)
    const left: Build = world => {
      world.load(cellsOf(UPPER).map(({ pos: [x, y, z], block }) => ({ x, y, z, state: engine.resolve(block) })))
      for (let i = 0; i < 2; i++) world.use(0, 1, 0)
    }
    expect(formatReport(runFixture(pending, engine, left))).toBe('pending: 不一致 0 マス・状態コード 0 件・番号の基準が違う\n  番号の基準: 期待 0 / 実際 -2')
    // 組む間に番号を使っていても、列が 1 度も出なければ、基準の違いは無い。
    const still = parseFixture(queued('still', { ticks: 1, to: '1,1,0', blocks: {}, expect: [changes(0, UPPER)] }, [], 0), engine)
    const used: Build = world => {
      left(world, still, engine)
      world.step(4)
    }
    expect(formatReport(runFixture(still, engine, used))).toBe('still: 一致 (tick 0〜1・8 マス・予約 0 件・番号の合計 0)')
    // 静かでない物は、その予約と番号の合計が出る (8 tick 静か、の試験が落ちる時の文)。
    f.queue = { columns: [], total: 0 }
    const noisy = formatReport(runFixture(f, engine, build)).split('\n')
    expect([noisy[0], noisy[1], noisy.at(-1)]).toEqual([
      'built: 不一致 0 マス・状態コード 0 件・合わない予約 4 件・番号の合計が違う',
      '  tick 1 の予約 (1, 1, 0) redstone_lamp: 期待 なし / 実際 残り 4・優先度 0・番号 0',
      '  番号の合計: 期待 0 / 実際 2',
    ])
  })

  // 期限切れ (残り 0 以下) もそのまま比べる。今ある素子では作れないので、時計を進めて見せる。
  it('期限切れの予約も比べる', () => {
    for (const now of [7, 9]) {
      const clock = vi.spyOn(RustWorld.prototype, 'gameTime').mockReturnValue(now)
      const text = formatReport(runFixtureJson(queued('late', SAMPLE2.board, SAMPLE2.queue, 2), engine))
      clock.mockRestore()
      const row = (d: number, t: number) => `  tick ${t} の予約 (1, 1, 0) redstone_lamp: 期待 残り ${d}・優先度 0・番号 0 / 実際 残り ${7 - now}・優先度 0・番号 0`
      expect(text).toBe(['late: 不一致 0 マス・状態コード 0 件・合わない予約 4 件', ...[4, 3, 2, 1].map((d, i) => row(d, 3 + i))].join('\n'))
    }
  })

  // 世界の側の鍵の重なりと、期限切れ (残り 0 以下) は、畳まず・落とさずに出す。基準は畳む前の全部から取り、回し始めと違えば言う。
  // native の doubled_and_overdue_entries_are_reported と同じ字。
  it('重なった予約と期限切れは、そのまま合わないと出す', () => {
    const at = (x: number, name: string, trigger: number, order: number, priority = 0) => ({ x, y: 2, z: 3, block: engine.resolve(name), priority, trigger, order })
    const list = [at(0, 'repeater', 98, 13), at(2, 'repeater', 100, 14, 3), at(1, 'redstone_lamp', 104, 11), at(1, 'redstone_lamp', 104, 12), at(3, 'repeater', 105, 15), at(3, 'repeater', 105, 16), at(1, 'redstone_lamp', 108, 10), at(4, 'repeater', 2147483747, 4294967316)]
    const spies = [
      vi.spyOn(RustWorld.prototype, 'gameTime').mockReturnValue(100),
      vi.spyOn(RustWorld.prototype, 'scheduledTicks').mockReturnValue({ ticks: list, nextOrder: 9 }),
    ]
    const json = queued('r', { ticks: 0, from: '1,2,3', to: '1,2,3', blocks: {} }, [{ tick: 0, entries: [entry('1,2,3', 'redstone_lamp', 4, 0, 0), entry('3,2,3', 'repeater', 5, 0, 5)] }], 4)
    const report = runFixtureJson(json, engine)
    for (const s of spies) s.mockRestore()
    expect(report.queue?.compared).toBe(8)
    expect(formatReport(report)).toBe(
      'r: 不一致 0 マス・状態コード 0 件・合わない予約 7 件・番号の基準が違う・番号の合計が違う\n  tick 0 の予約 (0, 2, 3) repeater: 期待 なし / 実際 残り -2・優先度 0・番号 3\n  tick 0 の予約 (1, 2, 3) redstone_lamp: 期待 残り 4・優先度 0・番号 0 / 実際 残り 4・優先度 0・番号 1\n  tick 0 の予約 (1, 2, 3) redstone_lamp: 期待 なし / 実際 残り 4・優先度 0・番号 2\n  tick 0 の予約 (1, 2, 3) redstone_lamp: 期待 なし / 実際 残り 8・優先度 0・番号 0\n  tick 0 の予約 (2, 2, 3) repeater: 期待 なし / 実際 残り 0・優先度 3・番号 4\n  tick 0 の予約 (3, 2, 3) repeater: 期待 なし / 実際 残り 5・優先度 0・番号 6\n  tick 0 の予約 (4, 2, 3) repeater: 期待 なし / 実際 残り 2147483647・優先度 0・番号 4294967306\n  番号の基準: 期待 0 / 実際 1\n  番号の合計: 期待 4 / 実際 0',
    )
  })

  // 比べても、世界は動かない (毎 tick の要約と報告の残りが、欄の無い物と同じ)。
  it('予約の列を比べても、世界は動かない', () => {
    for (const [name, s] of SAMPLES) {
      const run = (json: string) => {
        const seen: string[] = []
        const report = runFixture(parseFixture(json, engine), engine, undefined, (_, world) => seen.push(world.stateSummary()))
        return { seen, report: { ...report, queue: undefined } }
      }
      expect(run(queued(name, s.board, s.queue, s.total)), name).toEqual(run(board(name, s.board)))
    }
  })
})
