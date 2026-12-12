//! 組み立て。
//!
//! rse-core の `Rules` をここで 1 つだけ実装し、状態表の振る舞いの種類を match して
//! 族の関数を呼ぶ。外した族の素子は「未実装」の状態コードを返す (docs/architecture.md §3)。
//!
//! - 振り分けはこのファイルの match だけにある。族の crate は素子ごとの関数を持つだけで、互いを知らない。
//! - レバーとボタンの同じ所 (信号・取り付け・置いた時の状態・形状更新・撤去。V09 §4.2 の「レバーと同じ」) は、
//!   2 つの腕を 1 つにまとめ、族の attached の関数へ渡す。違うのは「使う」と予約 tick だけ。
//! - フックを呼ぶ条件と順は骨格が持つ。ここは「どの素子の関数へ渡すか」だけを決める。
//! - 族の腕には feature の条件を付ける。feature を外すと、その腕は末尾の「未実装」の腕に落ちる。
//!   状態表に行を足して腕をまだ書いていない種類も、同じ腕に落ちる (今の表には無い。既定の組み立てでは、どの行にも腕がある)。
//!   - 例外は BE の口 (作る・受け付けるか)。BE の値の型は rse-core にあり、族の関数を呼ばないので、条件を付けない。
//!     ダイオードの族を外した組み立てでも、コンパレーターの BE は作られる (読み込みの断りと状態の要約が、feature で変わらない)。
//! - コンパレーターの出力値は BE が持つ (V07 §3.2)。骨格の更新を出さない書き込み (`set_state_raw`) では、点いていても
//!   状態コード 0 で、値 0 の BE と一緒に入る (点いていても、出力は 0。V07 §5.6)。決めた値を運ぶ読み込みは段 4 で、
//!   読み込みの入口 (rse_load と 2 つの実行器) は、点いた物を置く前に断る (`first_unloadable_raw`)。
//!   ダストの接続とリピーターの優先は行だけで決まるので、ダイオードの族を外した組み立てでも効く (V07 §4.16・§4.7)。
//! - 信号の問い合わせは世界を書き換えられないので、未実装の種類は 0 を返すだけになる。
//!   状態コードは、その素子が NC・SU・設置・撤去・予約 tick・入力のどれかを受けた時に立つ。
//! - 置く入力の 2 つの口 (置いた時の状態・支え) も世界を書き換えられない。未実装の種類は、置いた時の状態の口が
//!   「規則が無い」を返し、骨格が状態コードを立てて何も書かない。
//! - 置いた後のフック (V04 §4.13 の手順 9) は、置けた種類にだけ届く。未実装の種類は置けないので、届かない。
//! - 族どうしのやり取りは、状態表と骨格の信号の問い合わせだけを通る。ダストとリピーターの接続は状態表の列 (V07 §4.16)、
//!   リピーターがダストの power を読むのは状態表のプロパティ (V07 §4.2)、ダストがリピーターの出力を読むのは信号の口である。
//!   だから feature は族ごとに外せる。片方だけの組み立てでは、外した族の素子の所だけが「未実装」になる。
#![no_std]
#![forbid(unsafe_code)]
// doctest には crate の forbid が効かないので、doctest にも付ける (docs/wasm-abi.md §5)。今は doctest が無い。
#![doc(test(attr(forbid(unsafe_code))))]

pub use rse_core;
pub use rse_core::{
    Behavior, BlockId, Change, Config, Dir, Input, InputOutcome, InputSection, Placement, Pos,
    StateId, Status, UpdateFlags,
};

#[cfg(feature = "diode")]
use rse_blocks_diode::{comparator, repeater};
#[cfg(feature = "redstone")]
use rse_blocks_redstone::{
    RedstoneRules, RedstoneState, attached, button, lamp, lever, redstone_block, wire,
};
use rse_core::{BlockEntity, Level, NewBlockEntity, Orientation, Rules};

/// 配る版の世界。
pub type World = Level<Engine>;

/// 新しい世界を作る。
pub fn new_world(config: Config) -> World {
    Level::new(Engine::default(), config)
}

/// 素子の振る舞いの振り分け。値は、族が世界ごとに持つ状態の入れ物である。
#[derive(Default)]
pub struct Engine {
    #[cfg(feature = "redstone")]
    redstone: RedstoneState,
}

#[cfg(feature = "redstone")]
impl RedstoneRules for Engine {
    fn redstone(&self) -> &RedstoneState {
        &self.redstone
    }
    fn redstone_mut(&mut self) -> &mut RedstoneState {
        &mut self.redstone
    }
}

impl Rules for Engine {
    fn neighbor_changed(
        lv: &mut Level<Self>,
        pos: Pos,
        state: StateId,
        src: BlockId,
        ori: Option<Orientation>,
        moved: bool,
    ) {
        // 縦切りの 3 素子・ボタン・ダイオードは、送り元・Orientation・「ピストンで動いたか」を読まない (V06 §4.11・V11 §4.1・V07 §4.6)。
        // レッドストーンブロックは、NC に反応しない。
        let _ = (pos, src, ori, moved);
        match state.behavior() {
            Behavior::Inert => {}
            #[cfg(feature = "redstone")]
            Behavior::Wire => wire::neighbor_changed(lv, pos, state),
            // レバーとボタンは NC に反応しない。取り付けは SU で確かめる (V09 §4.1。ボタンも同じ親を使う)。
            // レッドストーンブロックは、フックを 1 つも持たない。下のどの口でも何もしない (V08 §2.4・§4.3.2)。
            #[cfg(feature = "redstone")]
            Behavior::Lever | Behavior::Button | Behavior::RedstoneBlock => {}
            #[cfg(feature = "redstone")]
            Behavior::Lamp => lamp::neighbor_changed(lv, pos, state),
            #[cfg(feature = "diode")]
            Behavior::Repeater => repeater::neighbor_changed(lv, pos, state),
            // 種類だけを世界から読み直し、ほかは渡された状態で判定する (V07 §4.6)。
            #[cfg(feature = "diode")]
            Behavior::Comparator => comparator::neighbor_changed(lv, pos, state),
            _ => lv.raise(Status::UNIMPLEMENTED),
        }
    }

    fn update_shape(
        lv: &mut Level<Self>,
        pos: Pos,
        state: StateId,
        dir: Dir,
        other_pos: Pos,
        other: StateId,
    ) -> StateId {
        // 運ばれた相手の状態 (出した側が渡した物。V04 §5.5) を使うのは、ダストとダイオードの下の腕だけ。
        // - ダストの下 (支えの判定): 運ばれた状態で判定し、世界の今の真下は読まない (V06 §4.6)。
        // - ダストの水平と上: 自分で周りを読むので、運ばれた状態は判定に使わない (V06 §4.6・§4.7)。
        // - レバーとボタン: 運ばれた状態は使わず、世界の今の支えを読む (V09 §4.1)。
        // - リピーターとコンパレーターの下 (足場の判定): 運ばれた状態で判定し、世界の今の真下は読まない (V07 §4.15)。
        //   リピーターの左右と上下の locked は、世界の今の側面を読む (V07 §4.15)。
        let _ = (pos, dir, other_pos, other);
        match state.behavior() {
            Behavior::Inert => state,
            #[cfg(feature = "redstone")]
            Behavior::Wire => wire::update_shape(lv, pos, state, dir, other),
            #[cfg(feature = "redstone")]
            Behavior::Lever | Behavior::Button => attached::update_shape(lv, pos, state, dir),
            // ランプとレッドストーンブロックは形を持たない。ランプの受電は SU では決まらない (V11 §5.2)。
            #[cfg(feature = "redstone")]
            Behavior::Lamp | Behavior::RedstoneBlock => state,
            #[cfg(feature = "diode")]
            Behavior::Repeater => repeater::update_shape(lv, pos, state, dir, other),
            #[cfg(feature = "diode")]
            Behavior::Comparator => comparator::update_shape(state, dir, other),
            _ => {
                lv.raise(Status::UNIMPLEMENTED);
                state
            }
        }
    }

    fn update_indirect_shapes(
        lv: &mut Level<Self>,
        pos: Pos,
        state: StateId,
        flags: UpdateFlags,
        left: i32,
    ) {
        let _ = (pos, flags, left);
        match state.behavior() {
            Behavior::Inert => {}
            // 中身があるのはダストだけ (V06 §4.7)。
            #[cfg(feature = "redstone")]
            Behavior::Wire => wire::update_indirect_shapes(lv, pos, state, flags, left),
            #[cfg(feature = "redstone")]
            Behavior::Lever | Behavior::Button | Behavior::Lamp | Behavior::RedstoneBlock => {}
            #[cfg(feature = "diode")]
            Behavior::Repeater | Behavior::Comparator => {}
            _ => lv.raise(Status::UNIMPLEMENTED),
        }
    }

    fn on_place(lv: &mut Level<Self>, pos: Pos, state: StateId, old: StateId, moved: bool) {
        let _ = (pos, old, moved);
        match state.behavior() {
            Behavior::Inert => {}
            #[cfg(feature = "redstone")]
            Behavior::Wire => wire::on_place(lv, pos, state, old),
            // レバー・ボタン・ランプ・レッドストーンブロックは設置フックを持たない (V09 §4.1・§5・V11 §4.1・V08 §4.3.2)。
            #[cfg(feature = "redstone")]
            Behavior::Lever | Behavior::Button | Behavior::Lamp | Behavior::RedstoneBlock => {}
            // 古い状態を見ずに、いつも前方更新を出す (V07 §4.12)。
            #[cfg(feature = "diode")]
            Behavior::Repeater => repeater::on_place(lv, pos, state),
            #[cfg(feature = "diode")]
            Behavior::Comparator => comparator::on_place(lv, pos, state),
            _ => lv.raise(Status::UNIMPLEMENTED),
        }
    }

    fn on_remove(lv: &mut Level<Self>, pos: Pos, old: StateId, moved: bool) {
        let _ = (pos, moved);
        match old.behavior() {
            Behavior::Inert => {}
            #[cfg(feature = "redstone")]
            Behavior::Wire => wire::on_remove(lv, pos, old, moved),
            // 入っていた時だけ周りへ更新を出す。ボタンもレバーと同じ (V09 §4.2)。
            #[cfg(feature = "redstone")]
            Behavior::Lever | Behavior::Button => attached::on_remove(lv, pos, old, moved),
            #[cfg(feature = "redstone")]
            Behavior::Lamp | Behavior::RedstoneBlock => {}
            #[cfg(feature = "diode")]
            Behavior::Repeater => repeater::on_remove(lv, pos, old, moved),
            #[cfg(feature = "diode")]
            Behavior::Comparator => comparator::on_remove(lv, pos, old, moved),
            _ => lv.raise(Status::UNIMPLEMENTED),
        }
    }

