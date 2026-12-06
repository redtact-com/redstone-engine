/**
 * 道具: レバー・ボタン・ダスト・リピーター・レッドストーンブロック・ランプ・石・消しゴム。置く道具は、エンジンの置く入力 (#13) へ渡す
 * 「置きたい状態」を作る。
 *
 * 置きたい状態は、プロパティを全部書いた `StateTable.name` の形 (名前順・`minecraft:` なし) の文字列にする。
 * 置いた後の本当の状態 (ダストの形と power・ランプの lit) はエンジンが置く時に決め、盤面は返った変化で直す。
 * 置き換えの手順 (壊す → 置く) とエンジンの呼び出しは、アプリの編集の流れ (#15) が持つ。
 *
 * 向きのある道具 (レバー・ボタン・リピーター) は、置く前に向きを選ぶ (#28 の決め事 5。棚の「向き」と R で回す)。
 * 押した面と見ている向きから向きを決める形 (V09 §4.1 の候補の順・V07 §4.13) は持たない。呼び手が選んだ向きを要求に書き、
 * 支えがあるかはエンジンが確かめる (支えの無い向きには置かれない)。
 *
 * リピーターの遅延は、置く前には選ばない。置いてから、同じ道具で押して回す (#28 の決め事 4。アプリの編集の流れが「使う」を入れる)。
 */

import { blockNameOf, isEmptyState, propOf } from './board'

/** 道具の種類 */
export type Tool = 'lever' | 'button' | 'dust' | 'repeater' | 'redstone_block' | 'lamp' | 'stone' | 'eraser'

/** 置く道具 (消しゴムのほか) */
export type PlaceTool = Exclude<Tool, 'eraser'>

/**
 * 道具の並び (道具の棚に出す順)。レッドストーンブロックはリピーターの後 (#71。開いた直後に棚に見える道具の数が、足す前と同じ)
 */
export const TOOLS: readonly Tool[] = Object.freeze(['lever', 'button', 'dust', 'repeater', 'redstone_block', 'lamp', 'stone', 'eraser'] as const)

/** 水平の向き (blockstate の facing の値) */
export type Facing = 'north' | 'east' | 'south' | 'west'

/**
 * 取り付け (blockstate の face の値)。天井付け (ceiling) は持たない。編集する段は y=1 の 1 つだけで、
 * 上 (y=2) に支えを置けないので、天井付けはいつも置けない
 */
export type Face = 'floor' | 'wall'

/**
 * 面に付く素子 (レバーとボタン) の、置く前に選ぶ向き (V09 §3.1 の face と facing)。
 * - 床置き (floor): 支えは真下。facing は置いた人が見ている水平の向きで、取り付けにも信号にも効かない
 * - 壁付き (wall): 支えは facing の逆側の隣。facing は支えから離れる向き (facing=north なら、支えは南の隣)
 */
export interface AttachedOrientation {
  readonly face: Face
  readonly facing: Facing
}

/**
 * リピーターの、置く前に選ぶ向き。blockstate の facing だけで、face は無い (V07 §3.1)。支え (足場) はいつも真下 (V07 §3.3)。
 * **facing は入力側 (後ろ) の向き**で、信号は facing の逆へ流れる (V07 §2.1・§7.1)。流れる向きは `outputSideOf` で引く
 */
export interface DiodeOrientation {
  readonly face?: undefined
  readonly facing: Facing
}

/** 置く前に選ぶ向き。面に付く素子か、リピーターか (face の有無で見分ける) */
export type Orientation = AttachedOrientation | DiodeOrientation

const orientation = (face: Face, facing: Facing): AttachedOrientation => Object.freeze({ face, facing })

/**
 * レバーとボタンの向きの候補 (同じ候補を使う)。並びは棚の「向き」と R で回す順 (床 → 壁の北 → 東 → 南 → 西 → 床)。
 *
 * 床置きの facing は north だけにする。床置きの取り付けの向きは facing によらず上で、支え (真下) を強充電する向きも
 * facing によらない (V09 §3.1・§4.1)。ダストの接続も facing によらない (レバーは信号源なので、4 方向とも接続先になる。
 * V06 §4.1)。信号と更新のうち facing を使うのは、実験的レッドストーンが有効な時の更新の向き (Orientation) だけ
 * (V09 §4.1) なので、実験的レッドストーンを使わない世界では north に決めてよい。fixture の lever-wire-lamp と同じ文字列になる。
 * ボタンは、置いた時の状態の決め方と取り付けがレバーと同じ親の物で、信号の出し方もレバーと同じ (V09 §4.1・§4.2)。
 * ダストの接続も同じ (信号源。V06 §4.1) なので、候補も、床置きを north だけにする理由もレバーと同じ。
 * fixture の stone-button と同じ文字列になる
 */
