/**
 * 入口: 編集の流れと再生器を 1 つずつ作り、画面に渡す。
 *
 * - 編集の流れを作った時に、エンジンの読み込みを始める (起動の時)。React の外で作るので、StrictMode でも 1 回
 * - 再生器の変化は、描く側の `applyChanges` へ同期で渡す (変化の窓を読み切った直後。docs/architecture.md §2)
 * - trap を受けたら、編集の流れが Engine を読み直し、手の列から編集の世界を作り直す
 * - 開始で入れ直した盤面が設計図と違ったら、編集の流れが、手の列から編集の世界と設計図を作り直す (知らせは 1 回で済む)
 * - 編集の準備が済んだら (と、その後の置く・消すのたびに)、再生器が残した理由を消す
 * - e2e が読むテスト用の窓口 (`window.__rseTest`。読むだけ) を常に付ける (testHook.ts。#19)
 */

import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import type { IsometricViewHandle } from '@redstone-engine/view-3d'
import { App } from './App'
import { Editor } from './editor'
import { engineSource } from './engine'
import { Player } from './player'
import { attachTestHook } from './testHook'

const viewRef: { current: IsometricViewHandle | null } = { current: null }
const editor = new Editor(engineSource)
const player = new Player({
  engine: () => editor.ready(),
  onChanges: changes => viewRef.current?.applyChanges(changes),
  onTrap: () => void editor.recover().catch(() => {}),
  onDiffers: () => editor.resync(),
})

// 編集の準備が済んだ時と、置く・消すをした時に、再生器が残した理由 (開始を断った・trap) を消す (原因が解けたので)
editor.subscribe(() => {
  if (editor.getSnapshot().engine === 'ready') player.dismiss()
})

attachTestHook(window, { editor, player, viewRef })

const root = document.getElementById('root')
if (root === null) throw new Error('#root が無い')
createRoot(root).render(
  <StrictMode>
    <App editor={editor} player={player} viewRef={viewRef} />
  </StrictMode>,
)