    fn scheduled_tick(lv: &mut Level<Self>, pos: Pos, state: StateId) {
        let _ = pos;
        match state.behavior() {
            Behavior::Inert => {}
            // ダストとレバーとレッドストーンブロックは予約 tick を使わない (V06 §3.3・V09 §4.1・V08 §2.4)。届いても何もしない。
            #[cfg(feature = "redstone")]
            Behavior::Wire | Behavior::Lever | Behavior::RedstoneBlock => {}
            #[cfg(feature = "redstone")]
            Behavior::Lamp => lamp::scheduled_tick(lv, pos, state),
            // ボタンは、押した時に積んだ予約で戻る (V09 §4.2)。
            #[cfg(feature = "redstone")]
            Behavior::Button => button::scheduled_tick(lv, pos, state),
            #[cfg(feature = "diode")]
            Behavior::Repeater => repeater::scheduled_tick(lv, pos, state),
            // 出力を決め直す。積み直しはしない (V07 §4.10)。
            #[cfg(feature = "diode")]
            Behavior::Comparator => comparator::scheduled_tick(lv, pos, state),
            _ => lv.raise(Status::UNIMPLEMENTED),
        }
    }

    fn block_event(lv: &mut Level<Self>, pos: Pos, state: StateId, a: i32, b: i32) -> bool {
        let _ = (pos, a, b);
        match state.behavior() {
            Behavior::Inert => false,
            // redstone の族の 5 素子はブロックイベントを使わない。
            #[cfg(feature = "redstone")]
            Behavior::Wire
            | Behavior::Lever
            | Behavior::Button
            | Behavior::Lamp
            | Behavior::RedstoneBlock => false,
            // ダイオードはブロックイベントを出さない (V07 §4.17)。
            #[cfg(feature = "diode")]
            Behavior::Repeater | Behavior::Comparator => false,
            _ => {
                lv.raise(Status::UNIMPLEMENTED);
                false
            }
        }
    }

    fn use_block(lv: &mut Level<Self>, pos: Pos, state: StateId) -> bool {
        let _ = pos;
        match state.behavior() {
            Behavior::Inert => false,
            #[cfg(feature = "redstone")]
            Behavior::Wire => wire::use_block(lv, pos, state),
            #[cfg(feature = "redstone")]
            Behavior::Lever => lever::use_block(lv, pos, state),
            // 押されている間は何もしない (延ばさない。V09 §4.2)。
            #[cfg(feature = "redstone")]
            Behavior::Button => button::use_block(lv, pos, state),
            #[cfg(feature = "redstone")]
            Behavior::Lamp | Behavior::RedstoneBlock => false,
            // delay を回す (V07 §4.14)。
            #[cfg(feature = "diode")]
            Behavior::Repeater => repeater::use_block(lv, pos, state),
            // mode を回し、その場で出力を決め直す (V07 §4.14)。
            #[cfg(feature = "diode")]
            Behavior::Comparator => comparator::use_block(lv, pos, state),
            _ => {
                lv.raise(Status::UNIMPLEMENTED);
                false
            }
        }
    }

    fn placement_state(lv: &Level<Self>, pos: Pos, requested: StateId) -> Placement {
        let _ = (lv, pos);
        match requested.behavior() {
            // 空気は置く物ではない。
            Behavior::Inert if requested.is_air() => Placement::Refused,
            // プロパティを持たない材料 (石) は状態が 1 つなので、それを置く。
            // プロパティを持つ材料は、置いた時の規則 (向きほか) がまだ無い。黙って要求の状態を置かない。
            Behavior::Inert if requested.block().state_count() == 1 => Placement::State(requested),
            // ダストは要求のプロパティを読まず、周りから形を決める。power は 0 (V06 §4.4)。
            #[cfg(feature = "redstone")]
            Behavior::Wire => Placement::State(wire::placement_state(lv, pos)),
            // レバーとボタンは face と facing を要求のまま使い、powered は要求によらず偽にする (V09 §4.1。同じ親)。
            #[cfg(feature = "redstone")]
            Behavior::Lever | Behavior::Button => {
                Placement::State(attached::placement_state(requested))
            }
            // ランプは、置く位置が受電していれば点いて置かれる (V11 §4.1)。
            #[cfg(feature = "redstone")]
            Behavior::Lamp => Placement::State(lamp::placement_state(lv, pos)),
            // 状態が 1 つで、置く状態は既定のまま (V04 §4.13 の手順 4 の既定)。
            #[cfg(feature = "redstone")]
            Behavior::RedstoneBlock => Placement::State(requested),
            // リピーターは facing を要求のまま使い、locked はその場で読む。powered は偽 (V07 §4.13)。
            // delay はいつも既定の 1 (同じ節の手順 1)。
            #[cfg(feature = "diode")]
            Behavior::Repeater => Placement::State(repeater::placement_state(lv, pos, requested)),
            // コンパレーターは facing だけを要求のまま使う。mode は compare・powered は偽 (同じ節の手順 1)。
            #[cfg(feature = "diode")]
            Behavior::Comparator => Placement::State(comparator::placement_state(requested)),
            _ => Placement::Unimplemented,
        }
    }

    fn can_survive(lv: &Level<Self>, pos: Pos, state: StateId) -> bool {
        let _ = (lv, pos);
        match state.behavior() {
            // 材料 (石) は canSurvive を上書きせず、既定の「常に真」を使う (V11 §4.1)。
            Behavior::Inert => true,
            #[cfg(feature = "redstone")]
            Behavior::Wire => wire::can_survive(lv, pos),
            #[cfg(feature = "redstone")]
            Behavior::Lever | Behavior::Button => attached::can_survive(lv, pos, state),
            // ランプとレッドストーンブロックも上書きしない。宙にも置ける (V11 §4.1・V08 §4.3.1)。
            #[cfg(feature = "redstone")]
            Behavior::Lamp | Behavior::RedstoneBlock => true,
            // 真下の上面が RIGID (V07 §3.3)。
            #[cfg(feature = "diode")]
            Behavior::Repeater | Behavior::Comparator => rse_blocks_diode::can_survive(lv, pos),
            // 未実装の種類は、置いた時の状態の口が先に止めるので、置く手順からはここへ来ない。
            // 来た時は置かない側に倒す。
            _ => false,
        }
    }

    fn set_placed_by(lv: &mut Level<Self>, pos: Pos, state: StateId) {
        let _ = pos;
        match state.behavior() {
            // 材料は Block の既定 (空) のまま (V04 §4.13 の表)。
            Behavior::Inert => {}
            // レバー・ボタン・ダスト・ランプ・レッドストーンブロックも上書きしない (同じ表)。
            #[cfg(feature = "redstone")]
            Behavior::Wire
            | Behavior::Lever
            | Behavior::Button
            | Behavior::Lamp
            | Behavior::RedstoneBlock => {}
            // 点くべきなら、1 gt の予約を積む (V07 §4.13 の手順 4)。
            #[cfg(feature = "diode")]
            Behavior::Repeater => repeater::set_placed_by(lv, pos, state),
            // 点灯条件が真なら、1 gt の予約を積む (同じ手順)。
            #[cfg(feature = "diode")]
            Behavior::Comparator => comparator::set_placed_by(lv, pos, state),
            // 未実装の種類は置けないので、置く手順からはここへ来ない。来た時は黙って捨てない。
            _ => lv.raise(Status::UNIMPLEMENTED),
        }
    }

    fn new_block_entity(lv: &Level<Self>, pos: Pos, state: StateId) -> NewBlockEntity {
        let _ = (lv, pos);
        match state.behavior() {
            // 出力値は既定の 0 (V07 §3.2)。feature の条件は付けない (冒頭の注)。
            Behavior::Comparator => NewBlockEntity::Made(BlockEntity::Comparator { output: 0 }),
            // BE を持つ印があって、腕の無い種類。骨格が UNIMPLEMENTED を立てる。
            _ => NewBlockEntity::Unimplemented,
        }
    }

    fn block_entity_fits(lv: &Level<Self>, be: &BlockEntity, state: StateId) -> bool {
        let _ = lv;
        // BE の種類が、その状態のブロックを受け付けるか (V04 §4.2 の手順 10 の 1・V01 §4.7)。振る舞いの種類が同じでも
        // BE が違う物 (チェストと樽) は、その種類を入れる時にここで分ける。
        match be {
            BlockEntity::Comparator { .. } => state.behavior() == Behavior::Comparator,
        }
    }

    fn keeps_block_entity(lv: &Level<Self>, state: StateId, old: StateId) -> bool {
        // 引き継ぐのは銅のチェストと銅のゴーレムの像だけ (V04 §4.2 の手順 6)。今の表には無い。
        let _ = (lv, state, old);
        false
    }

    fn pre_remove_side_effects(lv: &mut Level<Self>, pos: Pos, old: StateId) {
        // コンパレーターの BE は既定 (空) のまま。中身を落とすのは容器 (V04 §4.2 の手順 6 の 1)。
        let _ = (lv, pos, old);
    }

    fn analog_output_signal(lv: &Level<Self>, pos: Pos, state: StateId, dir: Dir) -> i32 {
        // アナログ出力を持つ行が、今の表に無い (銅の電球は PR 20、容器はその段)。
        let _ = (lv, pos, state, dir);
        0
    }

    fn signal(lv: &Level<Self>, pos: Pos, state: StateId, dir: Dir) -> i32 {
        let _ = (lv, pos, dir);
        match state.behavior() {
            #[cfg(feature = "redstone")]
            Behavior::Wire => wire::signal(lv, pos, state, dir),
            #[cfg(feature = "redstone")]
            Behavior::Lever | Behavior::Button => attached::signal(state),
            // 向きを見ずに 15 (V08 §4.3.1)。
            #[cfg(feature = "redstone")]
            Behavior::RedstoneBlock => redstone_block::signal(),
            #[cfg(feature = "diode")]
            Behavior::Repeater => repeater::signal(state, dir),
            // 点いていて前の読み手にだけ、BE の値 (V07 §4.1)。
            #[cfg(feature = "diode")]
            Behavior::Comparator => comparator::signal(lv, pos, state, dir),
            // 材料・ランプは自分の信号を持たない。未実装の種類もここへ落ちる (冒頭の注)。
            _ => 0,
        }
    }

    fn direct_signal(lv: &Level<Self>, pos: Pos, state: StateId, dir: Dir) -> i32 {
        let _ = (lv, pos, dir);
        match state.behavior() {
            #[cfg(feature = "redstone")]
            Behavior::Wire => wire::direct_signal(lv, pos, state, dir),
            #[cfg(feature = "redstone")]
            Behavior::Lever | Behavior::Button => attached::direct_signal(state, dir),
            // 強い信号は出さない (V08 §4.3.1)。
            #[cfg(feature = "redstone")]
            Behavior::RedstoneBlock => redstone_block::direct_signal(),
            #[cfg(feature = "diode")]
            Behavior::Repeater => repeater::direct_signal(state, dir),
            #[cfg(feature = "diode")]
            Behavior::Comparator => comparator::direct_signal(lv, pos, state, dir),
            _ => 0,
        }
    }

