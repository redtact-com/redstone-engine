//! コンパレーター (V07)。
//!
//! 動きは 3 段である (V07 §2.2)。リピーターとの違いは §2.3 の早見表にある。
//!
//! 1. NC を受ける ([`neighbor_changed`]): 出力値が保持値と違うか、powered と点灯条件が食い違えば、2 gt の予約を積む。
//! 2. 予約 tick が走る ([`scheduled_tick`]): [`refresh_output_state`] が、その時点の入力で出力値を決め直す。
//! 3. 出力値は blockstate に持たず、位置ごとの BE (整数 1 つ) に持つ (V07 §3.2)。powered は「点いているか」だけを表す。
//!    2 つは別々に持たれ、食い違いうる (§5.6)。
//!
//! 順序で外せない所 (V07 §7.3):
//!
//! - BE の値を先に書き、次に blockstate を書き、最後に前方更新を出す (5)。逆にすると、1 回目の前方更新で、前の読み手が
//!   古い値を読む。
//! - powered が変わる時の前方更新は 2 回出る (書き込みの中の設置フックの 1 回と、[`refresh_output_state`] の末尾の 1 回。§4.10)。
//! - 予約の関門は 2 つで、見る所が違う (4。§4.9)。同じ gt の実行待ちの確かめ (willTickThisTick) は
//!   [`check_tick_on_neighbor`] が最初に見る (§5.11)。重複の抑止は、骨格の予約の入れ物が持つ。
//! - NC を受けた時、世界から読み直すのは種類だけで、powered・mode・facing は渡された状態から取る (6。§4.6)。
//!
//! ロックは無い (§4.8)。tick の中で予約を積み直さない (§4.10)。
//!
//! 持たない物: アナログ値の置き換え (§4.4 の手順 2・3。[`comparator_input`] の注)、額縁 (§7.5)、音 (§4.14)、アイテムの落とし物、
//! 建築の権限 (mayBuild。§4.14 の手順 1。このエンジンの「使う」は、いつも権限のあるプレイヤーの操作である)。

use crate::{
    alternate_signal, can_survive_on, horizontal, input_signal, should_prioritize,
    survives_neighbor_update, update_neighbors_in_front,
};
use rse_core::state::block;
use rse_core::{BlockEntity, Dir, Level, Pos, Rules, StateId, TickPriority, UpdateFlags};

// プロパティの添字 (名前順: facing・mode・powered。V07 §3.1)。
const FACING: usize = 0;
const MODE: usize = 1;
const POWERED: usize = 2;
// 真偽の値の添字 (true・false)。
const TRUE: u8 = 0;
const FALSE: u8 = 1;
// mode の値の添字 (compare・subtract)。
const SUBTRACT: u8 = 1;

/// 近隣更新から積む予約の遅延 (V07 §3.3。ComparatorBlock.getDelay)。
pub const DELAY: i32 = 2;

/// 置いた時の予約の遅延 (V07 §3.3。DiodeBlock.setPlacedBy)。
pub const PLACED_DELAY: i32 = 1;

/// 点いているか。出力値そのものではない (V07 §3.1)。
#[inline]
pub fn is_powered(state: StateId) -> bool {
    state.value(POWERED) == TRUE
}

/// 入力の側 (後ろ) の向き (V07 §2.1)。出力はこの逆に出る。
#[inline]
pub fn facing(state: StateId) -> Dir {
    horizontal(state.value(FACING))
}

/// 減算モードか (V07 §3.1)。
#[inline]
pub fn is_subtract(state: StateId) -> bool {
    state.value(MODE) == SUBTRACT
}

fn with_powered(state: StateId, on: bool) -> StateId {
    state.with_value(POWERED, if on { TRUE } else { FALSE })
}

/// コンパレーターの入力 (V07 §4.4 の手順 1。ComparatorBlock.getInputSignal)。共通の後ろの入力 ([`input_signal`]) である。
///
/// 手順 2・3 (後ろのアナログ源の値で置き換える・導体越しの 1 マス先のアナログ源) は持たない。今の表にアナログ出力の行が
/// 無いためで、銅の電球の行を入れる PR (#45 の PR 20) が、ここに 2 つを足す。額縁は持たない (V07 §7.5)。
pub fn comparator_input<R: Rules>(lv: &Level<R>, pos: Pos, state: StateId) -> i32 {
    input_signal(lv, pos, facing(state))
}

/// 側面の値 (V07 §4.5 の「側面の値」)。左右の 2 マスを、ダイオードに限らない側面の入力で読んだ大きい方。和ではない (§5.7)。
fn side_signal<R: Rules>(lv: &Level<R>, pos: Pos, state: StateId) -> i32 {
    alternate_signal(lv, pos, facing(state), false)
}

