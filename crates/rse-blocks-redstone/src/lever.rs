//! レバー (V09 §4.1)。
//!
//! - 右クリックで必ず切り替わる。予約 tick は使わない。
//! - 信号・取り付け・置いた時の状態・撤去は、ボタンと同じ所を [`crate::attached`] に置いた。
//!
//! 音と GameEvent は持たない (乱数を使わないので、順にも効かない。V09 §4.1)。

use crate::attached::{POWERED, update_neighbours};
use rse_core::{Level, Pos, Rules, StateId, UpdateFlags};

/// 右クリック (V09 §4.1。LeverBlock.useWithoutItem → LeverBlock.pull)。条件は無く、必ず切り替わる。
///
/// 1. powered を反転した状態をフラグ 3 で書く (自分の周り 6 マスへの NC → SU)。
/// 2. 自分の周り 6 マス → 支えの周り 6 マスへ NC。
pub fn use_block<R: Rules>(lv: &mut Level<R>, pos: Pos, state: StateId) -> bool {
    let next = state.cycle(POWERED);
    lv.set_block(pos, next, UpdateFlags::ALL);
    update_neighbours(lv, pos, next);
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::{at, level, put, stone};
    use rse_core::{Dir, Input, InputSection};

    const P: Pos = Pos::new(0, 1, 0);

    fn lever(text: &str) -> StateId {
        StateId::parse(text).unwrap()
    }

    // 右クリックで必ず切り替わる (V09 §4.1)。予約は積まない。
    #[test]
    fn use_toggles_every_time() {
        let mut lv = level();
        put(&mut lv, P.offset(Dir::Down), stone());
        put(
            &mut lv,
            P,
            lever("lever[face=floor,facing=north,powered=false]"),
        );
        let use_it = Input::Use { pos: P };
        assert!(lv.input(InputSection::A, use_it).accepted);
        assert_eq!(at(&lv, P), "lever[face=floor,facing=north,powered=true]");
        assert!(lv.input(InputSection::A, use_it).accepted);
        assert_eq!(at(&lv, P), "lever[face=floor,facing=north,powered=false]");
        assert_eq!(lv.scheduled_tick_count(), 0);
    }
}
