import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * PR の画像で repo が膨らむのを止める (#19。redstone-sim の tools/repo-size.test.ts の見張りを写した。redstone-sim#326)。
 *
 * `.github/pr-assets/` は PR の本文から raw の URL で貼る画像の置き場で、**消すと過去の PR の画像が壊れる**ので、
 * 後から減らせない。1 ファイルを 2 MB までにする。`npm run demo-gif` は前のコマと同じ画素を透過にして書くので、
 * アプリの流れの GIF は 100 KB ほどに収まる。超えたら、コマを減らすか画面を小さくして撮り直す。
 * redstone-sim の据え置きの一覧 (上限の前に撮った物) は持ち込まない (この repo には無い)
 */

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const LIMIT_BYTES = 2 * 1024 * 1024
const PLACE = '.github/pr-assets'

/** 上限を超えるファイルの一覧 (道筋と大きさ。上限を 1 バイト超えた物も分かるよう、バイト数で出す) */
function oversized(files: readonly { path: string; size: number }[], limit = LIMIT_BYTES): string[] {
  return files.filter(f => f.size > limit).map(f => `${f.path} (${f.size} バイト・上限 ${limit} バイト)`)
}

/**
 * 追跡しているファイルの道筋。`-z` で読み、`\0` で分ける (既定の出力は、ASCII の外の字がある道筋を引用符と
 * エスケープで書くので、そのまま開くと ENOENT になる)
 */
function trackedUnder(root: string, place: string): string[] {
  return execFileSync('git', ['ls-files', '-z', '--', place], { cwd: root, encoding: 'utf-8' }).split('\0').filter(Boolean)
}

describe('PR の画像の大きさ (.github/pr-assets)', () => {
  it(`1 ファイルは ${LIMIT_BYTES / 1024 / 1024} MB まで`, () => {
    const tracked = trackedUnder(repoRoot, PLACE)
    // 見張りが空回りしていない (前の PR の画像がある)
    expect(tracked.length).toBeGreaterThan(0)
    const files = tracked.map(path => ({ path, size: statSync(join(repoRoot, path)).size }))
    expect(oversized(files), 'PR の画像が大きすぎる。コマを減らすか画面を小さくして撮り直す').toEqual([])
  })

  it('見張りは、上限を超える物だけを拾う', () => {
    expect(oversized([
      { path: 'a.gif', size: LIMIT_BYTES },
      { path: 'b.gif', size: LIMIT_BYTES + 1 },
      { path: 'c.png', size: 10 },
    ])).toEqual([`b.gif (${LIMIT_BYTES + 1} バイト・上限 ${LIMIT_BYTES} バイト)`])
  })

  it('道筋は -z で読むので、ASCII の外の字がある名前もそのまま開ける (既定の出力は引用符とエスケープで書く)', () => {
    // 一時のフォルダに小さな repo を作り、名前に ASCII の外の字がある画像を追跡する (この repo には何も置かない)
    const root = mkdtempSync(join(tmpdir(), 'repo-size-'))
    try {
      const path = `${PLACE}/19-x/動作.gif`
      mkdirSync(join(root, dirname(path)), { recursive: true })
      writeFileSync(join(root, path), 'GIF89a')
      const git = (...args: string[]) => execFileSync('git', ['-c', 'core.quotePath=true', ...args], { cwd: root, encoding: 'utf-8' })
      git('init', '-q')
      git('add', '--', path)
      // 既定の出力は引用符とエスケープ付きで、そのままでは開けない
      const plain = git('ls-files', '--', PLACE).trim()
      expect(plain.startsWith('"')).toBe(true)
      expect(() => statSync(join(root, plain))).toThrow()
      // -z なら字のまま返り、開ける
      expect(trackedUnder(root, PLACE)).toEqual([path])
      expect(statSync(join(root, path)).size).toBe(6)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
