//! リピーター (V07)。
//!
//! 動きは 3 段である (V07 §2.2)。
//!
//! 1. NC を受ける ([`neighbor_changed`]): powered と入力が食い違えば、予約 tick を積む。
//! 2. 予約 tick が走る ([`scheduled_tick`]): その時点の入力で決め直し、powered をフラグ 2 で書く。
//! 3. 書き込みが、その中の設置フック ([`on_place`]) から前方更新を出す。自分の周りへの NC は出ない (§5.9)。
//!
//! 順序で外せない所 (V07 §7.3):
//!
//! - 前方更新は書き込みの中、形状更新より前に出る。書き込みの後に呼び手が出すのではない (1)。
//! - 前方更新は「1 件」と「5 件」の 2 つで更新器に渡す (2。[`crate::update_neighbors_in_front`])。
//! - OFF の予約は、ON の書き込みが連鎖ごと終わった後に積む (3)。
//! - 予約の関門は 2 つで、見る所が違う (4。§4.9)。重複の抑止は骨格の予約の入れ物が持ち、同じ gt の実行待ちの確かめ
//!   (willTickThisTick) は [`check_tick_on_neighbor`] が見る。1 つに畳まない。
//! - 遅延と優先度は、予約を積む時に決める (7)。tick が読み直すのは、tick の中で積む OFF の遅延だけ。
//!
//! locked は表示のための値で、予約と tick の判定には使わない (§5.1・§7.1)。ロックはいつも側面を読む ([`is_locked`])。
//!
//! 持たない物: 音・粒子 (§7.5)、アイテムの落とし物、建築の権限 (mayBuild。§4.14 の手順 1。このエンジンの「使う」は、
//! いつも権限のあるプレイヤーの操作である)。

use crate::{
    alternate_signal, can_survive_on, horizontal, input_signal, should_prioritize,
    survives_neighbor_update, update_neighbors_in_front,
};
use rse_core::signal::MAX_SIGNAL;
use rse_core::state::block;
use rse_core::{Dir, Level, Pos, Rules, StateId, TickPriority, UpdateFlags};

// プロパティの添字 (名前順: delay・facing・locked・powered。V07 §3.1)。
const DELAY: usize = 0;
const FACING: usize = 1;
const LOCKED: usize = 2;
const POWERED: usize = 3;
// 真偽の値の添字 (true・false)。
const TRUE: u8 = 0;
const FALSE: u8 = 1;

/// 置いた時の予約の遅延 (V07 §3.3。DiodeBlock.setPlacedBy)。delay によらない。
pub const PLACED_DELAY: i32 = 1;

/// 出力しているか。
#[inline]
pub fn is_powered(state: StateId) -> bool {
    state.value(POWERED) == TRUE
}

/// 入力の側 (後ろ) の向き (V07 §2.1)。出力はこの逆に出る。
#[inline]
pub fn facing(state: StateId) -> Dir {
    horizontal(state.value(FACING))
}

/// 遅延 (V07 §3.3。RepeaterBlock.getDelay)。delay × 2 gt。
#[inline]
pub fn delay(state: StateId) -> i32 {
    (state.value(DELAY) as i32 + 1) * 2
}

fn with_flag(state: StateId, prop: usize, on: bool) -> StateId {
    state.with_value(prop, if on { TRUE } else { FALSE })
}

/// 点くべきか (V07 §4.3。DiodeBlock.shouldTurnOn)。入力が 0 より大きいこと。強さは見ない。
pub fn should_turn_on<R: Rules>(lv: &Level<R>, pos: Pos, state: StateId) -> bool {
    input_signal(lv, pos, facing(state)) > 0
}

/// ロックされているか (V07 §4.3。RepeaterBlock.isLocked)。左右のどちらかに、出力がこちらを向いて入ったダイオードが
/// あること。locked の値は読まない (§5.1)。
/// [実機 fixture repeater-lock・repeater-lock-memory]
pub fn is_locked<R: Rules>(lv: &Level<R>, pos: Pos, state: StateId) -> bool {
    alternate_signal(lv, pos, facing(state), true) > 0
}

/// NC を受ける (V07 §4.6。DiodeBlock.neighborChanged)。種類と足場を確かめてから、予約を判定する。
pub fn neighbor_changed<R: Rules>(lv: &mut Level<R>, pos: Pos, state: StateId) {
    if survives_neighbor_update(lv, pos, state) {
        check_tick_on_neighbor(lv, pos, state);
    }
}

/// 予約の判定 (V07 §4.7・§5.11。DiodeBlock.checkTickOnNeighbor)。見る順は次のとおり。
///
/// 1. ロックされていれば、何もしない。
/// 2. powered と「点くべきか」が同じなら、何もしない。
/// 3. この位置の予約が、この gt にこれから走る (実行待ちの列にある) なら、何もしない。
/// 4. 優先度を決めて、delay × 2 gt で予約する。優先度は、前が別のダイオードの後ろか側面なら -3
///    ([`should_prioritize`])、そうでなく今 ON なら -2、今 OFF なら -1。
///    [実機 fixture priority-face-to-face・priority-series-vs-self-off・priority-side-lock: 前が直列か側面なら -3、
///    向かい合わせなら -3 でない]
///
/// 3 と、4 の予約の重複の抑止は、別の関門である (§4.9 の 2 つ目の表)。
/// - 待っている予約がある時は、3 は当たらず、4 の予約が入れ物の重複の抑止で捨てられる (先の予約の時刻と優先度が残る)。
///   予約順のカウンターは進む。
/// - この gt の分として取り出された後は、入れ物の重複の抑止が効かない。実行の直前までは、3 が止める
///   (予約順のカウンターも進まない)。[実機 fixture repeater-nc-own-tick]
/// - 実行中と実行の後は、どちらの関門にも当たらず、積める。
pub fn check_tick_on_neighbor<R: Rules>(lv: &mut Level<R>, pos: Pos, state: StateId) {
    if is_locked(lv, pos, state) {
        return;
    }
    let on = is_powered(state);
    if on == should_turn_on(lv, pos, state) {
        return;
    }
    if lv.will_tick_this_tick(pos, block::REPEATER) {
        return;
    }
    let priority = if should_prioritize(lv, pos, facing(state)) {
        TickPriority::ExtremelyHigh
    } else if on {
        TickPriority::VeryHigh
    } else {
        TickPriority::High
    };
    lv.schedule_tick(pos, block::REPEATER, delay(state), priority);
}

/// 予約 tick (V07 §4.10。DiodeBlock.tick)。`state` は実行の直前に読んだ状態。
///
/// 1. ロックされていれば、何もしない。積み直しもしない (§5.2)。
/// 2. 「点くべきか」を、書く前に読む。
/// 3. 今 ON: 点くべきでなければ powered を偽にしてフラグ 2 で書く。点くべきなら何もしない
///    (遅延より短い OFF のパルスは消える)。
/// 4. 今 OFF: 入力が無くても、powered を真にしてフラグ 2 で書く (最短のパルス)。書き込みは、設置フックの前方更新と
///    形状更新を、連鎖ごと走り切ってから戻る。
/// 5. 4 で、2 の時に点くべきでなかったら、**書き込みの後に**、delay × 2 gt・優先度 -2 で予約する。優先は見ない。
///    連鎖の中でこのリピーターが NC を受けて先に積んでいれば、入れ物の重複の抑止で捨てられる (§5.3)。
///
/// [実機 fixture priority-series-vs-self-off・priority-side-lock: 5 の末尾の予約は、ON の書き込みの連鎖の後に積む]
///
/// UNVERIFIED(V07-§5.3#2): 連鎖の中でこのリピーターが先に積んでいれば、末尾の予約が捨てられて予約順の番号を 1 つ使う側は、
/// 読みどおりにした (台帳は conformance/pending-probes.json)。
///
/// [実機 fixture short-pulse-repeater・pulse-2gt-repeater-d2・repeater-pulse-train-101]
pub fn scheduled_tick<R: Rules>(lv: &mut Level<R>, pos: Pos, state: StateId) {
    if is_locked(lv, pos, state) {
        return;
    }
    let want = should_turn_on(lv, pos, state);
    if is_powered(state) {
        if !want {
            lv.set_block(pos, with_flag(state, POWERED, false), UpdateFlags::CLIENTS);
        }
        return;
    }
    lv.set_block(pos, with_flag(state, POWERED, true), UpdateFlags::CLIENTS);
    if !want {
        lv.schedule_tick(pos, block::REPEATER, delay(state), TickPriority::VeryHigh);
    }
}

