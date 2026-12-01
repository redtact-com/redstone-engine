/**
 * 画面: 編集は真上の 2D (左クリックで置く・右クリックで消す)、「開始」で 3D にしてレバー・ボタン・リピーターを押す。
 *
 * - IsometricView は 1 つだけ置き、`topDown` を切り替える (資源を作り直さない。外さない・key も替えない)
 * - 編集の間は設計図の盤面を `board` の props で渡す。開始には設計図 (手の列と盤面。`editor.design`) を渡し、再生器が同じ手を
 *   新しい世界へ入れ直してから動かす (design.ts)。動かす間は開始の盤面 (`opened`) を渡したままにし、変化は再生器が
 *   `viewRef.applyChanges` へ同期で渡す (main.tsx)
 * - 押せる物は状態表の振る舞いが `Lever`・`Button`・`Repeater` の状態だけ (`pickRoleOf`)。`preloadNames` は最初から渡す
 * - 向きのある道具 (レバー・ボタン・リピーター) は、置く前に棚の「向き」(`btn-orientation`) か R キーで向きを回す (#28 の決め事 5)。
 *   向きは道具ごとに覚え、今の向きを棚に出す。矢印は真上の 2D での向き (北が画面の上。x が右・z が下)。
 *   リピーターの名前と矢印は**信号の流れる向き** (出力側) で、blockstate の facing (入力側。V07 §2.1・§3.1) とは逆になる。
 *   `data-face` と `data-facing` は blockstate の値のまま (リピーターに face は無いので、`data-face` も付かない)。
 *   R は編集の間だけ受け、Ctrl・Alt・Meta つき (再読み込みほか) と、押したままの繰り返しは受けない
 * - 編集で、置いてあるリピーターを同じ道具・同じ向きで押すと、遅延が回る (#28 の決め事 4)。1 回の押しで回すのは押し始めのマスの
 *   1 回だけで、押し始めかは描く側 (`onBlockClick` の `start`) が知らせる。ここでは見分けない (editor.ts が使う)
 * - 開始が準備を待つ間 (starting) も「編集に戻る」を出し、待っている開始を取り消せる。盤面を押されたら理由を状態の行に出す
 * - ボタンと tick の表示に data-testid、エンジンの準備と状態コードに data 属性を付ける (7 本目の e2e が使う)
 * - 状態の行の場所は、文の長さによらず 1 行分。文は折り返し、1 行に収まらない分は上 (canvas の下の端) へ重ねて、全部出す。
 *   重なった所の押しは canvas に届く。場所ごと増やすと、幅の狭い画面では 1 回押すたびに canvas の高さが変わり、盤面が約 1 マスずれて、
 *   同じ点の次の押しが隣のマスに入る。隠すと、断りの理由や落ちた物の後ろが、スマホの縦の幅では読めない (#36 の見直し)
 * - 画面の流れは redstone-sim の app/src/EditorPage.tsx を参考にした (編集は 2D・動かす時は 3D・開始・連続 100 ms・編集に戻る)
 */

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import type * as React from 'react'
import {
  EDIT_Y, TOOLS, defaultOrientation, nextOrientation,
  type Facing, type Orientation, type PickRoleFn, type PlaceTool, type Pos3, type Tool,
} from '@redstone-engine/board'
import type { StateTable } from '@redstone-engine/engine-js'
import { IsometricView, pickRoleFrom, type IsometricViewHandle } from '@redstone-engine/view-3d'
import { PRELOAD_NAMES } from './bridge'
import { TOOL_LABELS, arrowSideOf, orientationLabel, type Editor, type EngineState } from './editor'
import type { Player } from './player'

/** 非公式の一文 (docs/ip-policy.md §3。tools/ip-hygiene.test.ts が、この文が apps/web にあることを見る) */
export const DISCLAIMER = '非公式。Mojang / Microsoft とは無関係'

const ENGINE_LABELS: Readonly<Record<EngineState, string>> = { loading: '読み込み中', ready: '準備済み', failed: '失敗' }

/** 向きの矢印 (真上の 2D で、北が画面の上。どの側へ向けるかは `arrowSideOf`) */
const FACING_ARROWS: Readonly<Record<Facing, string>> = { north: '↑', east: '→', south: '↓', west: '←' }