    fn is_signal_source(lv: &Level<Self>, state: StateId) -> bool {
        let _ = lv;
        match state.behavior() {
            // ダストは、ほかのダストが周りを読む間だけ信号源でなくなる (V05 §7.2・V06 §4.8)。
            #[cfg(feature = "redstone")]
            Behavior::Wire => lv.rules.redstone.wire_gives_signal(),
            _ => state.has(rse_core::state::flag::SIGNAL_SOURCE),
        }
    }
}

#[cfg(test)]
mod tests {
    extern crate std;

    use super::*;
    use rse_core::state::block;
    #[cfg(feature = "redstone")]
    use std::format;
    #[cfg(feature = "redstone")]
    use std::string::ToString;
    #[cfg(feature = "redstone")]
    use std::vec::Vec;

    fn parse(text: &str) -> StateId {
        StateId::parse(text).unwrap()
    }

    /// 石の床の上に、レバー → ダスト → ランプを並べる (更新を出さずに置く)。
    fn lever_wire_lamp() -> (World, Pos, Pos, Pos) {
        let mut world = new_world(Config::default());
        let (lever, wire, lamp) = (Pos::new(0, 1, 0), Pos::new(1, 1, 0), Pos::new(2, 1, 0));
        for x in 0..=2 {
            world.set_state_raw(Pos::new(x, 0, 0), block::STONE.default_state());
        }
        world.set_state_raw(lever, parse("lever[face=floor,facing=north,powered=false]"));
        world.set_state_raw(
            wire,
            parse("redstone_wire[east=side,north=none,power=0,south=none,west=side]"),
        );
        world.set_state_raw(lamp, parse("redstone_lamp[lit=false]"));
        (world, lever, wire, lamp)
    }

    // 族を入れた組み立て: レバー → ダスト → ランプが、振り分けを通して動く。
    #[cfg(feature = "redstone")]
    #[test]
    fn redstone_family_is_dispatched() {
        let (mut world, lever, wire, lamp) = lever_wire_lamp();
        let outcome = world.input(InputSection::A, Input::Use { pos: lever });
        assert!(outcome.accepted);
        assert!(outcome.status.is_ok());
        assert_eq!(
            world.get_state(wire).to_string(),
            "redstone_wire[east=side,north=none,power=15,south=none,west=side]"
        );
        assert_eq!(world.get_state(lamp).to_string(), "redstone_lamp[lit=true]");
        // 戻すと、ダストはその場で 0 になり、ランプは 4gt 後に消える (V11 §4.1)。
        world.input(InputSection::A, Input::Use { pos: lever });
        assert_eq!(world.get_state(lamp).to_string(), "redstone_lamp[lit=true]");
        for _ in 0..4 {
            assert!(world.tick().is_ok());
        }
        assert_eq!(
            world.get_state(lamp).to_string(),
            "redstone_lamp[lit=false]"
        );
        // ダストは、評価の外では信号源 (V05 §7.2)。
        assert!(world.is_signal_source(world.get_state(wire)));
    }

    // 族を入れた組み立て: 石のボタン → ダストが、振り分けを通して動く。押すと入り、20 gt 後の予約 tick で戻る。
    // 押されている間に押しても延びない (V09 §4.2)。樫のボタンは 30 gt (V09 §3.4)。
    #[cfg(feature = "redstone")]
    #[test]
    fn button_is_dispatched() {
        for (name, ticks) in [("stone_button", 20), ("oak_button", 30)] {
            let (mut world, button, wire, _) = lever_wire_lamp();
            world.set_state_raw(
                button,
                parse(&format!("{name}[face=floor,facing=north,powered=false]")),
            );
            let pressed = format!("{name}[face=floor,facing=north,powered=true]");
            let outcome = world.input(InputSection::A, Input::Use { pos: button });
            assert!(outcome.accepted && outcome.status.is_ok(), "{name}");
            assert_eq!(world.get_state(button).to_string(), pressed);
            assert_eq!(
                world.get_state(wire).to_string(),
                "redstone_wire[east=side,north=none,power=15,south=none,west=side]"
            );
            // 戻りの予約は 1 つで、発火は 20 gt か 30 gt 後・優先度は 0 (V09 §4.2 の press の手順 3)。
            let queued: Vec<_> = world
                .scheduled_ticks()
                .iter()
                .map(|t| (t.pos, t.kind, t.trigger, t.priority))
                .collect();
            let priority = rse_core::TickPriority::Normal;
            let back = (button, parse(name).block(), ticks, priority);
            assert_eq!(queued, [back], "{name}");
            for t in 1..ticks {
                assert!(world.tick().is_ok());
                if t == 5 {
                    let again = world.input(InputSection::A, Input::Use { pos: button });
                    assert!(!again.accepted && again.status.is_ok(), "{name}");
                }
                assert_eq!(world.get_state(button).to_string(), pressed, "{name} t{t}");
            }
            assert!(world.tick().is_ok());
            assert_eq!(
                world.get_state(button).to_string(),
                format!("{name}[face=floor,facing=north,powered=false]")
            );
            assert_eq!(
                world.get_state(wire).to_string(),
                "redstone_wire[east=side,north=none,power=0,south=none,west=side]"
            );
            // ボタンも信号源 (V09 §3.6)。
            assert!(world.is_signal_source(world.get_state(button)));
        }
    }

    /// 面に付く素子の 3 種 (レバーと、ボタン 2 種)。振り分けは、どれも同じ腕へ渡す。
    #[cfg(feature = "redstone")]
    const SWITCHES: [&str; 3] = ["lever", "stone_button", "oak_button"];

    // 振り分けの撤去の腕: 入ったレバーとボタンを壊すと、撤去フックが自分の 6 隣 → 支えの 6 隣へ NC を出し、書き込みそのものの
    // NC (フラグ 3。素子の 6 隣だけ) は、その後に出る (V09 §4.1。ボタンも同じ。§4.2)。ランプは 2 つ。西隣のランプは素子の
    // 6 隣に、支えの石の先のランプは支えの 6 隣だけに入る。NC の届いたランプは消灯を積むので、予約の並びが届いた順になる。
    // - 入っていて移動でない時は [西隣, 支えの先]。支えの先へ届くのは撤去フックの NC だけである (点いた素子を壊すと撤去フックから
    //   届くことは V15 §5.5 も書く)。西隣が先なのは、撤去フックが自分の 6 隣から配るからで、書き込みの NC だけなら後になる
    // - ピストンの移動 (moved) の時と、切れた素子を壊した時は、撤去フックは出さず、書き込みの NC が西隣だけに届く
    #[cfg(feature = "redstone")]
    #[test]
    fn removing_a_powered_switch_reaches_past_its_support() {
        for name in SWITCHES {
            for (powered, moved) in [(true, false), (true, true), (false, false)] {
                let case = format!("{name} powered={powered} moved={moved}");
                let mut world = new_world(Config::default());
                // 石 (1, 1, 0) の西に付けた素子 (支えは東の隣) と、素子の西隣のランプ、石の東のランプ。
                let (switch, lamp) = (Pos::new(0, 1, 0), Pos::new(2, 1, 0));
                let near = switch.offset(Dir::West);
                world.set_state_raw(switch.offset(Dir::East), block::STONE.default_state());
                let state = format!("{name}[face=wall,facing=west,powered={powered}]");
                world.set_state_raw(switch, parse(&state));
                for pos in [near, lamp] {
                    world.set_state_raw(pos, parse("redstone_lamp[lit=true]"));
                    assert_eq!(world.has_neighbor_signal(pos), powered, "{case} {pos:?}");
                }
                assert!(world.remove_block(switch, moved), "{case}");
                assert_eq!(world.get_state(switch), StateId::AIR, "{case}");
                // NC の届いたランプは、信号が無いので 4 gt の消灯を積む (V11 §4.1)。同じ発火 tick・同じ優先度なので、
                // 並びは予約順 (= 届いた順) になる。
                let reached: Vec<Pos> = world.scheduled_ticks().iter().map(|t| t.pos).collect();
                let order: &[Pos] = if powered && !moved {
                    &[near, lamp]
                } else {
                    &[near]
                };
                assert_eq!(reached, order, "{case}");
                assert!(world.take_status().is_ok(), "{case}");
            }
        }
    }

    // 弱い信号: 入ったレバーとボタンは、床・壁・天井のどれに付いても、6 方向のどの読み手にも 15 を見せる。切れていれば 0
    // (V09 §4.1・§4.2。弱い信号は向きを見ない)。読み手から問う形 (骨格の `Level::signal`) で見るので、振り分けの腕と骨格の
    // どちらで向きを取り違えても落ちる。天井付きの真下の読み手は、conformance の hand-look-sneak の t4 の (1, 1, 3) のダストと同じ向き
    // (今は単体試験がこの fixture のほかに無かった。#70)。
    #[cfg(feature = "redstone")]
    #[test]
    fn switch_weak_signal_reaches_a_reader_on_every_side() {
        for name in SWITCHES {
            for placed in [
                "face=floor,facing=north",
                "face=wall,facing=south",
                "face=ceiling,facing=north",
            ] {
                for powered in [true, false] {
                    let case = format!("{name}[{placed},powered={powered}]");
                    let mut world = new_world(Config::default());
                    let spot = Pos::new(0, 5, 0);
                    world.set_state_raw(spot, parse(&case));
                    let expect = if powered { 15 } else { 0 };
                    for dir in Dir::ALL {
                        assert_eq!(world.signal(spot, dir), expect, "{case} {dir:?}");
                    }
                }
            }
        }
    }

    // ダストの撤去の腕 (V06 §4.15 の手順 1): 入ったダストを壊すと、撤去フックが隣を起点に NC を出すので、ダストが充電した石の先の
    // ランプまで届き、ランプは 4 gt の消灯を積む。書き込みそのものの NC はダストの 6 隣 (石) までで、石は NC を中継しない。
    // ピストンの移動 (moved) では撤去フックは何もしないので、ランプへは届かない。
    // conformance では hand-break-restore の t3 の (2, 1, 3) のダストの break だけが見ていた (#70)。
    #[cfg(feature = "redstone")]
    #[test]
    fn breaking_a_powered_wire_reaches_past_the_block_it_powered() {
        for moved in [false, true] {
            let mut world = new_world(Config::default());
            let (lever, wire, stone, lamp) = (
                Pos::new(0, 1, 0),
                Pos::new(1, 1, 0),
                Pos::new(2, 1, 0),
                Pos::new(3, 1, 0),
            );
            for x in 0..=3 {
                world.set_state_raw(Pos::new(x, 0, 0), block::STONE.default_state());
            }
            world.set_state_raw(lever, parse("lever[face=floor,facing=north,powered=true]"));
            world.set_state_raw(
                wire,
                parse("redstone_wire[east=side,north=none,power=15,south=none,west=side]"),
            );
            world.set_state_raw(stone, block::STONE.default_state());
            world.set_state_raw(lamp, parse("redstone_lamp[lit=true]"));
            assert!(world.has_neighbor_signal(lamp), "moved={moved}");
            assert!(world.remove_block(wire, moved), "moved={moved}");
            assert!(!world.has_neighbor_signal(lamp), "moved={moved}");
            let reached: Vec<Pos> = world.scheduled_ticks().iter().map(|t| t.pos).collect();
            let expect: &[Pos] = if moved { &[] } else { &[lamp] };
            assert_eq!(reached, expect, "moved={moved}");
            assert!(world.take_status().is_ok(), "moved={moved}");
        }
    }