const ATTACHED_ORIENTATIONS: readonly AttachedOrientation[] = Object.freeze([
  orientation('floor', 'north'),
  orientation('wall', 'north'),
  orientation('wall', 'east'),
  orientation('wall', 'south'),
  orientation('wall', 'west'),
])

/**
 * リピーターの向きの候補。並びは棚の「向き」と R で回す順で、**信号の流れる向き**が 東 → 南 → 西 → 北 (時計回り。レバーの壁付きと同じ回り方)。
 * facing は入力側なので、その逆 (西 → 北 → 東 → 南) を書く (V07 §2.1)。
 * 最初は東へ流す facing=west。conformance の fixture のリピーターの多くがこの向きで、同じ文字列になる
 */
const DIODE_ORIENTATIONS: readonly DiodeOrientation[] = Object.freeze(
  (['west', 'north', 'east', 'south'] as const).map(facing => Object.freeze({ facing })),
)

/** 道具ごとの向きの候補 (並びは回す順)。向きを持たない道具は空 */
export const ORIENTATIONS: Readonly<Record<PlaceTool, readonly Orientation[]>> = Object.freeze({
  lever: ATTACHED_ORIENTATIONS,
  button: ATTACHED_ORIENTATIONS,
  dust: Object.freeze([]),
  repeater: DIODE_ORIENTATIONS,
  redstone_block: Object.freeze([]),
  lamp: Object.freeze([]),
  stone: Object.freeze([]),
})

/** 候補の中の番号。候補に無ければ RangeError (黙って先頭にしない) */
function indexOf(tool: PlaceTool, o: Orientation): number {
  const i = ORIENTATIONS[tool].findIndex(c => c.face === o.face && c.facing === o.facing)
  if (i < 0) throw new RangeError(`${tool} の向きの候補に無い: ${o.face === undefined ? '' : `face=${o.face},`}facing=${o.facing}`)
  return i
}

/** 最初の向き (候補の先頭)。向きを持たない道具は null */
export function defaultOrientation(tool: PlaceTool): Orientation | null {
  return ORIENTATIONS[tool][0] ?? null
}

/** 次の向き (候補を 1 つ進め、最後の次は先頭)。向きを持たない道具と、候補に無い向きは RangeError */
export function nextOrientation(tool: PlaceTool, current: Orientation): Orientation {
  const list = ORIENTATIONS[tool]
  return list[(indexOf(tool, current) + 1) % list.length]
}

/** 逆の向き */
const OPPOSITE: Readonly<Record<Facing, Facing>> = Object.freeze({ north: 'south', east: 'west', south: 'north', west: 'east' })

/**
 * 支えのある側 (置いた素子から見た向き)。床置きは真下 (down)、壁付きは facing の逆 (V09 §3.1。
 * FaceAttachedHorizontalDirectionalBlock.getConnectedDirection の逆向き)、リピーターは真下 (V07 §3.3)。
 * 状態の行で、置けなかった理由を言うのに使う。支えが頑丈かは見ない (確かめるのはエンジン)
 */
export function supportSideOf(o: Orientation): 'down' | Facing {
  return o.face === 'wall' ? OPPOSITE[o.facing] : 'down'
}

/**
 * リピーターの信号の流れる向き (出力側)。**facing の逆**。blockstate の facing は入力側 (後ろ) を指し、出力は facing の逆側に出る
 * (V07 §2.1・§3.1・§7.1)。棚の名前と矢印・状態の行は、facing でなくこれで出す
 */
export function outputSideOf(o: DiodeOrientation): Facing {
  return OPPOSITE[o.facing]
}

/** リピーターの遅延 (blockstate の delay の文字。1〜4 で、遅延は delay × 2 gt。V07 §3.1)。無ければ undefined。状態の行に出すのに使う */
export function delayOf(state: string): string | undefined {
  return propOf(state, 'delay')
}

