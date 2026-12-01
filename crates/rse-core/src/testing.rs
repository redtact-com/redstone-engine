//! テスト用の小さな Rules。
//!
//! 素子は作らない。フックが呼ばれた順を記録し、位置ごとに仕込んだ動作を 1 回だけ実行する。
//! これで、骨格が決める順 (更新器・予約 tick・ブロックイベント・相) を素子なしで固定できる。
//!
//! 信号は、問い合わせを確かめるための最小の物だけを返す:
//! - 入ったレバー: 弱い信号 15 を全方向、強い信号 15 を真下の読み手にだけ
//! - ダスト: 弱い信号 = power を全方向
//! - 入ったリピーター: 弱い信号と強い信号 15 を、問われた向きが facing と同じ時だけ (読み手が前にいる。V07 §4.1)
//! - 入ったコンパレーター: 同じ向きにだけ、強い信号 7・弱い信号 9。本物はどちらも BE の値 (V07 §4.1) で、ここでは、
//!   リピーターの 15 とも、互いとも違う決まった数にする (どの口を読んだかを見分けるため)

use crate::be::BlockEntity;
use crate::level::{Config, Level};
use crate::rules::{NewBlockEntity, Placement, Rules};
use crate::set_block::UpdateFlags;
use crate::state::{Behavior, BlockId, StateId, block};
use crate::ticks::TickPriority;
use crate::update::Orientation;
use rse_java::{Dir, Pos};
use std::cell::RefCell;
use std::collections::BTreeMap;

/// 記録する事象。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Ev {
    Nc {
        pos: Pos,
        src: BlockId,
    },
    /// 状態を持たせた NC (積んだ時点の状態が渡る)。
    NcState {
        pos: Pos,
        state: StateId,
    },
    Su {
        pos: Pos,
        dir: Dir,
        other: StateId,
    },
    Indirect {
        pos: Pos,
        state: StateId,
        flags: UpdateFlags,
        left: i32,
    },
    Place {
        pos: Pos,
        state: StateId,
        old: StateId,
        moved: bool,
    },
    Remove {
        pos: Pos,
        old: StateId,
        moved: bool,
    },
    /// 置いた後のフック。`state` は渡された (読み直した) 状態。
    PlacedBy {
        pos: Pos,
        state: StateId,
    },
    Tick {
        pos: Pos,
        state: StateId,
        time: i64,
    },
    Event {
        pos: Pos,
        state: StateId,
        a: i32,
        b: i32,
    },
    Query {
        pos: Pos,
        has: bool,
        will: bool,
    },
    Snapshot {
        time: i64,
        handling_tick: bool,
    },
    /// BE を外す前の口。`old` は渡った状態、`world` は呼ばれた時の世界の状態、`be` は呼ばれた時の表の値。
    PreRemove {
        pos: Pos,
        old: StateId,
        world: StateId,
        be: Option<i32>,
    },
    /// その時の表の値 ([`Act::LogBe`])。BE が無ければ `None`。
    Be {
        pos: Pos,
        value: Option<i32>,
    },
    Mark(&'static str),
}

/// 置く手順が呼んだ、読むだけの口の記録 ([`Probe::asked`])。
/// `hooks_before` は、呼ばれた時点で [`Probe::log`] に載っていた事象の数 (フックと更新より前かを見る)。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Asked {
    Placement {
        pos: Pos,
        requested: StateId,
        hooks_before: usize,
    },
    Survive {
        pos: Pos,
        state: StateId,
        hooks_before: usize,
    },
}

/// 仕込む動作。
#[derive(Clone, Copy, Debug)]
pub enum Act {
    Set(Pos, StateId, UpdateFlags),
    Schedule(Pos, BlockId, i32, TickPriority),
    Event(Pos, BlockId, i32, i32),
    UpdateNeighbors(Pos, BlockId),
    /// 受け手 1 つへの NC を積む。
    Nc(Pos, BlockId),
    /// 状態を持たせた NC を積む。
    NcWithState(StateId, Pos),
    /// 変わった位置から CU を出す (届け先の判定を通す。V04 §4.8)。
    Cu(Pos, BlockId),
    /// 予約 tick の 2 つの問い合わせを記録する。
    Query(Pos, BlockId),
    /// ゲーム時刻と handling_tick を記録する。
    Snapshot,
    /// その位置の BE の値を記録する ([`Ev::Be`])。
    LogBe(Pos),
    /// その位置の BE を、この値のコンパレーターの BE にする (無ければ入れる。状態の印は見ない)。
    SetBe(Pos, i32),
    Mark(&'static str),
}

type Script = BTreeMap<Pos3, Vec<Act>>;

/// 位置の鍵。Pos は Ord を持たないので、包んで順を付ける。
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug)]
pub struct Pos3(i32, i32, i32);

