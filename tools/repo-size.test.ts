import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { statSync } from 'node:fs'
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

/** 上限を超えるファイルの一覧 (道筋と大きさ) */
function oversized(files: readonly { path: string; size: number }[], limit = LIMIT_BYTES): string[] {
  return files.filter(f => f.size > limit).map(f => `${f.path} (${(f.size / 1024 / 1024).toFixed(1)} MB)`)
}

describe('PR の画像の大きさ (.github/pr-assets)', () => {
  it(`1 ファイルは ${LIMIT_BYTES / 1024 / 1024} MB まで`, () => {
    const tracked = execFileSync('git', ['ls-files', PLACE], { cwd: repoRoot, encoding: 'utf-8' }).split('\n').filter(Boolean)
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
    ])).toEqual(['b.gif (2.0 MB)'])
  })
})
