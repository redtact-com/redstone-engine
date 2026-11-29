/// <reference types="vite/client" />
/**
 * エンジンの読み込み (ブラウザ)。**Vite に依る書き方 (`?url`・コードでないファイルの import・`import.meta.env` ほか) は、
 * このファイルだけに閉じる** (#15 の決め事。tools/browser-typecheck.test.ts が見張る)。
 *
 * - wasm と状態表の JSON は、engine-js の exports の `./generated/*` を `?url` で取る。どちらも URL の資産として出し、
 *   最初の JS に入れない (19 §2.8)。wasm は engine-js の `loadEngineFromUrls` が instantiateStreaming で読む
 * - 読み込みは起動の時に 1 回だけ (`get` は同じ Promise を返す。StrictMode でも 1 回)。読み直すのは trap の後と、
 *   読み込みの失敗の後の「読み直す」だけ (`reload`)
 * - `vite/client` の型は、ここの三重スラッシュで読む。設定の types には書かない (Vite に依る物をこのファイルに閉じ、
 *   ブラウザの設定の `"types": []` を崩さないため)。読むのはルートの vite で、vitest が使う vite と同じ 1 つ (#23)。
 *   この型は program 全体に効く (`*.png` ほかの宣言) ので、ほかのファイルの画像や CSS の import も型検査は通ってしまう。
 *   それを拾うのは見張りの試験
 */

import { loadEngineFromUrls, type Engine } from '@redstone-engine/engine-js'
import wasmUrl from '@redstone-engine/engine-js/generated/rse_wasm.wasm?url'
import statesUrl from '@redstone-engine/engine-js/generated/states.json?url'
import type { EngineSource } from './bridge'

let current: Promise<Engine> | null = null

export const engineSource: EngineSource = {
  get() {
    current ??= loadEngineFromUrls(wasmUrl, statesUrl)
    return current
  },
  reload() {
    current = loadEngineFromUrls(wasmUrl, statesUrl)
    return current
  },
}
