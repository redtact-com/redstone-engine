import { execFileSync } from 'node:child_process'

/**
 * tools の試験が git を呼ぶ時の手伝い (#21。試験のファイルどうしは import しないので、共有する物はここに置く)。
 * 試験ではないので、vitest は回さない (vitest.config.ts の include は *.test.ts だけ)
 */

/**
 * GIT_ で始まる環境変数を除いた環境。一時の repo に向ける git に渡す (`git rebase -x 'npm test'` の中や、GIT_DIR だけが
 * 立っている時に、外の repo の index に効かないように)
 */
export function withoutGitEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')))
}

/**
 * `place` の下の追跡ファイルの道筋。`-z` で読み、`\0` で分ける (既定の出力は、ASCII の外の字がある道筋を引用符と
 * エスケープで書くので、そのまま開くと ENOENT になる。#22)。`env` を省くと、このプロセスの環境のまま
 */
export function trackedUnder(root: string, place: string, env?: NodeJS.ProcessEnv): string[] {
  return execFileSync('git', ['ls-files', '-z', '--', place], { cwd: root, encoding: 'utf-8', env }).split('\0').filter(Boolean)
}