impl From<Pos> for Pos3 {
    fn from(p: Pos) -> Pos3 {
        Pos3(p.x, p.y, p.z)
    }
}

/// 仕込みの表。位置ごとに 1 回だけ実行する。
#[derive(Default)]
pub struct Scripts(Script);

impl Scripts {
    pub fn insert(&mut self, pos: Pos, acts: Vec<Act>) {
        self.0.insert(pos.into(), acts);
    }

    fn take(&mut self, pos: Pos) -> Option<Vec<Act>> {
        self.0.remove(&pos.into())
    }
}

/// テスト用の Rules。
#[derive(Default)]
pub struct Probe {
    pub log: Vec<Ev>,
    pub on_nc: Scripts,
    pub on_place: Scripts,
    pub on_remove: Scripts,
    pub on_placed_by: Scripts,
    pub on_pre_remove: Scripts,
    pub on_tick: Scripts,
    pub on_event: Scripts,
    pub on_use: Scripts,
    /// 形状更新で返す状態 (位置ごとに 1 回)。
    pub shape_result: ShapeResults,
    /// 置いた時の状態の答え (位置ごと。使っても消えない)。仕込みが無ければ、要求の状態をそのまま置く。
    pub placement: Answers<Placement>,
    /// 支えの答え (位置ごと。使っても消えない)。仕込みが無ければ真。
    pub survive: Answers<bool>,
    /// BE を作る口の答え (位置ごと。使っても消えない)。仕込みが無ければ、コンパレーターは値 0 の BE、ほかの BE を持つ
    /// 状態は「規則が無い」。
    pub maker: Answers<NewBlockEntity>,
    /// 「合わない」と答える BE の値 (口が位置を受けないので、値で引く)。仕込みが無ければ、どれも合う。
    pub unfit: Vec<i32>,
    /// 引き継ぐと答える (新しい状態, 古い状態) の組。仕込みが無ければ、引き継がない。
    pub keeps: Vec<(StateId, StateId)>,
    /// 置いた時の状態と支えの口が呼ばれた記録。口は世界を書けない (`&Level`) ので、内側で書き換える。
    pub asked: RefCell<Vec<Asked>>,
}

/// 読むだけの口の答えの表。
pub struct Answers<T>(BTreeMap<Pos3, T>);

impl<T> Default for Answers<T> {
    fn default() -> Answers<T> {
        Answers(BTreeMap::new())
    }
}

impl<T: Clone> Answers<T> {
    pub fn insert(&mut self, pos: Pos, answer: T) {
        self.0.insert(pos.into(), answer);
    }

    fn get(&self, pos: Pos) -> Option<T> {
        self.0.get(&pos.into()).cloned()
    }
}

#[derive(Default)]
pub struct ShapeResults(BTreeMap<Pos3, StateId>);

impl ShapeResults {
    pub fn insert(&mut self, pos: Pos, state: StateId) {
        self.0.insert(pos.into(), state);
    }
}

fn run(lv: &mut Level<Probe>, acts: Option<Vec<Act>>) -> bool {
    let Some(acts) = acts else {
        return false;
    };
    for act in acts {
        match act {
            Act::Set(pos, state, flags) => {
                lv.set_block(pos, state, flags);
            }
            Act::Schedule(pos, kind, delay, priority) => {
                lv.schedule_tick(pos, kind, delay, priority);
            }
            Act::Event(pos, kind, a, b) => {
                lv.block_event(pos, kind, a, b);
            }
            Act::UpdateNeighbors(pos, src) => lv.update_neighbors_at(pos, src, None),
            Act::Nc(pos, src) => lv.neighbor_changed(pos, src, None),
            Act::NcWithState(state, pos) => {
                lv.neighbor_changed_with_state(state, pos, block::STONE, None, false)
            }
            Act::Cu(pos, src) => lv.update_neighbour_for_output_signal(pos, src),
            Act::Query(pos, kind) => {
                let ev = Ev::Query {
                    pos,
                    has: lv.has_scheduled_tick(pos, kind),
                    will: lv.will_tick_this_tick(pos, kind),
                };
                lv.rules.log.push(ev);
            }
            Act::Snapshot => {
                let ev = Ev::Snapshot {
                    time: lv.game_time(),
                    handling_tick: lv.handling_tick(),
                };
                lv.rules.log.push(ev);
            }
            Act::LogBe(pos) => {
                let value = be_value(lv, pos);
                lv.rules.log.push(Ev::Be { pos, value });
            }
            Act::SetBe(pos, output) => {
                lv.block_entities
                    .insert(pos, BlockEntity::Comparator { output });
            }
            Act::Mark(text) => lv.rules.log.push(Ev::Mark(text)),
        }
    }
    true
}