/** R キーで回すか (修飾つき・繰り返し・文字を打つ所への入力は受けない) */
function isRotateKey(e: KeyboardEvent): boolean {
  if (e.key !== 'r' && e.key !== 'R') return false
  if (e.ctrlKey || e.metaKey || e.altKey || e.repeat || e.isComposing) return false
  const t = e.target
  return !(t instanceof HTMLElement && (t.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName)))
}

/**
 * 押せる物 (動かす時の 3D)。状態表の振る舞いが `Lever`・`Button`・`Repeater` の状態だけを target にし、残りは描く側の素通りの一覧で分ける。
 * ボタンは押している間も target のまま (押しても何もしない。V09 §4.2)。リピーターは押すと遅延が回り、入っていてもロックされていても
 * 回る (V07 §4.14)。描く側の素通りの一覧にもリピーターがあるが、押せる物を先に見るので target になる。
 * 板の上の空中が奥のレバーやボタンを隠さないように、描く側が、リピーターを絵の高さで先に試す (view-3d の `pickTarget`)。
 * ダストの use (十字 ⇔ 点。V06 §4.16) はわざと外す (PR #12 の「後で」)
 */
export function pickRoleOf(states: StateTable): PickRoleFn {
  return pickRoleFrom(state => {
    const id = states.id(state)
    if (id === undefined) return false
    const behavior = states.block(id).behavior
    return behavior === 'Lever' || behavior === 'Button' || behavior === 'Repeater'
  })
}

export interface AppProps {
  readonly editor: Editor
  readonly player: Player
  readonly viewRef: React.MutableRefObject<IsometricViewHandle | null>
}