    // ダストの撤去の腕 (V06 §4.15 の手順 3): 北にレバー、東にダストのある L 字のダスト (1, 1, 1) で、東のダストを壊すと、残った
    // ダストの形が南北の線に変わり、南の石を充電する。形の書き込みは NC を出さないので、石の先のランプへ届くのは手順 3 (隣のダストの
    // 周りの更新) の NC だけである。ランプはその場で点く (V11 §4.1)。
    #[cfg(feature = "redstone")]
    #[test]
    fn breaking_a_wire_reshapes_its_neighbor_and_reaches_the_lamp() {
        let mut world = new_world(Config::default());
        for x in 0..=3 {
            for z in 0..=3 {
                world.set_state_raw(Pos::new(x, 0, z), block::STONE.default_state());
            }
        }
        let (lever, near, east, stone, lamp) = (
            Pos::new(1, 1, 0),
            Pos::new(1, 1, 1),
            Pos::new(2, 1, 1),
            Pos::new(1, 1, 2),
            Pos::new(1, 1, 3),
        );
        world.set_state_raw(lever, parse("lever[face=floor,facing=north,powered=false]"));
        world.set_state_raw(stone, block::STONE.default_state());
        world.set_state_raw(lamp, parse("redstone_lamp[lit=false]"));
        let place = |world: &mut World, pos: Pos| {
            let state = parse("redstone_wire");
            world
                .input(InputSection::A, Input::Place { pos, state })
                .accepted
        };
        assert!(place(&mut world, near));
        assert!(place(&mut world, east));
        assert!(
            world
                .input(InputSection::A, Input::Use { pos: lever })
                .accepted
        );
        assert_eq!(
            world.get_state(near).to_string(),
            "redstone_wire[east=side,north=side,power=15,south=none,west=none]"
        );
        assert_eq!(
            world.get_state(lamp).to_string(),
            "redstone_lamp[lit=false]"
        );

        assert!(
            world
                .input(InputSection::A, Input::Break { pos: east })
                .accepted
        );
        assert_eq!(
            world.get_state(near).to_string(),
            "redstone_wire[east=none,north=side,power=15,south=side,west=none]"
        );
        assert_eq!(world.get_state(lamp).to_string(), "redstone_lamp[lit=true]");
        assert!(world.take_status().is_ok());
    }

    // 振り分けの NC の腕: レバーとボタンは NC に反応しない。取り付けも見ない (V09 §4.1 の末尾。ボタンも neighborChanged を
    // 持たない)。支えがフラグ 16 つきの書き込み (SU を出さない) で消えると、周りへ NC が届いても素子は残る。入っているかも、
    // 予約の有無も変わらない。壊れるのは、次に支えの向きから SU が届いた時である。ほかの 5 方向からの SU では壊れない。
    #[cfg(feature = "redstone")]
    #[test]
    fn switches_ignore_neighbor_changes_even_without_support() {
        for name in SWITCHES {
            for (props, support) in [
                ("face=floor,facing=east", Dir::Down),
                ("face=wall,facing=north", Dir::South),
                ("face=wall,facing=west", Dir::East),
            ] {
                for powered in [false, true] {
                    let case = format!("{name}[{props},powered={powered}]");
                    let state = parse(&case);
                    let mut world = new_world(Config::default());
                    let switch = Pos::new(0, 1, 0);
                    let below = switch.offset(support);
                    world.set_state_raw(below, block::STONE.default_state());
                    world.set_state_raw(switch, state);
                    let quiet = UpdateFlags(UpdateFlags::ALL.0 | UpdateFlags::KNOWN_SHAPE.0);
                    assert!(world.set_block(below, StateId::AIR, quiet), "{case}");
                    assert_eq!(world.get_state(switch), state, "{case} 支えの書き込みの NC");
                    world.neighbor_changed(switch, block::STONE, None);
                    assert_eq!(world.get_state(switch), state, "{case} 直の NC");
                    assert_eq!(world.scheduled_tick_count(), 0, "{case}");
                    // SU は、支えの向きから届いた時だけ取り付けを見る。
                    let shape = |world: &mut World, dir: Dir| {
                        let other = switch.offset(dir);
                        let flags = UpdateFlags::ALL;
                        world.neighbor_shape_changed(dir, StateId::AIR, switch, other, flags, 8);
                        world.get_state(switch)
                    };
                    for dir in Dir::ALL.into_iter().filter(|dir| *dir != support) {
                        assert_eq!(shape(&mut world, dir), state, "{case} {dir:?} からの SU");
                    }
                    assert_eq!(shape(&mut world, support), StateId::AIR, "{case} 支えの SU");
                    assert!(world.take_status().is_ok(), "{case}");
                }
            }
        }
    }

    // 族を外した組み立て: 族の素子は黙って動かない形にならず、UNIMPLEMENTED を返す (docs/architecture.md §3)。
    #[cfg(not(feature = "redstone"))]
    #[test]
    fn family_blocks_are_unimplemented_without_the_feature() {
        let (mut world, lever, wire, lamp) = lever_wire_lamp();
        // 入力。ボタンも族の素子なので同じ (押さず、予約も積まない)。
        let button = Pos::new(0, 1, 1);
        world.set_state_raw(button.offset(Dir::Down), block::STONE.default_state());
        world.set_state_raw(button, parse("stone_button[face=floor]"));
        for pos in [lever, wire, lamp, button] {
            let before = world.get_state(pos);
            let outcome = world.input(InputSection::A, Input::Use { pos });
            assert!(!outcome.accepted);
            assert_eq!(outcome.status, Status::UNIMPLEMENTED);
            assert_eq!(world.get_state(pos), before);
        }
        assert_eq!(world.scheduled_tick_count(), 0);
        // NC。
        for pos in [lever, wire, lamp] {
            world.neighbor_changed(pos, block::STONE, None);
            assert_eq!(world.take_status(), Status::UNIMPLEMENTED);
        }
        // 設置と撤去 (フラグ 3 の書き込み)。
        let spot = Pos::new(5, 1, 0);
        for text in ["lever", "redstone_wire", "redstone_lamp"] {
            assert!(world.set_block(spot, parse(text), UpdateFlags::ALL));
            assert_eq!(world.take_status(), Status::UNIMPLEMENTED, "{text} の設置");
            assert!(world.remove_block(spot, false));
            assert_eq!(world.take_status(), Status::UNIMPLEMENTED, "{text} の撤去");
        }
        // 置く入力: 族の素子は書かずに UNIMPLEMENTED。壊す入力は、撤去フックで UNIMPLEMENTED が立つ (消えはする)。
        for text in [
            "lever[face=floor]",
            "redstone_wire",
            "redstone_lamp",
            "stone_button[face=floor]",
            "oak_button[face=floor]",
        ] {
            let place = Input::Place {
                pos: spot,
                state: parse(text),
            };
            let outcome = world.input(InputSection::A, place);
            assert!(!outcome.accepted, "{text}");
            assert_eq!(outcome.status, Status::UNIMPLEMENTED, "{text}");
            assert_eq!(world.get_state(spot), StateId::AIR, "{text}");
        }
        let outcome = world.input(InputSection::A, Input::Break { pos: wire });
        assert!(outcome.accepted);
        assert_eq!(outcome.status, Status::UNIMPLEMENTED);
        world.set_state_raw(wire, parse("redstone_wire[east=side,west=side]"));
        // 予約 tick。
        world.schedule_tick(
            lamp,
            block::REDSTONE_LAMP,
            1,
            rse_core::TickPriority::Normal,
        );
        assert_eq!(world.tick(), Status::UNIMPLEMENTED);
        // 信号は 0。信号源の印は表の値のまま。
        assert_eq!(world.signal(lever, Dir::West), 0);
        assert!(world.is_signal_source(world.get_state(wire)));
    }

    // 振り分けは、運ばれた相手の状態をダストの下の腕に渡し、レバーには渡さない。
    // ダストの下の腕は運ばれた状態で判定し (V06 §4.6)、レバーは世界の今の支えで判定する (V09 §4.1)。
    #[cfg(feature = "redstone")]
    #[test]
    fn carried_state_reaches_the_wire_but_not_the_lever() {
        let stone = block::STONE.default_state();
        let down = |world: &mut World, pos: Pos, carried: StateId| {
            let state = world.get_state(pos);
            Engine::update_shape(world, pos, state, Dir::Down, pos.offset(Dir::Down), carried)
        };

        // 世界の真下は石のまま。支えない状態 (空気) が運ばれた時。
        let (mut world, lever, wire, _) = lever_wire_lamp();
        let (lever_state, wire_state) = (world.get_state(lever), world.get_state(wire));
        assert_eq!(down(&mut world, wire, StateId::AIR), StateId::AIR);
        assert_eq!(down(&mut world, lever, StateId::AIR), lever_state);
        assert_eq!(down(&mut world, wire, stone), wire_state);

        // 世界の真下は空気。支える状態 (石) が運ばれた時。
        let (mut world, lever, wire, _) = lever_wire_lamp();
        world.set_state_raw(wire.offset(Dir::Down), StateId::AIR);
        world.set_state_raw(lever.offset(Dir::Down), StateId::AIR);
        assert_eq!(down(&mut world, wire, stone), wire_state);
        assert_eq!(down(&mut world, lever, stone), StateId::AIR);
        assert!(world.take_status().is_ok());
    }

    // 置く入力の材料の腕は、どちらの組み立てでも同じ: 石は置ける (支えは要らない)。空気は置かない。
    // 空気でない所には置けない。壊すと空気に戻る。状態コードは立たない。
    #[test]
    fn inert_blocks_place_and_break_in_any_build() {
        let mut world = new_world(Config::default());
        let stone = block::STONE.default_state();
        let spot = Pos::new(0, 5, 0);
        let place = |world: &mut World, state| {
            world.input(InputSection::A, Input::Place { pos: spot, state })
        };
        let refused = InputOutcome {
            accepted: false,
            status: Status::OK,
        };
        assert_eq!(place(&mut world, StateId::AIR), refused);
        assert!(place(&mut world, stone).accepted);
        assert_eq!(world.get_state(spot), stone);
        assert_eq!(place(&mut world, stone), refused);
        let broke = world.input(InputSection::A, Input::Break { pos: spot });
        assert!(broke.accepted && broke.status.is_ok());
        assert_eq!(world.get_state(spot), StateId::AIR);
        assert_eq!(
            world.input(InputSection::A, Input::Break { pos: spot }),
            refused
        );
        assert_eq!(world.scheduled_tick_count(), 0);
        assert_eq!(world.game_time(), 0);
    }

