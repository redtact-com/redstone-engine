//! 振る舞いの振り分けの口 (19 §2.4・docs/architecture.md §3)。
//!
//! 骨格は素子を知らない。素子のフックは、この trait の関連関数として呼ぶ。
//! 実装は rse-engine に 1 つだけあり、状態の `Behavior` を match して族の関数を呼ぶ。
//! 呼び出しはジェネリクスで静的に決まるので、間接呼び出しは無い。
//!
//! フックは `&mut Level` の全体を受け、再入してよい (フックの中から書き込み・更新・予約を頼める)。
//! フックを呼ぶ条件と順は骨格が持つ。素子の側に置かない (V04 §7.3)。
//!
//! 既定の実装は置かない。振り分けの抜けを、実装する側のコンパイルで見つけるためである。
//! 例外は [`Rules::is_signal_source`] だけで、表の値を返す。

use crate::be::BlockEntity;
use crate::level::Level;
use crate::set_block::UpdateFlags;
use crate::state::{BlockId, StateId, flag};
use crate::update::Orientation;
use rse_java::{Dir, Pos};

/// 置いた時の状態の答え ([`Rules::placement_state`])。
///
/// 「置けない」と「規則がまだ無い」を分ける。前は実機でも何も起きないので状態コードを立てず、
/// 後は実機と違う結果になりうるので、骨格が UNIMPLEMENTED を立てる。どちらの時も、骨格は何も書かない。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Placement {
    /// この状態を置く。
    State(StateId),
    /// 置けない。実機でも何も起きない。
    Refused,
    /// 置いた時の規則がまだ無い。
    Unimplemented,
}

/// BE を作る口の答え ([`Rules::new_block_entity`])。
#[derive(Clone, PartialEq, Eq, Debug)]
pub enum NewBlockEntity {
    /// この BE を入れる。
    Made(BlockEntity),
    /// 作らない。実機でも無い (V13 §4.13 の表: moving_piston は作る口が何も返さず、ピストンが自分で入れる)。
    None,
    /// 規則がまだ無い。骨格が UNIMPLEMENTED を立て、BE は入れない。
    Unimplemented,
}

/// 素子の振る舞い。型そのものが振り分けの表で、値は素子が世界ごとに持つ状態
/// (`Level::rules`) を入れる所として使う。
pub trait Rules: Sized {
    /// 近隣更新 (NC) を受ける (V04 §4.5。BlockBehaviour.neighborChanged)。
    /// 受け手は空気でも呼ばれる。`src` は送り元のブロックの種類で、座標は運ばない。
    fn neighbor_changed(
        lv: &mut Level<Self>,
        pos: Pos,
        state: StateId,
        src: BlockId,
        ori: Option<Orientation>,
        moved: bool,
    );

    /// 形状更新 (SU) を受け、新しい状態を返す (V04 §4.6。BlockBehaviour.updateShape)。
    /// 変えないなら `state` をそのまま返す。空気を返すと、骨格がそのブロックを壊す。
    /// `dir` は受け手から見た相手の方向。`other` は、SU を出した側が渡した相手の状態で、今の状態とは限らない (V04 §5.5)。
    fn update_shape(
        lv: &mut Level<Self>,
        pos: Pos,
        state: StateId,
        dir: Dir,
        other_pos: Pos,
        other: StateId,
    ) -> StateId;

    /// 間接の形状更新 (V04 §4.6。BlockBehaviour.updateIndirectNeighbourShapes)。
    /// 書き込みのたびに、古い状態と新しい状態について 1 回ずつ呼ぶ。中身があるのはダストだけ (V06 §4.7)。
    fn update_indirect_shapes(
        lv: &mut Level<Self>,
        pos: Pos,
        state: StateId,
        flags: UpdateFlags,
        left: i32,
    );

    /// 設置フック (V04 §4.2 の手順 9。BlockBehaviour.onPlace)。
    /// 同じブロックでプロパティだけ変わった時も呼ぶ。`old` は書き込みの前の状態。
    fn on_place(lv: &mut Level<Self>, pos: Pos, state: StateId, old: StateId, moved: bool);

    /// 撤去フック (V04 §4.2 の手順 7。BlockBehaviour.affectNeighborsAfterRemoval)。
    /// 呼ぶ時点で、世界にはもう新しい状態が入っている。`old` は撤去された状態。
    fn on_remove(lv: &mut Level<Self>, pos: Pos, old: StateId, moved: bool);

