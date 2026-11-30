import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { trackedUnder, withoutGitEnv } from './git-helpers'

/**
 * 追跡ファイルで repo が膨らむのを止める (#19。redstone-sim の tools/repo-size.test.ts の見張りを写した。redstone-sim#326)。
 * 置き場ごとに、1 ファイルの上限を決める。上限は「今の最大」と「入る見込みの物」を測って決めた (#30)。
 *
 * - `.github/pr-assets/`: PR の本文から raw の URL で貼る画像の置き場で、**消すと過去の PR の画像が壊れる**ので、
 *   後から減らせない。1 ファイルを 2 MB までにする。`npm run demo-gif` は前のコマと同じ画素を透過にして書くので、
 *   アプリの流れの GIF は 100 KB ほどに収まる。超えたら、コマを減らすか画面を小さくして撮り直す。
 *   redstone-sim の据え置きの一覧 (上限の前に撮った物) は持ち込まない (この repo には無い)
 * - `crates/` と `conformance/`: redstone-sim の docs/research/19 §9.3 の「大きさ」。生成物 (状態表の全部・データの書き出し・
 *   wasm ほか) を間違えて追跡した時に、ここで落とす (#30)。
 *   - crates/ は 128 KB まで。今の最大は rse-blocks-redstone の wire.rs (約 52 KB。ダストの族の全部と試験。a21bf38 で測った) で、2 倍を超える余地がある。
 *     手で書く 1 つの .rs がこれを超えたら、モジュールに割る合図にする
 *   - conformance/ は 512 KB まで。今の最大は attenuation-15-16.json の約 12 KB (a21bf38 で測った) だが、redstone-sim の fixture のうち 19 §5.3 が「そのまま使える」とした
 *     A1〜A8 の最大 (door-5x5-kurigohan-open。約 406 KB) が、写した時に入るようにした
 */

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const KB = 1024

/** 置き場と、その下の 1 ファイルの上限 (バイト) */
const PLACES: readonly { place: string; limit: number; hint: string }[] = [
  { place: '.github/pr-assets', limit: 2 * KB * KB, hint: 'PR の画像が大きすぎる。コマを減らすか画面を小さくして撮り直す' },
  { place: 'crates', limit: 128 * KB, hint: '生成物を追跡していないか確かめる。手で書いた .rs なら、モジュールに割る' },
  { place: 'conformance', limit: 512 * KB, hint: '生成物を追跡していないか確かめる。fixture なら、撮る範囲と tick を見直す' },
]

/** 上限を超えるファイルの一覧 (道筋と大きさ。上限を 1 バイト超えた物も分かるよう、バイト数で出す) */
function oversized(files: readonly { path: string; size: number }[], limit: number): string[] {
  return files.filter(f => f.size > limit).map(f => `${f.path} (${f.size} バイト・上限 ${limit} バイト)`)
}

/**
 * 追跡ファイルの大きさ。読めない物 (作業ツリーで消したが index に残る物ほか) は、止まらずに当たりの 1 行として
 * `unreadable` に足す (ほかの置き場とファイルの結果と一緒に出す)
 */
function sizesOf(root: string, paths: readonly string[], unreadable: string[]): { path: string; size: number }[] {
  return paths.flatMap(path => {
    try {
      return [{ path, size: statSync(join(root, path)).size }]
    } catch (e) {
      const why = (e as NodeJS.ErrnoException).code ?? String(e)
      unreadable.push(`${path} [読めない (${why})。作業ツリーで消したなら git rm するか戻す]`)
      return []
    }
  })
}

/** 上限の表し方 (MB で割り切れれば MB、ほかは KB) */
const shown = (limit: number) => (limit % (KB * KB) === 0 ? `${limit / KB / KB} MB` : `${limit / KB} KB`)

describe('追跡ファイルの大きさ (.github/pr-assets・crates・conformance)', () => {
  for (const { place, limit, hint } of PLACES) {
    it(`${place}/ の 1 ファイルは ${shown(limit)} まで`, () => {
      const tracked = trackedUnder(repoRoot, place)
      // 見張りが空回りしていない (置き場に追跡ファイルがある)
      expect(tracked.length).toBeGreaterThan(0)
      const unreadable: string[] = []
      const hits = [...oversized(sizesOf(repoRoot, tracked, unreadable), limit), ...unreadable]
      expect(hits, `${hint}\n${hits.join('\n')}`).toEqual([])
    })
  }

  it('見張りは、上限を超える物だけを拾う', () => {
    const limit = 2 * KB * KB
    expect(oversized([
      { path: 'a.gif', size: limit },
      { path: 'b.gif', size: limit + 1 },
      { path: 'c.png', size: 10 },
    ], limit)).toEqual([`b.gif (${limit + 1} バイト・上限 ${limit} バイト)`])
    expect([shown(2 * KB * KB), shown(128 * KB), shown(512 * KB), shown(1536 * KB)]).toEqual(['2 MB', '128 KB', '512 KB', '1536 KB'])
  })

  it('読めない追跡ファイル (作業ツリーで消した物ほか) は、止まらずに当たりの 1 行にし、ほかのファイルの結果も出す', () => {
    const root = mkdtempSync(join(tmpdir(), 'repo-size-'))
    try {
      writeFileSync(join(root, 'a.gif'), 'GIF89a')
      const unreadable: string[] = []
      expect(sizesOf(root, ['gone.gif', 'a.gif'], unreadable)).toEqual([{ path: 'a.gif', size: 6 }])
      expect(unreadable).toEqual(['gone.gif [読めない (ENOENT)。作業ツリーで消したなら git rm するか戻す]'])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('道筋は -z で読むので、ASCII の外の字がある名前もそのまま開ける (既定の出力は引用符とエスケープで書く)', () => {
    // 一時のフォルダに小さな repo を作り、名前に ASCII の外の字がある画像を追跡する。git には GIT_ で始まる環境変数を渡さないので、
    // この repo にも、環境の GIT_DIR が指す repo にも何も置かない
    const root = mkdtempSync(join(tmpdir(), 'repo-size-'))
    try {
      const place = PLACES[0].place
      const path = `${place}/19-x/動作.gif`
      mkdirSync(join(root, dirname(path)), { recursive: true })
      writeFileSync(join(root, path), 'GIF89a')
      const env = withoutGitEnv()
      const git = (...args: string[]) => execFileSync('git', ['-c', 'core.quotePath=true', ...args], { cwd: root, encoding: 'utf-8', env })
      git('init', '-q')
      // trackedUnder() は -c を付けないので、一時の repo の設定にも書く (local は global より強い)。
      // 手元の ~/.gitconfig が core.quotePath=false でも、-z を外す形がここで落ちるように (#21)
      git('config', 'core.quotePath', 'true')
      git('add', '--', path)
      // 既定の出力は引用符とエスケープ付きで、そのままでは開けない
      const plain = git('ls-files', '--', place).trim()
      expect(plain.startsWith('"')).toBe(true)
      expect(() => statSync(join(root, plain))).toThrow()
      // -z なら字のまま返り、開ける
      expect(trackedUnder(root, place, env)).toEqual([path])
      expect(statSync(join(root, path)).size).toBe(6)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
