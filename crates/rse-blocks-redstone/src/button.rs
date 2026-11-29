//! ボタン (V09 §4.2)。石のボタンと樫のボタン。
//!
//! - 使うで押す。押されている間に使っても何もしない (延ばさない)。
//! - 押すと、押されたままでいる長さ (石 20 gt・樫 30 gt) の予約 tick を積み、その予約で戻る。
//! - 信号・取り付け・置いた時の状態・撤去は、レバーと同じ所を [`crate::attached`] に置いた (V09 §3.1・§4.2)。
//! - setPlacedBy は持たない (V04 §4.13 の表に無い)。設置フックも持たない (V09 §5 の「/setblock で powered = true のまま
//!   置いたボタンは予約 tick が無く、押されたまま残る」)。NC にも反応しない (V09 §4.1 の末尾の「ボタンも同じ親を使い、
//!   neighborChanged を持たない」)。
//!
//! 持たない物:
//!
//! - 矢で押す・押し続ける (木系だけ。ButtonBlock.entityInside と、予約 tick の中の矢探し。V09 §4.2)。矢はエンティティで、
//!   このエンジンはエンティティを持たない (19 §5.2)。だから予約 tick の矢探しは、いつも「居ない」になる。
//! - 起動型の爆発で押す (ButtonBlock.onExplosionHit)。爆発も持たない (19 §5.2)。
//! - 音と GameEvent (乱数を使わないので、順にも効かない。V09 §4.1)。

use crate::attached::{is_powered, update_neighbours, with_powered};
use rse_core::state::block;
use rse_core::{BlockId, Level, Pos, Rules, StateId, Status, TickPriority, UpdateFlags};

/// 石系のボタンが押されたままでいる長さ (V09 §3.3・§3.4。BlockSetType の stone の ticksToStayPressed)。
pub const STONE_TICKS: i32 = 20;
/// 木系のボタンの長さ (同じ表。既定の木の BlockSetType)。
pub const WOOD_TICKS: i32 = 30;

/// 押されたままでいる長さ (ButtonBlock の ticksToStayPressed。V09 §3.3・§3.4)。
/// 状態表にあるボタンの種類にだけ答え、ほかは `None` (黙って別の長さを使わない)。
pub fn ticks_to_stay_pressed(kind: BlockId) -> Option<i32> {
    match kind {
        block::STONE_BUTTON => Some(STONE_TICKS),
        block::OAK_BUTTON => Some(WOOD_TICKS),
        _ => None,
    }
}

/// 右クリック (V09 §4.2。ButtonBlock.useWithoutItem → ButtonBlock.press)。押したら真。
///
/// 押されている間は何もしない。予約を積み直さず、押されたままでいる長さは延びない。偽を返す。
/// 押されていなければ:
///
/// 1. powered = true をフラグ 3 で書く (自分の周り 6 マスへの NC → SU)。
/// 2. 自分の周り 6 マス → 支えの周り 6 マスへ NC (レバーと同じ)。
/// 3. 押されたままでいる長さの予約 tick (優先度 0) を積む。予約は、更新を配った後に積む。
///
/// 長さを知らない種類 ([`ticks_to_stay_pressed`] が `None`) は、押さずに UNIMPLEMENTED を立てる。
/// 今の状態表のボタンは 2 種とも長さを持つので、ここへは来ない。
pub fn use_block<R: Rules>(lv: &mut Level<R>, pos: Pos, state: StateId) -> bool {
    if is_powered(state) {
        return false;
    }
    let kind = state.block();
    let Some(ticks) = ticks_to_stay_pressed(kind) else {
        lv.raise(Status::UNIMPLEMENTED);
        return false;
    };
    let pressed = with_powered(state, true);
    lv.set_block(pos, pressed, UpdateFlags::ALL);
    update_neighbours(lv, pos, pressed);
    lv.schedule_tick(pos, kind, ticks, TickPriority::Normal);
    true
}