    /// 予約 tick の配送 (V02 §4.6。BlockBehaviour.tick)。`state` は今の状態。
    fn scheduled_tick(lv: &mut Level<Self>, pos: Pos, state: StateId);

    /// ブロックイベントの配送 (V03 §4.3。BlockBehaviour.triggerEvent)。`state` は今の状態。
    /// 戻り値は trace 用で、挙動には使わない (V03 §7.2)。
    fn block_event(lv: &mut Level<Self>, pos: Pos, state: StateId, a: i32, b: i32) -> bool;

    /// 入力「使う」(右クリック) を受ける (V01 §4.10)。何かしたら真。
    fn use_block(lv: &mut Level<Self>, pos: Pos, state: StateId) -> bool;

    /// プレイヤーが置く時の状態を決める (V04 §4.13 の手順 4。Block.getStateForPlacement に当たり、既定はそのブロックの
    /// 既定の状態)。素子ごとの中身は V06 §4.4 (ダスト)・V09 §3.1・§4.1 (レバーとボタン。同じ親の物)・V11 §4.1 (ランプ)・
    /// V07 §4.13 (リピーター)。
    /// `requested` は入力が運んだ状態で、置くブロックと、プレイヤーの操作で決まる値 (レバーとボタンの face・facing、
    /// リピーターの facing) を運ぶ。周りで決まる値 (ダストの 4 方向と power・ランプの lit・リピーターの locked) と、置く時に
    /// いつも同じ値 (レバーとボタンとリピーターの powered は偽。リピーターの delay は 1。delay は、26.3 の実機でも 1 だったが、
    /// メモにはまだ無い仮置き) は、要求から読まない。
    /// 読む世界は書き込みの前の物で、置く先にはまだ古いブロックがある (V04 §4.13・V11 §4.1)。
    ///
    /// 世界を書き換えない。置く手順 ([`crate::input`]) は、ここと [`Rules::can_survive`] を済ませてから 1 回だけ書く。
    /// 断る時に何も書かないことを、引数の型で守る。状態コードも立てられないので、規則が無い時は
    /// [`Placement::Unimplemented`] を返し、骨格に立てさせる。
    ///
    /// この形 (`&Level` で読むだけ・置く手順の書き込みは 1 回) が前提にしているのは、置く状態を、世界を読むだけで
    /// 決められる素子である。乱数を引かず、予約を積まず、先にほかのマスを書かない。今の 6 素子 (レバー・ボタン・ダスト・
    /// ランプ・リピーター・レッドストーンブロック) と石はこれに当たる。リピーターが置いた時に積む予約は、書き込みの後の [`Rules::set_placed_by`] で積む。
    /// 置いた時の規則が乱数を引く素子 (V11 付録 F.5 の GrowingPlantBlock) や、置く状態を決める時に予約を積む素子
    /// (V02 §4.9 の表のサンゴ類の CoralBlock) を入れる時は、口の形を見直す。
    fn placement_state(lv: &Level<Self>, pos: Pos, requested: StateId) -> Placement;

    /// `state` が `pos` に居られるか (V04 §4.13 の手順 5。BlockBehaviour.canSurvive に当たり、既定は常に真)。
    /// 素子ごとの中身は V06 §4.5 (ダスト)・V09 §4.1 (レバーとボタン。同じ親の物)・V07 §3.3 (リピーター)。
    /// ランプとレッドストーンブロックと石は既定のまま (V11 §4.1・V08 §4.3.1)。
    /// 置く手順が、[`Rules::placement_state`] の返した状態について、置く先の今の世界で呼ぶ。偽なら置かない。
    /// 世界を書き換えない。
    ///
    /// 形状更新や近隣更新で支えを確かめ直す所は、素子の関数が自分で持つ (どの更新で・何を見て確かめるかが
    /// 素子ごとに違う。V06 §4.5・V09 §4.1)。この口は通らない。
    fn can_survive(lv: &Level<Self>, pos: Pos, state: StateId) -> bool;