/**
 * 置きたい状態。
 *
 * - レバー: 選んだ face と facing・切。プロパティは face・facing・powered (V09 §3.1。既定は壁の north)。
 *   向きを省けば候補の先頭 (床置きの north)。エンジンは face と facing を要求のまま使い、powered を偽にする (V09 §4.1)
 * - ボタン: 石のボタン。選んだ face と facing・押されていない。プロパティも、向きを省いた時と、エンジンが要求をどう使うかも
 *   レバーと同じ (V09 §3.1・§4.1・§4.2)。押されたままでいる長さは石の 20 gt (V09 §3.3)。
 *   樫のボタン (30 gt) は状態表にあるが、棚には出さない
 * - ダスト: 既定の状態 (4 方向とも none・power 0。V06 §3.1)。置いた時の形は周りから決まり、power は 0 (V06 §4.4)
 * - リピーター: 選んだ facing (入力側。V07 §3.1)。向きを省けば候補の先頭 (東へ流す facing=west)。プロパティは
 *   delay・facing・locked・powered (V07 §3.1)。エンジンは facing だけを要求のまま使う。locked はその場の側面で決まり、
 *   powered は偽 (V07 §4.13)、delay は 1 (メモにはまだ無い仮置き。rse-blocks-diode の placement_state の注)。
 *   だから、要求にはいつも delay=1・locked=false・powered=false を書く
 * - レッドストーンブロック: プロパティを持たない。状態は 1 つで、エンジンはそれを置く。向きに関係なく弱い 15 を出し、強い信号は出さない
 *   (V08 §4.3.1)。置くと、隣のダストとランプはその場で変わる (書き込みの連鎖。V08 §4.3.2・V11 §4.1)
 * - ランプ: 既定の状態 (lit=false)。置いた時の lit は、受電しているかで決まる (V11 §4.1)
 * - 石: プロパティを持たない材料。状態は 1 つで、エンジンはそれを置く (V11 §4.1)。満杯の立方体なので、
 *   どの面も頑丈で、壁付きのレバーとボタンの支えになる
 *
 * 向きを持たない道具に向きを渡した時と、候補に無い向き (天井付け・床置きの north のほか・face のあるリピーター) は RangeError
 */
export function placeState(tool: PlaceTool, o?: Orientation | null): string {
  switch (tool) {
    case 'lever':
    case 'button': {
      const { face, facing } = o ?? ATTACHED_ORIENTATIONS[0]
      indexOf(tool, { face, facing })
      return `${ATTACHED_NAMES[tool]}[face=${face},facing=${facing},powered=false]`
    }
    case 'repeater': {
      const chosen = o ?? DIODE_ORIENTATIONS[0]
      indexOf(tool, chosen)
      return `repeater[delay=1,facing=${chosen.facing},locked=false,powered=false]`
    }
    case 'dust':
    case 'redstone_block':
    case 'lamp':
    case 'stone':
      if (o !== undefined && o !== null) throw new RangeError(`${tool} は向きを持たない`)
      return FIXED_STATES[tool]
  }
}

/** 向きのある道具のブロックの名前 (プロパティは face・facing・powered。V09 §3.1) */
const ATTACHED_NAMES: Readonly<Record<'lever' | 'button', string>> = Object.freeze({ lever: 'lever', button: 'stone_button' })

/** 向きを持たない道具の置きたい状態 */
const FIXED_STATES: Readonly<Record<'dust' | 'redstone_block' | 'lamp' | 'stone', string>> = Object.freeze({
  dust: 'redstone_wire[east=none,north=none,power=0,south=none,west=none]',
  redstone_block: 'redstone_block',
  lamp: 'redstone_lamp[lit=false]',
  stone: 'stone',
})

/**
 * 同じブロックか。ブロックの名前 (`minecraft:` とプロパティを外した物) で比べる。
 * 何も無いマス (undefined・air・cave_air・void_air) どうしも同じとする。
 *
 * ダストは周りとの形で文字列が変わるので、文字列で比べると、ダストの道具でなぞるたびに置き直してしまう。
 * 名前で比べれば、形の違うダストどうしは同じになる。向き (face・facing) の違うレバーどうし・ボタンどうしと、向きか遅延の違う
 * リピーターどうしも同じになる (向きまで比べるのは `isSamePlacement`)
 */
export function isSameBlock(a: string | undefined, b: string | undefined): boolean {
  const nameOf = (s: string | undefined) => (s === undefined || isEmptyState(s) ? null : blockNameOf(s))
  return nameOf(a) === nameOf(b)
}

/** 向きのプロパティ (置く前に選ぶ物) */
const ORIENTATION_KEYS = ['face', 'facing'] as const

/**
 * 置き直さずに済むか: 同じブロック (`isSameBlock`) で、置きたい状態が持つ向きのプロパティ (face・facing) も同じ。
 * 向きを持たないブロック (ダスト・レッドストーンブロック・ランプ・石) は名前だけで比べる。入っているかほかの値 (レバーとボタンの powered・
 * ダストの形と power・ランプの lit・リピーターの delay と locked と powered) は比べない (置いた後の値はエンジンが決める)。
 *
 * 編集の流れは、これが偽のマスを置き換える (壊す → 置く)。だから違う向きを選んでレバーやボタンやリピーターを押すと、その向きに
 * 置き直す。真のマスは、リピーターなら「使う」で遅延を回し (#28 の決め事 4)、ほかの素子なら何もしない
 */
export function isSamePlacement(here: string | undefined, wanted: string | undefined): boolean {
  if (!isSameBlock(here, wanted)) return false
  if (here === undefined || wanted === undefined) return true
  return ORIENTATION_KEYS.every(k => propOf(wanted, k) === undefined || propOf(here, k) === propOf(wanted, k))
}