/// 出力値 (V07 §4.5 の出力値の表。ComparatorBlock.calculateOutputSignal)。入力を i、側面を s として、
/// i が 0 か s が i より大きければ 0。ほかは、比較なら i、減算なら i − s。
pub fn output_signal<R: Rules>(lv: &Level<R>, pos: Pos, state: StateId) -> i32 {
    let input = comparator_input(lv, pos, state);
    if input == 0 {
        return 0;
    }
    let side = side_signal(lv, pos, state);
    if side > input {
        0
    } else if is_subtract(state) {
        input - side
    } else {
        input
    }
}

/// 点灯条件 (V07 §4.5 の点灯条件の表。ComparatorBlock.shouldTurnOn)。i が 0 なら偽。i が s より大きければ真。
/// i と s が同じなら、比較は真・減算は偽。どの行でも「点灯 ⇔ 出力値 > 0」になる。
pub fn should_turn_on<R: Rules>(lv: &Level<R>, pos: Pos, state: StateId) -> bool {
    let input = comparator_input(lv, pos, state);
    if input == 0 {
        return false;
    }
    let side = side_signal(lv, pos, state);
    input > side || (input == side && !is_subtract(state))
}

/// 保持値 (V07 §3.2。ComparatorBlockEntity の出力値)。BE の無い位置では 0 として読む。0〜15 に丸めない (§7.1)。
pub fn stored_output<R: Rules>(lv: &Level<R>, pos: Pos) -> i32 {
    match lv.block_entity(pos) {
        Some(BlockEntity::Comparator { output }) => *output,
        None => 0,
    }
}

/// NC を受ける (V07 §4.6。DiodeBlock.neighborChanged)。種類と足場を確かめてから、予約を判定する。
///
/// `state` は渡された状態。ふつうの NC では実行の時に読み直した状態で、コンパレーター更新 (CU) では書いた側が渡した状態である
/// (V04 §5.6)。世界から読み直すのは種類だけ ([`survives_neighbor_update`] の手順 1) で、予約の判定が読む powered・mode・facing は
/// 渡された状態から取る。入力・側面・BE の値・willTickThisTick は、実行の時の世界から読む。
///
/// UNVERIFIED(V04-§5.6): CU が積まれてから走るまでにコンパレーターが変わった時の読み方は、読みどおりにした
/// (種類だけを読み直し、ほかは渡された状態。台帳は conformance/pending-probes.json)。
pub fn neighbor_changed<R: Rules>(lv: &mut Level<R>, pos: Pos, state: StateId) {
    if survives_neighbor_update(lv, pos, state) {
        check_tick_on_neighbor(lv, pos, state);
    }
}

/// 予約の判定 (V07 §4.8・§5.11。ComparatorBlock.checkTickOnNeighbor)。見る順は次のとおりで、リピーターと違う。
///
/// 1. この位置の予約が、この gt にこれから走る (実行待ちの列にある) なら、何もしない。[実機 fixture comparator-nc-own-tick]
/// 2. 出力値 ([`output_signal`]) と、保持値 ([`stored_output`]) を取る。
/// 3. 「出力値 ≠ 保持値」か「powered ≠ 点灯条件」なら、遅延 2 gt で予約する。入力の強さだけが変わった時も積む (§5.4)。
/// 4. 優先度は、前が別のダイオードの後ろか側面なら -1 ([`should_prioritize`])、そうでなければ 0。
///
/// ロックは見ない (側面に、こちらを向いて入ったダイオードがあっても積む)。1 と、3 の予約の重複の抑止は、別の関門である
/// (§4.9。リピーターの [`crate::repeater::check_tick_on_neighbor`] の注と同じ)。
///
/// UNVERIFIED: 4 の優先度 (-1 か 0) と、同じ gt・同じ優先度の中の予約順は、26.3 の予約の列でまだ確かめていない。
/// メモは、読解で決まるとして実機の確かめを求めていない (V07 §4.8)。26.3 の小さい回路で確かめる PR (#45 の PR 16) で外す。
pub fn check_tick_on_neighbor<R: Rules>(lv: &mut Level<R>, pos: Pos, state: StateId) {
    if lv.will_tick_this_tick(pos, block::COMPARATOR) {
        return;
    }
    let output = output_signal(lv, pos, state);
    if output == stored_output(lv, pos) && is_powered(state) == should_turn_on(lv, pos, state) {
        return;
    }
    let priority = if should_prioritize(lv, pos, facing(state)) {
        TickPriority::High
    } else {
        TickPriority::Normal
    };
    lv.schedule_tick(pos, block::COMPARATOR, DELAY, priority);
}

