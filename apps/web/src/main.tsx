/**
 * 入口: 編集の流れと再生器を 1 つずつ作り、画面に渡す。
 *
 * - 編集の流れを作った時に、エンジンの読み込みを始める (起動の時)。React の外で作るので、StrictMode でも 1 回
 * - 再生器の変化は、描く側の `applyChanges` へ同期で渡す (変化の窓を読み切った直後。docs/architecture.md §2)
 * - trap を受けたら、編集の流れが Engine を読み直し、設計図から編集の世界を作り直す
 */

import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import type { IsometricViewHandle } from '@redstone-engine/view-3d'
import { App } from './App'
import { Editor } from './editor'
import { engineSource } from './engine'
import { Player } from './player'

const viewRef: { current: IsometricViewHandle | null } = { current: null }
const editor = new Editor(engineSource)
const player = new Player({
  engine: () => editor.ready(),
  onChanges: changes => viewRef.current?.applyChanges(changes),
  onTrap: () => void editor.recover().catch(() => {}),
})

const root = document.getElementById('root')
if (root === null) throw new Error('#root が無い')
createRoot(root).render(
  <StrictMode>
    <App editor={editor} player={player} viewRef={viewRef} />
  </StrictMode>,
)
