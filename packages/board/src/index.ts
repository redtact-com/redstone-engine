/**
 * board: 盤面の型と、盤面の値の操作。エンジンにも描く側にも依らない (依存は無し。docs/architecture.md §1)。
 *
 * ```ts
 * let board = createBoard()                    // y=0 に石の床 256 マス (エンジンへも読み込む)
 * const cells = cellsToLoad(board)             // 決まった順。state は StateTable.name の形の文字列
 *
 * // 置く: 編集できるマスで、同じ置き方 (ブロックと向き) が無ければ、置きたい状態をエンジンの置く入力へ渡す
 * // (同じ置き方のリピーターなら、「使う」で遅延を回す。#28 の決め事 4)
 * let o = defaultOrientation('lever')          // 床置き。棚の「向き」と R で o = nextOrientation('lever', o)
 * const wanted = placeState('lever', o)        // 'lever[face=floor,facing=north,powered=false]'
 * if (isEditable(x, y, z) && !isSamePlacement(board.blocks.get(cellKey(x, y, z)), wanted)) {
 *   // エンジンを呼び、変化の窓を読み切って list にする (アプリの編集の流れ。#15)
 *   board = applyChanges(board, list)          // 変わらなければ同じ参照が返る
 * }
 * ```
 *
 * - ダストの形・点灯・電力を計算しない。置いた時の状態はエンジンの置く入力 (#13) が決める
 * - 支えがあるかを確かめない。選んだ向き (face・facing) を要求に書くだけで、支えの無い向きはエンジンが断る (V09 §4.1)
 * - エンジンを呼ぶ編集の流れ・マスを選ぶ操作・保存・回路ファイルの読み書きは持たない
 * - 書き出す名前は下の一覧に固定する (`export *` を使わない。test/guard.test.ts が見張る)
 */

export type { Board, BoardBounds, CellChange, PickRole, PickRoleFn, Pos3 } from './types'

export {
  BOARD_BOUNDS, EDIT_Y, FLOOR_STATE, FLOOR_Y,
  applyChanges, blockNamesOf, cellKey, cellsToLoad, createBoard, isAllOff, isEditable,
} from './board'

export {
  ORIENTATIONS, TOOLS,
  defaultOrientation, delayOf, isSameBlock, isSamePlacement, nextOrientation, outputSideOf, placeState, supportSideOf,
} from './tools'
export type { AttachedOrientation, DiodeOrientation, Face, Facing, Orientation, PlaceTool, Tool } from './tools'