/// その位置の BE の値。無ければ `None`。
pub fn be_value(lv: &Level<Probe>, pos: Pos) -> Option<i32> {
    lv.block_entity(pos)
        .map(|BlockEntity::Comparator { output }| *output)
}

impl Rules for Probe {
    fn neighbor_changed(
        lv: &mut Level<Self>,
        pos: Pos,
        state: StateId,
        src: BlockId,
        _ori: Option<Orientation>,
        moved: bool,
    ) {
        // 状態を持たせた NC は、渡った状態が今の状態と違うことがある。見分けて記録する。
        if moved || state != lv.get_state(pos) {
            lv.rules.log.push(Ev::NcState { pos, state });
        } else {
            lv.rules.log.push(Ev::Nc { pos, src });
        }
        let acts = lv.rules.on_nc.take(pos);
        run(lv, acts);
    }

    fn update_shape(
        lv: &mut Level<Self>,
        pos: Pos,
        state: StateId,
        dir: Dir,
        _other_pos: Pos,
        other: StateId,
    ) -> StateId {
        lv.rules.log.push(Ev::Su { pos, dir, other });
        lv.rules.shape_result.0.remove(&pos.into()).unwrap_or(state)
    }

    fn update_indirect_shapes(
        lv: &mut Level<Self>,
        pos: Pos,
        state: StateId,
        flags: UpdateFlags,
        left: i32,
    ) {
        lv.rules.log.push(Ev::Indirect {
            pos,
            state,
            flags,
            left,
        });
    }

    fn on_place(lv: &mut Level<Self>, pos: Pos, state: StateId, old: StateId, moved: bool) {
        lv.rules.log.push(Ev::Place {
            pos,
            state,
            old,
            moved,
        });
        let acts = lv.rules.on_place.take(pos);
        run(lv, acts);
    }

    fn on_remove(lv: &mut Level<Self>, pos: Pos, old: StateId, moved: bool) {
        lv.rules.log.push(Ev::Remove { pos, old, moved });
        let acts = lv.rules.on_remove.take(pos);
        run(lv, acts);
    }

    fn scheduled_tick(lv: &mut Level<Self>, pos: Pos, state: StateId) {
        let time = lv.game_time();
        lv.rules.log.push(Ev::Tick { pos, state, time });
        let acts = lv.rules.on_tick.take(pos);
        run(lv, acts);
    }

    fn block_event(lv: &mut Level<Self>, pos: Pos, state: StateId, a: i32, b: i32) -> bool {
        lv.rules.log.push(Ev::Event { pos, state, a, b });
        let acts = lv.rules.on_event.take(pos);
        run(lv, acts);
        true
    }

    fn use_block(lv: &mut Level<Self>, pos: Pos, _state: StateId) -> bool {
        let acts = lv.rules.on_use.take(pos);
        run(lv, acts)
    }

    fn placement_state(lv: &Level<Self>, pos: Pos, requested: StateId) -> Placement {
        lv.rules.asked.borrow_mut().push(Asked::Placement {
            pos,
            requested,
            hooks_before: lv.rules.log.len(),
        });
        lv.rules
            .placement
            .get(pos)
            .unwrap_or(Placement::State(requested))
    }

    fn can_survive(lv: &Level<Self>, pos: Pos, state: StateId) -> bool {
        lv.rules.asked.borrow_mut().push(Asked::Survive {
            pos,
            state,
            hooks_before: lv.rules.log.len(),
        });
        lv.rules.survive.get(pos).unwrap_or(true)
    }