export function App({ editor, player, viewRef }: AppProps) {
  const ed = useSyncExternalStore(editor.subscribe, editor.getSnapshot)
  const pl = useSyncExternalStore(player.subscribe, player.getSnapshot)
  const [tool, setTool] = useState<Tool>('dust')
  // 道具ごとの、選んだ向き (選んでいなければ候補の先頭)
  const [chosen, setChosen] = useState<Readonly<Partial<Record<PlaceTool, Orientation>>>>({})
  const orientation = tool === 'eraser' ? null : (chosen[tool] ?? defaultOrientation(tool))
  const arrowSide = orientation === null ? null : arrowSideOf(orientation)

  const running = pl.phase === 'paused' || pl.phase === 'playing'
  const board = running && pl.opened !== null ? pl.opened : ed.board
  const pickRole = useMemo(() => (ed.states === null ? undefined : pickRoleOf(ed.states)), [ed.states])

  const onBlockClick = useCallback(
    ([x, y, z]: Pos3, button: 'left' | 'right', start: boolean) => {
      if (running) {
        // 3D は押せる物 (レバー・ボタン・リピーター) に当たった時だけ呼ばれる
        if (button === 'left') player.use(x, y, z)
        return
      }
      if (pl.phase === 'starting') player.notifyBusy()
      else if (button === 'right') editor.edit('eraser', x, y, z)
      else editor.edit(tool, x, y, z, orientation, start)
    },
    [running, pl.phase, tool, orientation, editor, player],
  )

  /** 今の道具の向きを 1 つ回す (向きを持たない道具では何もしない) */
  const rotate = useCallback(() => {
    if (tool === 'eraser') return
    setChosen(prev => {
      const current = prev[tool] ?? defaultOrientation(tool)
      return current === null ? prev : { ...prev, [tool]: nextOrientation(tool, current) }
    })
  }, [tool])

  // R キー (編集の間だけ)
  useEffect(() => {
    if (running) return
    const onKey = (e: KeyboardEvent) => {
      if (!isRotateKey(e)) return
      e.preventDefault()
      rotate()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [running, rotate])

  const onStart = useCallback(() => {
    void player.start(editor.design)
  }, [editor, player])

  // 編集の間は、再生器が残した理由 (開始を断った・trap) があれば先に出す
  const message = pl.phase === 'idle' ? [pl.message, ed.message].filter(m => m !== '').join(' / ') : pl.message
  const status = running ? pl.status : ed.status

  return (
    <div
      data-mode={running ? 'run' : 'edit'}
      data-player={pl.phase}
      data-engine-state={ed.engine}
      data-engine-status={status}
      style={{ display: 'flex', flexDirection: 'column', height: '100%' }}
    >
      <header style={bar}>
        <strong style={{ fontSize: 15 }}>redstone-engine</strong>
        <span data-testid="disclaimer" style={{ color: '#a3a3a3', fontSize: 12 }}>{DISCLAIMER}</span>
      </header>

      <div style={bar}>
        {running ? (
          <>
            <button data-testid="btn-edit" onClick={() => player.stop()}>編集に戻る</button>
            <span data-testid="tick-counter" style={tickStyle}>tick {pl.tick}</span>
            <button data-testid="btn-step" onClick={() => player.step()} disabled={pl.phase !== 'paused'}>+1 tick</button>
            <button data-testid="btn-play" onClick={() => player.play()} disabled={pl.phase !== 'paused'}>連続</button>
            <button data-testid="btn-pause" onClick={() => player.pause()} disabled={pl.phase !== 'playing'}>止める</button>
          </>
        ) : (
          <>
            {TOOLS.map(t => (
              <button
                key={t}
                data-testid={`tool-${t}`}
                aria-pressed={tool === t}
                onClick={() => setTool(t)}
                style={tool === t ? selected : undefined}
              >
                {TOOL_LABELS[t]}
              </button>
            ))}
            {orientation !== null && (
              <button
                data-testid="btn-orientation"
                data-face={orientation.face}
                data-facing={orientation.facing}
                title={orientation.face === undefined ? '信号の流れる向きを回す (R)' : '向きを回す (R)'}
                onClick={rotate}
              >
                向き (R): {orientationLabel(orientation)}{arrowSide === null ? '' : ` ${FACING_ARROWS[arrowSide]}`}
              </button>
            )}
            <span style={{ flex: 1 }} />
            {ed.engine === 'failed' && (
              <button data-testid="btn-retry" onClick={() => void editor.recover().catch(() => {})}>読み直す</button>
            )}
            {pl.phase === 'starting' && (
              // 待っている開始を取り消す (player.stop)
              <button data-testid="btn-edit" onClick={() => player.stop()}>編集に戻る</button>
            )}
            <button data-testid="btn-start" onClick={onStart} disabled={pl.phase === 'starting'}>
              {pl.phase === 'starting' ? '準備を待っている' : '開始'}
            </button>
          </>
        )}
      </div>

      <main style={{ flex: 1, minHeight: 0, position: 'relative' }}>
        <IsometricView
          board={board}
          preloadNames={PRELOAD_NAMES}
          pickRole={pickRole}
          topDown={!running}
          placementY={EDIT_Y}
          onBlockClick={onBlockClick}
          viewRef={viewRef}
          frameLoop="demand"
        />
      </main>

      <footer data-testid="status-line" style={statusBar}>
        <div data-testid="status-text" style={statusText}>
          <span data-testid="engine-state" style={{ marginRight: 8 }}>エンジン: {ENGINE_LABELS[ed.engine]}</span>
          <span data-testid="status-message">{message}</span>
        </div>
      </footer>
    </div>
  )
}

const bar: React.CSSProperties = {
  display: 'flex', alignItems: 'center', gap: 8, padding: '6px 10px',
  background: '#26262a', borderBottom: '1px solid #3a3a40', flexWrap: 'wrap',
}
const selected: React.CSSProperties = { background: '#3d6a3d', borderColor: '#6aa06a' }
/** 状態の行の場所。いつも 1 行分 (下の文の 1 行の高さ 12 × 1.5 = 18 + 上下の余白 6 ずつ) */
const statusBar: React.CSSProperties = { position: 'relative', flexShrink: 0, height: 30, background: bar.background }
/**
 * 状態の行の文。場所の下の端から上へ伸びる (高さは場所に効かない)。押しは下の canvas に通す。
 * 行の高さは字の大きさの 1.5 倍 (px で決めると、ブラウザの「最小の字の大きさ」で字だけが大きくなり、折り返した行が重なる)
 */
const statusText: React.CSSProperties = {
  position: 'absolute', left: 0, right: 0, bottom: 0, padding: '6px 10px', fontSize: 12, lineHeight: 1.5,
  background: bar.background, color: '#c4c4c4', overflowWrap: 'anywhere', pointerEvents: 'none',
}
const tickStyle: React.CSSProperties = { fontVariantNumeric: 'tabular-nums', minWidth: 80, color: '#ffb340' }
