//! 族のテスト用の Rules。
//!
//! 族は rse-engine に依存できず、ほかの族にも依存しない。ここは、この族だけを動かす最小の振り分けで、テストの時だけ組まれる
//! (配る版の振り分けは rse-engine にある)。ダストと組んだ試験は、rse-engine の tests と conformance の fixture が持つ。
//!
//! - 届いた NC・SU と、フックが呼ばれた順を記録する。
//! - 位置ごとに、NC を受けた時の動作を仕込める (1 回だけ走る)。連鎖を、ほかの素子なしで起こすためである。
//! - 信号は、読む所を確かめるための最小の物だけを返す。
//!   - 入ったレバー: 弱い信号 15 を全方向、強い信号 15 を真下の読み手にだけ (床置きの形。V09 §4.1)。
//!   - ダスト: 信号の口ではいつも 0。リピーターが power を状態から直に読むこと (V07 §4.2 の手順 3) を見るため。
//!   - リピーターとコンパレーター: 配る版と同じ。

use crate::{can_survive, comparator, repeater};
use rse_core::state::block;
use rse_core::{
    Behavior, BlockEntity, BlockId, Config, Dir, Input, InputOutcome, InputSection, Level,
    Orientation, Placement, Pos, Rules, StateId, TickPriority, UpdateFlags,
};
use std::collections::BTreeMap;

/// 記録する事象。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Ev {
    /// NC を受けた。(受け手, 送り元)。
    Nc(Pos, BlockId),
    /// SU を受けた。(受け手, 受け手から見た相手の向き)。
    Su(Pos, Dir),
    /// 設置フックが呼ばれた。
    Place(Pos),
    /// 撤去フックが呼ばれた。
    Remove(Pos),
    /// 予約 tick が配送された。
    Tick(Pos),
}

/// 仕込む動作。
#[derive(Clone, Copy, Debug)]
pub enum Act {
    /// 書き込む。
    Set(Pos, StateId, UpdateFlags),
    /// 受け手 1 つへ NC を積む。
    Nc(Pos, BlockId),
    /// 予約を積む。
    Schedule(Pos, BlockId, i32, TickPriority),
}

#[derive(Default)]
pub struct Bench {
    pub log: Vec<Ev>,
    /// 位置 → NC を受けた時の動作。
    on_nc: BTreeMap<(i32, i32, i32), Vec<Act>>,
}

impl Bench {
    /// `pos` が次に NC を受けた時の動作を仕込む。
    pub fn on_nc(&mut self, pos: Pos, acts: Vec<Act>) {
        self.on_nc.insert((pos.x, pos.y, pos.z), acts);
    }

    /// 記録を取り出して空にする。
    pub fn take_log(&mut self) -> Vec<Ev> {
        std::mem::take(&mut self.log)
    }
}

impl Rules for Bench {
    fn neighbor_changed(
        lv: &mut Level<Self>,
        pos: Pos,
        state: StateId,
        src: BlockId,
        _ori: Option<Orientation>,
        _moved: bool,
    ) {
        lv.rules.log.push(Ev::Nc(pos, src));
        for act in lv
            .rules
            .on_nc
            .remove(&(pos.x, pos.y, pos.z))
            .unwrap_or_default()
        {
            match act {
                Act::Set(pos, state, flags) => {
                    lv.set_block(pos, state, flags);
                }
                Act::Nc(pos, src) => lv.neighbor_changed(pos, src, None),
                Act::Schedule(pos, kind, delay, priority) => {
                    lv.schedule_tick(pos, kind, delay, priority);
                }
            }
        }
        match state.behavior() {
            Behavior::Repeater => repeater::neighbor_changed(lv, pos, state),
            Behavior::Comparator => comparator::neighbor_changed(lv, pos, state),
            _ => {}
        }
    }

    fn update_shape(
        lv: &mut Level<Self>,
        pos: Pos,
        state: StateId,
        dir: Dir,
        _other_pos: Pos,
        other: StateId,
    ) -> StateId {
        lv.rules.log.push(Ev::Su(pos, dir));
        match state.behavior() {
            Behavior::Repeater => repeater::update_shape(lv, pos, state, dir, other),
            Behavior::Comparator => comparator::update_shape(state, dir, other),
            _ => state,
        }
    }