/// 予約 tick (V09 §4.2。ButtonBlock.tick → ButtonBlock.checkPressed)。
///
/// 押されていれば、押されたままでいるべきかを確かめる。押されたままでいるのは、木系のボタンの箱に矢が居る時だけで、
/// このエンジンには矢が居ない (19 §5.2) ので、いつも戻る:
///
/// 1. powered = false をフラグ 3 で書く。
/// 2. 自分の周り 6 マス → 支えの周り 6 マスへ NC (押す時と同じ順)。
///
/// 押されたままでいるべき時にする予約の積み直しは、矢が居ないので起きない。
/// 押されていなければ何もしない (押した後に壊して置き直した時など、予約だけが残っている時)。
pub fn scheduled_tick<R: Rules>(lv: &mut Level<R>, pos: Pos, state: StateId) {
    if !is_powered(state) {
        return;
    }
    let released = with_powered(state, false);
    lv.set_block(pos, released, UpdateFlags::ALL);
    update_neighbours(lv, pos, released);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::{Bench, at, level, put, stone};
    use rse_core::state::BLOCK_COUNT;
    use rse_core::{Behavior, Dir, Input, InputSection};

    const P: Pos = Pos::new(0, 1, 0);
    const USE: Input = Input::Use { pos: P };

    fn parse(text: &str) -> StateId {
        StateId::parse(text).unwrap()
    }

    /// 石の床の上に、床置きのボタン (P) と、その東にランプを置く。ランプはボタンの周り 6 マスにあり、
    /// ボタンの弱い信号を受ける。
    fn bench(name: &str) -> Level<Bench> {
        let mut lv = level();
        for x in -1..=1 {
            put(&mut lv, Pos::new(x, 0, 0), stone());
        }
        put(
            &mut lv,
            P,
            parse(&format!("{name}[face=floor,facing=north,powered=false]")),
        );
        put(
            &mut lv,
            P.offset(Dir::East),
            parse("redstone_lamp[lit=false]"),
        );
        lv
    }

    fn pressed(lv: &Level<Bench>) -> bool {
        is_powered(lv.get_state(P))
    }

    /// `n` tick のうち最後の 1 回だけ戻っている列 (押されたままの `n - 1` 回と、戻った 1 回)。
    fn held_then_released(n: usize) -> Vec<bool> {
        let mut seen = vec![true; n - 1];
        seen.push(false);
        seen
    }

    /// `n` tick 進め、毎 tick の後に押されているかを集める。
    fn run(lv: &mut Level<Bench>, n: usize) -> Vec<bool> {
        (0..n)
            .map(|_| {
                assert!(lv.tick().is_ok());
                pressed(lv)
            })
            .collect()
    }

    // 長さは石 20 gt・樫 30 gt (V09 §3.3・§3.4)。表のボタンは全部が長さを持ち、ボタンでない種類は持たない。
    #[test]
    fn ticks_follow_the_block_set() {
        assert_eq!(ticks_to_stay_pressed(block::STONE_BUTTON), Some(20));
        assert_eq!(ticks_to_stay_pressed(block::OAK_BUTTON), Some(30));
        for i in 0..BLOCK_COUNT {
            let kind = BlockId(i as u16);
            assert_eq!(
                ticks_to_stay_pressed(kind).is_some(),
                kind.behavior() == Behavior::Button,
                "{}",
                kind.name()
            );
        }
    }

    // 石のボタン: 押すとその場で入り、20 gt 後の予約 tick で戻る (V09 §4.2。[実機 fixture stone-button: t2 に押す → t22 に戻る])。
    // 隣のランプは押した時に点き、戻った後は 4 gt 後に消える (V11 §4.1)。
    #[test]
    fn stone_button_stays_pressed_for_20_ticks() {
        let mut lv = bench("stone_button");
        let out = lv.input(InputSection::A, USE);
        assert!(out.accepted && out.status.is_ok());
        assert!(pressed(&lv));
        assert_eq!(at(&lv, P.offset(Dir::East)), "redstone_lamp[lit=true]");
        assert!(lv.has_scheduled_tick(P, block::STONE_BUTTON));
        assert_eq!(lv.scheduled_tick_count(), 1);
        let seen = run(&mut lv, 20);
        assert_eq!(seen, held_then_released(20));
        assert_eq!(
            at(&lv, P),
            "stone_button[face=floor,facing=north,powered=false]"
        );
        // 戻した NC でランプが消える予約を積み、4 gt 後に消える。ボタンは積み直さない。
        assert_eq!(lv.scheduled_tick_count(), 1);
        assert!(!lv.has_scheduled_tick(P, block::STONE_BUTTON));
        run(&mut lv, 4);
        assert_eq!(at(&lv, P.offset(Dir::East)), "redstone_lamp[lit=false]");
        assert_eq!(lv.scheduled_tick_count(), 0);
    }

    // 樫のボタンは 30 gt で戻る (V09 §3.3・§3.4。木系)。矢が居ないので、30 gt 後の確かめで必ず戻る (19 §5.2)。
    #[test]
    fn oak_button_stays_pressed_for_30_ticks() {
        let mut lv = bench("oak_button");
        assert!(lv.input(InputSection::A, USE).accepted);
        assert!(lv.has_scheduled_tick(P, block::OAK_BUTTON));
        let seen = run(&mut lv, 30);
        assert_eq!(seen, held_then_released(30));
        assert_eq!(
            at(&lv, P),
            "oak_button[face=floor,facing=north,powered=false]"
        );
        assert!(!lv.has_scheduled_tick(P, block::OAK_BUTTON));
    }

    // 押されている間に押しても何もしない (V09 §4.2・§5): 状態も変わらず、NC も出ず、予約は延びない。
    // 最初に押した時から数えて 20 gt で戻る。戻った後は、また押せる。
    #[test]
    fn pressing_again_does_not_extend() {
        let mut lv = bench("stone_button");
        assert!(lv.input(InputSection::A, USE).accepted);
        run(&mut lv, 10);
        lv.rules.nc_log.clear();
        lv.drain_changes();
        for _ in 0..3 {
            let out = lv.input(InputSection::A, USE);
            assert!(!out.accepted && out.status.is_ok());
        }
        assert!(lv.rules.nc_log.is_empty());
        assert!(lv.drain_changes().is_empty());
        assert_eq!(lv.scheduled_tick_count(), 1);
        let seen = run(&mut lv, 10);
        assert_eq!(seen, held_then_released(10));
        // 戻った後に押すと、そこから 20 gt。
        assert!(lv.input(InputSection::A, USE).accepted);
        let seen = run(&mut lv, 20);
        assert_eq!(seen, held_then_released(20));
    }

    // 予約の無い押下中のボタン (V09 §5): /setblock で powered = true のまま置いたボタンには予約 tick が無く、手で押しても
    // 押下中なので何もしない。外から何か起きるまで押されたまま残る。ここでは更新を出さずに置いて作る (fixture の
    // 初めの盤面や読み込みと同じ形)。使っても accepted は偽で、NC も変化も無く、予約は 0 のまま。樫の 30 gt を超えても
    // 押されたままである。押した時の予約が入れ物に無いので、使う時に予約を積み直すと、ここで見える。
    #[test]
    fn a_pressed_button_without_a_tick_stays_pressed() {
        for name in ["stone_button", "oak_button"] {
            let mut lv = bench(name);
            let held = parse(&format!("{name}[face=floor,facing=north,powered=true]"));
            put(&mut lv, P, held);
            lv.rules.nc_log.clear();
            lv.drain_changes();
            for _ in 0..3 {
                let out = lv.input(InputSection::A, USE);
                assert!(!out.accepted && out.status.is_ok(), "{name}");
            }
            assert!(lv.rules.nc_log.is_empty(), "{name}");
            assert!(lv.drain_changes().is_empty(), "{name}");
            assert_eq!(lv.scheduled_tick_count(), 0, "{name}");
            let seen = run(&mut lv, WOOD_TICKS as usize + 10);
            assert!(seen.iter().all(|p| *p), "{name}: {seen:?}");
            assert_eq!(lv.get_state(P), held, "{name}");
            assert!(lv.drain_changes().is_empty(), "{name}");
            assert_eq!(lv.scheduled_tick_count(), 0, "{name}");
        }
    }

    // 押す時の更新の順 (V09 §4.2 の press の手順 1〜3):
    // フラグ 3 の書き込みの NC (自分の周り 6 マス) → 自分の周り 6 マス → 支えの周り 6 マス。どれも送り元はボタン。
    // 予約は更新を配った後に積むので、NC を受けた時には、まだボタンの予約は無い。
    // 戻す時も、書き込みの NC → 自分の周り → 支えの周りの順。
    #[test]
    fn press_and_release_update_order() {
        for (name, kind, ticks) in [
            ("stone_button", block::STONE_BUTTON, 20),
            ("oak_button", block::OAK_BUTTON, 30),
        ] {
            let mut lv = level();
            // 壁付き (facing=west): 支えは東の隣。
            let support = P.offset(Dir::East);
            put(&mut lv, support, stone());
            put(
                &mut lv,
                P,
                parse(&format!("{name}[face=wall,facing=west,powered=false]")),
            );
            let order = [
                Dir::West,
                Dir::East,
                Dir::Down,
                Dir::Up,
                Dir::North,
                Dir::South,
            ];
            let around = |center: Pos| order.map(|d| (center.offset(d), kind));
            let expect: Vec<(Pos, BlockId)> = [around(P), around(P), around(support)].concat();

            assert!(lv.input(InputSection::A, USE).accepted);
            assert_eq!(lv.rules.nc_log, expect, "{name} を押す");
            assert!(
                lv.rules.ticks_at_nc.iter().all(|n| *n == 0),
                "{name}: 予約が NC より先 {:?}",
                lv.rules.ticks_at_nc
            );
            assert_eq!(lv.scheduled_tick_count(), 1);

            lv.rules.nc_log.clear();
            run(&mut lv, ticks);
            assert!(!pressed(&lv), "{name}");
            assert_eq!(lv.rules.nc_log, expect, "{name} が戻る");
        }
    }

    // 支えを強充電する (V09 §4.2 の「信号」はレバーと同じ)。押されている間だけ、支えの石の隣のランプが点く。
    // ランプはボタンの周り 6 マスに無く、支えの周り 6 マスにだけある。
    #[test]
    fn pressed_button_charges_its_support() {
        let mut lv = level();
        let support = P.offset(Dir::Down);
        put(&mut lv, support, stone());
        put(
            &mut lv,
            P,
            parse("stone_button[face=floor,facing=north,powered=false]"),
        );
        let lamp = support.offset(Dir::South);
        put(&mut lv, lamp, parse("redstone_lamp[lit=false]"));
        assert!(lv.input(InputSection::A, USE).accepted);
        assert_eq!(lv.direct_signal_to(support), 15);
        assert_eq!(at(&lv, lamp), "redstone_lamp[lit=true]");
        run(&mut lv, 20);
        assert_eq!(lv.direct_signal_to(support), 0);
        run(&mut lv, 4);
        assert_eq!(at(&lv, lamp), "redstone_lamp[lit=false]");
    }

    // 押した後に壊すと、撤去フックで周りへ更新を出す (V09 §4.2。レバーと同じ)。残った予約は、別の種類 (空気) に
    // 届くので空振りする (V02 §4.6)。押す前に壊したなら、撤去フックは何もしない。
    #[test]
    fn breaking_a_pressed_button() {
        let mut lv = bench("stone_button");
        assert!(lv.input(InputSection::A, USE).accepted);
        let broke = lv.input(InputSection::A, Input::Break { pos: P });
        assert!(broke.accepted && broke.status.is_ok());
        assert_eq!(at(&lv, P), "air");
        // ランプの消える予約と、ボタンの残った予約。
        assert_eq!(lv.scheduled_tick_count(), 2);
        for _ in 0..20 {
            assert!(lv.tick().is_ok());
        }
        assert_eq!(at(&lv, P), "air");
        assert_eq!(at(&lv, P.offset(Dir::East)), "redstone_lamp[lit=false]");
        assert_eq!(lv.scheduled_tick_count(), 0);
    }

    // 予約が届いた時に押されていなければ、何もしない (V09 §4.2 の ButtonBlock.tick)。
    // 押して壊し、同じ所へ置き直すと、残った予約が置き直したボタンに届くが、押されていないので書かない。
    #[test]
    fn a_left_over_tick_on_a_released_button_does_nothing() {
        let mut lv = bench("stone_button");
        assert!(lv.input(InputSection::A, USE).accepted);
        assert!(lv.input(InputSection::A, Input::Break { pos: P }).accepted);
        let place = Input::Place {
            pos: P,
            state: parse("stone_button[face=floor,facing=north,powered=false]"),
        };
        assert!(lv.input(InputSection::A, place).accepted);
        run(&mut lv, 4);
        lv.drain_changes();
        lv.rules.nc_log.clear();
        run(&mut lv, 16);
        assert!(!lv.has_scheduled_tick(P, block::STONE_BUTTON));
        assert!(lv.drain_changes().is_empty());
        assert!(lv.rules.nc_log.is_empty());
        assert!(!pressed(&lv));
    }

    // 長さを知らない種類は押さずに UNIMPLEMENTED (振り分けからは届かない。ここで直に呼ぶ)。
    #[test]
    fn unknown_kind_is_unimplemented() {
        let mut lv = level();
        let lever = parse("lever[face=floor,facing=north,powered=false]");
        put(&mut lv, P.offset(Dir::Down), stone());
        put(&mut lv, P, lever);
        assert!(!use_block(&mut lv, P, lever));
        assert_eq!(lv.take_status(), Status::UNIMPLEMENTED);
        assert_eq!(lv.get_state(P), lever);
        assert_eq!(lv.scheduled_tick_count(), 0);
    }
}