    // ダイオードの族を外した組み立て: リピーターは状態表に行があるが、振る舞いの腕が無い。ほかの族があっても無くても、
    // 置く・使う・NC は UNIMPLEMENTED を返す。置く時は何も書かず、フックも変化も予約も無い。信号は 0 で、信号源の印は真。
    #[cfg(not(feature = "diode"))]
    #[test]
    fn repeater_is_unimplemented_without_the_feature() {
        let mut world = new_world(Config::default());
        let unimplemented = InputOutcome {
            accepted: false,
            status: Status::UNIMPLEMENTED,
        };
        let floor = Pos::new(0, 0, 0);
        let spot = Pos::new(0, 1, 0);
        world.set_state_raw(floor, block::STONE.default_state());
        world.drain_changes();
        // 置く: 既定の状態でも、向きと遅延を指定しても、書かない。
        for text in [
            "repeater",
            "repeater[delay=3,facing=west,locked=false,powered=false]",
        ] {
            let place = Input::Place {
                pos: spot,
                state: parse(text),
            };
            assert_eq!(world.input(InputSection::A, place), unimplemented, "{text}");
            assert_eq!(world.get_state(spot), StateId::AIR, "{text}");
            assert!(world.drain_changes().is_empty(), "{text}");
            assert_eq!(world.scheduled_tick_count(), 0, "{text}");
        }
        // 使う (遅延の切り替え。V07 §4.14): 状態は変わらない。
        let repeater = block::REPEATER.default_state();
        world.set_state_raw(spot, repeater);
        world.drain_changes();
        let used = world.input(InputSection::A, Input::Use { pos: spot });
        assert_eq!(used, unimplemented);
        assert_eq!(world.get_state(spot), repeater);
        assert!(world.drain_changes().is_empty());
        // NC。
        world.neighbor_changed(spot, block::STONE, None);
        assert_eq!(world.take_status(), Status::UNIMPLEMENTED);
        assert_eq!(world.get_state(spot), repeater);
        assert_eq!(world.scheduled_tick_count(), 0);
        // 信号の問い合わせは世界を書き換えられないので、0 を返すだけ (冒頭の注)。入った状態でも 0。
        world.set_state_raw(spot, parse("repeater[powered=true]"));
        for dir in Dir::ALL {
            assert_eq!(world.signal(spot, dir), 0);
            assert_eq!(world.direct_signal(spot, dir), 0);
            assert_eq!(world.control_input_signal(spot, dir, true), 0);
        }
        assert!(world.is_signal_source(world.get_state(spot)));
        assert!(world.take_status().is_ok());
        // 予約 tick。
        world.set_state_raw(spot, repeater);
        world.schedule_tick(spot, block::REPEATER, 1, rse_core::TickPriority::High);
        assert_eq!(world.tick(), Status::UNIMPLEMENTED);
        assert_eq!(world.get_state(spot), repeater);
        // 設置・形状更新・撤去のフック。
        let delayed = parse("repeater[delay=2]");
        assert!(world.set_block(spot, delayed, UpdateFlags::CLIENTS));
        assert_eq!(world.take_status(), Status::UNIMPLEMENTED);
        world.neighbor_shape_changed(
            Dir::Down,
            StateId::AIR,
            spot,
            floor,
            UpdateFlags::CLIENTS,
            8,
        );
        assert_eq!(world.take_status(), Status::UNIMPLEMENTED);
        assert_eq!(world.get_state(spot), delayed);
        let broke = world.input(InputSection::A, Input::Break { pos: spot });
        assert!(broke.accepted);
        assert_eq!(broke.status, Status::UNIMPLEMENTED);
        // 置いた後のフックの末尾の腕。置く手順からは届かない (置いた時の状態の口が先に止める) ので、直に呼ぶ。
        Engine::set_placed_by(&mut world, spot, repeater);
        assert_eq!(world.take_status(), Status::UNIMPLEMENTED);
        // 1 回の書き込みは、設置・撤去・間接の形状更新の腕のどれからでも UNIMPLEMENTED が立つ。どれか 1 つが黙って何も
        // しない形になっても見分けられるように、腕を 1 つずつ直に呼ぶ。
        let (none, flags) = (StateId::AIR, UpdateFlags::ALL);
        Engine::on_place(&mut world, spot, repeater, none, false);
        assert_eq!(world.take_status(), Status::UNIMPLEMENTED, "設置");
        Engine::on_remove(&mut world, spot, repeater, false);
        assert_eq!(world.take_status(), Status::UNIMPLEMENTED, "撤去");
        Engine::update_indirect_shapes(&mut world, spot, repeater, flags, 8);
        assert_eq!(world.take_status(), Status::UNIMPLEMENTED, "間接");
        assert!(!Engine::block_event(&mut world, spot, repeater, 0, 0));
        assert_eq!(world.take_status(), Status::UNIMPLEMENTED, "イベント");
        // 支えは世界を書き換えられないので、置かない側に倒す (足場があっても偽)。
        assert_eq!(world.get_state(floor), block::STONE.default_state());
        assert!(!Engine::can_survive(&world, spot, repeater));
        assert!(world.take_status().is_ok());
    }

    // ダイオードの族を外した組み立て: コンパレーターは状態表に行があるが、振る舞いの腕が無い。置く・使う・NC・CU・SU・予約 tick・
    // 壊すは UNIMPLEMENTED を返す。置く時は何も書かず、変化も予約も無い (予約順の番号も進まない)。信号は 0 で、信号源の印は真。
    #[cfg(not(feature = "diode"))]
    #[test]
    fn comparator_is_unimplemented_without_the_feature() {
        let mut world = new_world(Config::default());
        let unimplemented = InputOutcome {
            accepted: false,
            status: Status::UNIMPLEMENTED,
        };
        let floor = Pos::new(0, 0, 0);
        let spot = Pos::new(0, 1, 0);
        world.set_state_raw(floor, block::STONE.default_state());
        world.drain_changes();
        // 置く。
        for text in [
            "comparator",
            "comparator[facing=west,mode=subtract,powered=true]",
        ] {
            let place = Input::Place {
                pos: spot,
                state: parse(text),
            };
            assert_eq!(world.input(InputSection::A, place), unimplemented, "{text}");
            assert_eq!(world.get_state(spot), StateId::AIR, "{text}");
            assert!(world.drain_changes().is_empty(), "{text}");
        }
        // 更新を出さずに置くと、状態コードが立たない (冒頭の注)。使うと立ち、状態は変わらない。
        let comparator = block::COMPARATOR.default_state();
        world.set_state_raw(spot, comparator);
        world.drain_changes();
        assert!(world.take_status().is_ok());
        let used = world.input(InputSection::A, Input::Use { pos: spot });
        assert_eq!(used, unimplemented);
        // NC と CU (V04 §4.8)。CU は、東の隣のブロックが変わった形で送る。
        world.neighbor_changed(spot, block::STONE, None);
        assert_eq!(world.take_status(), Status::UNIMPLEMENTED, "NC");
        world.update_neighbour_for_output_signal(spot.offset(Dir::East), block::STONE);
        assert_eq!(world.take_status(), Status::UNIMPLEMENTED, "CU");
        // SU。足場が無くなっても、壊れずに残る。
        let (none, flags) = (StateId::AIR, UpdateFlags::CLIENTS);
        world.neighbor_shape_changed(Dir::Down, none, spot, floor, flags, 8);
        assert_eq!(world.take_status(), Status::UNIMPLEMENTED, "SU");
        // ここまで、状態は変わらず、予約も積まれていない。
        assert_eq!(world.get_state(spot), comparator);
        assert!(world.drain_changes().is_empty());
        assert_eq!((world.scheduled_tick_count(), world.sub_tick()), (0, 0));
        // 信号の問い合わせは世界を書き換えられないので、0 を返すだけ (冒頭の注)。点いた状態でも 0。
        world.set_state_raw(spot, parse("comparator[powered=true]"));
        for dir in Dir::ALL {
            assert_eq!(world.signal(spot, dir), 0);
            assert_eq!(world.direct_signal(spot, dir), 0);
            for diodes_only in [true, false] {
                assert_eq!(world.control_input_signal(spot, dir, diodes_only), 0);
            }
        }
        assert!(world.is_signal_source(world.get_state(spot)));
        assert!(world.take_status().is_ok());
        world.set_state_raw(spot, comparator);
        // 予約 tick。
        let priority = rse_core::TickPriority::High;
        world.schedule_tick(spot, block::COMPARATOR, 1, priority);
        assert_eq!(world.tick(), Status::UNIMPLEMENTED);
        assert_eq!(world.get_state(spot), comparator);
        // 書き込みで立てるのは腕だけ (BE は骨格が作り、状態コードを立てない)。書き込み 1 回では複数の腕が走るので、どれか
        // 1 つの腕が黙って何もしない形になっても見分けられるように、腕を 1 つずつ直に呼ぶ。
        let mut raised = |what: &str, call: &dyn Fn(&mut World)| {
            call(&mut world);
            assert_eq!(world.take_status(), Status::UNIMPLEMENTED, "{what}");
        };
        raised("NC の腕", &|w| {
            Engine::neighbor_changed(w, spot, comparator, block::STONE, None, false);
        });
        raised("SU の腕", &|w| {
            let next = Engine::update_shape(w, spot, comparator, Dir::Down, floor, none);
            assert_eq!(next, comparator);
        });
        raised("間接の腕", &|w| {
            Engine::update_indirect_shapes(w, spot, comparator, flags, 8);
        });
        raised("設置の腕", &|w| {
            Engine::on_place(w, spot, comparator, none, false);
        });
        raised("撤去の腕", &|w| {
            Engine::on_remove(w, spot, comparator, false);
        });
        raised("予約 tick の腕", &|w| {
            Engine::scheduled_tick(w, spot, comparator);
        });
        raised("イベントの腕", &|w| {
            assert!(!Engine::block_event(w, spot, comparator, 0, 0));
        });
        raised("使うの腕", &|w| {
            assert!(!Engine::use_block(w, spot, comparator));
        });
        // 置いた後のフック。置く手順からは届かない (置いた時の状態の口が先に止める)。
        raised("置いた後の腕", &|w| {
            Engine::set_placed_by(w, spot, comparator);
        });
        // 読むだけの口は状態コードを立てられない。置いた時の状態は「規則が無い」、支えは置かない側に倒す。
        let placed = Engine::placement_state(&world, spot, comparator);
        assert_eq!(placed, Placement::Unimplemented);
        assert!(!Engine::can_survive(&world, spot, comparator));
        assert!(world.take_status().is_ok());
        // 壊す: 空気になり、書き込みの中 (撤去の腕・間接の腕) で立つ。
        let broke = world.input(InputSection::A, Input::Break { pos: spot });
        assert!(broke.accepted);
        assert_eq!(broke.status, Status::UNIMPLEMENTED);
        assert_eq!(world.get_state(spot), StateId::AIR);
    }