/// 出力の決め直し (V07 §4.10 の「コンパレーター」。ComparatorBlock.refreshOutputState)。`state` は呼び手が渡した状態
/// (tick なら実行の直前に読んだ状態、「使う」なら mode を切り替えた状態。§5.13)。
///
/// 1. 出力値 v を求める。
/// 2. BE があれば、古い保持値を読み、**すぐ v を書く**。BE が無ければ古い値は 0 で、書かない。
///    「BE が変わった」(骨格の `block_entity_changed`) は呼ばない。コンパレーターはアナログ出力を持たず、値を書いても CU を出さない。
/// 3. 「古い値 ≠ v」か、比較モードなら 4〜6 へ。どちらでもなければ終わる (減算で値が同じなら、powered が食い違っていても
///    何もしない。§5.6)。
/// 4. 点灯条件と powered を取る。
/// 5. 食い違えば、渡された状態の powered だけを差し替えて、フラグ 2 で書く。書き込みの中の設置フック ([`on_place`]) が
///    1 回目の前方更新を出し、連鎖ごと走り切ってから、形状更新が出る。自分の周りへの NC は出ない (§5.9)。
/// 6. 書いても書かなくても、前方更新を出す (書いた時は 2 回目)。向きは渡された状態の facing で、その位置の今の種類は
///    確かめない。1 回目の連鎖でこの位置が別の種類に替わっていても出る (省かれるのは、5 の書き込みの残りだけ。§5.12)。
///
/// 1 回目の前方更新の時点で、BE の値はもう新しい。前の読み手は新しい値を読む (§7.3 の 5)。
///
/// UNVERIFIED(V07-§4.10): powered が変わる tick で前方更新が 2 回出ること (5 の中の 1 回と、6 の 1 回) は、読みどおりにした
/// (台帳は conformance/pending-probes.json)。
///
/// UNVERIFIED: BE の無い位置では、2 で値を書かない (メモのとおり。V07 §3.2・§4.10)。手元の 26.3 は、読む時に既定の BE を作る
/// ので、その位置に値が残る (redstone-sim#467 の (2) の答えで直す)。今の骨格では、状態がコンパレーターで BE の無い位置は、
/// 外す前の口の中で書き戻した時だけで、今の口は空なので起きない。
pub fn refresh_output_state<R: Rules>(lv: &mut Level<R>, pos: Pos, state: StateId) {
    let output = output_signal(lv, pos, state);
    let old = match lv.block_entity_mut(pos) {
        Some(BlockEntity::Comparator { output: stored }) => core::mem::replace(stored, output),
        None => 0,
    };
    if old == output && is_subtract(state) {
        return;
    }
    let want = should_turn_on(lv, pos, state);
    if is_powered(state) != want {
        lv.set_block(pos, with_powered(state, want), UpdateFlags::CLIENTS);
    }
    update_neighbors_in_front(lv, pos, facing(state), block::COMPARATOR);
}

/// 予約 tick (V07 §4.10。ComparatorBlock.tick)。`state` は実行の直前に読んだ状態。出力を決め直すだけで、予約を積み直さない。
/// 次の予約は、次の NC か CU が来た時に積まれる。
/// [実機 fixture comparator-compare・comparator-subtract・comparator-side-retime・pulse-gen・dust-weak-source-mix]
pub fn scheduled_tick<R: Rules>(lv: &mut Level<R>, pos: Pos, state: StateId) {
    refresh_output_state(lv, pos, state);
}

/// 設置フック (V07 §4.12・§4.13。DiodeBlock.onPlace)。古い状態を見ずに、前方更新を出す。
/// 置いた時のほか、同じ種類のまま状態が変わった時 (powered・mode・facing) も呼ばれる。この時点で、置いたばかりの
/// コンパレーターの BE はまだ無い (骨格が、設置フックの後に作る。§4.13 の手順 2)。
pub fn on_place<R: Rules>(lv: &mut Level<R>, pos: Pos, state: StateId) {
    update_neighbors_in_front(lv, pos, facing(state), block::COMPARATOR);
}

/// 撤去フック (V07 §4.13 の「撤去」。DiodeBlock.affectNeighborsAfterRemoval)。
/// ピストンの移動でなければ、古い状態の向きで前方更新を出す。powered によらない。この時点で、BE はもう無い。
pub fn on_remove<R: Rules>(lv: &mut Level<R>, pos: Pos, old: StateId, moved: bool) {
    if !moved {
        update_neighbors_in_front(lv, pos, facing(old), block::COMPARATOR);
    }
}