/// 設置フック (V07 §4.12・§4.13。DiodeBlock.onPlace)。古い状態を見ずに、前方更新を出す。
/// 置いた時のほか、同じ種類のまま状態が変わった時 (powered・locked・delay・facing) も呼ばれる。出力の変わらない
/// locked と delay の変化でも、前方更新は出る。
///
/// [実機 fixture repeater-locked-front-update: locked を外す向き (true → false) だけが変わった時の前方更新]
///
/// UNVERIFIED(V07-§4.12#2): locked を付ける向き (false → true) と、delay だけが変わった時の前方更新は、読みどおりに出す
/// (台帳は conformance/pending-probes.json)。
pub fn on_place<R: Rules>(lv: &mut Level<R>, pos: Pos, state: StateId) {
    update_neighbors_in_front(lv, pos, facing(state), block::REPEATER);
}

/// 撤去フック (V07 §4.13 の「撤去」。DiodeBlock.affectNeighborsAfterRemoval)。
/// ピストンの移動でなければ、古い状態の向きで前方更新を出す。powered によらない。この時点で、自分の位置はもう
/// 別のブロックなので、前から読む信号は 0 になっている。
pub fn on_remove<R: Rules>(lv: &mut Level<R>, pos: Pos, old: StateId, moved: bool) {
    if !moved {
        update_neighbors_in_front(lv, pos, facing(old), block::REPEATER);
    }
}

/// 形状更新 (V07 §4.15。RepeaterBlock.updateShape)。`dir` は自分から、変わった隣へ向かう向き。`other` は運ばれた
/// 隣の状態 (書いた側が渡した値。積む時にも走る時にも読み直さない。V04 §5.5)。
///
/// - 下から届き、真下が足場にならなければ、空気を返す (骨格が壊す)。
/// - facing の軸の 2 方向なら、変えない。
/// - ほか (左右と上下): locked を、今の側面の値 ([`is_locked`]) にする。真下が足場のままなら、下から届いた時も直す。
///
/// locked が変わった状態は、骨格が形状更新のフラグのまま書く (NC は出ない)。その書き込みの中の設置フックから、
/// 前方更新が出る (§4.12)。
///
/// 下の腕が見るのは、形状更新が運んだ状態で、世界の今の真下は読み直さない (V07 §4.15 の「下の行が見るのは、形状更新が
/// 運んだ状態である」。DiodeBlock.canSurviveOn に、運ばれた座標と状態をそのまま渡す)。ダストの下の腕 (V06 §4.6) と同じで、
/// NC の側 ([`crate::survives_neighbor_update`]。世界の今の真下を読む) とは、読む物が違う。
pub fn update_shape<R: Rules>(
    lv: &Level<R>,
    pos: Pos,
    state: StateId,
    dir: Dir,
    other: StateId,
) -> StateId {
    if dir == Dir::Down && !can_survive_on(other) {
        return StateId::AIR;
    }
    if dir.axis() == facing(state).axis() {
        return state;
    }
    with_flag(state, LOCKED, is_locked(lv, pos, state))
}

/// 使う (V07 §4.14。RepeaterBlock.useWithoutItem)。delay を 1 つ進めた状態 (4 の次は 1) を、フラグ 3 で書く。
///
/// 出る更新の順は、骨格のふつうの書き込みのとおり: 設置フックの前方更新 → 自分の周り 6 マスへの NC → 形状更新。
/// 自分には NC が来ないので、予約の積み直しは起きない。積んである予約の時刻は、古い delay のままである。
pub fn use_block<R: Rules>(lv: &mut Level<R>, pos: Pos, state: StateId) -> bool {
    lv.set_block(pos, state.cycle(DELAY), UpdateFlags::ALL);
    true
}

/// 設置の時の状態 (V07 §4.13 の手順 1。RepeaterBlock.getStateForPlacement)。
///
/// - facing: 要求のまま使う。実機は、プレイヤーの水平の向きの逆にする (手順 1)。この入力は、呼び手から受ける。
/// - locked: 要求から読まず、置く前の世界の側面を読んで決める。
/// - powered: 要求によらず偽。入力があっても、点くのは置いた後の予約 ([`set_placed_by`]) である。
/// - delay: 要求によらず 1。置く状態は、既定の状態の facing と locked だけを差し替えた物で、delay はいつも既定の 1 である
///   (V07 §4.13 の手順 1。コンパレーターの mode も、同じ理由で既定の compare のまま)。
/// - 成分 (状態の指定) を付けたアイテムの別の書き込み (V04 §4.13 の手順 9) は持たない。ふつうのアイテムは成分を持たない
///   (V07 §4.13)。
///
/// 足場は見ない。置く手順が、返した状態を [`crate::can_survive`] に掛ける。
pub fn placement_state<R: Rules>(lv: &Level<R>, pos: Pos, requested: StateId) -> StateId {
    let state = block::REPEATER
        .default_state()
        .with_value(FACING, requested.value(FACING));
    with_flag(state, LOCKED, is_locked(lv, pos, state))
}

/// 置いた後のフック (V07 §4.13 の手順 4。DiodeBlock.setPlacedBy)。点くべきなら、遅延 1 gt・優先度 0 で予約する。
///
/// - ロックは見ない (ロックされていれば、1 gt 後の tick が何もしない)。delay も優先 ([`should_prioritize`]) も見ない。
/// - この予約も重複の抑止に掛かる。置いた書き込みの連鎖の中で NC を受けて先に積んでいれば、捨てられる。
/// - 呼ぶのは置く入力 (プレイヤーの設置) だけで、書き込みの連鎖が全部終わった後である (rse-core の input)。
pub fn set_placed_by<R: Rules>(lv: &mut Level<R>, pos: Pos, state: StateId) {
    if should_turn_on(lv, pos, state) {
        lv.schedule_tick(pos, block::REPEATER, PLACED_DELAY, TickPriority::Normal);
    }
}

/// 弱い信号 (V07 §4.1。DiodeBlock.getSignal)。出力していて、読み手が前にいる時だけ 15。
/// `dir` は読み手から源へ向かう向きなので、前の読み手が問うのは facing の向きである。
pub fn signal(state: StateId, dir: Dir) -> i32 {
    if is_powered(state) && dir == facing(state) {
        MAX_SIGNAL
    } else {
        0
    }
}