    /// その位置の BE の値。
    fn be_output(world: &World, pos: Pos) -> Option<i32> {
        world
            .block_entity(pos)
            .map(|BlockEntity::Comparator { output }| *output)
    }

    // コンパレーターの BE は、どの道で置いても値 0 で入る (V07 §3.2)。feature の条件が無いので、どの組み立てでも同じ。
    // ダイオードの族を外した組み立てでは、書き込みで UNIMPLEMENTED が立つが、BE は作られ、壊せば外れる。
    #[test]
    fn comparator_gets_a_zero_be_on_every_path() {
        let spot = Pos::new(0, 1, 0);
        let first = block::COMPARATOR.first_state().0;
        for state in (first..first + block::COMPARATOR.state_count()).map(StateId) {
            // 更新を出さずに置く。点いていても断らず、値 0 で入る。
            let mut world = new_world(Config::default());
            assert!(world.set_state_raw(spot, state), "{state}");
            assert_eq!(be_output(&world, spot), Some(0), "{state}");
            assert!(world.take_status().is_ok(), "{state}");
            // 書き込み。
            let mut world = new_world(Config::default());
            assert!(world.set_block(spot, state, UpdateFlags::ALL), "{state}");
            assert_eq!(be_output(&world, spot), Some(0), "{state}");
            let status = if cfg!(feature = "diode") {
                Status::OK
            } else {
                Status::UNIMPLEMENTED
            };
            assert_eq!(world.take_status(), status, "{state}");
            // 壊す。
            assert!(
                world
                    .input(InputSection::A, Input::Break { pos: spot })
                    .accepted
            );
            assert_eq!(be_output(&world, spot), None, "{state}");
            assert_eq!(world.block_entities().count(), 0);
        }
        // 読み込みの前の確かめは、点いた物だけを返す。
        let world = new_world(Config::default());
        let lit = parse("comparator[powered=true]");
        let unlit = block::COMPARATOR.default_state();
        assert_eq!(world.first_unloadable_raw([(spot, unlit)]), None);
        assert_eq!(world.first_unloadable_raw([(spot, lit)]), Some(spot));
    }

    // BE の口の腕: 受け付けるか・引き継ぐか・外す前・アナログ値。今の表の全部の状態で見る。
    #[test]
    fn be_arms_table() {
        let mut world = new_world(Config::default());
        let spot = Pos::new(0, 1, 0);
        let be = BlockEntity::Comparator { output: 0 };
        let comparator = block::COMPARATOR.default_state();
        let (mut with_be, mut made) = (0, 0);
        for state in (0..rse_core::state::STATE_COUNT as u16).map(StateId) {
            // コンパレーターの BE を受け付けるのは、コンパレーターの状態だけ。
            let is_comparator = state.behavior() == Behavior::Comparator;
            assert_eq!(
                Engine::block_entity_fits(&world, &be, state),
                is_comparator,
                "{state}"
            );
            // 引き継ぐ組は無い。
            assert!(
                !Engine::keeps_block_entity(&world, state, comparator),
                "{state}"
            );
            assert!(
                !Engine::keeps_block_entity(&world, comparator, state),
                "{state}"
            );
            // アナログ出力を持つ行が無いので、どの向きでも 0。
            for dir in Dir::ALL {
                assert_eq!(Engine::analog_output_signal(&world, spot, state, dir), 0);
            }
            // 作る口: BE を持つ印の状態は、今は全部コンパレーターで、値 0 を作る。
            if state.has(rse_core::state::flag::HAS_BE) {
                with_be += 1;
                let answer = Engine::new_block_entity(&world, spot, state);
                made += usize::from(answer == NewBlockEntity::Made(be.clone()));
            } else {
                let answer = Engine::new_block_entity(&world, spot, state);
                assert_eq!(answer, NewBlockEntity::Unimplemented, "{state}");
            }
        }
        assert_eq!((with_be, made), (16, 16));
        // 外す前の口は何もしない。東と、石越しの西に、床の無い受け手のコンパレーターを置く。CU が届くと、受け手は足場が無くて
        // 壊れ、変化が出る (ダイオードの族を外した組み立てでは UNIMPLEMENTED が立つ)。trace ありの組み立てでは、更新の記録が
        // 1 件も増えないことも見る。受け手に入力は無いので、予約の数では見分けられない。
        world.set_state_raw(spot, comparator);
        world.set_state_raw(Pos::new(1, 1, 0), comparator);
        world.set_state_raw(Pos::new(-1, 1, 0), block::STONE.default_state());
        world.set_state_raw(Pos::new(-2, 1, 0), comparator);
        world.drain_changes();
        #[cfg(feature = "trace")]
        world.take_trace();
        Engine::pre_remove_side_effects(&mut world, spot, comparator);
        #[cfg(feature = "trace")]
        assert!(world.trace().is_empty());
        assert!(world.drain_changes().is_empty());
        assert_eq!(world.sub_tick(), 0);
        assert_eq!(be_output(&world, spot), Some(0));
        assert!(world.take_status().is_ok());
    }

    // ダストは、コンパレーターに状態表の列で接続する (V06 §4.1・V07 §4.16)。16 状態のどれでも、水平 4 面とも。
    // 置く入力でダストを置くと、置いた時の状態は、コンパレーターの方へ伸びた直線になる (接続 1 本。V06 §4.3)。
    // 斜め (1 段上) のダストは接続しない。ダストの設置フックの NC がコンパレーターに届くので、ダイオードの族の腕が無ければ、
    // 状態コードは UNIMPLEMENTED になる (接続は、どの組み立てでも同じ)。
    #[cfg(feature = "redstone")]
    #[test]
    fn wire_connects_to_a_comparator_on_all_four_sides() {
        use rse_blocks_redstone::wire::{Shape, connection_state};
        for i in 0..block::COMPARATOR.state_count() {
            let state = StateId(block::COMPARATOR.first_state().0 + i);
            let mut world = new_world(Config::default());
            for x in 0..=4 {
                for z in 0..=4 {
                    world.set_state_raw(Pos::new(x, 0, z), block::STONE.default_state());
                }
            }
            let comparator = Pos::new(2, 1, 2);
            world.set_state_raw(comparator, state);
            for dir in Dir::HORIZONTAL {
                let wire = comparator.offset(dir);
                let place = Input::Place {
                    pos: wire,
                    state: block::REDSTONE_WIRE.default_state(),
                };
                let out = world.input(InputSection::A, place);
                assert!(out.accepted, "{state}");
                let status = if cfg!(feature = "diode") {
                    Status::OK
                } else {
                    Status::UNIMPLEMENTED
                };
                assert_eq!(out.status, status, "{state} {dir:?}");
                let expect = if matches!(dir, Dir::North | Dir::South) {
                    "redstone_wire[east=none,north=side,power=0,south=side,west=none]"
                } else {
                    "redstone_wire[east=side,north=none,power=0,south=none,west=side]"
                };
                assert_eq!(world.get_state(wire).to_string(), expect, "{state} {dir:?}");
                world.set_state_raw(wire, StateId::AIR);
                // 1 段上のダストから見ると、横は空気で、その真下がコンパレーター。
                let above = wire.offset(Dir::Up);
                let shape = connection_state(&world, above, Shape::DOT);
                assert_eq!(shape, Shape::DOT, "{state} {dir:?} 斜め");
            }
        }
    }

    // ダストは、リピーターに状態表の列で接続する (V06 §4.1・V07 §4.16)。前後の軸の 2 方向だけ。ダイオードの族の腕が
    // 無い組み立てでも、接続は同じである。
    // 置く入力でダストを置くと、置いた時の状態は直線になる。横に置いたダストは接続しない。
    // どちらも、ダストの設置フックの NC がリピーターに届くので、族の腕が無ければ、状態コードは UNIMPLEMENTED になる。
    #[cfg(feature = "redstone")]
    #[test]
    fn wire_connects_to_a_repeater_along_its_axis() {
        use rse_blocks_redstone::wire::{Shape, connection_state};
        let mut world = new_world(Config::default());
        for x in 0..=4 {
            for z in 0..=4 {
                world.set_state_raw(Pos::new(x, 0, z), block::STONE.default_state());
            }
        }
        let repeater = Pos::new(2, 1, 2);
        // facing は入力の側 (V07 §2.1)。北向きなら、軸は南北。
        world.set_state_raw(repeater, parse("repeater[facing=north]"));
        for dir in Dir::HORIZONTAL {
            let wire = repeater.offset(dir);
            let on_axis = matches!(dir, Dir::North | Dir::South);
            assert_eq!(
                connection_state(&world, wire, Shape::DOT) != Shape::DOT,
                on_axis,
                "{dir:?}"
            );
            let place = Input::Place {
                pos: wire,
                state: block::REDSTONE_WIRE.default_state(),
            };
            let out = world.input(InputSection::A, place);
            assert!(out.accepted, "{dir:?}");
            let status = if cfg!(feature = "diode") {
                Status::OK
            } else {
                Status::UNIMPLEMENTED
            };
            assert_eq!(out.status, status, "{dir:?}");
            let expect = if on_axis {
                "redstone_wire[east=none,north=side,power=0,south=side,west=none]"
            } else {
                "redstone_wire[east=side,north=side,power=0,south=side,west=side]"
            };
            assert_eq!(world.get_state(wire).to_string(), expect, "{dir:?}");
            world.set_state_raw(wire, StateId::AIR);
        }
    }

    /// 石の床の上に、レバー → ダスト → リピーター (遅延 2) → ランプを、西から東へ並べる (更新を出さずに置く)。
    /// 出力が東へ出るのは facing=west (入力の側) の時。
    #[cfg(all(feature = "redstone", feature = "diode"))]
    fn lever_wire_repeater_lamp() -> (World, Pos, Pos, Pos) {
        let (mut world, lever, _, repeater) = lever_wire_lamp();
        let lamp = repeater.offset(Dir::East);
        world.set_state_raw(lamp.offset(Dir::Down), block::STONE.default_state());
        world.set_state_raw(repeater, parse("repeater[delay=2,facing=west]"));
        world.set_state_raw(lamp, parse("redstone_lamp[lit=false]"));
        (world, lever, repeater, lamp)
    }