    fn set_placed_by(lv: &mut Level<Self>, pos: Pos, state: StateId) {
        lv.rules.log.push(Ev::PlacedBy { pos, state });
        let acts = lv.rules.on_placed_by.take(pos);
        run(lv, acts);
    }

    fn new_block_entity(lv: &Level<Self>, pos: Pos, state: StateId) -> NewBlockEntity {
        lv.rules.maker.get(pos).unwrap_or(match state.behavior() {
            Behavior::Comparator => NewBlockEntity::Made(BlockEntity::Comparator { output: 0 }),
            _ => NewBlockEntity::Unimplemented,
        })
    }

    fn block_entity_fits(lv: &Level<Self>, be: &BlockEntity, _state: StateId) -> bool {
        let BlockEntity::Comparator { output } = be;
        !lv.rules.unfit.contains(output)
    }

    fn keeps_block_entity(lv: &Level<Self>, state: StateId, old: StateId) -> bool {
        lv.rules.keeps.contains(&(state, old))
    }

    fn pre_remove_side_effects(lv: &mut Level<Self>, pos: Pos, old: StateId) {
        let ev = Ev::PreRemove {
            pos,
            old,
            world: lv.get_state(pos),
            be: be_value(lv, pos),
        };
        lv.rules.log.push(ev);
        let acts = lv.rules.on_pre_remove.take(pos);
        run(lv, acts);
    }

    fn analog_output_signal(_lv: &Level<Self>, _pos: Pos, _state: StateId, _dir: Dir) -> i32 {
        0
    }

    fn signal(_lv: &Level<Self>, _pos: Pos, state: StateId, dir: Dir) -> i32 {
        match state.behavior() {
            Behavior::Lever if state == powered_lever() => 15,
            Behavior::Wire => state.value(WIRE_POWER) as i32,
            Behavior::Repeater if outputs_toward(state, dir) => 15,
            Behavior::Comparator if outputs_toward(state, dir) => COMPARATOR_WEAK,
            _ => 0,
        }
    }

    fn direct_signal(_lv: &Level<Self>, _pos: Pos, state: StateId, dir: Dir) -> i32 {
        // 読み手から源への向きが上 = 読み手は源の真下。
        if state == powered_lever() && dir == Dir::Up {
            15
        } else {
            match state.behavior() {
                Behavior::Repeater if outputs_toward(state, dir) => 15,
                Behavior::Comparator if outputs_toward(state, dir) => COMPARATOR_STRONG,
                _ => 0,
            }
        }
    }
}

/// 入ったコンパレーターの強い信号と弱い信号 (冒頭の注)。
pub const COMPARATOR_STRONG: i32 = 7;
pub const COMPARATOR_WEAK: i32 = 9;

/// ダイオードが入っていて、向き `dir` で問われた時に出力するか (facing と同じ向きにだけ出す)。
fn outputs_toward(diode: StateId, dir: Dir) -> bool {
    let block = diode.block();
    let facing = block.prop("facing").unwrap();
    let powered = block.prop("powered").unwrap();
    let toward = match diode.value_name(facing) {
        "north" => Dir::North,
        "south" => Dir::South,
        "west" => Dir::West,
        _ => Dir::East,
    };
    diode.value_name(powered) == "true" && toward == dir
}

/// ダストの power の、名前順の添字 (east, north, power, south, west)。
const WIRE_POWER: usize = 2;

pub fn level() -> Level<Probe> {
    level_with(Config::default())
}

pub fn level_with(config: Config) -> Level<Probe> {
    Level::new(Probe::default(), config)
}

pub fn lit_lamp() -> StateId {
    StateId::parse("redstone_lamp[lit=true]").unwrap()
}

pub fn powered_lever() -> StateId {
    StateId::parse("lever[face=floor,facing=north,powered=true]").unwrap()
}

/// 入ったリピーター。`facing` は blockstate の値 (入力の側)。
pub fn powered_repeater(facing: &str) -> StateId {
    StateId::parse(&format!("repeater[facing={facing},powered=true]")).unwrap()
}

/// コンパレーターの全部の状態 (16 個)。
pub fn comparators() -> impl Iterator<Item = StateId> {
    let first = block::COMPARATOR.first_state().0;
    (first..first + block::COMPARATOR.state_count()).map(StateId)
}

pub fn wire_with_power(power: u8) -> StateId {
    block::REDSTONE_WIRE
        .default_state()
        .with_value(WIRE_POWER, power)
}
