/// <reference types="vite/client" />
/**
 * エンジンの読み込み (ブラウザ)。**Vite に依る書き方 (`?url`) は、このファイルだけに閉じる** (#15 の決め事)。
 *
 * - wasm と状態表の JSON は、engine-js の exports の `./generated/*` を `?url` で取る。どちらも URL の資産として出し、
 *   最初の JS に入れない (19 §2.8)。wasm は engine-js の `loadEngineFromUrls` が instantiateStreaming で読む
 * - 読み込みは起動の時に 1 回だけ (`get` は同じ Promise を返す。StrictMode でも 1 回)。読み直すのは trap の後と、
 *   読み込みの失敗の後の「読み直す」だけ (`reload`)
 * - `vite/client` の型は、ここの三重スラッシュで読む (ルートの types に書くと、vitest が使う vite 5 の型を読む)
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
