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
/// UNVERIFIED: 4 の優先度 -1 の側と、-1 と 0 が同じ gt に並ぶ順は、コミットした 26.3 の予約の列でまだ確かめていない
/// (6 本の列のコンパレーターは優先度 0 だけ)。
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::*;
    use rse_core::TickPriority::*;
    use rse_core::state::block::{COMPARATOR, REPEATER, STONE};

    /// P の前の周り 5 マス (試験のコンパレーターは北向きなので、前は南。戻る向きの北を飛ばす)。
    const AROUND: [Dir; 5] = [Dir::West, Dir::East, Dir::Down, Dir::Up, Dir::South];
    /// P の 6 近傍のうち、前を除く 5 マス (後ろ・左右・上下)。フラグ 2 の書き込みでは、ここへ NC が出ない (V07 §5.9)。
    const BESIDE: [Dir; 5] = [Dir::North, Dir::East, Dir::West, Dir::Up, Dir::Down];
    /// 仕込みの書き込みのフラグ: 設置フックも形状更新も NC も出さない。
    const QUIET: UpdateFlags = UpdateFlags(
        UpdateFlags::CLIENTS.0 | UpdateFlags::SKIP_ON_PLACE.0 | UpdateFlags::KNOWN_SHAPE.0,
    );

    /// 前方更新の記録 (1 件と 5 件)。送り元はコンパレーター。
    fn front() -> Vec<Ev> {
        let mut out = vec![Ev::Nc(FRONT, COMPARATOR)];
        out.extend(AROUND.map(|d| Ev::Nc(FRONT.offset(d), COMPARATOR)));
        out
    }

    /// P の書き込みが出す形状更新の記録。
    fn shapes() -> Vec<Ev> {
        Dir::SU_ORDER
            .map(|d| Ev::Su(P.offset(d), d.opposite()))
            .to_vec()
    }

    /// 前 (F) が受けた、送り元がコンパレーターの NC の件数。前方更新 1 回につき 1 件。
    fn to_front(log: &[Ev]) -> usize {
        let hit = |e: &&Ev| **e == Ev::Nc(FRONT, COMPARATOR);
        log.iter().filter(hit).count()
    }

    /// P の後ろ・左右・上下の 5 マスが受けた NC の件数 (送り元は問わない)。
    fn to_beside(log: &[Ev]) -> usize {
        let hit =
            |e: &&Ev| matches!(e, Ev::Nc(pos, _) if BESIDE.iter().any(|d| P.offset(*d) == *pos));
        log.iter().filter(hit).count()
    }

    /// 形状更新の件数。
    fn shape_count(log: &[Ev]) -> usize {
        log.iter().filter(|e| matches!(e, Ev::Su(..))).count()
    }

    /// 床の上の P に `state` を置き、後ろにダスト (`input`)、東の側面にダスト (`side`) を置いて、保持値を `value` にした世界。
    /// 0 のダストは置かない。
    fn wired(state: StateId, input: i32, side: i32, value: i32) -> World {
        let mut lv = bench(state, false);
        if input > 0 {
            put(&mut lv, BACK, dust(input));
        }
        if side > 0 {
            put(&mut lv, EAST, dust(side));
        }
        store(&mut lv, P, value);
        lv
    }

    fn tick_only(lv: &mut World) {
        assert!(lv.tick().is_ok());
    }

    /// P の予約 tick を 1 回だけ走らせて、記録を返す (予約順は 1 つ進む)。
    fn run_tick(lv: &mut World) -> Vec<Ev> {
        lv.schedule_tick(P, COMPARATOR, 1, Normal);
        lv.rules.take_log();
        tick_only(lv);
        lv.rules.take_log()
    }

    // プロパティの添字と値が、状態表と合っている (V07 §3.1)。mode は compare・subtract の順で、回すと 2 つを行き来する。
    #[test]
    fn property_slots_match_the_table() {
        assert_eq!(COMPARATOR.prop("facing"), Some(FACING));
        assert_eq!(COMPARATOR.prop("mode"), Some(MODE));
        assert_eq!(COMPARATOR.prop("powered"), Some(POWERED));
        for (name, dir) in [
            ("north", Dir::North),
            ("south", Dir::South),
            ("west", Dir::West),
            ("east", Dir::East),
        ] {
            for (mode, subtract) in [("compare", false), ("subtract", true)] {
                for powered in [false, true] {
                    let text = format!("comparator[facing={name},mode={mode},powered={powered}]");
                    let state = parse(&text);
                    assert_eq!(facing(state), dir, "{text}");
                    assert_eq!(is_subtract(state), subtract, "{text}");
                    assert_eq!(is_powered(state), powered, "{text}");
                    let other = if subtract { "compare" } else { "subtract" };
                    let turned = text.replace(mode, other);
                    assert_eq!(state.cycle(MODE), parse(&turned), "{text}");
                    let flipped = text.replace(&powered.to_string(), &(!powered).to_string());
                    assert_eq!(with_powered(state, !powered), parse(&flipped), "{text}");
                }
            }
        }
        assert_eq!(
            COMPARATOR.default_state(),
            parse("comparator[facing=north,mode=compare,powered=false]")
        );
        assert_eq!((DELAY, PLACED_DELAY), (2, 1));
    }

    // 信号 (V07 §4.1 の表・§5.6): 点いていて、前の読み手にだけ、保持値を返す。弱い信号と強い信号は同じ。
    // 保持値が 0 なら点いていても 0、消えていれば保持値が正でも 0。値は丸めない (20 はそのまま。§7.1)。BE の無い位置では 0。
    #[test]
    fn signal_is_the_stored_value_out_the_front() {
        for (name, toward) in [
            ("north", Dir::North),
            ("south", Dir::South),
            ("west", Dir::West),
            ("east", Dir::East),
        ] {
            for value in [0, 1, 7, 15, 20] {
                for powered in [false, true] {
                    let text = format!("comparator[facing={name},powered={powered}]");
                    let state = parse(&text);
                    let mut lv = bench(state, false);
                    store(&mut lv, P, value);
                    for dir in Dir::ALL {
                        let expect = if powered && dir == toward { value } else { 0 };
                        assert_eq!(signal(&lv, P, state, dir), expect, "{text} {value} {dir:?}");
                        assert_eq!(direct_signal(&lv, P, state, dir), expect);
                        // BE の無い位置。
                        assert_eq!(signal(&lv, P.offset(Dir::Up), state, dir), 0);
                    }
                }
            }
        }
        // 世界を通した形: 前の石を強充電し、その先の読み手に値を見せる。後ろと左右と上の読み手には見せない。
        let mut lv = bench(comparator(false, true), false);
        store(&mut lv, P, 7);
        put(&mut lv, FRONT, stone());
        assert_eq!(lv.direct_signal_to(FRONT), 7);
        assert!(lv.has_neighbor_signal(FRONT.offset(Dir::South)));
        for pos in [BACK, EAST, WEST, P.offset(Dir::Up)] {
            assert!(!lv.has_neighbor_signal(pos), "{pos:?}");
        }
        assert_eq!(stored_output(&lv, P), 7);
        assert_eq!(stored_output(&lv, FRONT), 0);
    }

    // 側面の値 (V07 §4.5 の「側面の値」・§5.7): レッドストーンブロックは 15、ダストは power (形を見ない)、こちらを向いて
    // 点いたダイオードはその出力。強充電された石と、横のレバーは 0。2 つの側面は大きい方で、和ではない。後ろと前は数えない。
    #[test]
    fn side_reads_rb_wire_and_direct_signals_only() {
        let state = comparator(false, false);
        let side = |lv: &World| side_signal(lv, P, state);
        assert_eq!(side(&bench(state, false)), 0);
        for (text, expect) in [
            ("redstone_block", 15),
            ("redstone_wire[power=9]", 9),
            (
                "redstone_wire[east=none,north=side,power=6,south=side,west=none]",
                6,
            ),
            ("repeater[facing=east,powered=true]", 15),
            ("repeater[facing=east,powered=false]", 0),
            ("repeater[facing=north,powered=true]", 0),
            ("lever[face=floor,powered=true]", 0),
            ("stone", 0),
            ("redstone_lamp[lit=true]", 0),
        ] {
            let mut lv = bench(state, false);
            put(&mut lv, EAST, parse(text));
            // 石の上の入ったレバーは、石を強充電する。側面は導体の充電を数えない。
            put(&mut lv, EAST.offset(Dir::Up), lever(true));
            assert_eq!(side(&lv), expect, "{text}");
        }
        // 側面のコンパレーターは、保持値を出す。
        let mut lv = bench(state, false);
        put(&mut lv, WEST, parse("comparator[facing=west,powered=true]"));
        store(&mut lv, WEST, 6);
        assert_eq!(side(&lv), 6);
        // 大きい方。
        put(&mut lv, EAST, dust(4));
        assert_eq!(side(&lv), 6);
        put(&mut lv, EAST, dust(11));
        assert_eq!(side(&lv), 11);
        // 後ろと前のレッドストーンブロックは、側面ではない。
        let mut lv = bench(state, false);
        put(&mut lv, BACK, parse("redstone_block"));
        put(&mut lv, FRONT, parse("redstone_block"));
        assert_eq!(side(&lv), 0);
        assert_eq!(comparator_input(&lv, P, state), 15);
    }

    // 出力値 (V07 §4.5 の出力値の表の 3 行)。入力 0〜15 × 側面 0〜15 × 2 モードの全部。
    #[test]
    fn output_follows_the_three_row_table() {
        for subtract in [false, true] {
            let state = comparator(subtract, false);
            for input in 0..=15 {
                for side in 0..=15 {
                    let lv = wired(state, input, side, 0);
                    let expect = if input == 0 || side > input {
                        0
                    } else if subtract {
                        input - side
                    } else {
                        input
                    };
                    let got = output_signal(&lv, P, state);
                    assert_eq!(got, expect, "減算 {subtract} 入力 {input} 側面 {side}");
                }
            }
        }
    }

    // 点灯条件 (V07 §4.5 の点灯条件の表の 4 行)。同じ全部。どの行でも「点灯 ⇔ 出力値 > 0」。
    #[test]
    fn turn_on_follows_the_four_row_table() {
        for subtract in [false, true] {
            let state = comparator(subtract, false);
            for input in 0..=15 {
                for side in 0..=15 {
                    let lv = wired(state, input, side, 0);
                    let expect = match input {
                        0 => false,
                        i if i > side => true,
                        i if i == side => !subtract,
                        _ => false,
                    };
                    let got = should_turn_on(&lv, P, state);
                    assert_eq!(got, expect, "減算 {subtract} 入力 {input} 側面 {side}");
                    assert_eq!(got, output_signal(&lv, P, state) > 0);
                }
            }
        }
    }

    // NC の判定は、渡された状態の powered・mode・facing に従う (V07 §4.6・V04 §5.6)。世界の状態 (比較・点灯・北向き・
    // 値 15・入力 15・側面 5) は釣り合っていて、ふつうの NC では何も積まない。渡す状態を 1 つずつ変えると積む。
    #[test]
    fn neighbor_update_reads_the_passed_state() {
        let world = || {
            let mut lv = wired(comparator(false, true), 15, 5, 15);
            // 西の隣に、西へ出すのでないダイオード。facing=east の状態から見ると「前の別のダイオード」になる。
            put(&mut lv, WEST, parse("repeater[facing=north]"));
            lv
        };
        let mut lv = world();
        poke(&mut lv);
        assert_eq!(lv.sub_tick(), 0);
        for (text, priority) in [
            // powered: 値は同じ (15) だが、渡された powered (偽) が点灯条件 (真) と食い違う。
            (
                "comparator[facing=north,mode=compare,powered=false]",
                Normal,
            ),
            // mode: 渡された減算では、出力値が 15 − 5 = 10 で、保持値 15 と違う。
            (
                "comparator[facing=north,mode=subtract,powered=true]",
                Normal,
            ),
            // facing: 渡された向きの後ろ (東) はダストの 5 で、出力値が 5 になる。優先度も、渡された向きの前 (西) で決まる。
            ("comparator[facing=east,mode=compare,powered=true]", High),
        ] {
            let mut lv = world();
            lv.neighbor_changed_with_state(parse(text), P, STONE, None, false);
            assert_eq!(queue(&lv), [(P, 2, priority)], "{text}");
            assert_eq!(kinds(&lv), [(P, COMPARATOR)], "{text}");
            // 世界の状態は変わらない。
            assert_eq!(lv.get_state(P), comparator(false, true), "{text}");
        }
    }

    // 世界から読み直すのは種類だけ (V07 §4.6 の手順 1)。その位置が石やリピーターになっていれば、渡された状態が
    // コンパレーターでも何もしない。足場が無くても、壊す手順へは進まない。
    #[test]
    fn neighbor_update_rereads_only_the_kind() {
        for now in [stone(), repeater(1, false, false)] {
            let mut lv = floored();
            put(&mut lv, BACK, lever(true));
            put(&mut lv, P, now);
            put(&mut lv, P.offset(Dir::Down), StateId::AIR);
            lv.neighbor_changed_with_state(comparator(false, false), P, STONE, None, false);
            assert_eq!(lv.get_state(P), now);
            assert_eq!(lv.rules.take_log(), [Ev::Nc(P, STONE)]);
            assert_eq!(lv.sub_tick(), 0);
        }
        // 足場があっても、種類が違えば予約へ進まない (V07 §4.6 の手順 1)。
        for now in [stone(), repeater(1, false, false)] {
            let mut lv = floored();
            put(&mut lv, BACK, lever(true));
            put(&mut lv, P, now);
            lv.neighbor_changed_with_state(comparator(false, false), P, STONE, None, false);
            assert_eq!(lv.get_state(P), now);
            assert_eq!(lv.sub_tick(), 0);
            assert_eq!(lv.scheduled_tick_count(), 0);
        }
        // 同じ種類なら、積む (対照)。
        let mut lv = bench(comparator(true, false), true);
        lv.neighbor_changed_with_state(comparator(false, false), P, STONE, None, false);
        assert_eq!(queue(&lv), [(P, 2, Normal)]);
    }

    // 足場の無いコンパレーターが NC を受けると壊れる (V07 §4.6 の手順 3)。リピーターと同じ順で、送り元はコンパレーター。
    // BE も外れる。予約は積まれない。
    #[test]
    fn loses_its_floor_and_sends_six_by_six() {
        let mut lv = bench(comparator(false, true), true);
        store(&mut lv, P, 7);
        put(&mut lv, P.offset(Dir::Down), StateId::AIR);
        poke(&mut lv);
        assert_eq!(at(&lv, P), "air");
        assert_eq!(stored(&lv, P), None);
        let mut expect = vec![Ev::Nc(P, STONE), Ev::Remove(P), Ev::Place(P)];
        expect.extend(front());
        expect.extend(Dir::NC_ORDER.map(|d| Ev::Nc(P.offset(d), COMPARATOR)));
        expect.extend(shapes());
        for center in Dir::ALL {
            expect.extend(Dir::NC_ORDER.map(|d| Ev::Nc(P.offset(center).offset(d), COMPARATOR)));
        }
        assert_eq!(lv.rules.take_log(), expect);
        assert_eq!(lv.scheduled_tick_count(), 0);
    }

    // 予約の優先度 (V07 §4.8 の手順 4・§4.7 の表): 前の 1 マスが別のダイオードで、その後ろか側面に入るなら -1、ほかは 0。
    // 前のダイオードの種類 2 × 向き 4。点けたい時も消したい時も同じ。遅延は 2 gt。予約の種類はコンパレーター。
    #[test]
    fn neighbor_update_schedules_high_or_normal() {
        let mut fronts: Vec<(Option<String>, TickPriority)> = vec![
            (None, Normal),
            (Some("stone".into()), Normal),
            (Some("redstone_block".into()), Normal),
        ];
        for kind in ["repeater", "comparator"] {
            for (facing, priority) in [
                ("north", High),
                ("east", High),
                ("west", High),
                ("south", Normal),
            ] {
                fronts.push((Some(format!("{kind}[facing={facing}]")), priority));
            }
        }
        for (front, priority) in fronts {
            for powered in [false, true] {
                // powered と入力が食い違う形にする (消えていて入力あり・点いていて値 15 で入力なし)。
                let mut lv = bench(comparator(false, powered), !powered);
                if powered {
                    store(&mut lv, P, 15);
                }
                if let Some(text) = &front {
                    put(&mut lv, FRONT, parse(text));
                }
                tick_only(&mut lv);
                poke(&mut lv);
                assert_eq!(queue(&lv), [(P, 3, priority)], "{front:?} {powered}");
                assert_eq!(kinds(&lv), [(P, COMPARATOR)], "{front:?} {powered}");
                assert_eq!(lv.get_state(P), comparator(false, powered));
            }
        }
        // 石の先のダイオードは見ない。
        let mut lv = bench(comparator(false, false), true);
        put(&mut lv, FRONT, stone());
        put(&mut lv, FRONT.offset(Dir::South), repeater(1, false, false));
        poke(&mut lv);
        assert_eq!(queue(&lv), [(P, 2, Normal)]);
    }

    // 予約の条件 (V07 §4.8 の手順 3・§5.4): 「出力値 ≠ 保持値」か「powered ≠ 点灯条件」。入力の強さだけが変わった時
    // (点いたまま 5 → 7) も積む。どちらも同じなら積まない。
    #[test]
    fn strength_change_alone_schedules() {
        for (subtract, powered, input, side, value, expect) in [
            // 強さだけ。
            (false, true, 7, 0, 5, true),
            (false, true, 7, 0, 7, false),
            (true, true, 7, 3, 5, true),
            (true, true, 7, 3, 4, false),
            // powered だけ (値は同じ)。
            (false, false, 7, 0, 7, true),
            (false, true, 0, 0, 0, true),
            (true, false, 7, 0, 7, true),
            // 釣り合った消灯。
            (false, false, 0, 0, 0, false),
            (false, false, 3, 9, 0, false),
            (true, false, 7, 7, 0, false),
        ] {
            let mut lv = wired(comparator(subtract, powered), input, side, value);
            poke(&mut lv);
            let want = if expect { vec![(P, 2, Normal)] } else { vec![] };
            let what = (subtract, powered, input, side, value);
            assert_eq!(queue(&lv), want, "{what:?}");
            assert_eq!(lv.sub_tick(), i64::from(expect), "{what:?}");
        }
    }

    // ロックは見ない (V07 §4.8)。側面に、こちらを向いて点いたリピーターがあっても積み、tick でも点く。同じ盤面のリピーターは
    // ロックされて積まない。側面のリピーターは、側面の値 15 として数える (比較: 15 = 15 で点く)。
    #[test]
    fn check_tick_ignores_the_lock() {
        let locked = |state: StateId| {
            let mut lv = bench(state, true);
            put(&mut lv, EAST, parse("repeater[facing=east,powered=true]"));
            put(&mut lv, EAST.offset(Dir::East), lever(true));
            lv
        };
        let mut lv = locked(comparator(false, false));
        poke(&mut lv);
        assert_eq!(queue(&lv), [(P, 2, Normal)]);
        tick_only(&mut lv);
        tick_only(&mut lv);
        assert_eq!(lv.get_state(P), comparator(false, true));
        assert_eq!(stored(&lv, P), Some(15));
        let mut lv = locked(repeater(1, false, false));
        poke(&mut lv);
        assert_eq!(lv.sub_tick(), 0);
    }

    /// P の予約 X (時刻 3・優先度 0) を積んだ世界。カウンターは 1。
    fn with_x() -> World {
        let mut lv = bench(comparator(false, false), true);
        tick_only(&mut lv);
        poke(&mut lv);
        assert_eq!(queue(&lv), [(P, 3, Normal)]);
        assert_eq!(lv.sub_tick(), 1);
        lv
    }

    // 実行待ちの間は積まない (V07 §4.8 の手順 1・§4.9 の表の 2 行目・§5.11)。時刻 3 の予約 tick の相で、X の実行より前に
    // NC が届く。先に走る予約 (優先度 -3) を離れた所のリピーターに置き、その前方更新から、台の仕込みで P へ NC を届ける。
    // 入れ物にはもう X が無いので、関門が無ければ 2 gt 後の予約が積まれて残る。
    #[test]
    fn check_tick_stops_while_its_own_tick_is_pending() {
        let mut lv = with_x();
        let first = Pos::new(3, 1, 3);
        put(&mut lv, first, repeater(1, false, false));
        lv.rules
            .on_nc(first.offset(Dir::South), vec![Act::Nc(P, STONE)]);
        lv.schedule_tick(first, REPEATER, 2, ExtremelyHigh);
        tick_only(&mut lv);
        assert_eq!(lv.sub_tick(), 2);
        lv.rules.take_log();
        tick_only(&mut lv);
        let log = lv.rules.take_log();
        let at_index = |ev: Ev| log.iter().position(|e| *e == ev).unwrap();
        assert!(at_index(Ev::Tick(first)) < at_index(Ev::Nc(P, STONE)));
        assert!(at_index(Ev::Nc(P, STONE)) < at_index(Ev::Tick(P)));
        // P は点き、二重の予約は残らない。カウンターは、first の OFF の予約の 1 つだけ進む。
        assert_eq!(lv.get_state(P), comparator(false, true));
        assert_eq!(queue(&lv), [(first, 5, VeryHigh)]);
        assert_eq!(lv.sub_tick(), 3);
    }

    // 待っている予約がある間の 2 つ目は、入れ物の重複の抑止で捨てられる (V07 §4.9 の表の 1 行目)。先の予約の時刻と優先度が
    // 残り、予約順のカウンターは進む。実行の後は、どちらの関門にも当たらず積める (4 行目)。
    #[test]
    fn waiting_tick_drops_the_second_schedule() {
        let mut lv = with_x();
        tick_only(&mut lv);
        assert!(lv.has_scheduled_tick(P, COMPARATOR) && !lv.will_tick_this_tick(P, COMPARATOR));
        // 前に別のダイオードを置いても (今なら -1)、先の予約のまま。
        put(&mut lv, FRONT, repeater(1, false, false));
        poke(&mut lv);
        assert_eq!(queue(&lv), [(P, 3, Normal)]);
        assert_eq!(lv.sub_tick(), 2);
        // 実行の後。P が点き、前のリピーターが予約を積む。入力を切ってから NC を送ると、P の新しい予約が積まれる
        // (今は前が別のダイオードなので -1)。
        tick_only(&mut lv);
        assert_eq!(lv.get_state(P), comparator(false, true));
        put(&mut lv, BACK, lever(false));
        assert!(!lv.has_scheduled_tick(P, COMPARATOR) && !lv.will_tick_this_tick(P, COMPARATOR));
        poke(&mut lv);
        assert_eq!(queue(&lv), [(FRONT, 5, High), (P, 5, High)]);
        assert_eq!(kinds(&lv), [(FRONT, REPEATER), (P, COMPARATOR)]);
    }

    // 出力の決め直しの表 (V07 §4.10 の 5 行) と、フラグ 2 (§5.9)。数えるのは「前 (F) が受ける、送り元がコンパレーターの
    // NC の件数」= 前方更新の回数。P の後ろ・左右・上下の 5 マスへは、どの行でも NC が 0 件。形状更新は、書いた時だけ 6 件。
    #[test]
    fn refresh_front_updates_follow_the_five_row_table() {
        // (減算か, powered, 入力, 保持値) → (前方更新, 形状更新, 後の powered, 後の値)
        for (subtract, powered, input, value, fronts, shapes, after, stored_after) in [
            // 1 行目: 値が違い、powered が変わる。
            (false, false, 9, 0, 2, 6, true, 9),
            (true, false, 9, 0, 2, 6, true, 9),
            (false, true, 0, 9, 2, 6, false, 0),
            // 2 行目: 値が違い、powered は変わらない。
            (false, true, 9, 5, 1, 0, true, 9),
            (true, true, 9, 5, 1, 0, true, 9),
            // 3 行目: 比較・値が同じ・powered は変わらない (空振りでも前方更新が出る)。
            (false, true, 9, 9, 1, 0, true, 9),
            (false, false, 0, 0, 1, 0, false, 0),
            // 4 行目: 比較・値が同じ・powered が食い違っていた。
            (false, false, 9, 9, 2, 6, true, 9),
            // 5 行目: 減算・値が同じ。powered が食い違っていても何もしない。
            (true, false, 9, 9, 0, 0, false, 9),
            (true, true, 9, 9, 0, 0, true, 9),
        ] {
            let what = (subtract, powered, input, value);
            let mut lv = wired(comparator(subtract, powered), input, 0, value);
            let log = run_tick(&mut lv);
            assert_eq!(log[0], Ev::Tick(P), "{what:?}");
            assert_eq!(to_front(&log), fronts, "{what:?}");
            assert_eq!(to_beside(&log), 0, "{what:?}");
            assert_eq!(shape_count(&log), shapes, "{what:?}");
            assert_eq!(lv.get_state(P), comparator(subtract, after), "{what:?}");
            assert_eq!(stored(&lv, P), Some(stored_after), "{what:?}");
        }
        // 書いた時の順: 設置フックの前方更新 → 形状更新 → 直接の前方更新 (V07 §4.10 の「順」)。
        let mut lv = wired(comparator(false, false), 9, 0, 0);
        let log = run_tick(&mut lv);
        let mut expect = vec![Ev::Tick(P), Ev::Place(P)];
        expect.extend(front());
        expect.extend(shapes());
        expect.extend(front());
        assert_eq!(log, expect);
    }

    // BE の値を、blockstate より先に書く (V07 §7.3 の 5)。P の前に、P の出力を受ける向きのリピーターを置いて、P の tick を
    // 走らせる。先に書けば、1 回目の前方更新 (書き込みの中の設置フック) でリピーターが入力 15 を読んで予約を積み、2 回目
    // (直接) は重複で捨てられて予約順だけが進む。予約順の進みは 2。後に書くと、1 回目は入力 0 を読んで積まず、進みは 1 になる。
    #[test]
    fn refresh_writes_the_be_before_the_block_state() {
        let mut lv = bench(comparator(false, false), true);
        put(&mut lv, FRONT, repeater(1, false, false));
        lv.schedule_tick(P, COMPARATOR, 1, Normal);
        let before = lv.sub_tick();
        tick_only(&mut lv);
        assert_eq!(stored(&lv, P), Some(15));
        assert_eq!(queue(&lv), [(FRONT, 3, High)]);
        assert_eq!(kinds(&lv), [(FRONT, REPEATER)]);
        assert_eq!(lv.sub_tick() - before, 2);
    }

    // tick の中で予約を積み直さない (V07 §4.10 の末尾)。入力が無くて点く物も無い時も、減算で食い違いが残る時も同じ。
    #[test]
    fn tick_does_not_reschedule() {
        for (state, input, value) in [
            (comparator(false, false), 0, 0),
            (comparator(false, false), 9, 0),
            (comparator(false, true), 0, 9),
            (comparator(true, false), 9, 9),
        ] {
            let mut lv = wired(state, input, 0, value);
            run_tick(&mut lv);
            assert_eq!(lv.scheduled_tick_count(), 0, "{state} {input} {value}");
            assert_eq!(lv.sub_tick(), 1, "{state} {input} {value}");
        }
    }

    // 置いた時の状態 (V07 §4.13 の手順 1): facing だけを要求から読む。mode は compare・powered は偽。
    #[test]
    fn placement_state_reads_only_the_facing() {
        for i in 0..COMPARATOR.state_count() {
            let requested = StateId(COMPARATOR.first_state().0 + i);
            let name = requested.value_name(FACING);
            let expect = parse(&format!(
                "comparator[facing={name},mode=compare,powered=false]"
            ));
            assert_eq!(placement_state(requested), expect, "{requested}");
        }
        // 置く入力を通しても同じ。入力があっても、置いた所では消えていて、値は 0。
        let mut lv = floored();
        put(&mut lv, BACK, lever(true));
        let asked = parse("comparator[facing=north,mode=subtract,powered=true]");
        assert!(place_at(&mut lv, P, asked).accepted);
        assert_eq!(lv.get_state(P), comparator(false, false));
        assert_eq!(stored(&lv, P), Some(0));
    }

    // 置いた後の予約 (V07 §4.13 の手順 4): 点灯条件が真なら 1 gt・優先度 0。前に別のダイオードがあっても 0。入力が無ければ
    // 積まない。入力 = 側面でも、置いた物は比較なので積む。1 gt 後の tick で点き、値が入る。
    #[test]
    fn set_placed_by_schedules_one_gt_when_it_should_turn_on() {
        let place = |lv: &mut World| {
            let out = place_at(lv, P, COMPARATOR.default_state());
            assert!(out.accepted && out.status.is_ok());
        };
        let mut lv = floored();
        place(&mut lv);
        assert_eq!((lv.scheduled_tick_count(), lv.sub_tick()), (0, 0));
        let mut lv = floored();
        put(&mut lv, BACK, dust(9));
        put(&mut lv, EAST, dust(9));
        put(&mut lv, FRONT, repeater(1, false, false));
        place(&mut lv);
        assert_eq!(queue(&lv), [(P, 1, Normal)]);
        assert_eq!(kinds(&lv), [(P, COMPARATOR)]);
        assert_eq!(lv.get_state(P), comparator(false, false));
        tick_only(&mut lv);
        assert_eq!(lv.get_state(P), comparator(false, true));
        assert_eq!(stored(&lv, P), Some(9));
        // 側面の方が大きければ、積まない。
        let mut lv = floored();
        put(&mut lv, BACK, dust(9));
        put(&mut lv, EAST, dust(10));
        place(&mut lv);
        assert_eq!(lv.sub_tick(), 0);
        // 側面に、こちらを向いて点いたリピーターがあっても止まらない (リピーターのロックのようには見ない)。
        // 入力 15 = 側面 15 で、置いた物は比較なので積む。
        let mut lv = floored();
        put(&mut lv, BACK, lever(true));
        put(&mut lv, EAST, parse("repeater[facing=east,powered=true]"));
        put(&mut lv, EAST.offset(Dir::East), lever(true));
        place(&mut lv);
        assert_eq!(queue(&lv), [(P, 1, Normal)]);
    }

    // 置いた後のフックは、その位置の今の種類を確かめない (V07 §4.13 の手順 4)。置いた物が連鎖で別の物に替わっていても、
    // 渡された状態で点灯条件が真なら 1 gt・優先度 0 で積み、予約順が 1 進む。予約は、配送の時の種類の照らしで空振りする。
    #[test]
    fn set_placed_by_does_not_reread_the_kind() {
        let mut lv = floored();
        put(&mut lv, BACK, lever(true));
        put(&mut lv, P, stone());
        set_placed_by(&mut lv, P, comparator(false, false));
        assert_eq!(queue(&lv), [(P, 1, Normal)]);
        assert_eq!(kinds(&lv), [(P, COMPARATOR)]);
        assert_eq!(lv.sub_tick(), 1);
        lv.rules.take_log();
        tick_only(&mut lv);
        assert_eq!(lv.rules.take_log(), []);
        assert_eq!(lv.get_state(P), stone());
        // powered も見ない (渡された状態の向きと mode で、点灯条件だけを読む)。
        let mut lv = floored();
        put(&mut lv, EAST, lever(true));
        set_placed_by(&mut lv, P, parse("comparator[facing=east,powered=true]"));
        assert_eq!(queue(&lv), [(P, 1, Normal)]);
    }

    // 撤去フック (V07 §4.13 の「撤去」): ピストンの移動でなければ、古い状態の向きで前方更新を出す。powered によらない。
    #[test]
    fn on_remove_updates_the_old_front_unless_moved() {
        for powered in [false, true] {
            let old = parse(&format!("comparator[facing=east,powered={powered}]"));
            let mut lv = floored();
            on_remove(&mut lv, P, old, false);
            // facing=east の前は西。戻る向き (東) を飛ばす。
            let mut expect = vec![Ev::Nc(WEST, COMPARATOR)];
            for d in [Dir::West, Dir::Down, Dir::Up, Dir::North, Dir::South] {
                expect.push(Ev::Nc(WEST.offset(d), COMPARATOR));
            }
            assert_eq!(lv.rules.take_log(), expect, "{powered}");
            on_remove(&mut lv, P, old, true);
            assert_eq!(lv.rules.take_log(), [], "{powered}");
        }
        // 世界を通した形: 壊すと、撤去フックの前方更新が、空気の設置フックと自分の周りの NC より前に出る。BE も外れる。
        let mut lv = bench(comparator(false, true), false);
        store(&mut lv, P, 7);
        assert!(lv.remove_block(P, false));
        let mut expect = vec![Ev::Remove(P)];
        expect.extend(front());
        expect.push(Ev::Place(P));
        expect.extend(Dir::NC_ORDER.map(|d| Ev::Nc(P.offset(d), COMPARATOR)));
        expect.extend(shapes());
        assert_eq!(lv.rules.take_log(), expect);
        assert_eq!(stored(&lv, P), None);
    }

    // 使う (V07 §4.14): mode を回し、その場で値と powered が変わる。予約 tick を使わない。
    #[test]
    fn use_switches_mode_and_refreshes_at_once() {
        // 入力 9・側面 4。比較の 9 → 減算の 5 → 比較の 9。powered は変わらない。
        let mut lv = wired(comparator(false, true), 9, 4, 9);
        assert!(use_at(&mut lv, P).accepted);
        assert_eq!(lv.get_state(P), comparator(true, true));
        assert_eq!(stored(&lv, P), Some(5));
        assert!(use_at(&mut lv, P).accepted);
        assert_eq!(lv.get_state(P), comparator(false, true));
        assert_eq!(stored(&lv, P), Some(9));
        // 入力 9・側面 9。比較の 9 (点灯) → 減算の 0 (消灯) → 比較の 9 (点灯)。
        let mut lv = wired(comparator(false, true), 9, 9, 9);
        use_at(&mut lv, P);
        assert_eq!(lv.get_state(P), comparator(true, false));
        assert_eq!(stored(&lv, P), Some(0));
        use_at(&mut lv, P);
        assert_eq!(lv.get_state(P), comparator(false, true));
        assert_eq!(stored(&lv, P), Some(9));
        assert_eq!((lv.scheduled_tick_count(), lv.sub_tick()), (0, 0));
    }

    // 使う時の前方更新は 1〜3 回 (V07 §4.14 の末尾)。mode の書き込みもフラグ 2 なので、P の後ろ・左右・上下へは NC が 0 件。
    #[test]
    fn use_sends_one_to_three_front_updates() {
        // (今のモードが減算か, 入力, 側面, 保持値) → (前方更新, 形状更新)
        for (subtract, input, side, value, fronts, shapes) in [
            // 減算へ・値が同じ: mode の書き込みの 1 回だけ。
            (false, 9, 0, 9, 1, 6),
            // 比較へ・値が同じ: 空振りの 1 回が足される。
            (true, 9, 0, 9, 2, 6),
            // 値が変わり、powered は変わらない。
            (false, 9, 4, 9, 2, 6),
            // 値も powered も変わる: mode の書き込み・powered の書き込みの設置フック・直接。
            (false, 9, 9, 9, 3, 12),
        ] {
            let what = (subtract, input, side, value);
            let mut lv = wired(comparator(subtract, true), input, side, value);
            lv.rules.take_log();
            assert!(use_at(&mut lv, P).accepted);
            let log = lv.rules.take_log();
            assert_eq!(to_front(&log), fronts, "{what:?}");
            assert_eq!(to_beside(&log), 0, "{what:?}");
            assert_eq!(shape_count(&log), shapes, "{what:?}");
        }
        // mode の書き込みの前方更新の時点では、値は古いまま (前の読み手は古い出力を読む)。
        let mut lv = wired(comparator(false, true), 9, 4, 9);
        put(&mut lv, FRONT, repeater(1, false, true));
        // 前のリピーターは点いたまま (入力は 9 → 5 で、どちらも正)。予約は積まれない。
        use_at(&mut lv, P);
        assert_eq!(lv.sub_tick(), 0);
    }

    // mode の書き込みの連鎖で、その位置がコンパレーターでなくなったら、決め直しを呼ばない (V07 §4.14 の手順 4)。
    // 比較への切り替えは、呼べば必ず前方更新を出すので、前が受ける NC の件数 (1 件) で見分けられる。
    #[test]
    fn use_skips_the_refresh_when_the_block_is_gone() {
        let mut lv = wired(comparator(true, true), 9, 0, 9);
        lv.rules.on_nc(FRONT, vec![Act::Set(P, stone(), QUIET)]);
        lv.rules.take_log();
        assert!(use_at(&mut lv, P).accepted);
        let log = lv.rules.take_log();
        assert_eq!(lv.get_state(P), stone());
        assert_eq!(to_front(&log), 1);
        let mut expect = vec![Ev::Place(P)];
        expect.extend(front());
        assert_eq!(log, expect);
        // 対照: 仕込みが無ければ 2 件。
        let mut lv = wired(comparator(true, true), 9, 0, 9);
        lv.rules.take_log();
        use_at(&mut lv, P);
        assert_eq!(to_front(&lv.rules.take_log()), 2);
    }

    // 形状更新 (V07 §4.15): 下から届き、運ばれた状態が足場でない時だけ空気。ほかの向きと、足場になる状態では変えない。
    // 見るのは運ばれた状態で、世界の今の真下ではない。
    #[test]
    fn shape_update_breaks_only_from_below_by_the_carried_state() {
        let carried = [
            ("stone", true),
            ("redstone_lamp", true),
            ("redstone_block", true),
            ("air", false),
            ("redstone_wire", false),
            ("lever[face=floor]", false),
            ("repeater", false),
            ("comparator", false),
        ];
        for i in 0..COMPARATOR.state_count() {
            let state = StateId(COMPARATOR.first_state().0 + i);
            for (text, stands) in carried {
                for dir in Dir::ALL {
                    let expect = if dir == Dir::Down && !stands {
                        StateId::AIR
                    } else {
                        state
                    };
                    let got = update_shape(state, dir, parse(text));
                    assert_eq!(got, expect, "{state} {dir:?} {text}");
                }
            }
        }
        // 世界を通した形。真下は石のままで、運ばれた状態が空気: 壊れる。
        let below = P.offset(Dir::Down);
        let flags = UpdateFlags::CLIENTS;
        let mut lv = bench(comparator(false, true), true);
        lv.neighbor_shape_changed(Dir::Down, StateId::AIR, P, below, flags, 8);
        assert_eq!(at(&lv, P), "air");
        assert_eq!(stored(&lv, P), None);
        // 真下は空気で、運ばれた状態が石: この形状更新では壊れない。
        let mut lv = bench(comparator(false, true), true);
        put(&mut lv, below, StateId::AIR);
        lv.neighbor_shape_changed(Dir::Down, stone(), P, below, flags, 8);
        assert_eq!(lv.get_state(P), comparator(false, true));
    }

    // powered と保持値は別物 (V07 §5.6 の表の 3 行)。食い違いは、次の予約が走れば直る。ただし減算で「計算値 = 保持値」の
    // まま powered だけが食い違うと、tick が走っても直らず、近隣更新のたびに 2 gt の予約が積まれる。
    #[test]
    fn powered_and_stored_value_are_separate() {
        for (powered, value, out) in [(true, 0, 0), (false, 7, 0), (true, 7, 7)] {
            let state = comparator(false, powered);
            let mut lv = bench(state, false);
            store(&mut lv, P, value);
            assert_eq!(lv.signal(P, Dir::North), out, "{powered} {value}");
        }
        // 比較: 直る。
        let mut lv = wired(comparator(false, false), 9, 0, 9);
        poke(&mut lv);
        assert_eq!(queue(&lv), [(P, 2, Normal)]);
        tick_only(&mut lv);
        tick_only(&mut lv);
        assert_eq!(lv.get_state(P), comparator(false, true));
        poke(&mut lv);
        assert_eq!(lv.scheduled_tick_count(), 0);
        // 減算: 直らない。NC のたびに空振りの予約が積まれる。
        let mut lv = wired(comparator(true, false), 9, 0, 9);
        for round in 0..3 {
            poke(&mut lv);
            let now = lv.game_time();
            assert_eq!(queue(&lv), [(P, now + 2, Normal)], "{round}");
            tick_only(&mut lv);
            tick_only(&mut lv);
            assert_eq!(lv.get_state(P), comparator(true, false), "{round}");
            assert_eq!(stored(&lv, P), Some(9), "{round}");
            assert_eq!(lv.scheduled_tick_count(), 0, "{round}");
        }
    }

    // 1 回目の前方更新の連鎖で、P が別の種類に替わった時 (V07 §5.12・§4.10 の手順 6)。省かれるのは、外側の書き込みの残り
    // (形状更新ほか) だけで、2 回目の前方更新は、種類を確かめずに、渡された状態の向きで出る (F へ 1 件・F の周り 5 件。
    // 送り元はコンパレーター)。台は、F が NC を受けた時に P を石に替える。
    #[test]
    fn replaced_in_the_chain_skips_only_the_outer_write() {
        let mut lv = bench(comparator(false, false), true);
        lv.rules.on_nc(FRONT, vec![Act::Set(P, stone(), QUIET)]);
        let log = run_tick(&mut lv);
        let mut expect = vec![Ev::Tick(P), Ev::Place(P)];
        expect.extend(front());
        expect.extend(front());
        assert_eq!(log, expect);
        assert_eq!(lv.get_state(P), stone());
        assert_eq!(stored(&lv, P), None);
    }

    // 決め直しは、渡された状態の powered だけを差し替えて書く (V07 §5.13)。世界の状態 (比較・北向き) と違う状態を渡すと、
    // 書かれるのは渡された方 (減算・東向き) で、前方更新は 2 回とも、渡された向きの前 (西) へ出る。
    #[test]
    fn refresh_writes_powered_on_the_passed_state() {
        let passed = parse("comparator[facing=east,mode=subtract,powered=false]");
        let mut lv = bench(comparator(false, false), false);
        put(&mut lv, EAST, dust(9));
        lv.rules.take_log();
        refresh_output_state(&mut lv, P, passed);
        let log = lv.rules.take_log();
        assert_eq!(
            lv.get_state(P),
            parse("comparator[facing=east,mode=subtract,powered=true]")
        );
        assert_eq!(stored(&lv, P), Some(9));
        let west = |e: &&Ev| **e == Ev::Nc(WEST, COMPARATOR);
        assert_eq!(log.iter().filter(west).count(), 2);
        assert_eq!(to_front(&log), 0);
        // 書かない時 (powered が合っている) も、前方更新は、世界の状態の向きでなく、渡された状態の向きで出る。
        // 世界は北向きのまま残る。
        let passed = parse("comparator[facing=east,mode=compare,powered=true]");
        let mut lv = bench(comparator(false, true), false);
        put(&mut lv, EAST, dust(9));
        lv.rules.take_log();
        refresh_output_state(&mut lv, P, passed);
        let log = lv.rules.take_log();
        assert_eq!(lv.get_state(P), comparator(false, true));
        assert_eq!(stored(&lv, P), Some(9));
        assert_eq!(log.iter().filter(west).count(), 1);
        assert_eq!(to_front(&log), 0);
    }
}
