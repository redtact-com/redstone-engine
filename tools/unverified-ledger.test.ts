import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { trackedUnder } from './git-helpers'

/**
 * [要実機] の台帳 (conformance/pending-probes.json) と、コードの UNVERIFIED の印の見張り (#30。redstone-sim の docs/research/19 §7.6)。
 *
 * 印は 2 つの形がある。
 * - `UNVERIFIED(V01-§2.4)`: メモ (redstone-sim の docs/vanilla) の [要実機] を、読みで最もありそうな側に倒して仮に置いた所。
 *   台帳に 1 行を持つ。行と印は、節 (memo) と印の場所 (at。ファイルの道筋) で引き合う
 * - `UNVERIFIED:`: メモの [要実機] でない仮置き (手元で測る前の見積もりほか)。台帳に入れず、PR の本文に書く。
 *   メモの [要実機] をこの形で書かない (同じ行に [要実機] があれば落とす)
 *
 * 台帳が持つのは、コードに印がある [要実機] だけ (#28 の決め事 6。メモの 211 件の消し込みは redstone-sim の側で数える)。
 * 答えが出たら、answer に答えの fixture の道筋を書き、印を消す (行は残す。19 §7.6)。
 *
 * 見る物:
 * 1. 台帳の形: JSON の配列で、1 件 1 行。欄は FIELDS の 7 つだけで、型が合う。(節, 場所) の重なりが無い
 * 2. 節の書き方: `V01-§2.4` の形 (V01〜V19 が docs/vanilla/01〜19。節の番号は数を . で繋ぎ、頭に 0 を付けない)。
 *    印の中と、台帳の memo の両方
 * 3. 印の形: UNVERIFIED の直後に括弧か、V・§ が来たら印のつもりとみなし、`UNVERIFIED(V01-§2.4)` の形でなければ落とす。
 *    ほかの字が続く物 (「UNVERIFIED の印」ほか) は、言葉を挙げただけとみなす
 * 4. 1 対 1: 答えの出ていない行 (answer が null) と印が 1 対 1。答えの出た行は印を持たず、答えの fixture を追跡している。
 *    1 つのファイルに同じ節の印を 2 つ置かない (同じ節の [要実機] が 1 つのファイルに 2 つあれば、1 つの印と行にまとめる)
 *
 * 印を探すのは追跡しているコードのファイル (CODE_EXT) だけ。docs と .md は、形の説明に印の字面を書くので見ない。
 * この試験は、わざと崩した印を字面に持つので、自分を見ない。
 */

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const SELF = 'tools/unverified-ledger.test.ts'
const LEDGER = 'conformance/pending-probes.json'

/** 印を探すファイルの拡張子 */
const CODE_EXT = ['.rs', '.toml', '.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs']

/** 台帳の欄 (19 §7.6 の 5 つに、印の場所 (at) と写した時の redstone-sim の commit (simCommit) を足した) */
const FIELDS = ['memo', 'at', 'item', 'interim', 'probes', 'answer', 'simCommit'] as const

/** 台帳の 1 行 */
interface Row {
  /** メモの節 (`V01-§2.4`) */
  memo: string
  /** 印の場所 (追跡しているコードのファイルの道筋) */
  at: string
  /** 内容 (メモの [要実機] を自分の言葉で) */
  item: string
  /** 仮の実装 (読みで最もありそうな側に倒した、今のコードの振る舞い) */
  interim: string
  /** プローブ名 (同じメモの §8 の表の番号。P14 ほか。表に無ければ空) */
  probes: string[]
  /** 答えの fixture の道筋 (conformance/ の下)。答えが出るまで null */
  answer: string | null
  /** 写した時の redstone-sim の commit (develop の 7〜40 桁) */
  simCommit: string
}

/** 節の書き方 */
const MEMO = /^V(0[1-9]|1[0-9])-§(0|[1-9]\d*)(\.(0|[1-9]\d*))*$/

