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
 * - 重い手順を入れ直す前に譲る間 (rebuilding。#71) は、開始のボタンを押せない「入れ直している」にするだけ (棚の形は替えない)
 * - ボタンと tick の表示に data-testid、エンジンの準備と状態コードに data 属性を付ける (7 本目の e2e が使う)
 * - 棚 (編集の間の、道具・向き・開始の行) は折り返さない 1 行 (#50)。道具や向きを替えても、棚の高さも canvas の場所も変わらない。
 *   道具だけを横に動く箱に入れ、向きの場所 (いつも 92 px 以上) と開始の組は右に固定する。行の高さは字の大きさの比で決め、
 *   書体に任せない。箱は、押した道具・キーボードで来た道具・箱の幅が変わった時の選んだ道具を、端の覆いに掛からない所まで動かす。
 *   端で切れている道具がある側には、続きの印を出す
 * - 状態の行の場所は、文の長さによらず 1 行分。文は折り返し、1 行に収まらない分は上 (canvas の下の端) へ重ねて、全部出す。
 *   重なった所の押しは canvas に届く。場所ごと増やすと、幅の狭い画面では 1 回押すたびに canvas の高さが変わり、盤面が約 1 マスずれて、
 *   同じ点の次の押しが隣のマスに入る。隠すと、断りの理由や落ちた物の後ろが、スマホの縦の幅では読めない (#36 の見直し)
 * - 画面の流れは redstone-sim の app/src/EditorPage.tsx を参考にした (編集は 2D・動かす時は 3D・開始・連続 100 ms・編集に戻る)
 */

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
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

/**
 * 道具を、箱の端の覆いに掛からない所まで動かす (箱の scroll-padding の内側へ。全部見えていれば動かさない)。
 * 覆いの内側に一部でも入っている物は、ブラウザはフォーカスや押しで動かさない (覆いの下だけに見えている物は、
 * Chromium がフォーカスで真ん中へ動かす) ので、自分で呼ぶ
 */
const reveal = (e: Element | null) => e?.scrollIntoView({ block: 'nearest', inline: 'nearest' })

/**
 * 箱の幅が変わった時に、選んだ道具を覆いの内側へ動かす (入らない道具は左の端をそろえる)。
 * scrollIntoView を使わないのは、Chromium が Tab の出発点をその道具へ移すため (開いた直後の Tab が、選んだ道具の次へ行く)
 */
function keepInside(box: HTMLElement, tool: Element | null): void {
  if (tool === null) return
  const b = box.getBoundingClientRect()
  const t = tool.getBoundingClientRect()
  const left = t.left - (b.left + TOOLS_LEFT)
  const right = t.right - (b.right - TOOLS_RIGHT)
  if (left < 0 || t.width > b.width - TOOLS_LEFT - TOOLS_RIGHT) box.scrollLeft += left
  else if (right > 0) box.scrollLeft += right
}

/**
 * 道具の箱の上の縦の wheel を、横の動きに替える (スクロールバーを隠すので、マウスだけでも動かせるように)。
 * Ctrl (拡大)・Shift (ブラウザが横に替える) が押されている時と、横の成分がある時 (タッチパッドのなぞり) は、ブラウザに任せる
 */
function wheelSideways(e: React.WheelEvent<HTMLDivElement>): void {
  if (e.ctrlKey || e.shiftKey || e.deltaX !== 0) return
  // deltaMode 0 は px。行・頁の単位 (1・2) は、1 つを 16 px にする
  e.currentTarget.scrollLeft += e.deltaMode === 0 ? e.deltaY : e.deltaY * 16
}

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
      if (pl.phase === 'starting' || pl.phase === 'rebuilding') player.notifyBusy()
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

  // 道具の箱 (編集の間だけある) と、端で切れている道具がある側 (続きの印を出す側)
  const toolsRef = useRef<HTMLDivElement | null>(null)
  const [cutLeft, setCutLeft] = useState(false)
  const [cutRight, setCutRight] = useState(false)
  const lookEnds = useCallback(() => {
    const box = toolsRef.current
    if (box === null) return
    setCutLeft(box.scrollLeft > TOOLS_LEFT)
    setCutRight(box.scrollWidth - box.clientWidth - box.scrollLeft > TOOLS_RIGHT)
  }, [])
  // 箱の幅が変わった時 (画面の回転・編集に戻って箱ができ直した時) は、選んだ道具を見える所へ動かし、印を見直す。
  // 箱は動かす間は外れるので、running が替わるたびに張り直す。描くたびには張り直さない (張った直後の知らせで、
  // wheel や指で動かした箱が、選んだ道具の所へ戻ってしまう)
  useEffect(() => {
    const box = toolsRef.current
    if (box === null) return
    const ro = new ResizeObserver(() => {
      keepInside(box, box.querySelector('[aria-pressed="true"]'))
      lookEnds()
    })
    ro.observe(box)
    return () => ro.disconnect()
  }, [running, lookEnds])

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

      <div style={running ? runBar : shelf}>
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
            <div style={toolsWrap}>
              <div
                ref={toolsRef}
                role="group"
                aria-label="道具"
                tabIndex={-1}
                onScroll={lookEnds}
                // マウスの押しで来たフォーカスでは動かさない (押している間に動くと、離した所が別の道具になって押しが消える)
                onFocus={e => { if (e.target.matches(':focus-visible')) reveal(e.target) }}
                onWheel={wheelSideways}
                style={tools}
              >
                {TOOLS.map(t => (
                  <button
                    key={t}
                    data-testid={`tool-${t}`}
                    aria-pressed={tool === t}
                    onClick={e => {
                      setTool(t)
                      reveal(e.currentTarget)
                    }}
                    style={tool === t ? selected : undefined}
                  >
                    {TOOL_LABELS[t]}
                  </button>
                ))}
                <span aria-hidden style={toolsEnd} />
              </div>
              <span aria-hidden style={fade} />
              {cutLeft && (
                <span aria-hidden data-more="left" style={{ ...mark, left: 0 }}>
                  <span style={{ ...chevron, transform: 'rotate(225deg)', marginLeft: 3 }} />
                </span>
              )}
              {cutRight && (
                <span aria-hidden data-more="right" style={{ ...mark, right: 0 }}>
                  <span style={{ ...chevron, transform: 'rotate(45deg)', marginRight: 3 }} />
                </span>
              )}
            </div>
            {orientation === null ? (
              // 向きの無い道具 (消しゴム) でも場所は空ける (道具を替えても、道具の箱と開始の場所が動かない)
              <span aria-hidden style={noOrientation} />
            ) : (
              <button
                data-testid="btn-orientation"
                data-face={orientation.face}
                data-facing={orientation.facing}
                title={orientation.face === undefined ? '信号の流れる向きを回す (R)' : '向きを回す (R)'}
                onClick={rotate}
                style={orientationButton}
              >
                <span style={orientationLine}>
                  <span style={keep}>向き (R): </span>
                  <span style={orientationName}>
                    <span style={ellipsis}>{orientationLabel(orientation)}</span>
                    {arrowSide !== null && <span style={keep}>{` ${FACING_ARROWS[arrowSide]}`}</span>}
                  </span>
                </span>
              </button>
            )}
            <div style={pl.phase === 'starting' ? shelfEndWaiting : shelfEnd}>
              {ed.engine === 'failed' && (
                <button data-testid="btn-retry" onClick={() => void editor.recover().catch(() => {})}>読み直す</button>
              )}
              {pl.phase === 'starting' && (
                // 待っている開始を取り消す (player.stop)
                <button data-testid="btn-edit" onClick={() => player.stop()}>編集に戻る</button>
              )}
              {/* 重い手順を入れ直す前に譲る間 (rebuilding) は、押せない「入れ直している」にするだけ。編集に戻るは出さず、棚の形も替えない (#71) */}
              <button
                data-testid="btn-start"
                onClick={onStart}
                disabled={pl.phase === 'starting' || pl.phase === 'rebuilding'}
                style={ellipsis}
              >
                {pl.phase === 'starting' ? '準備を待っている' : pl.phase === 'rebuilding' ? '入れ直している' : '開始'}
              </button>
            </div>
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

// ── 棚 (#50) ──────────────────────────────────────────────────────────────

/**
 * 棚と動かす時の行の、行の高さ (字の 13 px で 17 px。ボタン 27・棚 40)。字の大きさの比で決め、書体に任せない
 * (normal では、1 字でも別の書体 (矢印・書体に無い字) で描かれると、その書体の高さで行が伸びる)。
 * px で書かないのは、ブラウザの「最小の字の大きさ」を上げた時に、字が切れずに行が伸びるように (状態の行と同じ)。
 * 17/13 と書かないのは、WebKit が 16.98 に切り捨てて、棚が 39.984 px になるため
 */
const LINE = 1.308
/** 道具の箱の左の空き (箱の余白)・右の空き (列の終わりの空き 12 + 間 8)。端の覆いの幅と、動かす時に空ける幅 (scroll-padding) も同じ */
const TOOLS_LEFT = 10
const TOOLS_RIGHT = 20
/** 向きの場所の最小の幅 (狭い幅でも、名前の頭と矢印が見える。Android の書体で「壁付き… ↑」) */
const ORIENTATION_MIN = 92

/** 動かす時の行。折り返しは今のまま (横に動かすと、止めるが画面の外へ出る)。行の高さだけ棚とそろえる */
const runBar: React.CSSProperties = { ...bar, lineHeight: LINE }
/** 棚。折り返さない 1 行。上下の余白は道具の箱が持つ (箱の overflow が、道具のフォーカスの枠を切らないように) */
const shelf: React.CSSProperties = { ...runBar, flexWrap: 'nowrap', whiteSpace: 'nowrap', padding: '0 10px 0 0' }
/**
 * 道具の箱を包む入れ物 (端の覆いと印の位置の基準)。棚が狭い時に縮むのは、まずこれだけ (重み 1000000。1000 では、
 * 向きの名前と「準備を待っている」も 0.02 px ほど縮んで「…」が出た)。右の −8 は棚の間を打ち消す (箱の右の空き 20 が、
 * 消しゴムと向きの間になる)
 */
const toolsWrap: React.CSSProperties = { position: 'relative', display: 'flex', minWidth: 0, flex: '0 1000000 auto', marginRight: -8 }
/**
 * 道具の箱。横に動く (スクロールバーは隠す)。端まで動かした後に履歴の「戻る」へ流れない (overscroll-behavior-x。
 * 効くのは Chromium と Firefox)。縦のなぞりは頁に渡さない (頁がなぞりを取ると、引っ張って更新になりうる)。
 * 背景を塗るのは、覆いの下で棚と同じ色にするため。
 * 右の余白は 0 にして、列の終わりの空き (`toolsEnd`) で空ける。余白で空けると、WebKit は、あふれが余白より小さい時に
 * 「あふれなし」として動かせない (選んだ消しゴムが覆いに掛かったままになる)
 */
const tools: React.CSSProperties = {
  display: 'flex', gap: 8, padding: `6px 0 6px ${TOOLS_LEFT}px`, minWidth: 0, background: bar.background,
  overflowX: 'auto', overflowY: 'hidden', scrollbarWidth: 'none', overscrollBehaviorX: 'contain',
  touchAction: 'pan-x pinch-zoom', scrollPaddingInline: `${TOOLS_LEFT}px ${TOOLS_RIGHT}px`,
}
/**
 * 道具の列の終わりの空き (間 8 と合わせて 20)。flex-basis (`0 0 12px`) だけで書くと、WebKit と Firefox が箱の自然な幅に
 * 数えず、余りのある幅でも箱が 12 px 動く (CI の Chromium では見分けられない)
 */
const toolsEnd: React.CSSProperties = { flex: 'none', width: TOOLS_RIGHT - 8 }
/**
 * 端の覆い: 箱の左 10・右 20 を、棚の背景色から透明へぼかす (押しは通す)。mask にしないのは、箱が別の層に描かれ、
 * Windows で道具の字の LCD の描き方が外れて、細い灰色になるため
 */
const fade: React.CSSProperties = {
  position: 'absolute', inset: 0, pointerEvents: 'none',
  background: `linear-gradient(to right, ${bar.background}, transparent ${TOOLS_LEFT}px, transparent calc(100% - ${TOOLS_RIGHT}px), ${bar.background})`,
}
/**
 * 続きの印: 端で切れている道具がある側にだけ、覆いの上に 10 px の帯を重ね、枠線で「‹」「›」を描く (押しは通す)。
 * 覆いだけでは、スマホの幅で続きがほぼ見えない (開いた直後の右端のコントラスト比 1.5〜1.9)。字で描かないのは、
 * 書体によって 10 px をはみ出すため
 */
const mark: React.CSSProperties = {
  position: 'absolute', top: 0, bottom: 0, width: 10, display: 'grid', placeContent: 'center', pointerEvents: 'none', background: bar.background,
}
const chevron: React.CSSProperties = { width: 4, height: 4, borderTop: '2px solid #ededed', borderRight: '2px solid #ededed' }
/** 向きの無い道具で空ける場所 */
const noOrientation: React.CSSProperties = { flex: `0 0 ${ORIENTATION_MIN}px` }
/** 向きのボタン。92 px 以上で、余った幅の分だけ、中身の幅まで伸びる */
const orientationButton: React.CSSProperties = {
  display: 'flex', flex: `1 0 ${ORIENTATION_MIN}px`, minWidth: ORIENTATION_MIN, maxWidth: 'max-content', justifyContent: 'center',
}
/**
 * 向きの字の段。前置き「向き (R): 」と「名前 + 矢印」を、1 行の高さの、下から積む折り返しの箱に入れる。全部入る時は 1 段、
 * 入らない時は前置きが下の段へ折れて隠れる (切れ端も残らない)。高さを em でなく 1lh で書くのは、ブラウザの最小の字の
 * 大きさを上げても、ほかのボタンと同じ高さになるように (lh の無いブラウザは対象にしない)
 */
const orientationLine: React.CSSProperties = {
  display: 'flex', flexWrap: 'wrap-reverse', alignContent: 'flex-end', justifyContent: 'center', minWidth: 0, height: '1lh', overflow: 'hidden',
}
/** 名前 + 矢印。ボタンの幅を超えず、中で名前だけが縮む (矢印は縮まない) */
const orientationName: React.CSSProperties = { display: 'flex', flex: 'none', maxWidth: '100%' }
/** 縮まない字 (前置きの後・矢印の前の空白も残す) */
const keep: React.CSSProperties = { flex: 'none', whiteSpace: 'pre' }
/** 縮むと「…」になる字 (向きの名前・準備を待っている) */
const ellipsis: React.CSSProperties = { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'pre' }
/** 開始の組 (読み直す・編集に戻る・開始)。右に寄せ、縮まない */
const shelfEnd: React.CSSProperties = { display: 'flex', gap: 8, marginLeft: 'auto', flexShrink: 0 }
/** 準備を待つ間 (編集に戻るが増え、組が一番広い) だけは、道具の箱の次に縮む。縮むのは「準備を待っている」だけ */
const shelfEndWaiting: React.CSSProperties = { ...shelfEnd, flexShrink: 1, minWidth: 0 }

// ──────────────────────────────────────────────────────────────────────────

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