    // 族を入れた組み立て: リピーターのどの口も、振り分けを通して動く。状態コードは 1 つも立たない。
    #[cfg(all(feature = "redstone", feature = "diode"))]
    #[test]
    fn diode_family_is_dispatched() {
        let (mut world, lever, repeater, lamp) = lever_wire_repeater_lamp();
        let at = |world: &World, pos| world.get_state(pos).to_string();
        // NC と予約 tick: レバーを入れると、4 gt 後に点く。前のランプはその場で点く。
        let used = world.input(InputSection::A, Input::Use { pos: lever });
        assert!(used.accepted && used.status.is_ok());
        for _ in 0..3 {
            assert!(world.tick().is_ok());
            assert_eq!(at(&world, lamp), "redstone_lamp[lit=false]");
        }
        assert!(world.tick().is_ok());
        assert_eq!(
            at(&world, repeater),
            "repeater[delay=2,facing=west,locked=false,powered=true]"
        );
        assert_eq!(at(&world, lamp), "redstone_lamp[lit=true]");
        // 信号: 前の読み手 (東) が西へ問う時だけ 15。弱い信号も強い信号も同じ。
        for dir in Dir::ALL {
            let expect = if dir == Dir::West { 15 } else { 0 };
            assert_eq!(world.signal(repeater, dir), expect, "{dir:?}");
            assert_eq!(world.direct_signal(repeater, dir), expect, "{dir:?}");
        }
        assert!(world.is_signal_source(world.get_state(repeater)));
        // 使う: 遅延が 3 になる。
        let used = world.input(InputSection::A, Input::Use { pos: repeater });
        assert!(used.accepted && used.status.is_ok());
        assert_eq!(
            at(&world, repeater),
            "repeater[delay=3,facing=west,locked=false,powered=true]"
        );
        // 撤去フック: 壊すと、前のランプは信号を失い、4 gt 後に消える。
        let broke = world.input(InputSection::A, Input::Break { pos: repeater });
        assert!(broke.accepted && broke.status.is_ok());
        for _ in 0..4 {
            assert_eq!(at(&world, lamp), "redstone_lamp[lit=true]");
            assert!(world.tick().is_ok());
        }
        assert_eq!(at(&world, lamp), "redstone_lamp[lit=false]");
        // 置く: 置いた時の状態 → 支え → 置いた後のフック (1 gt の予約)。ダストに入力があるので、次の tick に点く。
        let place = Input::Place {
            pos: repeater,
            state: parse("repeater[delay=4,facing=west]"),
        };
        let placed = world.input(InputSection::A, place);
        assert!(placed.accepted && placed.status.is_ok());
        assert!(world.has_scheduled_tick(repeater, block::REPEATER));
        assert!(world.tick().is_ok());
        assert_eq!(
            at(&world, repeater),
            "repeater[delay=1,facing=west,locked=false,powered=true]"
        );
        // 形状更新: 足場の石をフラグ 2 で消すと、壊れる。ブロックイベントは使わない。
        let state = world.get_state(repeater);
        assert!(!Engine::block_event(&mut world, repeater, state, 0, 0));
        assert!(world.set_block(
            repeater.offset(Dir::Down),
            StateId::AIR,
            UpdateFlags::CLIENTS
        ));
        assert_eq!(at(&world, repeater), "air");
        assert!(world.take_status().is_ok());
        // 足場の無い所には置けない。
        let refused = world.input(InputSection::A, place);
        assert!(!refused.accepted && refused.status.is_ok());
    }

    // 読み込んだ (更新を出さずに置いた) 入ったリピーターは、前へ 15 を出す。前の石を強充電し、その先のランプが読める。
    // ランプは石の先にあり、リピーターの周り 6 マスに入らない。届くのは前方更新 (前の周りの 5 件) だけである。
    // - 使う (出力の変わらない delay の変化) でも、設置フックの前方更新が届き、読み込んだまま消えていたランプが点く (V07 §4.12)。
    // - 入力が無いので、NC が届けば OFF を積む。
    // - 壊すと、撤去フックの前方更新が届き、ランプが 4 gt の消灯を積む (V07 §4.13)。
    // どこでも状態コードは立たない。
    #[cfg(all(feature = "redstone", feature = "diode"))]
    #[test]
    fn loaded_repeater_outputs_at_once() {
        let mut world = new_world(Config::default());
        let repeater = Pos::new(0, 1, 0);
        let (stone, lamp) = (Pos::new(1, 1, 0), Pos::new(2, 1, 0));
        world.set_state_raw(repeater.offset(Dir::Down), block::STONE.default_state());
        world.set_state_raw(repeater, parse("repeater[facing=west,powered=true]"));
        world.set_state_raw(stone, block::STONE.default_state());
        world.set_state_raw(lamp, block::REDSTONE_LAMP.default_state());
        assert_eq!(world.direct_signal_to(stone), 15);
        assert!(world.has_neighbor_signal(lamp));
        let used = world.input(InputSection::A, Input::Use { pos: repeater });
        assert!(used.accepted && used.status.is_ok());
        assert_eq!(world.get_state(lamp).to_string(), "redstone_lamp[lit=true]");
        assert_eq!(world.scheduled_tick_count(), 0);
        world.neighbor_changed(repeater, block::STONE, None);
        assert!(world.has_scheduled_tick(repeater, block::REPEATER));
        assert!(!world.has_scheduled_tick(lamp, block::REDSTONE_LAMP));
        let broke = world.input(InputSection::A, Input::Break { pos: repeater });
        assert!(broke.accepted && broke.status.is_ok());
        assert!(world.has_scheduled_tick(lamp, block::REDSTONE_LAMP));
        assert!(world.take_status().is_ok());
    }

    // 振り分けの撤去の腕は、「ピストンで動いたか」をそのまま渡す (V07 §4.13 の「撤去」)。上と同じ盤面で、ランプ (前の石の
    // 先) に前方更新が届いて消灯を積むのは、ピストンの移動でない時だけである。
    #[cfg(all(feature = "redstone", feature = "diode"))]
    #[test]
    fn removal_passes_the_moved_flag_to_the_repeater() {
        for moved in [false, true] {
            let mut world = new_world(Config::default());
            let (repeater, lamp) = (Pos::new(0, 1, 0), Pos::new(2, 1, 0));
            world.set_state_raw(repeater.offset(Dir::Down), block::STONE.default_state());
            world.set_state_raw(repeater, parse("repeater[facing=west,powered=true]"));
            world.set_state_raw(repeater.offset(Dir::East), block::STONE.default_state());
            world.set_state_raw(lamp, parse("redstone_lamp[lit=true]"));
            assert!(world.remove_block(repeater, moved));
            assert_eq!(world.get_state(repeater), StateId::AIR);
            let off = world.has_scheduled_tick(lamp, block::REDSTONE_LAMP);
            assert_eq!(off, !moved, "moved {moved}");
            assert!(world.take_status().is_ok());
        }
    }

    // 振り分けは、運ばれた相手の状態を、リピーターの下の腕にも渡す。世界の今の真下は読まない
    // (V07 §4.15。repeater の update_shape の注)。
    #[cfg(feature = "diode")]
    #[test]
    fn carried_state_reaches_the_repeater() {
        let mut world = new_world(Config::default());
        let pos = Pos::new(0, 1, 0);
        let (state, stone) = (
            block::REPEATER.default_state(),
            block::STONE.default_state(),
        );
        let below = pos.offset(Dir::Down);
        for (here, carried, expect) in [
            (stone, StateId::AIR, StateId::AIR),
            (stone, stone, state),
            (StateId::AIR, StateId::AIR, StateId::AIR),
            (StateId::AIR, stone, state),
        ] {
            world.set_state_raw(below, here);
            world.set_state_raw(pos, state);
            let got = Engine::update_shape(&mut world, pos, state, Dir::Down, below, carried);
            assert_eq!(got, expect, "{here} {carried}");
        }
        assert!(world.take_status().is_ok());
    }

    // レッドストーンブロック (V08 §4.3): 13 の口 (NC・SU・間接・設置・撤去・予約 tick・イベント・使う・置いた時の状態・支え・置いた後・
    // 弱い信号・強い信号) のどれも振り分けを通して動き、状態コードは 1 つも立たない。
    #[cfg(feature = "redstone")]
    #[test]
    fn redstone_block_is_dispatched() {
        let mut world = new_world(Config::default());
        let spot = Pos::new(0, 5, 0);
        let rb = block::REDSTONE_BLOCK.default_state();
        let none = StateId::AIR;
        // 宙に置ける。置いた後も壊した後も、予約は無い。
        let place = Input::Place {
            pos: spot,
            state: rb,
        };
        assert_eq!(
            world.input(InputSection::A, place),
            InputOutcome {
                accepted: true,
                status: Status::OK
            }
        );
        for dir in Dir::ALL {
            assert_eq!(world.signal(spot, dir), 15);
            assert_eq!(world.direct_signal(spot, dir), 0);
            assert_eq!(world.control_input_signal(spot, dir, false), 15);
            assert_eq!(world.control_input_signal(spot, dir, true), 0);
        }
        assert!(world.is_signal_source(rb) && !world.is_conductor(spot));
        // 使う・NC・SU・予約 tick・イベントは何もしない。
        let used = world.input(InputSection::A, Input::Use { pos: spot });
        assert!(!used.accepted && used.status.is_ok());
        world.neighbor_changed(spot, block::STONE, None);
        let flags = UpdateFlags::ALL;
        world.neighbor_shape_changed(Dir::Down, none, spot, spot.offset(Dir::Down), flags, 8);
        Engine::on_place(&mut world, spot, rb, none, false);
        Engine::on_remove(&mut world, spot, rb, false);
        Engine::update_indirect_shapes(&mut world, spot, rb, flags, 8);
        Engine::set_placed_by(&mut world, spot, rb);
        assert!(!Engine::block_event(&mut world, spot, rb, 0, 0));
        assert!(Engine::can_survive(&world, spot, rb));
        assert_eq!(
            Engine::placement_state(&world, spot, rb),
            Placement::State(rb)
        );
        assert!(world.take_status().is_ok());
        assert_eq!(world.sub_tick(), 0);
        world.schedule_tick(
            spot,
            block::REDSTONE_BLOCK,
            1,
            rse_core::TickPriority::Normal,
        );
        assert!(world.tick().is_ok());
        assert_eq!(world.get_state(spot), rb);
        let broke = world.input(InputSection::A, Input::Break { pos: spot });
        assert!(broke.accepted && broke.status.is_ok());
    }

    // 設置フックも撤去フックも無く、2 段送信は無い (V08 §4.3.2): 置いても壊しても、距離 2 の 18 マスへは NC が届かない。
    // 距離 2 に、点いたまま受電していないランプを置く。NC が届けば消灯の予約を積む。6 隣の石は強充電されないので、受電もしない。
    #[cfg(feature = "redstone")]
    #[test]
    fn redstone_block_updates_stop_at_the_six_neighbors() {
        let spot = Pos::new(0, 5, 0);
        let mut world = new_world(Config::default());
        let mut far = Vec::new();
        for a in Dir::ALL {
            world.set_state_raw(spot.offset(a), block::STONE.default_state());
            for b in Dir::ALL {
                let pos = spot.offset(a).offset(b);
                if pos != spot && !far.contains(&pos) {
                    far.push(pos);
                }
            }
        }
        assert_eq!(far.len(), 18);
        for pos in &far {
            world.set_state_raw(*pos, parse("redstone_lamp[lit=true]"));
        }
        let state = block::REDSTONE_BLOCK.default_state();
        for moved in [false, true] {
            let place = Input::Place { pos: spot, state };
            assert!(world.input(InputSection::A, place).accepted);
            assert_eq!(world.sub_tick(), 0, "置く");
            if moved {
                assert!(world.remove_block(spot, true));
            } else {
                assert!(
                    world
                        .input(InputSection::A, Input::Break { pos: spot })
                        .accepted
                );
            }
            assert_eq!(world.sub_tick(), 0, "壊す (移動 {moved})");
        }
        assert!(world.take_status().is_ok());
        // 見張りに歯があること: NC が 1 件届けば積む。
        world.neighbor_changed(far[0], block::STONE, None);
        assert_eq!(world.sub_tick(), 1);
    }

