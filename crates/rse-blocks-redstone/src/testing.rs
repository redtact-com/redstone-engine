//! 族のテスト用の Rules。
//!
//! 族は rse-engine に依存できない (依存の向きが逆になる) ので、族だけで動かすための最小の振り分けをここに持つ。
//! 配る版の振り分けは rse-engine にある。ここはテストの時だけ組まれる。
//! 届いた NC (受け手と送り元) と、その時の予約の数、届いた SU を記録する。

use crate::{RedstoneRules, RedstoneState, attached, button, lamp, lever, redstone_block, wire};
use rse_core::state::{block, flag};
use rse_core::{
    Behavior, BlockId, Config, Dir, Level, Orientation, Placement, Pos, Rules, StateId, UpdateFlags,
};

#[derive(Default)]
pub struct Bench {
    redstone: RedstoneState,
    /// 届いた NC。(受け手, 送り元)。
    pub nc_log: Vec<(Pos, BlockId)>,
    /// NC が届いた時の、入れ物にあるブロックの予約の数 (`nc_log` と同じ並び)。予約を積む時と、更新を配る時の前後を見る。
    pub ticks_at_nc: Vec<usize>,
    /// 届いた SU。(受け手, 受け手から見た相手の向き, その時までに届いた NC の数)。
    pub su_log: Vec<(Pos, Dir, usize)>,
}

impl RedstoneRules for Bench {
    fn redstone(&self) -> &RedstoneState {
        &self.redstone
    }
    fn redstone_mut(&mut self) -> &mut RedstoneState {
        &mut self.redstone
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
        lv.rules.nc_log.push((pos, src));
        let ticks = lv.scheduled_tick_count();
        lv.rules.ticks_at_nc.push(ticks);
        match state.behavior() {
            Behavior::Wire => wire::neighbor_changed(lv, pos, state),
            Behavior::Lamp => lamp::neighbor_changed(lv, pos, state),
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
        let seen = lv.rules.nc_log.len();
        lv.rules.su_log.push((pos, dir, seen));
        match state.behavior() {
            Behavior::Wire => wire::update_shape(lv, pos, state, dir, other),
            Behavior::Lever | Behavior::Button => attached::update_shape(lv, pos, state, dir),
            _ => state,
        }
    }

    fn update_indirect_shapes(
        lv: &mut Level<Self>,
        pos: Pos,
        state: StateId,
        flags: UpdateFlags,
        left: i32,
    ) {
        if state.behavior() == Behavior::Wire {
            wire::update_indirect_shapes(lv, pos, state, flags, left);
        }
    }

    fn on_place(lv: &mut Level<Self>, pos: Pos, state: StateId, old: StateId, _moved: bool) {
        if state.behavior() == Behavior::Wire {
            wire::on_place(lv, pos, state, old);
        }
    }

    fn on_remove(lv: &mut Level<Self>, pos: Pos, old: StateId, moved: bool) {
        match old.behavior() {
            Behavior::Wire => wire::on_remove(lv, pos, old, moved),
            Behavior::Lever | Behavior::Button => attached::on_remove(lv, pos, old, moved),
            _ => {}
        }
    }

    fn scheduled_tick(lv: &mut Level<Self>, pos: Pos, state: StateId) {
        match state.behavior() {
            Behavior::Lamp => lamp::scheduled_tick(lv, pos, state),
            Behavior::Button => button::scheduled_tick(lv, pos, state),
            _ => {}
        }
    }

    fn block_event(_lv: &mut Level<Self>, _pos: Pos, _state: StateId, _a: i32, _b: i32) -> bool {
        false
    }

    fn use_block(lv: &mut Level<Self>, pos: Pos, state: StateId) -> bool {
        match state.behavior() {
            Behavior::Lever => lever::use_block(lv, pos, state),
            Behavior::Button => button::use_block(lv, pos, state),
            Behavior::Wire => wire::use_block(lv, pos, state),
            _ => false,
        }
    }

    // 配る版の振り分け (rse-engine の Engine) と同じ形の match。族の 5 素子と、プロパティを持たない材料
    // (Inert のうち状態が 1 つの物) だけを置く。空気は置かない。ほかは規則が無い。
    fn placement_state(lv: &Level<Self>, pos: Pos, requested: StateId) -> Placement {
        match requested.behavior() {
            Behavior::Inert if requested.is_air() => Placement::Refused,
            Behavior::Inert if requested.block().state_count() == 1 => Placement::State(requested),
            Behavior::Wire => Placement::State(wire::placement_state(lv, pos)),
            Behavior::Lever | Behavior::Button => {
                Placement::State(attached::placement_state(requested))
            }
            Behavior::Lamp => Placement::State(lamp::placement_state(lv, pos)),
            Behavior::RedstoneBlock => Placement::State(requested),
            _ => Placement::Unimplemented,
        }
    }

    // rse-engine と同じ: 材料とランプとレッドストーンブロックは支えの条件を持たない。規則の無い種類は置く手順から届かず、届いたら置かない側に倒す。
    fn can_survive(lv: &Level<Self>, pos: Pos, state: StateId) -> bool {
        match state.behavior() {
            Behavior::Inert | Behavior::Lamp | Behavior::RedstoneBlock => true,
            Behavior::Wire => wire::can_survive(lv, pos),
            Behavior::Lever | Behavior::Button => attached::can_survive(lv, pos, state),
            _ => false,
        }
    }

    // 族の 5 素子と石は、置いた後のフックを持たない (V04 §4.13 の表)。
    fn set_placed_by(_lv: &mut Level<Self>, _pos: Pos, _state: StateId) {}

    fn new_block_entity(_lv: &Level<Self>, _pos: Pos, state: StateId) -> rse_core::NewBlockEntity {
        // 配る版と同じ (rse-engine の腕)。この族の試験は BE の値を読まない。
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
            Behavior::Wire => wire::signal(lv, pos, state, dir),
            Behavior::Lever | Behavior::Button => attached::signal(state),
            Behavior::RedstoneBlock => redstone_block::signal(),
            _ => 0,
        }
    }

    fn direct_signal(lv: &Level<Self>, pos: Pos, state: StateId, dir: Dir) -> i32 {
        match state.behavior() {
            Behavior::Wire => wire::direct_signal(lv, pos, state, dir),
            Behavior::Lever | Behavior::Button => attached::direct_signal(state, dir),
            Behavior::RedstoneBlock => redstone_block::direct_signal(),
            _ => 0,
        }
    }

    fn is_signal_source(lv: &Level<Self>, state: StateId) -> bool {
        match state.behavior() {
            Behavior::Wire => lv.rules.redstone.wire_gives_signal(),
            _ => state.has(flag::SIGNAL_SOURCE),
        }
    }
}

pub fn level() -> Level<Bench> {
    Level::new(Bench::default(), Config::default())
}

pub fn stone() -> StateId {
    block::STONE.default_state()
}

/// 更新を出さずに置く。
pub fn put(lv: &mut Level<Bench>, pos: Pos, state: StateId) {
    assert!(lv.set_state_raw(pos, state));
}

/// 今の状態を blockstate の文字列で読む。
pub fn at(lv: &Level<Bench>, pos: Pos) -> String {
    lv.get_state(pos).to_string()
}