/// 強い信号 (V07 §4.1。DiodeBlock.getDirectSignal)。弱い信号と同じ値。前の導体を強充電する。
pub fn direct_signal(state: StateId, dir: Dir) -> i32 {
    signal(state, dir)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::*;
    use rse_core::TickPriority::*;
    use rse_core::{Input, InputSection, Status};

    const REPEATER: rse_core::BlockId = block::REPEATER;
    /// P の前の周り 5 マス (試験のリピーターは北向きなので、前は南。戻る向きの北を飛ばす)。
    const AROUND: [Dir; 5] = [Dir::West, Dir::East, Dir::Down, Dir::Up, Dir::South];
    /// NC だけで読み直せる、P の隣でも前の周りでもない所。
    const FAR: Pos = Pos::new(0, 5, 0);

    /// 前方更新の記録 (1 件と 5 件)。
    fn front() -> Vec<Ev> {
        let mut out = vec![Ev::Nc(FRONT, REPEATER)];
        out.extend(AROUND.map(|d| Ev::Nc(FRONT.offset(d), REPEATER)));
        out
    }

    /// P の書き込みが出す形状更新の記録。
    fn shapes() -> Vec<Ev> {
        Dir::SU_ORDER
            .map(|d| Ev::Su(P.offset(d), d.opposite()))
            .to_vec()
    }

    /// 東の隣に、出力が P を向いた入ったリピーターを置く (P はロックされる)。その後ろに入ったレバーを置き、
    /// NC が届いても消えないようにする。
    fn lock(lv: &mut World) {
        put(lv, EAST, parse("repeater[facing=east,powered=true]"));
        put(lv, EAST.offset(Dir::East), lever(true));
    }

    fn tick_only(lv: &mut World) {
        assert!(lv.tick().is_ok());
    }

    // プロパティの添字と値が、状態表と合っている。遅延は delay × 2 gt (V07 §3.3)。
    #[test]
    fn property_slots_match_the_table() {
        assert_eq!(REPEATER.prop("delay"), Some(DELAY));
        assert_eq!(REPEATER.prop("facing"), Some(FACING));
        assert_eq!(REPEATER.prop("locked"), Some(LOCKED));
        assert_eq!(REPEATER.prop("powered"), Some(POWERED));
        for n in 1..=4u8 {
            let state = repeater(n, false, false);
            assert_eq!(delay(state), n as i32 * 2);
            assert!(!is_powered(state));
            assert!(is_powered(repeater(n, false, true)));
            assert_eq!(with_flag(state, LOCKED, true), repeater(n, true, false));
            assert_eq!(
                with_flag(repeater(n, true, true), LOCKED, false),
                repeater(n, false, true)
            );
        }
    }

    // 信号 (V07 §4.1 の表): 出力している時に、前の読み手にだけ 15。弱い信号と強い信号は同じ。
    #[test]
    fn signal_goes_out_the_front_only() {
        for (name, facing) in [
            ("north", Dir::North),
            ("south", Dir::South),
            ("west", Dir::West),
            ("east", Dir::East),
        ] {
            let on = parse(&format!("repeater[facing={name},powered=true]"));
            let off = parse(&format!("repeater[facing={name},powered=false]"));
            for dir in Dir::ALL {
                let expect = if dir == facing { 15 } else { 0 };
                assert_eq!(signal(on, dir), expect, "{name} {dir:?}");
                assert_eq!(direct_signal(on, dir), expect, "{name} {dir:?}");
                assert_eq!(signal(off, dir), 0);
                assert_eq!(direct_signal(off, dir), 0);
            }
        }
        // 世界を通した形: 前の石を強充電し、その先の読み手に 15 を見せる。後ろと左右の読み手には見せない。
        let mut lv = bench(repeater(1, false, true), false);
        put(&mut lv, FRONT, stone());
        assert_eq!(lv.direct_signal_to(FRONT), 15);
        assert!(lv.has_neighbor_signal(FRONT.offset(Dir::South)));
        for pos in [BACK, EAST, WEST, P.offset(Dir::Up)] {
            assert!(!lv.has_neighbor_signal(pos), "{pos:?}");
        }
    }

    // 点くべきかは「入力が 0 より大きい」だけで、強さを見ない (V07 §4.3・§5.4)。入力 1 でも 15 でも、NC からの予約・
    // 置いた後の予約・tick の結果が同じである。0 なら、どれも起きない。
    #[test]
    fn any_positive_input_is_enough() {
        for power in 0..=15u8 {
            let live = power > 0;
            let dust = parse(&format!("redstone_wire[power={power}]"));
            let state = repeater(1, false, false);
            let mut lv = bench(state, false);
            put(&mut lv, BACK, dust);
            assert_eq!(should_turn_on(&lv, P, state), live, "{power}");
            poke(&mut lv);
            let expect = if live { vec![(P, 2, High)] } else { vec![] };
            assert_eq!(queue(&lv), expect, "{power}");
            tick_only(&mut lv);
            tick_only(&mut lv);
            assert_eq!(is_powered(lv.get_state(P)), live, "{power}");
            // 入力があれば、OFF の予約は積まれない。
            assert_eq!(lv.scheduled_tick_count(), 0, "{power}");
            // 置いた後の予約。
            let mut lv = floored();
            put(&mut lv, BACK, dust);
            assert!(place_at(&mut lv, P, state).accepted);
            let expect = if live { vec![(P, 1, Normal)] } else { vec![] };
            assert_eq!(queue(&lv), expect, "{power}");
        }
    }

    // ロック (V07 §4.3 の表・§5.1): 左右のどちらかに、出力がこちらを向いて入ったダイオードがある時だけ。
    // locked の値は見ない。ダスト・レバー・強充電された石は数えない。
    #[test]
    fn lock_is_read_from_the_sides_only() {
        let state = repeater(1, false, false);
        for (pos, toward) in [(EAST, "east"), (WEST, "west")] {
            for facing in ["north", "south", "west", "east"] {
                for powered in [true, false] {
                    let mut lv = bench(state, false);
                    let side = format!("repeater[facing={facing},powered={powered}]");
                    put(&mut lv, pos, parse(&side));
                    let expect = powered && facing == toward;
                    assert_eq!(is_locked(&lv, P, state), expect, "{pos:?} {side}");
                    assert_eq!(is_locked(&lv, P, repeater(1, true, false)), expect);
                }
            }
        }
        for text in [
            "redstone_wire[power=15]",
            "lever[face=floor,powered=true]",
            "stone",
            "redstone_lamp[lit=true]",
        ] {
            let mut lv = bench(state, false);
            put(&mut lv, EAST, parse(text));
            put(&mut lv, EAST.offset(Dir::Up), lever(true));
            assert!(!is_locked(&lv, P, state), "{text}");
        }
        // locked=true でも、側面に何も無ければロックではない。
        assert!(!is_locked(
            &bench(repeater(1, true, false), false),
            P,
            repeater(1, true, false)
        ));
    }

    // 側面のコンパレーターによるロック (V07 §4.3 の表の 2 行目): こちらを向いて点いていて、保持値が正の時だけ。
    // 点いていても保持値が 0 ならロックしない (出力が 0。§5.6)。消えていれば、保持値が正でもロックしない。
    #[test]
    fn comparator_locks_a_repeater_only_with_a_stored_value() {
        let state = repeater(1, false, false);
        for (text, value, expect) in [
            ("comparator[facing=east,powered=true]", 7, true),
            ("comparator[facing=east,powered=true]", 1, true),
            ("comparator[facing=east,powered=true]", 0, false),
            ("comparator[facing=east,powered=false]", 7, false),
            ("comparator[facing=north,powered=true]", 7, false),
            ("comparator[facing=west,powered=true]", 7, false),
        ] {
            let mut lv = bench(state, true);
            put(&mut lv, EAST, parse(text));
            store(&mut lv, EAST, value);
            assert_eq!(is_locked(&lv, P, state), expect, "{text} {value}");
            // ロックされていれば、NC を受けても積まない。
            poke(&mut lv);
            assert_eq!(lv.sub_tick(), i64::from(!expect), "{text} {value}");
        }
    }

    // レッドストーンブロック (V08 §4.3.1): 後ろにあれば入力 15 で、置いた所でも 1 gt の予約を積む。石を 1 つ挟むと入力にならない
    // (強い信号が 0)。左右にあってもロックしない (V07 §4.3。限定しない読みなら 15 になる所)。
    #[test]
    fn redstone_block_is_an_input_but_never_a_lock() {
        let block = parse("redstone_block");
        for (spot, on) in [(BACK, true), (FRONT, false), (EAST, false), (WEST, false)] {
            let mut lv = bench(repeater(1, false, false), false);
            put(&mut lv, spot, block);
            let state = lv.get_state(P);
            assert_eq!(should_turn_on(&lv, P, state), on, "{spot:?}");
            assert!(!is_locked(&lv, P, state), "{spot:?}");
            for dir in [Dir::East, Dir::West] {
                let side = if P.offset(dir) == spot { 15 } else { 0 };
                assert_eq!(lv.control_input_signal(P.offset(dir), dir, false), side);
                assert_eq!(lv.control_input_signal(P.offset(dir), dir, true), 0);
            }
            poke(&mut lv);
            assert_eq!(queue(&lv).len(), usize::from(on), "{spot:?}");
            assert_eq!(lv.get_state(P), repeater(1, false, false));
        }
        let mut lv = bench(repeater(1, false, false), false);
        put(&mut lv, BACK, stone());
        put(&mut lv, BACK.offset(Dir::North), block);
        assert!(!should_turn_on(&lv, P, lv.get_state(P)));
        // 置いた時: locked は偽のまま、後ろにあれば 1 gt・優先度 0。
        let mut lv = floored();
        for spot in [BACK, EAST, WEST] {
            put(&mut lv, spot, block);
        }
        let out = place_at(&mut lv, P, parse("repeater[facing=north]"));
        assert!(out.accepted && out.status.is_ok());
        assert_eq!(queue(&lv), [(P, 1, TickPriority::Normal)]);
        assert_eq!(lv.get_state(P), repeater(1, false, false));
    }

    // 予約の判定 (V07 §4.7): ロック → 食い違い → 優先度。遅延は delay × 2。
    // 優先度は、前が別のダイオードの後ろか側面なら ON でも OFF でも -3。そうでなければ OFF にしたい時 -2・ON にしたい時 -1。
    #[test]
    fn neighbor_update_schedules_by_the_priority_table() {
        let ahead = |facing: &str| Some(format!("repeater[facing={facing}]"));
        for (front, on, off) in [
            (None, High, VeryHigh),
            (ahead("south"), High, VeryHigh),
            (Some("stone".into()), High, VeryHigh),
            (Some("redstone_block".into()), High, VeryHigh),
            (ahead("north"), ExtremelyHigh, ExtremelyHigh),
            (ahead("east"), ExtremelyHigh, ExtremelyHigh),
            (ahead("west"), ExtremelyHigh, ExtremelyHigh),
        ] {
            for n in 1..=4u8 {
                for powered in [false, true] {
                    // powered と入力が食い違う形にする。
                    let mut lv = bench(repeater(n, false, powered), !powered);
                    if let Some(text) = &front {
                        put(&mut lv, FRONT, parse(text));
                    }
                    tick_only(&mut lv);
                    poke(&mut lv);
                    let priority = if powered { off } else { on };
                    assert_eq!(
                        queue(&lv),
                        [(P, 1 + n as i64 * 2, priority)],
                        "{front:?} delay {n} powered {powered}"
                    );
                    assert_eq!(lv.get_state(P), repeater(n, false, powered));
                    // 予約の種類はリピーター (予約は種類を持ち、配送の時にその位置のブロックと照らす)。
                    assert_eq!(kinds(&lv), [(P, REPEATER)]);
                }
            }
        }
        // 食い違わなければ積まない。
        for powered in [false, true] {
            let mut lv = bench(repeater(1, false, powered), powered);
            poke(&mut lv);
            assert_eq!(lv.sub_tick(), 0, "{powered}");
        }
    }

    // ロック中は積まない。locked の値ではなく、その場の側面で決まる (V07 §5.1)。
    #[test]
    fn locked_property_is_not_used_by_the_decisions() {
        // 側面はロックしているが、locked は偽のまま。積まず、予約が走っても何もしない。
        let mut lv = bench(repeater(1, false, false), true);
        lock(&mut lv);
        poke(&mut lv);
        assert_eq!(lv.sub_tick(), 0);
        lv.schedule_tick(P, REPEATER, 1, Normal);
        tick_only(&mut lv);
        assert_eq!(lv.get_state(P), repeater(1, false, false));
        assert_eq!(lv.scheduled_tick_count(), 0);
        // locked は真だが、側面には何も無い。積み、予約が走ると点く。
        let mut lv = bench(repeater(1, true, false), true);
        poke(&mut lv);
        assert_eq!(queue(&lv), [(P, 2, High)]);
        tick_only(&mut lv);
        tick_only(&mut lv);
        assert!(is_powered(lv.get_state(P)));
    }

    // tick (V07 §4.10 の表の 4 行)。予約が無くても、配送されれば同じに動く。
    #[test]
    fn tick_follows_the_four_row_table() {
        for (on, want, after, next) in [
            (true, false, false, vec![]),
            (false, true, true, vec![]),
            // 入力が無くても一度 ON にし、遅延後の OFF を -2 で積む (最短のパルス)。
            (false, false, true, vec![(P, 1 + 6, VeryHigh)]),
            (true, true, true, vec![]),
        ] {
            let mut lv = bench(repeater(3, false, on), want);
            lv.schedule_tick(P, REPEATER, 1, Normal);
            tick_only(&mut lv);
            assert_eq!(
                lv.get_state(P),
                repeater(3, false, after),
                "on {on} want {want}"
            );
            assert_eq!(queue(&lv), next, "on {on} want {want}");
            // 書いた時だけ、前方更新 → 形状更新が出る。自分の周りへの NC は出ない (§5.9)。
            let mut expect = vec![Ev::Tick(P)];
            if on != after {
                expect.push(Ev::Place(P));
                expect.extend(front());
                expect.extend(shapes());
            }
            assert_eq!(lv.rules.take_log(), expect, "on {on} want {want}");
        }
        // ロック中は何もしない。積み直しもしない (§5.2)。
        for (on, want) in [(true, false), (false, true), (false, false), (true, true)] {
            let mut lv = bench(repeater(3, false, on), want);
            lock(&mut lv);
            lv.schedule_tick(P, REPEATER, 1, Normal);
            tick_only(&mut lv);
            assert_eq!(lv.get_state(P), repeater(3, false, on));
            assert_eq!(lv.scheduled_tick_count(), 0);
            assert_eq!(lv.rules.take_log(), [Ev::Tick(P)]);
        }
    }

    // tick が「点くべきか」を読むのは、書く前の 1 回だけ (V07 §4.10 の手順 2)。ON の書き込みの連鎖の中で入力が変わっても、
    // OFF を積むかどうかは変わらない。
    #[test]
    fn tick_reads_the_input_before_writing() {
        let quiet = UpdateFlags::CLIENTS | UpdateFlags::KNOWN_SHAPE;
        for (before, expect) in [(true, vec![]), (false, vec![(P, 3, VeryHigh)])] {
            let mut lv = bench(repeater(1, false, false), before);
            // 前の NC が、後ろのレバーを逆にする (NC は出さない)。
            lv.rules
                .on_nc(FRONT, vec![Act::Set(BACK, lever(!before), quiet)]);
            lv.schedule_tick(P, REPEATER, 1, Normal);
            tick_only(&mut lv);
            assert!(is_powered(lv.get_state(P)));
            assert_eq!(lv.get_state(BACK), lever(!before));
            assert_eq!(queue(&lv), expect, "{before}");
        }
    }

    // tick の中の OFF の予約は、書いた後の世界を見ない (V07 §4.10 の表の 3 行目・§4.14)。連鎖の中で P が書き換わっていても、
    // 積む (まだ ON か・まだリピーターかを確かめない)。遅延も、tick が受け取った状態の delay である (書いた後の delay ではない)。
    #[test]
    fn self_off_does_not_look_at_the_world_after_the_write() {
        let quiet = UpdateFlags::CLIENTS | UpdateFlags::KNOWN_SHAPE | UpdateFlags::SKIP_ON_PLACE;
        for (during, what) in [
            (repeater(2, false, false), "OFF に戻った"),
            (repeater(4, false, true), "delay が変わった"),
            (stone(), "別のブロックになった"),
        ] {
            let mut lv = bench(repeater(2, false, false), false);
            lv.rules.on_nc(FRONT, vec![Act::Set(P, during, quiet)]);
            lv.schedule_tick(P, REPEATER, 1, Normal);
            tick_only(&mut lv);
            assert_eq!(lv.get_state(P), during, "{what}");
            assert_eq!(queue(&lv), [(P, 1 + 4, VeryHigh)], "{what}");
        }
    }

    // 予約の判定と tick は、足場を見ない (V07 §4.7・§4.10)。足場を見るのは、NC の頭 (§4.6) と、下からの形状更新 (§4.15) だけ。
    #[test]
    fn scheduling_and_tick_do_not_look_at_the_footing() {
        let floating = |powered: bool, input: bool| {
            let mut lv = bench(repeater(1, false, powered), input);
            put(&mut lv, P.offset(Dir::Down), StateId::AIR);
            lv
        };
        let mut lv = floating(false, true);
        check_tick_on_neighbor(&mut lv, P, repeater(1, false, false));
        assert_eq!(queue(&lv), [(P, 2, High)]);
        for (on, want, after) in [
            (false, true, true),
            (false, false, true),
            (true, false, false),
        ] {
            let mut lv = floating(on, want);
            lv.schedule_tick(P, REPEATER, 1, Normal);
            tick_only(&mut lv);
            assert_eq!(lv.get_state(P), repeater(1, false, after), "{on} {want}");
        }
    }

    // NC の頭で先に見るのは足場で、ロックではない (V07 §4.6 の手順 2・3)。ロックされていても、足場が無ければ壊れる。
    #[test]
    fn a_locked_repeater_still_loses_its_footing() {
        for locked in [false, true] {
            let mut lv = bench(repeater(1, locked, false), true);
            lock(&mut lv);
            assert!(is_locked(&lv, P, lv.get_state(P)));
            put(&mut lv, P.offset(Dir::Down), StateId::AIR);
            poke(&mut lv);
            assert_eq!(at(&lv, P), "air", "{locked}");
        }
    }

    // tick の中の OFF の予約は、優先 (前のダイオード) を見ない。いつも -2 (V07 §4.10)。
    #[test]
    fn self_off_ignores_the_diode_ahead() {
        let mut lv = bench(repeater(1, false, false), false);
        put(&mut lv, FRONT, parse("repeater[facing=north]"));
        lv.schedule_tick(P, REPEATER, 1, Normal);
        tick_only(&mut lv);
        assert!(queue(&lv).contains(&(P, 3, VeryHigh)));
        // 対になる形: 同じ配置で、NC から積む OFF は -3。
        let mut lv = bench(repeater(1, false, true), false);
        put(&mut lv, FRONT, parse("repeater[facing=north]"));
        poke(&mut lv);
        assert_eq!(queue(&lv), [(P, 2, ExtremelyHigh)]);
    }

    // V07 §7.3 の (1): 前方更新は、書き込みの関数の中の設置フックから、形状更新より前に出る。tick や使うの後に、
    // 呼び手が出すのではない。だから、リピーターの関数を通らない書き込みでも出る。
    // 書き込みから戻った時には、前方更新の連鎖も形状更新も終わっている (最外の書き込み)。
    #[test]
    fn v07_7_3_1_front_updates_come_from_inside_the_write() {
        let mut lv = bench(repeater(1, false, false), false);
        // 前の NC が、P へ NC を返す。P はもう新しい状態 (ON で入力なし) なので、OFF の予約が積まれる。
        lv.rules.on_nc(
            FRONT,
            vec![Act::Nc(P, block::STONE), Act::Nc(FAR, block::STONE)],
        );
        assert!(lv.set_block(P, repeater(1, false, true), UpdateFlags::CLIENTS));
        let mut expect = vec![Ev::Place(P), Ev::Nc(FRONT, REPEATER)];
        expect.extend([Ev::Nc(P, block::STONE), Ev::Nc(FAR, block::STONE)]);
        expect.extend(&front()[1..]);
        expect.extend(shapes());
        assert_eq!(lv.rules.take_log(), expect);
        assert_eq!(queue(&lv), [(P, 2, VeryHigh)]);
        // 設置フックを呼ばない書き込み (フラグ 512) では、前方更新は出ない。
        let skip = UpdateFlags::CLIENTS | UpdateFlags::SKIP_ON_PLACE;
        assert!(lv.set_block(P, repeater(1, false, false), skip));
        assert_eq!(lv.rules.take_log(), shapes());
        // 前方更新の連鎖の中で P が書き換わったら、外側の形状更新は出ない (§5.12)。
        let other = repeater(2, false, true);
        let quiet = skip | UpdateFlags::KNOWN_SHAPE;
        lv.rules.on_nc(FRONT, vec![Act::Set(P, other, quiet)]);
        assert!(lv.set_block(P, repeater(1, false, true), UpdateFlags::CLIENTS));
        let mut expect = vec![Ev::Place(P)];
        expect.extend(front());
        assert_eq!(lv.rules.take_log(), expect);
        assert_eq!(lv.get_state(P), other);
    }

    // V07 §7.3 の (3): tick の中の OFF の予約は、ON の書き込みが連鎖ごと終わった後に積む。
    // - 連鎖 (前の NC・前の周りの NC・形状更新) の中で積まれた予約の方が、予約順が先になる。
    // - 連鎖の中でこのリピーター自身が NC を受けて先に積んだら、末尾の予約は捨てられ、先の方が残る (§5.3)。
    #[test]
    fn v07_7_3_3_off_is_scheduled_after_the_on_chain() {
        let lamp = block::REDSTONE_LAMP;
        let last = FRONT.offset(Dir::South);
        let mut lv = bench(repeater(1, false, false), false);
        // 前と、前の周りの最後の 1 件が、同じ時刻・同じ優先度の予約を積む。
        lv.rules
            .on_nc(FRONT, vec![Act::Schedule(FRONT, lamp, 2, VeryHigh)]);
        lv.rules
            .on_nc(last, vec![Act::Schedule(last, lamp, 2, VeryHigh)]);
        lv.schedule_tick(P, REPEATER, 1, Normal);
        tick_only(&mut lv);
        assert_eq!(
            queue(&lv),
            [(FRONT, 3, VeryHigh), (last, 3, VeryHigh), (P, 3, VeryHigh)]
        );
        let subs: Vec<i64> = lv.scheduled_ticks().iter().map(|t| t.sub).collect();
        assert_eq!(subs, [1, 2, 3]);

        // 前の NC が P へ NC を返す。P はもう ON で入力が無いので、連鎖の中で積む (前がダイオードでないので -2)。
        // その後に、前の周りの最後の 1 件が別の予約を積む。末尾の予約は捨てられ、P の順は連鎖の中の方になる。
        let mut lv = bench(repeater(1, false, false), false);
        lv.rules.on_nc(FRONT, vec![Act::Nc(P, block::STONE)]);
        lv.rules
            .on_nc(last, vec![Act::Schedule(last, lamp, 2, VeryHigh)]);
        lv.schedule_tick(P, REPEATER, 1, Normal);
        tick_only(&mut lv);
        assert_eq!(queue(&lv), [(P, 3, VeryHigh), (last, 3, VeryHigh)]);
        let subs: Vec<i64> = lv.scheduled_ticks().iter().map(|t| t.sub).collect();
        assert_eq!(subs, [1, 2]);
        // 捨てられた予約も、予約順を 1 つ使う (V07 §4.9)。
        assert_eq!(lv.sub_tick(), 4);
    }

    // V07 §7.3 の (4): 予約の 2 つの関門 (§4.9 の 2 つ目の表の 4 行)。P の予約 X は時刻 3 に走る。
    // 捨てられた予約は予約順のカウンターを進め、積まなかった時は進めない。2 つの関門を 1 つにすると、ここで割れる。
    #[test]
    fn v07_7_3_4_two_gates_are_separate() {
        // P の予約 X (時刻 3・優先度 -1) を積んだ世界。カウンターは 1。
        let with_x = || {
            let mut lv = bench(repeater(1, false, false), true);
            tick_only(&mut lv);
            poke(&mut lv);
            assert_eq!(queue(&lv), [(P, 3, High)]);
            assert_eq!(lv.sub_tick(), 1);
            lv
        };
        // 1 行目: 3 より前の gt。重複の抑止に当たり、積もうとした分が捨てられる。willTickThisTick は偽。
        let mut lv = with_x();
        tick_only(&mut lv);
        assert!(lv.has_scheduled_tick(P, REPEATER) && !lv.will_tick_this_tick(P, REPEATER));
        poke(&mut lv);
        assert_eq!(queue(&lv), [(P, 3, High)]);
        assert_eq!(lv.sub_tick(), 2);

        // 2 行目: 時刻 3 の予約 tick の相で、X の実行より前。入れ物にはもう無いが、実行待ちなので積まない。
        // 先に走る予約 (優先度 -3) を離れた所のリピーターに置き、その前方更新から、台の仕込みで P へ NC を届ける。
        let mut lv = with_x();
        let first = Pos::new(3, 1, 3);
        put(&mut lv, first, repeater(1, false, false));
        let first_front = first.offset(Dir::South);
        lv.rules.on_nc(first_front, vec![Act::Nc(P, block::STONE)]);
        lv.schedule_tick(first, REPEATER, 2, ExtremelyHigh);
        tick_only(&mut lv);
        assert_eq!(lv.sub_tick(), 2);
        lv.rules.take_log();
        tick_only(&mut lv);
        let log = lv.rules.take_log();
        let at_index = |ev: Ev| log.iter().position(|e| *e == ev).unwrap();
        assert!(at_index(Ev::Tick(first)) < at_index(Ev::Nc(P, block::STONE)));
        assert!(at_index(Ev::Nc(P, block::STONE)) < at_index(Ev::Tick(P)));
        // P は点き、二重の予約は残らない。カウンターは、first の OFF の予約の 1 つだけ進む。
        assert!(is_powered(lv.get_state(P)));
        assert_eq!(queue(&lv), [(first, 5, VeryHigh)]);
        assert_eq!(lv.sub_tick(), 3);

        // 3 行目: X の実行中。どちらの関門にも当たらず、積める。実行の前に入力が切れているので、P は一度 ON になり、
        // 前の NC が返した NC が、ON で入力が無いのを見て積む。
        let mut lv = with_x();
        put(&mut lv, BACK, lever(false));
        lv.rules.on_nc(FRONT, vec![Act::Nc(P, block::STONE)]);
        tick_only(&mut lv);
        tick_only(&mut lv);
        assert!(is_powered(lv.get_state(P)));
        assert_eq!(queue(&lv), [(P, 5, VeryHigh)]);
        assert_eq!(lv.sub_tick(), 3);

        // 4 行目: X の実行の後 (同じ gt の、予約 tick の相の後)。積める。
        let mut lv = with_x();
        tick_only(&mut lv);
        tick_only(&mut lv);
        put(&mut lv, BACK, lever(false));
        assert!(!lv.has_scheduled_tick(P, REPEATER) && !lv.will_tick_this_tick(P, REPEATER));
        poke(&mut lv);
        assert_eq!(queue(&lv), [(P, 5, VeryHigh)]);
        assert_eq!(lv.sub_tick(), 2);
    }

    // V07 §7.3 の (7): 遅延と優先度は、予約を積む時に決まる。後で delay や前のブロックが変わっても、積んだ予約は
    // 変わらない。tick が読み直すのは、tick の中で積む OFF の遅延だけ。
    #[test]
    fn v07_7_3_7_delay_and_priority_are_fixed_when_scheduled() {
        // delay 4 で積み (時刻 8・-1)、使うで delay 1 にし、前にダイオードを置く。
        let mut lv = bench(repeater(4, false, false), true);
        poke(&mut lv);
        assert_eq!(queue(&lv), [(P, 8, High)]);
        assert!(use_at(&mut lv, P).accepted);
        assert_eq!(lv.get_state(P), repeater(1, false, false));
        put(&mut lv, FRONT, parse("repeater[facing=north]"));
        poke(&mut lv);
        assert_eq!(queue(&lv), [(P, 8, High)]);
        // 点くのは、積んだ時の遅延のとおり時刻 8。
        for _ in 0..7 {
            tick_only(&mut lv);
            assert!(!is_powered(lv.get_state(P)));
        }
        tick_only(&mut lv);
        assert_eq!(lv.get_state(P), repeater(1, false, true));

        // tick の中で積む OFF は、tick の時点の delay (3 → 6 gt)。優先度は -2。
        let mut lv = bench(repeater(2, false, false), true);
        poke(&mut lv);
        assert_eq!(queue(&lv), [(P, 4, High)]);
        use_at(&mut lv, P);
        put(&mut lv, BACK, lever(false));
        for _ in 0..4 {
            tick_only(&mut lv);
        }
        assert_eq!(lv.get_state(P), repeater(3, false, true));
        assert_eq!(queue(&lv), [(P, 4 + 6, VeryHigh)]);
    }

    // 遅延より短いパルスの帰結 (V07 §4.10 の 2 つ目の表)。
    // - 短い ON のパルス: 一度 ON になり、遅延と同じ長さだけ出す。
    // - 短い OFF のパルス: 出力は切れない。
    #[test]
    fn short_pulses() {
        let run = |lv: &mut World, n: usize| -> Vec<bool> {
            (0..n)
                .map(|_| {
                    tick_only(lv);
                    is_powered(lv.get_state(P))
                })
                .collect()
        };
        let mut lv = bench(repeater(2, false, false), true);
        poke(&mut lv);
        put(&mut lv, BACK, lever(false));
        assert_eq!(
            run(&mut lv, 9),
            [false, false, false, true, true, true, true, false, false]
        );
        assert_eq!(lv.scheduled_tick_count(), 0);

        let mut lv = bench(repeater(2, false, true), false);
        poke(&mut lv);
        put(&mut lv, BACK, lever(true));
        assert_eq!(run(&mut lv, 6), [true; 6]);
        assert_eq!(lv.scheduled_tick_count(), 0);
    }

    // 状態が変わる書き込みは、どれも前方更新を出す (V07 §4.12 の契機の表)。出力の変わらない locked と delay でも出る。
    #[test]
    fn every_state_change_updates_the_front() {
        let base = repeater(1, false, false);
        for next in [
            repeater(1, false, true),
            repeater(1, true, false),
            repeater(2, false, false),
        ] {
            let mut lv = bench(base, false);
            assert!(lv.set_block(P, next, UpdateFlags::CLIENTS));
            let mut expect = vec![Ev::Place(P)];
            expect.extend(front());
            expect.extend(shapes());
            assert_eq!(lv.rules.take_log(), expect, "{next}");
        }
        // facing が変わった時は、新しい向きの前へ出す (設置フックは古い状態を見ない)。
        let mut lv = bench(base, false);
        lv.set_block(P, parse("repeater[facing=south]"), UpdateFlags::CLIENTS);
        assert_eq!(
            lv.rules.take_log()[..2],
            [Ev::Place(P), Ev::Nc(BACK, REPEATER)]
        );
    }

    // 撤去 (V07 §4.13 の「撤去」): ピストンの移動でなければ、出力の有無によらず、古い向きの前へ前方更新を出す。
    // フラグ 3 の順は 撤去フック → NC → SU。フラグ 1 も 64 も無い書き込みでは、撤去フックが呼ばれない (V04 §4.2)。
    #[test]
    fn removal_updates_the_front_unless_moved() {
        for powered in [false, true] {
            let mut lv = bench(repeater(1, false, powered), false);
            assert!(lv.remove_block(P, false));
            let mut expect = vec![Ev::Remove(P)];
            expect.extend(front());
            expect.push(Ev::Place(P));
            expect.extend(Dir::NC_ORDER.map(|d| Ev::Nc(P.offset(d), REPEATER)));
            expect.extend(shapes());
            assert_eq!(lv.rules.take_log(), expect, "{powered}");
        }
        // 読み手から見ると、前方更新の時点で P はもう空気で、信号は 0 である。前のリピーター (後ろが P) は OFF を積む。
        let mut lv = bench(repeater(1, false, true), false);
        put(&mut lv, FRONT, repeater(1, false, true));
        lv.remove_block(P, false);
        assert_eq!(queue(&lv), [(FRONT, 2, VeryHigh)]);
        // ピストンの移動。
        let mut lv = bench(repeater(1, false, true), false);
        assert!(lv.remove_block(P, true));
        assert!(
            !lv.rules
                .take_log()
                .contains(&Ev::Nc(FRONT.offset(Dir::South), REPEATER))
        );
        // フラグ 2 だけの書き込み。
        let mut lv = bench(repeater(1, false, true), false);
        assert!(lv.set_block(P, stone(), UpdateFlags::CLIENTS));
        let mut expect = vec![Ev::Place(P)];
        expect.extend(shapes());
        assert_eq!(lv.rules.take_log(), expect);
    }

    // 使う (V07 §4.14): delay が 1 → 2 → 3 → 4 → 1 と回る。powered・locked・facing は変わらない。
    // 更新の順は 前方更新 → 自分の周り 6 マスの NC → SU。送り元はどれもリピーター。自分には NC が来ず、予約も積まない
    // (入力と食い違っていても積まない)。
    #[test]
    fn use_cycles_the_delay_in_the_fixed_order() {
        for (locked, powered) in [(false, false), (true, false), (false, true), (true, true)] {
            let mut lv = bench(repeater(1, locked, powered), !powered);
            for n in [2, 3, 4, 1, 2] {
                let out = use_at(&mut lv, P);
                assert!(out.accepted && out.status.is_ok());
                assert_eq!(lv.get_state(P), repeater(n, locked, powered));
                let mut expect = vec![Ev::Place(P)];
                expect.extend(front());
                expect.extend(Dir::NC_ORDER.map(|d| Ev::Nc(P.offset(d), REPEATER)));
                expect.extend(shapes());
                assert_eq!(lv.rules.take_log(), expect);
                assert_eq!(lv.sub_tick(), 0);
            }
        }
    }

    // 使うは、ロックも入力も見ない (V07 §4.14)。側面でロックされている時も、delay が回る。
    #[test]
    fn use_works_while_locked() {
        for input in [false, true] {
            let mut lv = bench(repeater(1, true, false), input);
            lock(&mut lv);
            for n in [2, 3, 4, 1] {
                assert!(is_locked(&lv, P, lv.get_state(P)));
                assert!(use_at(&mut lv, P).accepted);
                assert_eq!(lv.get_state(P), repeater(n, true, false), "{input}");
            }
        }
    }

    // 形状更新 (V07 §4.15 の表): facing の軸の 2 方向は変えない。左右と上下からは、locked を今の側面の値にする。
    // 真下から届いて足場でなければ空気。
    #[test]
    fn shape_updates_fix_the_locked_property() {
        let state = repeater(2, false, true);
        let locked = repeater(2, true, true);
        let ask = |lv: &World, from: StateId, dir, other| update_shape(lv, P, from, dir, other);
        let mut lv = bench(state, false);
        lock(&mut lv);
        for dir in [Dir::East, Dir::West, Dir::Up] {
            assert_eq!(ask(&lv, state, dir, StateId::AIR), locked, "{dir:?}");
        }
        assert_eq!(ask(&lv, state, Dir::Down, stone()), locked);
        for dir in [Dir::North, Dir::South] {
            assert_eq!(ask(&lv, state, dir, stone()), state, "{dir:?}");
        }
        // 側面が無くなれば、偽に戻る。
        put(&mut lv, EAST, StateId::AIR);
        for dir in [Dir::East, Dir::West, Dir::Up] {
            assert_eq!(ask(&lv, locked, dir, StateId::AIR), state, "{dir:?}");
        }
        assert_eq!(ask(&lv, locked, Dir::North, stone()), locked);
        // 下の腕は、運ばれた状態で判定する。世界の今の真下は読まない。
        assert_eq!(ask(&lv, state, Dir::Down, StateId::AIR), StateId::AIR);
        put(&mut lv, P.offset(Dir::Down), StateId::AIR);
        assert_eq!(ask(&lv, state, Dir::Down, stone()), state);
        assert_eq!(
            ask(&lv, state, Dir::Down, parse("redstone_wire")),
            StateId::AIR
        );
    }

    // 側面のリピーターが点く書き込みの形状更新の中で、locked が変わる (V07 §4.15 の末尾)。
    // locked の書き込みからも前方更新が出るが、自分の周りへの NC は出ない (形状更新のフラグから 1 が落ちている)。
    #[test]
    fn side_diode_flips_locked_inside_its_own_write() {
        let mut lv = bench(repeater(1, false, false), false);
        put(&mut lv, EAST, parse("repeater[facing=east]"));
        let on = parse("repeater[facing=east,powered=true]");
        assert!(lv.set_block(EAST, on, UpdateFlags::CLIENTS));
        assert_eq!(lv.get_state(P), repeater(1, true, false));
        let log = lv.rules.take_log();
        // P への NC は 1 件 (東のリピーターの前方更新) だけ。P の書き込みの記録は、前方更新 → 形状更新の順。
        let to_p = log.iter().filter(|e| **e == Ev::Nc(P, REPEATER)).count();
        assert_eq!(to_p, 1);
        let start = log.iter().position(|e| *e == Ev::Place(P)).unwrap();
        let mut expect = vec![Ev::Place(P)];
        expect.extend(front());
        expect.extend(shapes());
        assert_eq!(log[start..start + expect.len()], expect);
        // 消えると、同じように偽に戻る。
        assert!(lv.set_block(EAST, parse("repeater[facing=east]"), UpdateFlags::CLIENTS));
        assert_eq!(lv.get_state(P), repeater(1, false, false));
    }

    // 足場を失った時に、どちらの経路で壊れるか (V07 §4.6 の末尾)。どちらも壊れる。
    // - フラグ 3 (破壊): NC が先に届き、6 × 6 件の NC を出して壊れる。
    // - フラグ 2 (NC なし): 形状更新が空気を返し、骨格が壊す。6 × 6 件は出ない。
    // 2 つは、6 × 6 件だけが届く所 (P の 2 マス上。中心は P の真上) で見分ける。
    #[test]
    fn breaks_when_the_footing_goes_away() {
        let below = P.offset(Dir::Down);
        let two_up = P.offset(Dir::Up).offset(Dir::Up);
        for (flags, through_nc) in [(UpdateFlags::ALL, true), (UpdateFlags::CLIENTS, false)] {
            let mut lv = bench(repeater(1, false, false), false);
            assert!(lv.set_block(below, StateId::AIR, flags));
            assert_eq!(at(&lv, P), "air");
            let log = lv.rules.take_log();
            assert_eq!(log.contains(&Ev::Nc(two_up, REPEATER)), through_nc);
            // 撤去フックは、どちらでも 1 回 (書き込みはフラグ 3)。
            let removed = log.iter().filter(|e| **e == Ev::Remove(P)).count();
            assert_eq!(removed, 1, "{flags:?}");
            assert!(lv.take_status().is_ok());
        }
    }

    // 置いた時の状態 (V07 §4.13 の手順 1): facing は要求のまま。locked は置く前の側面から。powered は偽。
    // delay はいつも既定の 1 (同じ手順 1)。
    #[test]
    fn placement_state_reads_only_the_facing() {
        for name in ["north", "south", "west", "east"] {
            let lv = floored();
            for n in 1..=4 {
                let asked = parse(&format!(
                    "repeater[delay={n},facing={name},locked=true,powered=true]"
                ));
                assert_eq!(
                    placement_state(&lv, P, asked).to_string(),
                    format!("repeater[delay=1,facing={name},locked=false,powered=false]")
                );
            }
        }
        // 側面にロックする物があれば、locked は真。要求の locked は読まない。
        let mut lv = floored();
        lock(&mut lv);
        assert_eq!(
            placement_state(&lv, P, repeater(3, false, true)),
            repeater(1, true, false)
        );
        // 入力があっても、powered は偽。
        put(&mut lv, BACK, lever(true));
        assert!(!is_powered(placement_state(
            &lv,
            P,
            repeater(1, false, true)
        )));
        // 東西を軸にする向きなら、東の隣は側面でない。
        assert_eq!(
            placement_state(&lv, P, parse("repeater[facing=east]")).to_string(),
            "repeater[delay=1,facing=east,locked=false,powered=false]"
        );
    }

    // 置く (V07 §4.13 の手順 1・2): 足場が無ければ置けない。置けたら、前方更新 → 自分の周りの NC (送り元は空気) → SU。
    // 入力が無ければ、予約を積まない。
    #[test]
    fn placing_writes_once_and_updates_in_order() {
        let mut lv = floored();
        let out = place_at(&mut lv, P, repeater(3, true, true));
        assert!(out.accepted && out.status.is_ok());
        assert_eq!(lv.get_state(P), repeater(1, false, false));
        let mut expect = vec![Ev::Remove(P), Ev::Place(P)];
        expect.extend(front());
        expect.extend(Dir::NC_ORDER.map(|d| Ev::Nc(P.offset(d), block::AIR)));
        expect.extend(shapes());
        assert_eq!(lv.rules.take_log(), expect);
        assert_eq!(lv.sub_tick(), 0);
        // 足場の無い所 (リピーターの上・宙)。
        for pos in [P.offset(Dir::Up), FAR] {
            let out = place_at(&mut lv, pos, repeater(1, false, false));
            assert!(!out.accepted && out.status == Status::OK, "{pos:?}");
            assert_eq!(lv.get_state(pos), StateId::AIR);
        }
        assert!(lv.rules.take_log().is_empty());
    }

    // 置いた後のフック (V07 §4.13 の手順 4): 点くべき時だけ、遅延 1 gt・優先度 0 で積む。delay・優先・ロックは見ない。
    #[test]
    fn set_placed_by_schedules_one_gt_when_it_should_turn_on() {
        // 入力がある所。delay の要求も、前のダイオードも効かない。
        for ahead in [None, Some("repeater[facing=north]")] {
            let mut lv = floored();
            put(&mut lv, BACK, lever(true));
            if let Some(text) = ahead {
                put(&mut lv, FRONT, parse(text));
            }
            tick_only(&mut lv);
            assert!(place_at(&mut lv, P, repeater(4, false, false)).accepted);
            assert_eq!(queue(&lv), [(P, 2, Normal)], "{ahead:?}");
            tick_only(&mut lv);
            assert_eq!(lv.get_state(P), repeater(1, false, true), "{ahead:?}");
        }
        // ロックされていても積む。1 gt 後の tick が何もしない。
        let mut lv = floored();
        put(&mut lv, BACK, lever(true));
        lock(&mut lv);
        assert!(place_at(&mut lv, P, repeater(1, false, false)).accepted);
        assert_eq!(lv.get_state(P), repeater(1, true, false));
        assert_eq!(queue(&lv), [(P, 1, Normal)]);
        tick_only(&mut lv);
        assert_eq!(lv.get_state(P), repeater(1, true, false));
        assert_eq!(lv.scheduled_tick_count(), 0);
        // 入力の無い所では積まない。左右と前にレバーがあっても同じ。
        let mut lv = floored();
        for pos in [EAST, WEST, FRONT] {
            put(&mut lv, pos, lever(true));
        }
        assert!(place_at(&mut lv, P, repeater(1, false, false)).accepted);
        assert_eq!(lv.sub_tick(), 0);
        // 呼ぶのは置く手順だけ。入力のある所へ、書き込みで置いても積まない (V07 §4.13)。
        let mut lv = floored();
        put(&mut lv, BACK, lever(true));
        assert!(lv.set_block(P, repeater(1, false, false), UpdateFlags::ALL));
        assert_eq!(lv.sub_tick(), 0);
    }

    // 1 gt の予約も重複の抑止に掛かる (V07 §4.13)。置いた書き込みの連鎖の中で NC を受けて先に積んでいれば
    // (遅延は delay × 2 gt)、1 gt の予約は捨てられる。フックは、連鎖が全部終わった後に来る。
    #[test]
    fn placed_schedule_loses_to_one_from_the_chain() {
        let mut lv = floored();
        put(&mut lv, BACK, lever(true));
        lv.rules.on_nc(FRONT, vec![Act::Nc(P, block::STONE)]);
        assert!(place_at(&mut lv, P, repeater(1, false, false)).accepted);
        assert_eq!(queue(&lv), [(P, 2, High)]);
        assert_eq!(lv.sub_tick(), 2);
    }

    // 置いた後のフックの条件は「点くべきか」だけで、powered を見ない (V07 §4.13 の手順 4)。連鎖の中で P が ON に書き換わって
    // いても、入力があれば積む。入力が無ければ、ON でも積まない。
    #[test]
    fn set_placed_by_does_not_look_at_powered() {
        let quiet = UpdateFlags::CLIENTS | UpdateFlags::KNOWN_SHAPE | UpdateFlags::SKIP_ON_PLACE;
        for (input, expect) in [(true, vec![(P, 1, Normal)]), (false, vec![])] {
            let mut lv = floored();
            if input {
                put(&mut lv, BACK, lever(true));
            }
            let on = repeater(1, false, true);
            lv.rules.on_nc(FRONT, vec![Act::Set(P, on, quiet)]);
            assert!(place_at(&mut lv, P, repeater(1, false, false)).accepted);
            assert_eq!(lv.get_state(P), on, "{input}");
            assert_eq!(queue(&lv), expect, "{input}");
        }
    }

    // 置いた次の tick に点く (V07 §4.13 の手順 5)。壊せる。どちらも状態コードは立たない。
    #[test]
    fn placed_repeater_turns_on_at_the_next_tick() {
        let mut lv = floored();
        put(&mut lv, BACK, lever(true));
        assert!(place_at(&mut lv, P, repeater(1, false, false)).accepted);
        tick_only(&mut lv);
        assert!(is_powered(lv.get_state(P)));
        let out = lv.input(InputSection::A, Input::Break { pos: P });
        assert!(out.accepted && out.status.is_ok());
        assert_eq!(at(&lv, P), "air");
    }
}