/// 形状更新 (V07 §4.15。ComparatorBlock.updateShape)。`dir` は自分から、変わった隣へ向かう向き。`other` は運ばれた
/// 隣の状態 (書いた側が渡した値。積む時にも走る時にも読み直さない。V04 §5.5)。
///
/// 下から届き、運ばれた状態が足場にならなければ、空気を返す (骨格が壊す)。ほかは変えない。世界の今の真下は読み直さない
/// (リピーターの下の腕と同じ。[`crate::repeater::update_shape`] の注)。
pub fn update_shape(state: StateId, dir: Dir, other: StateId) -> StateId {
    if dir == Dir::Down && !can_survive_on(other) {
        StateId::AIR
    } else {
        state
    }
}

/// 使う (V07 §4.14。ComparatorBlock.useWithoutItem)。モードを切り替え、その場で出力を決め直す。予約 tick を使わない。
///
/// 1. mode を回した状態を、フラグ 2 で書く。設置フックの前方更新 → 形状更新が出る。この前方更新の時点では、BE の値は
///    古いままである。
/// 2. その位置がまだコンパレーターなら、**新しい mode の状態**で [`refresh_output_state`] を呼ぶ。1 の連鎖で別の種類に
///    替わっていれば、呼ばない。
///
/// 前方更新は、少なくて 1 回 (減算へ・値が同じ)、多くて 3 回 (1 の 1 回と、2 の中の 2 回) 出る。
pub fn use_block<R: Rules>(lv: &mut Level<R>, pos: Pos, state: StateId) -> bool {
    let next = state.cycle(MODE);
    lv.set_block(pos, next, UpdateFlags::CLIENTS);
    if lv.get_state(pos).block() == block::COMPARATOR {
        refresh_output_state(lv, pos, next);
    }
    true
}

/// 設置の時の状態 (V07 §4.13 の手順 1。DiodeBlock.getStateForPlacement)。既定の状態の facing だけを、要求の値にする。
///
/// - facing: 要求のまま使う。実機は、プレイヤーの水平の向きの逆にする。この入力は、呼び手から受ける。
/// - mode: 要求によらず既定の compare。powered: 要求によらず偽。入力があっても、点くのは置いた後の予約
///   ([`set_placed_by`]) である。
/// - 世界は読まない。足場は、置く手順が [`crate::can_survive`] に掛ける。
pub fn placement_state(requested: StateId) -> StateId {
    block::COMPARATOR
        .default_state()
        .with_value(FACING, requested.value(FACING))
}

/// 置いた後のフック (V07 §4.13 の手順 4。DiodeBlock.setPlacedBy)。点灯条件が真なら、遅延 1 gt・優先度 0 で予約する。
///
/// - 優先 ([`should_prioritize`]) は見ない。その位置の今の種類も確かめない (渡された状態で判定する。置いた物が、置いた
///   書き込みの連鎖で別の物に替わっていても、点灯条件が真なら積み、予約順が 1 つ進む)。
/// - この予約も重複の抑止に掛かる。置いた書き込みと、その後の CU (V04 §4.13 の手順 9) の連鎖の中で NC を受けて先に 2 gt の
///   予約を積んでいれば、捨てられる。
pub fn set_placed_by<R: Rules>(lv: &mut Level<R>, pos: Pos, state: StateId) {
    if should_turn_on(lv, pos, state) {
        lv.schedule_tick(pos, block::COMPARATOR, PLACED_DELAY, TickPriority::Normal);
    }
}

/// 弱い信号 (V07 §4.1。DiodeBlock.getSignal)。点いていて、読み手が前にいる時だけ、保持値 ([`stored_output`]) を返す。
/// `dir` は読み手から源へ向かう向きなので、前の読み手が問うのは facing の向きである。
/// 点いていても保持値が 0 なら 0、消えていれば保持値が正でも 0 (§5.6)。値は丸めない。
pub fn signal<R: Rules>(lv: &Level<R>, pos: Pos, state: StateId, dir: Dir) -> i32 {
    if is_powered(state) && dir == facing(state) {
        stored_output(lv, pos)
    } else {
        0
    }
}

/// 強い信号 (V07 §4.1。DiodeBlock.getDirectSignal)。弱い信号と同じ値。前の導体を強充電する。
pub fn direct_signal<R: Rules>(lv: &Level<R>, pos: Pos, state: StateId, dir: Dir) -> i32 {
    signal(lv, pos, state, dir)
}