    // 信号と、置く入力の 2 つを除いた 9 つの口は、直に呼んでも何も出さない (V08 §4.3.2・§2.4)。族の Bench でなく、配る版の腕を見る。
    // 移動の引数のある 3 つは真と偽の両方で呼ぶので、12 通り。ほかの引数 (NC の送り元・SU の相手・設置の前の状態・間接のフラグと
    // 残り回数・イベントの 2 つの値) は、1 通りの中で回す。1 つごとに新しい世界で、予約順のカウンター・変化の列・待っているブロック
    // イベントの数・状態コード・答えを見る。trace ありの組み立てでは、更新の記録が 1 件も増えないことも見る。盤面は 4 つ:
    // (a) そのマスは空気。周り 24 マスが、点いたまま受電していないランプ (NC が届けば消灯を積む)。
    // (b) そのマスは空気。6 隣が、そのマスに付いたレバー (SU が届けば支えを失って消える)。
    // (c) そのマスは RB。6 隣が、消えたまま受電しているランプ (NC が届けばその場で点く)。
    // (d) そのマスは空気。水平の 4 隣が、床の無いコンパレーター (CU か NC が届けば、足場が無くて壊れる。ダイオードの族を外した
    //     組み立てでは、CU・NC・SU のどれが届いても UNIMPLEMENTED が立つ)。
    #[cfg(feature = "redstone")]
    #[test]
    fn redstone_block_hooks_send_nothing() {
        let spot = Pos::new(0, 5, 0);
        let (rb, none, flags) = (
            block::REDSTONE_BLOCK.default_state(),
            StateId::AIR,
            UpdateFlags::ALL,
        );
        type Call<'a> = (&'a str, &'a dyn Fn(&mut World));
        let kinds = || (0..rse_core::state::BLOCK_COUNT as u16).map(|b| BlockId(b).default_state());
        let calls: [Call<'_>; 12] = [
            ("設置", &|w| {
                for old in kinds() {
                    Engine::on_place(w, spot, rb, old, false);
                }
            }),
            ("設置 (移動)", &|w| {
                for old in kinds() {
                    Engine::on_place(w, spot, rb, old, true);
                }
            }),
            ("撤去", &|w| Engine::on_remove(w, spot, rb, false)),
            ("撤去 (移動)", &|w| Engine::on_remove(w, spot, rb, true)),
            ("置いた後", &|w| Engine::set_placed_by(w, spot, rb)),
            ("間接", &|w| {
                for (f, left) in [(3, 8), (10, 511), (2, 511), (2, 0)] {
                    Engine::update_indirect_shapes(w, spot, rb, UpdateFlags(f), left);
                }
            }),
            ("NC", &|w| {
                for src in kinds() {
                    Engine::neighbor_changed(w, spot, rb, src.block(), None, false);
                }
            }),
            ("NC (移動)", &|w| {
                for src in kinds() {
                    Engine::neighbor_changed(w, spot, rb, src.block(), None, true);
                }
            }),
            ("SU", &|w| {
                for other in kinds() {
                    for d in Dir::ALL {
                        let same = Engine::update_shape(w, spot, rb, d, spot.offset(d), other);
                        assert_eq!(same, rb);
                    }
                }
            }),
            ("予約", &|w| Engine::scheduled_tick(w, spot, rb)),
            ("イベント", &|w| {
                for (a, b) in [(0, 0), (1, 0), (0, 1)] {
                    assert!(!Engine::block_event(w, spot, rb, a, b));
                }
            }),
            ("使う", &|w| assert!(!Engine::use_block(w, spot, rb))),
        ];
        let board = |kind: usize| {
            let mut world = new_world(Config::default());
            if kind == 2 {
                world.set_state_raw(spot, rb);
            }
            for a in Dir::ALL {
                let near = spot.offset(a);
                match kind {
                    0 => {
                        for pos in Dir::ALL.map(|b| near.offset(b)) {
                            if pos != spot {
                                world.set_state_raw(pos, parse("redstone_lamp[lit=true]"));
                            }
                        }
                        world.set_state_raw(near, parse("redstone_lamp[lit=true]"));
                    }
                    1 => {
                        let props = match a {
                            Dir::Up => "face=floor,facing=east",
                            Dir::Down => "face=ceiling,facing=east",
                            Dir::North => "face=wall,facing=north",
                            Dir::South => "face=wall,facing=south",
                            Dir::West => "face=wall,facing=west",
                            Dir::East => "face=wall,facing=east",
                        };
                        world.set_state_raw(near, parse(&format!("lever[{props}]")));
                    }
                    2 => {
                        world.set_state_raw(near, parse("redstone_lamp[lit=false]"));
                    }
                    _ if Dir::HORIZONTAL.contains(&a) => {
                        world.set_state_raw(near, block::COMPARATOR.default_state());
                    }
                    _ => {}
                }
            }
            world.drain_changes();
            world
        };
        for kind in 0..4 {
            for (what, call) in calls {
                let mut world = board(kind);
                #[cfg(feature = "trace")]
                world.take_trace();
                call(&mut world);
                #[cfg(feature = "trace")]
                assert!(world.trace().is_empty(), "{kind} {what}");
                assert_eq!(world.pending_block_events(), 0, "{kind} {what}");
                assert_eq!(world.sub_tick(), 0, "{kind} {what}");
                assert!(world.drain_changes().is_empty(), "{kind} {what}");
                assert!(world.take_status().is_ok(), "{kind} {what}");
            }
        }
        // 見張りに歯があること: (a) は NC 1 件で予約を積み、(b) は SU 1 件で消え、(c) は NC 1 件で点き、(d) は CU 1 件で 4 つとも壊れる
        // (ダイオードの族を外した組み立てでは、UNIMPLEMENTED が立つ)。
        let near = spot.offset(Dir::East);
        let mut world = board(0);
        world.neighbor_changed(near, block::STONE, None);
        assert_eq!(world.sub_tick(), 1);
        let mut world = board(1);
        world.neighbor_shape_changed(Dir::West, none, near, spot, flags, 8);
        assert_eq!(world.drain_changes().len(), 1);
        let mut world = board(2);
        world.neighbor_changed(near, block::STONE, None);
        assert_eq!(world.drain_changes().len(), 1);
        let mut world = board(3);
        world.update_neighbour_for_output_signal(spot, block::REDSTONE_BLOCK);
        if cfg!(feature = "diode") {
            assert_eq!(world.drain_changes().len(), 4);
            assert!(world.take_status().is_ok());
        } else {
            assert_eq!(world.take_status(), Status::UNIMPLEMENTED);
        }
    }

    // 族を外した組み立て: レッドストーンブロックは状態表に行があるが、振る舞いの腕が無い。ダイオードの族があっても無くても、
    // 置く・使う・NC・SU・予約 tick・壊すは UNIMPLEMENTED を返し、置く時は何も書かない。信号は 0。
    // 信号源の印・非導体・ダイオード限定でない側面の 15 は、状態表と骨格だけで決まるので残る。
    #[cfg(not(feature = "redstone"))]
    #[test]
    fn redstone_block_is_unimplemented_without_the_feature() {
        let mut world = new_world(Config::default());
        let unimplemented = InputOutcome {
            accepted: false,
            status: Status::UNIMPLEMENTED,
        };
        let spot = Pos::new(0, 5, 0);
        let rb = block::REDSTONE_BLOCK.default_state();
        let none = StateId::AIR;
        let place = Input::Place {
            pos: spot,
            state: rb,
        };
        assert_eq!(world.input(InputSection::A, place), unimplemented);
        assert_eq!(world.get_state(spot), none);
        assert!(world.drain_changes().is_empty());
        world.set_state_raw(spot, rb);
        world.drain_changes();
        assert!(world.take_status().is_ok());
        for dir in Dir::ALL {
            assert_eq!(world.signal(spot, dir), 0);
            assert_eq!(world.direct_signal(spot, dir), 0);
            assert_eq!(world.control_input_signal(spot, dir, false), 15);
            assert_eq!(world.control_input_signal(spot, dir, true), 0);
        }
        assert!(world.is_signal_source(rb) && !world.is_conductor(spot));
        assert!(world.take_status().is_ok());
        let used = world.input(InputSection::A, Input::Use { pos: spot });
        assert_eq!(used, unimplemented);
        let flags = UpdateFlags::ALL;
        let mut raised = |what: &str, call: &dyn Fn(&mut World)| {
            call(&mut world);
            assert_eq!(world.take_status(), Status::UNIMPLEMENTED, "{what}");
        };
        raised("NC", &|w| {
            Engine::neighbor_changed(w, spot, rb, block::STONE, None, false);
        });
        raised("SU", &|w| {
            assert_eq!(
                Engine::update_shape(w, spot, rb, Dir::Down, spot.offset(Dir::Down), none),
                rb
            );
        });
        raised("間接", &|w| {
            Engine::update_indirect_shapes(w, spot, rb, flags, 8)
        });
        raised("設置", &|w| Engine::on_place(w, spot, rb, none, false));
        raised("撤去", &|w| Engine::on_remove(w, spot, rb, false));
        raised("予約", &|w| Engine::scheduled_tick(w, spot, rb));
        raised("イベント", &|w| {
            assert!(!Engine::block_event(w, spot, rb, 0, 0));
        });
        raised("使う", &|w| assert!(!Engine::use_block(w, spot, rb)));
        raised("置いた後", &|w| Engine::set_placed_by(w, spot, rb));
        assert_eq!(
            Engine::placement_state(&world, spot, rb),
            Placement::Unimplemented
        );
        assert!(!Engine::can_survive(&world, spot, rb));
        let broke = world.input(InputSection::A, Input::Break { pos: spot });
        assert!(broke.accepted);
        assert_eq!(broke.status, Status::UNIMPLEMENTED);
        assert_eq!(world.get_state(spot), none);
    }

    // 材料 (石・空気) は、どちらの組み立てでも何も立てない。
    #[test]
    fn inert_blocks_never_raise() {
        let mut world = new_world(Config::default());
        let spot = Pos::new(0, 0, 0);
        assert!(world.set_block(spot, block::STONE.default_state(), UpdateFlags::ALL));
        assert!(
            !world
                .input(InputSection::A, Input::Use { pos: spot })
                .accepted
        );
        assert!(world.remove_block(spot, false));
        assert!(world.tick().is_ok());
        assert!(world.take_status().is_ok());
    }
}