    fn update_indirect_shapes(_: &mut Level<Self>, _: Pos, _: StateId, _: UpdateFlags, _: i32) {}

    fn on_place(lv: &mut Level<Self>, pos: Pos, state: StateId, _old: StateId, _moved: bool) {
        lv.rules.log.push(Ev::Place(pos));
        match state.behavior() {
            Behavior::Repeater => repeater::on_place(lv, pos, state),
            Behavior::Comparator => comparator::on_place(lv, pos, state),
            _ => {}
        }
    }

    fn on_remove(lv: &mut Level<Self>, pos: Pos, old: StateId, moved: bool) {
        lv.rules.log.push(Ev::Remove(pos));
        match old.behavior() {
            Behavior::Repeater => repeater::on_remove(lv, pos, old, moved),
            Behavior::Comparator => comparator::on_remove(lv, pos, old, moved),
            _ => {}
        }
    }

    fn scheduled_tick(lv: &mut Level<Self>, pos: Pos, state: StateId) {
        lv.rules.log.push(Ev::Tick(pos));
        match state.behavior() {
            Behavior::Repeater => repeater::scheduled_tick(lv, pos, state),
            Behavior::Comparator => comparator::scheduled_tick(lv, pos, state),
            _ => {}
        }
    }

    fn block_event(_: &mut Level<Self>, _: Pos, _: StateId, _: i32, _: i32) -> bool {
        false
    }

    fn use_block(lv: &mut Level<Self>, pos: Pos, state: StateId) -> bool {
        match state.behavior() {
            Behavior::Repeater => repeater::use_block(lv, pos, state),
            Behavior::Comparator => comparator::use_block(lv, pos, state),
            _ => false,
        }
    }

    fn placement_state(lv: &Level<Self>, pos: Pos, requested: StateId) -> Placement {
        match requested.behavior() {
            Behavior::Repeater => Placement::State(repeater::placement_state(lv, pos, requested)),
            Behavior::Comparator => Placement::State(comparator::placement_state(requested)),
            _ => Placement::Unimplemented,
        }
    }

    fn can_survive(lv: &Level<Self>, pos: Pos, _state: StateId) -> bool {
        can_survive(lv, pos)
    }

    fn set_placed_by(lv: &mut Level<Self>, pos: Pos, state: StateId) {
        match state.behavior() {
            Behavior::Comparator => comparator::set_placed_by(lv, pos, state),
            _ => repeater::set_placed_by(lv, pos, state),
        }
    }

    fn new_block_entity(_lv: &Level<Self>, _pos: Pos, state: StateId) -> rse_core::NewBlockEntity {
        // 配る版と同じ (rse-engine の腕)。値 0 で作り、種類で合うかを見る。
        match state.behavior() {
            Behavior::Comparator => {
                rse_core::NewBlockEntity::Made(rse_core::BlockEntity::Comparator { output: 0 })
            }
            _ => rse_core::NewBlockEntity::Unimplemented,
        }
    }

    fn block_entity_fits(_lv: &Level<Self>, be: &rse_core::BlockEntity, state: StateId) -> bool {
        match be {
            rse_core::BlockEntity::Comparator { .. } => state.behavior() == Behavior::Comparator,
        }
    }

    fn keeps_block_entity(_lv: &Level<Self>, _state: StateId, _old: StateId) -> bool {
        false
    }

    fn pre_remove_side_effects(_lv: &mut Level<Self>, _pos: Pos, _old: StateId) {}

    fn analog_output_signal(_lv: &Level<Self>, _pos: Pos, _state: StateId, _dir: Dir) -> i32 {
        0
    }

    fn signal(lv: &Level<Self>, pos: Pos, state: StateId, dir: Dir) -> i32 {
        match state.behavior() {
            Behavior::Repeater => repeater::signal(state, dir),
            Behavior::Comparator => comparator::signal(lv, pos, state, dir),
            Behavior::Lever if state == lever(true) => 15,
            Behavior::RedstoneBlock => 15,
            _ => 0,
        }
    }

    fn direct_signal(lv: &Level<Self>, pos: Pos, state: StateId, dir: Dir) -> i32 {
        match state.behavior() {
            Behavior::Repeater => repeater::direct_signal(state, dir),
            Behavior::Comparator => comparator::direct_signal(lv, pos, state, dir),
            Behavior::Lever if state == lever(true) && dir == Dir::Up => 15,
            _ => 0,
        }
    }
}