/** 見つけた印 */
interface Mark {
  memo: string
  at: string
  line: number
}

/** コードのファイルの中の印。形の崩れた印・節の書き方の誤り・[要実機] を書いた `UNVERIFIED:` は当たりに出す */
function scanMarks(files: readonly { path: string; text: string }[]): { marks: Mark[]; hits: string[] } {
  const marks: Mark[] = []
  const hits: string[] = []
  for (const { path, text } of files) {
    text.split('\n').forEach((line, i) => {
      const where = `${path}:${i + 1}`
      const shown = line.trim().slice(0, 120)
      for (const m of line.matchAll(/UNVERIFIED/g)) {
        const rest = line.slice((m.index ?? 0) + m[0].length)
        if (rest.startsWith('(')) {
          const inner = /^\(([^()\n]*)\)/.exec(rest)
          if (inner === null) hits.push(`${where} [印の形が崩れている (括弧が閉じていない)] ${shown}`)
          else if (!MEMO.test(inner[1])) hits.push(`${where} [節の書き方が違う (V01-§2.4 の形): ${inner[1]}] ${shown}`)
          else marks.push({ memo: inner[1], at: path, line: i + 1 })
        } else if (/^\s*[(（]|^[\s_-]*(V\d|§)/.test(rest)) {
          hits.push(`${where} [印の形が崩れている (UNVERIFIED(V01-§2.4) の形)] ${shown}`)
        } else if (rest.startsWith(':') && line.includes('要実機')) {
          hits.push(`${where} [メモの [要実機] の仮置きは UNVERIFIED(V01-§2.4) の形にし、台帳に載せる] ${shown}`)
        }
      }
    })
  }
  return { marks, hits }
}

/** 台帳を読み、形を確かめる。形の合わない行は rows に入れない (照らし合わせない) */
function parseLedger(text: string): { rows: { row: Row; line: number }[]; hits: string[] } {
  const hits: string[] = []
  const at = (line: number, what: string) => hits.push(`${LEDGER}:${line} [${what}]`)
  let all: unknown
  try {
    all = JSON.parse(text)
  } catch (e) {
    at(1, `JSON として読めない: ${(e as Error).message}`)
    return { rows: [], hits }
  }
  if (!Array.isArray(all)) {
    at(1, 'JSON の配列でない')
    return { rows: [], hits }
  }
  // 1 件 1 行: 「[」の行と「]」の行の間の 1 行が、ちょうど 1 件
  const lines = text.replace(/\n$/, '').split('\n')
  if (all.length === 0) {
    if (text.trim() !== '[]') at(1, '空の台帳は [] の 1 行で書く')
    return { rows: [], hits }
  }
  if (lines[0].trim() !== '[' || lines[lines.length - 1].trim() !== ']') at(1, '1 行目を [、最後の行を ] だけにする (1 件 1 行)')
  const body = lines.slice(1, -1)
  // 1 行が 1 つの JSON の値として読めるか (1 件の形は rowProblems が見る)。全部の行が読めれば、行の数と件数は合う
  body.forEach((l, i) => {
    try {
      JSON.parse(l.trim().replace(/,$/, ''))
    } catch {
      at(i + 2, '1 行に 1 件ずつ書く (1 件を割らない・2 件を並べない・空の行を挟まない)')
    }
  })
  const rows: { row: Row; line: number }[] = []
  const seen = new Map<string, number>()
  all.forEach((r: unknown, i) => {
    const line = i + 2
    const bad = rowProblems(r)
    if (bad.length > 0) {
      for (const b of bad) at(line, b)
      return
    }
    const row = r as Row
    const key = `${row.memo}\0${row.at}`
    const first = seen.get(key)
    if (first !== undefined) at(line, `${first} 行目と同じ節と場所 (${row.memo}・${row.at})`)
    else seen.set(key, line)
    rows.push({ row, line })
  })
  return { rows, hits }
}

/** 1 件の形の誤り */
function rowProblems(r: unknown): string[] {
  if (typeof r !== 'object' || r === null || Array.isArray(r)) return ['1 件は JSON のオブジェクト']
  const o = r as Record<string, unknown>
  const out: string[] = []
  const missing = FIELDS.filter(k => !(k in o))
  const extra = Object.keys(o).filter(k => !(FIELDS as readonly string[]).includes(k))
  if (missing.length > 0) out.push(`欄が無い: ${missing.join('・')}`)
  if (extra.length > 0) out.push(`決めていない欄: ${extra.join('・')}`)
  const text = (k: string) => typeof o[k] === 'string' && (o[k] as string).trim() !== ''
  if ('memo' in o && !(typeof o.memo === 'string' && MEMO.test(o.memo))) out.push(`節の書き方が違う (V01-§2.4 の形): ${JSON.stringify(o.memo)}`)
  for (const k of ['at', 'item', 'interim'] as const) {
    if (k in o && !text(k)) out.push(`${k} は空でない文字列`)
  }
  if ('probes' in o) {
    const p = o.probes
    if (!Array.isArray(p) || !p.every(x => typeof x === 'string' && /^P[1-9]\d*$/.test(x)) || new Set(p).size !== p.length) {
      out.push('probes はプローブの番号 (P14 ほか) の重ならない配列 (無ければ [])')
    }
  }
  if ('answer' in o && o.answer !== null && !text('answer')) out.push('answer は null か、答えの fixture の道筋')
  if ('simCommit' in o && !(typeof o.simCommit === 'string' && /^[0-9a-f]{7,40}$/.test(o.simCommit))) {
    out.push('simCommit は写した時の redstone-sim の commit (16 進の 7〜40 桁)')
  }
  return out
}

/** 台帳と印を照らし合わせた当たり (形の当たりも入る)。`tracked` は追跡ファイルの道筋 */
function ledgerHits(ledgerText: string, files: readonly { path: string; text: string }[], tracked: ReadonlySet<string>): string[] {
  const { rows, hits } = parseLedger(ledgerText)
  const scanned = scanMarks(files)
  hits.push(...scanned.hits)
  const marks = new Map<string, Mark[]>()
  for (const m of scanned.marks) {
    const key = `${m.memo}\0${m.at}`
    marks.set(key, [...(marks.get(key) ?? []), m])
  }
  for (const list of marks.values()) {
    if (list.length > 1) {
      hits.push(`${list[0].at}:${list.map(m => m.line).join('・')} [同じ節の印 (${list[0].memo}) が 1 つのファイルに ${list.length} つある。1 つにまとめる]`)
    }
  }
  const keys = new Set<string>()
  for (const { row, line } of rows) {
    const key = `${row.memo}\0${row.at}`
    keys.add(key)
    const where = `${LEDGER}:${line}`
    if (!tracked.has(row.at)) hits.push(`${where} [印の場所 (at) を追跡していない: ${row.at}]`)
    const found = marks.get(key) ?? []
    if (row.answer === null) {
      if (found.length === 0) hits.push(`${where} [印の無い仮の実装の行: ${row.at} に UNVERIFIED(${row.memo}) が無い]`)
    } else {
      if (found.length > 0) hits.push(`${where} [答えの出た行の印が残っている: ${row.at}:${found[0].line} の印を消す]`)
      if (!row.answer.startsWith('conformance/') || !tracked.has(row.answer)) {
        hits.push(`${where} [答えの fixture (conformance/ の下) を追跡していない: ${row.answer}]`)
      }
    }
  }
  for (const m of scanned.marks) {
    if (!keys.has(`${m.memo}\0${m.at}`)) hits.push(`${m.at}:${m.line} [台帳に無い印: UNVERIFIED(${m.memo})。${LEDGER} に 1 行足す]`)
  }
  return hits
}

/** 追跡ファイルの中身。読めない物は、黙って飛ばさずに当たりへ足す。バイナリ (NUL を含む物) は見ない */
function readText(f: string, unreadable: string[]): string | null {
  try {
    const text = readFileSync(join(repoRoot, f), 'utf-8')
    return text.includes('\0') ? null : text
  } catch (e) {
    unreadable.push(`${f} [読めない (${(e as NodeJS.ErrnoException).code ?? String(e)})]`)
    return null
  }
}

describe('[要実機] の台帳と UNVERIFIED の印 (19 §7.6)', () => {
  it('台帳と印が 1 対 1 で、台帳の形・節の書き方・印の形が合う', () => {
    const tracked = new Set(trackedUnder(repoRoot, '.'))
    expect(tracked.has(LEDGER), `${LEDGER} を追跡すること`).toBe(true)
    const unreadable: string[] = []
    const ledger = readText(LEDGER, unreadable) ?? ''
    const files = [...tracked]
      .filter(f => f !== SELF && CODE_EXT.some(e => f.endsWith(e)))
      .map(path => ({ path, text: readText(path, unreadable) ?? '' }))
    const hits = [...ledgerHits(ledger, files, tracked), ...unreadable]
    expect(hits, `メモの [要実機] の仮置きは UNVERIFIED(V01-§2.4) の印と台帳の 1 行を持つ (docs/architecture.md §5)\n${hits.join('\n')}`)
      .toEqual([])
    // 見張りが空回りしていない (Rust と TS のファイルを読んだ)。印の数では見ない (答えが全部出て、印が無くなる時がある)。
    // 当たりの後に見るので、印を消した・崩した時も、当たりのほうが先に出る
    expect(files.some(f => f.path.endsWith('.rs')) && files.some(f => f.path.endsWith('.ts'))).toBe(true)
  })
})

// 見張りそのものの確かめ: わざと入れた違反を、それぞれ落とす
describe('台帳の見張りは、わざと入れた違反を落とす', () => {
  const FILE = 'crates/x/src/a.rs'
  const FIXTURE = 'conformance/fixtures/answer.json'
  const TRACKED = new Set([FILE, FIXTURE])
  const ROW: Row = { memo: 'V01-§2.4', at: FILE, item: '内容', interim: '仮の実装', probes: ['P14', 'P17'], answer: null, simCommit: '90454ed' }
  const ledgerOf = (...rows: unknown[]) => (rows.length === 0 ? '[]\n' : `[\n${rows.map(r => `  ${JSON.stringify(r)}`).join(',\n')}\n]\n`)
  const code = (text: string, path = FILE) => [{ path, text }]
  const MARKED = code('/// UNVERIFIED(V01-§2.4): 仮に C を先にする。\nfn f() {}\n')

  it('違反の無い形は通る (答えの出ていない行と印・答えの出た行・UNVERIFIED: の仮置き・言葉を挙げただけの物)', () => {
    expect(ledgerHits(ledgerOf(ROW), MARKED, TRACKED)).toEqual([])
    expect(scanMarks(MARKED).marks).toEqual([{ memo: 'V01-§2.4', at: FILE, line: 1 }])
    // 答えの出た行は印を持たない
    expect(ledgerHits(ledgerOf({ ...ROW, answer: FIXTURE }), code('fn f() {}\n'), TRACKED)).toEqual([])
    // メモの [要実機] でない仮置きと、言葉を挙げただけの物は、印として数えない
    const other = code([
      '// UNVERIFIED: 手元の計測ではなく見積もり (大きい盤面で測って決め直す)。',
      '// 仮に置いた所は UNVERIFIED の印を付ける。PR の本文の UNVERIFIED に書く。',
      'const UNVERIFIED_LIMIT = 64;',
    ].join('\n'))
    expect(scanMarks(other)).toEqual({ marks: [], hits: [] })
    expect(ledgerHits('[]\n', other, TRACKED)).toEqual([])
    // 節の番号は 0 と、2 段より深い物も書ける
    expect(scanMarks(code('// UNVERIFIED(V19-§0) UNVERIFIED(V06-§4.14.1)')).marks.map(m => m.memo)).toEqual(['V19-§0', 'V06-§4.14.1'])
  })

  it('台帳に無い印を落とす', () => {
    const hits = ledgerHits('[]\n', MARKED, TRACKED)
    expect(hits).toEqual([`${FILE}:1 [台帳に無い印: UNVERIFIED(V01-§2.4)。${LEDGER} に 1 行足す]`])
    // 行と違うファイルにある印も、台帳に無い印 (行のほうは印の無い行)
    const moved = ledgerHits(ledgerOf(ROW), code('// UNVERIFIED(V01-§2.4)\n', 'crates/x/src/b.rs'), new Set([...TRACKED, 'crates/x/src/b.rs']))
    expect(moved).toHaveLength(2)
    expect(moved[1].startsWith('crates/x/src/b.rs:1 [台帳に無い印')).toBe(true)
    // 同じ節の印が 1 つのファイルに 2 つ
    const twice = ledgerHits(ledgerOf(ROW), code('// UNVERIFIED(V01-§2.4)\n// UNVERIFIED(V01-§2.4)\n'), TRACKED)
    expect(twice).toEqual([`${FILE}:1・2 [同じ節の印 (V01-§2.4) が 1 つのファイルに 2 つある。1 つにまとめる]`])
  })

  it('印の無い仮の実装の行を落とす (答えの出た行に印が残る・答えの fixture が無い・場所を追跡していない、も)', () => {
    expect(ledgerHits(ledgerOf(ROW), code('fn f() {}\n'), TRACKED))
      .toEqual([`${LEDGER}:2 [印の無い仮の実装の行: ${FILE} に UNVERIFIED(V01-§2.4) が無い]`])
    expect(ledgerHits(ledgerOf({ ...ROW, answer: FIXTURE }), MARKED, TRACKED))
      .toEqual([`${LEDGER}:2 [答えの出た行の印が残っている: ${FILE}:1 の印を消す]`])
    for (const answer of ['conformance/fixtures/none.json', 'packages/x/answer.json']) {
      expect(ledgerHits(ledgerOf({ ...ROW, answer }), code(''), new Set([...TRACKED, 'packages/x/answer.json'])), answer)
        .toEqual([`${LEDGER}:2 [答えの fixture (conformance/ の下) を追跡していない: ${answer}]`])
    }
    expect(ledgerHits(ledgerOf(ROW), MARKED, new Set([FIXTURE])))
      .toEqual([`${LEDGER}:2 [印の場所 (at) を追跡していない: ${FILE}]`])
  })

  it('形の崩れた印を落とす (前の形の UNVERIFIED: に [要実機] を書いた物も)', () => {
    for (const line of [
      '/// UNVERIFIED (V01-§2.4): 仮',
      '/// UNVERIFIED V01-§2.4: 仮',
      '/// UNVERIFIED-V01-§2.4: 仮',
      '/// UNVERIFIED §2.4: 仮',
      '/// UNVERIFIED(V01-§2.4: 仮',
      '/// UNVERIFIED（V01-§2.4）: 仮',
      '/// UNVERIFIED: コマンドと操作の前後は [要実機] のまま (19 §4.1)。',
    ]) {
      const hits = ledgerHits('[]\n', code(line), TRACKED)
      expect(hits, line).toHaveLength(1)
      expect(hits[0], line).toMatch(/^crates\/x\/src\/a\.rs:1 \[(印の形が崩れている|メモの \[要実機\] の仮置きは)/)
    }
  })

  it('節の書き方の誤りを落とす (印の中と、台帳の memo)', () => {
    for (const memo of [
      'V1-§2.4', 'V01-2.4', 'V01 §2.4', 'V01§2.4', 'v01-§2.4', 'V20-§1', 'V00-§1', 'V01-§2.04', 'V01-§02.4',
      'V01-§2.4.', 'V01-§', '19 §4.1', 'V01-§2.4・V01-§4.10', 'V01-§2.4 の P14',
    ]) {
      const hits = ledgerHits('[]\n', code(`// UNVERIFIED(${memo}): 仮`), TRACKED)
      expect(hits, memo).toEqual([`${FILE}:1 [節の書き方が違う (V01-§2.4 の形): ${memo}] // UNVERIFIED(${memo}): 仮`])
      const row = ledgerHits(ledgerOf({ ...ROW, memo }), code(''), TRACKED)
      expect(row, memo).toEqual([`${LEDGER}:2 [節の書き方が違う (V01-§2.4 の形): ${JSON.stringify(memo)}]`])
    }
  })

  it('台帳の JSON の形の崩れを落とす (読めない・配列でない・1 件 1 行でない・欄と型・重なり)', () => {
    const one = (ledger: string) => ledgerHits(ledger, MARKED, TRACKED)
    const ok = `  ${JSON.stringify(ROW)}`
    expect(one('[\n' + ok + ',\n]\n')[0]).toMatch(/JSON として読めない/)
    expect(one(JSON.stringify({ probes: [ROW] }) + '\n')[0]).toMatch(/JSON の配列でない/)
    expect(one('[ ]\n\n')).toHaveLength(2)   // 空の台帳の形と、印が台帳に無い
    // 2 件を 1 行に並べる・1 件を 2 行に割る・「[」の行に 1 件目を書く
    const other = { ...ROW, at: 'crates/x/src/b.rs' }
    const tracked = new Set([...TRACKED, other.at])
    const files = [...MARKED, ...code('// UNVERIFIED(V01-§2.4)\n', other.at)]
    expect(ledgerHits(ledgerOf(ROW, other), files, tracked)).toEqual([])
    expect(ledgerHits(`[\n${ok}, ${JSON.stringify(other)}\n]\n`, files, tracked).some(h => h.includes('1 行に 1 件ずつ'))).toBe(true)
    const split = JSON.stringify(ROW).replace('"item"', '\n  "item"')
    expect(one(`[\n  ${split}\n]\n`).some(h => h.includes('1 行に 1 件ずつ'))).toBe(true)
    expect(one(`[${JSON.stringify(ROW)}\n]\n`).some(h => h.includes('1 行目を ['))).toBe(true)
    expect(one(`[\n${ok}\n\n]\n`).some(h => h.includes('1 行に 1 件ずつ'))).toBe(true)
    // 欄が無い・決めていない欄・型の誤り。形の合わない行は照らし合わせない (印のほうは台帳に無い印になる)
    const { answer: _a, ...noAnswer } = ROW
    for (const [bad, what] of [
      [noAnswer, '欄が無い: answer'],
      [{ ...ROW, line: 119 }, '決めていない欄: line'],
      [{ ...ROW, item: '' }, 'item は空でない文字列'],
      [{ ...ROW, at: 3 }, 'at は空でない文字列'],
      [{ ...ROW, probes: 'P14' }, 'probes は'],
      [{ ...ROW, probes: ['P14', 'P14'] }, 'probes は'],
      [{ ...ROW, probes: ['14'] }, 'probes は'],
      [{ ...ROW, answer: '' }, 'answer は null か'],
      [{ ...ROW, answer: 1 }, 'answer は null か'],
      [{ ...ROW, simCommit: 'develop' }, 'simCommit は'],
      [{ ...ROW, simCommit: '90454E' }, 'simCommit は'],
      ['V01-§2.4', '1 件は JSON のオブジェクト'],
    ] as const) {
      const hits = one(ledgerOf(bad))
      expect(hits, what).toHaveLength(2)
      expect(hits[0], what).toContain(`${LEDGER}:2 [${what}`)
      expect(hits[1], what).toContain('台帳に無い印')
    }
    // 同じ節と場所の行が 2 つ
    expect(one(ledgerOf(ROW, { ...ROW, item: '別の内容' }))).toEqual([`${LEDGER}:3 [2 行目と同じ節と場所 (V01-§2.4・${FILE})]`])
  })
})