    /// 置いた後のフック (V04 §4.13 の手順 9。Block.setPlacedBy に当たり、既定は空)。
    /// 呼ぶのは置く手順 ([`crate::input`]) だけで、書き込みと、その連鎖が全部終わった後に来る。書き込みの中で走る
    /// 設置フック ([`Rules::on_place`]) とは別物である。/setblock・ピストンの着地・素子どうしの書き込みは呼ばない。
    ///
    /// - 呼ぶのは、書き込みが真を返し、置いた位置を読み直した状態が、置いた状態と同じ種類のブロックの時だけ。
    /// - `state` は読み直した状態。置いた状態とは、プロパティが違うことがある (連鎖の中で書き換わった時)。
    /// - その位置に BE があれば、先に「BE が変わった」の CU が 1 回出て、その連鎖が終わってから来る
    ///   ([`Level::block_entity_changed`])。読み直しは CU の前の 1 回だけなので、CU の連鎖の中で置いた物が替わって・消えて
    ///   いても呼ばれ、`state` は世界の今の状態と違うことがある。
    /// - 世界を書き換えてよい。ダイオードは、点くべきなら遅延 1 gt の予約を積む (V07 §4.13 の手順 4)。
    ///   上書きする素子は V04 §4.13 の表にある。今の 6 素子のうち、持つのはリピーターだけ (レバー・ボタン・ダスト・ランプ・
    ///   レッドストーンブロックと石は持たない)。
    fn set_placed_by(lv: &mut Level<Self>, pos: Pos, state: StateId);

    /// 弱い信号 (V05 §2.1。BlockBehaviour.getSignal)。
    /// `dir` は読み手から源へ向かう向き (V05 §2.2)。世界を書き換えない。
    fn signal(lv: &Level<Self>, pos: Pos, state: StateId, dir: Dir) -> i32;

    /// 強い信号 (V05 §2.1。BlockBehaviour.getDirectSignal)。向きの約束は弱い信号と同じ。
    fn direct_signal(lv: &Level<Self>, pos: Pos, state: StateId, dir: Dir) -> i32;

    /// BE を作る (V04 §4.2 の手順 10 の 2。EntityBlock.newBlockEntity に当たる)。既定の値の BE を返す。世界を書き換えない。
    /// 骨格が呼ぶのは、`state` が BE を持つ印の状態で、その位置に BE が無い時 (書き込みの手順 10 と
    /// [`Level::set_state_raw`])。読み込みの前の確かめ ([`Level::first_unloadable_raw`]) も、答えの種類を見るために呼ぶ。
    fn new_block_entity(lv: &Level<Self>, pos: Pos, state: StateId) -> NewBlockEntity;

    /// 今ある BE が、`state` のブロックを受け付けるか (V04 §4.2 の手順 10 の 1・V01 §4.7。BE の種類が、その位置の状態に
    /// 対して有効か)。偽なら、骨格が外して作り直す。位置は受けない。
    fn block_entity_fits(lv: &Level<Self>, be: &BlockEntity, state: StateId) -> bool;

    /// ブロックの種類が変わっても BE を引き継ぐか (V04 §4.2 の手順 6)。`state` は新しい状態、`old` は古い状態。
    /// 真は銅のチェストと銅のゴーレムの像だけで、今の表には無い。
    fn keeps_block_entity(lv: &Level<Self>, state: StateId, old: StateId) -> bool;

    /// BE を外す前 (V04 §4.2 の手順 6 の 1。BlockEntity.preRemoveSideEffects に当たり、既定は空。容器は中身を落とす)。
    /// 呼ぶのは、フラグ 256 が無く、その位置の表に BE がある時だけ。呼ぶ時点で、世界にはもう新しい状態が入っていて、
    /// BE はまだ表にある。`old` は古い状態 (BE が覚えている状態)。
    fn pre_remove_side_effects(lv: &mut Level<Self>, pos: Pos, old: StateId);

    /// アナログ値 (V14 §4.10。BlockBehaviour.getAnalogOutputSignal)。呼ぶのは、アナログ出力を持つ印の状態にだけ。
    /// `dir` は源から読み手 (コンパレーター) への向きで、信号の口 ([`Rules::signal`]) とは逆である。世界を書き換えない。
    fn analog_output_signal(lv: &Level<Self>, pos: Pos, state: StateId, dir: Dir) -> i32;

    /// 信号源の印 (V05 §2.1)。既定は表の値。
    /// ダストは評価中だけ偽になるので、ダストの族を持つ実装が上書きする (V05 §7.2)。
    fn is_signal_source(lv: &Level<Self>, state: StateId) -> bool {
        let _ = lv;
        state.has(flag::SIGNAL_SOURCE)
    }
}