pub fn parse(text: &str) -> StateId {
    StateId::parse(text).unwrap()
}

pub fn stone() -> StateId {
    block::STONE.default_state()
}

/// 床置きのレバー。
pub fn lever(powered: bool) -> StateId {
    parse(&format!("lever[face=floor,facing=north,powered={powered}]"))
}

/// 試験のリピーターを置く所。
pub const P: Pos = Pos::new(0, 1, 0);
/// 試験のリピーターの facing (入力の側) は北。だから、後ろは北・前は南・左右は東と西である。
pub const BACK: Pos = Pos::new(0, 1, -1);
pub const FRONT: Pos = Pos::new(0, 1, 1);
pub const EAST: Pos = Pos::new(1, 1, 0);
pub const WEST: Pos = Pos::new(-1, 1, 0);

/// 北向きのリピーター。
pub fn repeater(delay: u8, locked: bool, powered: bool) -> StateId {
    parse(&format!(
        "repeater[delay={delay},facing=north,locked={locked},powered={powered}]"
    ))
}

/// 北向きのコンパレーター。
pub fn comparator(subtract: bool, powered: bool) -> StateId {
    let mode = if subtract { "subtract" } else { "compare" };
    parse(&format!(
        "comparator[facing=north,mode={mode},powered={powered}]"
    ))
}

/// 点のダスト。信号の口では 0 だが、ダイオードは power を状態から直に読む。
pub fn dust(power: i32) -> StateId {
    parse(&format!("redstone_wire[power={power}]"))
}

pub type World = Level<Bench>;

/// 石の床 (y=0) を敷いた世界。x と z は -3 から 3 まで。
pub fn floored() -> World {
    floored_with(Config::default())
}

/// 設定を替えた、石の床の世界。
pub fn floored_with(config: Config) -> World {
    let mut lv = Level::new(Bench::default(), config);
    for x in -3..=3 {
        for z in -3..=3 {
            put(&mut lv, Pos::new(x, 0, z), stone());
        }
    }
    lv
}

/// 床の上の P に `state` を置いた世界。`input` が真なら、後ろに入ったレバーがある。
pub fn bench(state: StateId, input: bool) -> World {
    let mut lv = floored();
    put(&mut lv, P, state);
    if input {
        put(&mut lv, BACK, lever(true));
    }
    lv
}

/// 更新を出さずに置く。
pub fn put(lv: &mut World, pos: Pos, state: StateId) {
    assert!(lv.set_state_raw(pos, state));
}

/// 今の状態を blockstate の文字列で読む。
pub fn at(lv: &World, pos: Pos) -> String {
    lv.get_state(pos).to_string()
}

/// P へ NC を 1 件送る (最外。送り元は石)。
pub fn poke(lv: &mut World) {
    lv.neighbor_changed(P, block::STONE, None);
}

pub fn use_at(lv: &mut World, pos: Pos) -> InputOutcome {
    lv.input(InputSection::A, Input::Use { pos })
}

pub fn place_at(lv: &mut World, pos: Pos, state: StateId) -> InputOutcome {
    lv.input(InputSection::A, Input::Place { pos, state })
}

/// 待っている予約の (位置, 発火する時刻, 優先度)。キューの順。
pub fn queue(lv: &World) -> Vec<(Pos, i64, TickPriority)> {
    lv.scheduled_ticks()
        .iter()
        .map(|t| (t.pos, t.trigger, t.priority))
        .collect()
}

/// 待っている予約の (位置, 種類)。キューの順。予約は種類を持ち、配送の時にその位置のブロックと照らす (V02 §4.6)。
pub fn kinds(lv: &World) -> Vec<(Pos, BlockId)> {
    lv.scheduled_ticks()
        .iter()
        .map(|t| (t.pos, t.kind))
        .collect()
}

/// その位置の BE の値 (コンパレーターの保持値)。
pub fn stored(lv: &World, pos: Pos) -> Option<i32> {
    lv.block_entity(pos)
        .map(|BlockEntity::Comparator { output }| *output)
}

/// その位置の BE に値を入れる (BE が無ければ落ちる)。
pub fn store(lv: &mut World, pos: Pos, value: i32) {
    *lv.block_entity_mut(pos).expect("BE が無い") = BlockEntity::Comparator { output: value };
}
