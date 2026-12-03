//! 書き込みの手順とフラグ (V04 §3.1・§4.1・§4.2・§4.10)。
//!
//! 1 回の書き込みの順は「撤去フック → 設置フック → NC → CU → 古い状態の間接 SU →
//! 6 方向の SU → 新しい状態の間接 SU」(V04 §7.2 の 1)。フックを呼ぶ条件はここに置き、素子に持たせない。
//! BlockEntity は、撤去フックの前に外し、設置フックの後に作る (V04 §4.2 の手順 6・10。表は [`crate::be`])。
//!
//! クライアント向けの処理 (フラグ 2・4・8、再描画、POI、高さマップ、光) は持たない。
//! フラグの値は受け取って捨てる (V04 §7.3)。

use crate::level::Level;
use crate::rules::Rules;
use crate::state::{BlockId, StateId, flag};
use crate::status::Status;
use core::ops::BitOr;
use rse_java::Pos;

/// 書き込みのフラグ (V04 §3.1 の表)。ビットの値は実機と同じ。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct UpdateFlags(pub u16);

impl UpdateFlags {
    /// 1: NC を 6 方向へ出す。撤去フックを呼ぶ条件の片方。
    pub const NEIGHBORS: UpdateFlags = UpdateFlags(1);
    /// 2: クライアントへ送る。回路の挙動には効かない。
    pub const CLIENTS: UpdateFlags = UpdateFlags(2);
    /// 4: クライアントの再描画を止める。サーバーでは何も変えない。
    pub const INVISIBLE: UpdateFlags = UpdateFlags(4);
    /// 8: クライアントの描画の優先。サーバーでは読まれない。
    pub const IMMEDIATE: UpdateFlags = UpdateFlags(8);
    /// 16: SU を一切出さない。
    pub const KNOWN_SHAPE: UpdateFlags = UpdateFlags(16);
    /// 32: SU の結果で壊れる時、ドロップを出さない。
    pub const SUPPRESS_DROPS: UpdateFlags = UpdateFlags(32);
    /// 64: フックへ「ピストンで動いた」を真で渡す。撤去フックを呼ぶ条件の片方。
    pub const MOVE_BY_PISTON: UpdateFlags = UpdateFlags(64);
    /// 128: SU の受け手がダストなら、その SU を捨てる。
    pub const SKIP_SHAPE_UPDATE_ON_WIRE: UpdateFlags = UpdateFlags(128);
    /// 256: 古い BlockEntity を外す前の副作用を呼ばない。
    pub const SKIP_BLOCK_ENTITY_SIDEEFFECTS: UpdateFlags = UpdateFlags(256);
    /// 512: 設置フックを呼ばない。
    pub const SKIP_ON_PLACE: UpdateFlags = UpdateFlags(512);

    /// 3 = 1 + 2。ふつうの書き込み。
    pub const ALL: UpdateFlags = UpdateFlags(3);
    /// 11 = 1 + 2 + 8。
    pub const ALL_IMMEDIATE: UpdateFlags = UpdateFlags(11);
    /// 260 = 4 + 256。名前に反して SU を出す (16 が入っていない)。
    pub const NONE: UpdateFlags = UpdateFlags(260);
    /// 816 = 16 + 32 + 256 + 512。
    pub const SKIP_ALL_SIDEEFFECTS: UpdateFlags = UpdateFlags(816);

    #[inline]
    pub const fn has(self, flag: UpdateFlags) -> bool {
        self.0 & flag.0 != 0
    }

    /// `flag` のビットを落とす。
    #[inline]
    pub const fn without(self, flag: UpdateFlags) -> UpdateFlags {
        UpdateFlags(self.0 & !flag.0)
    }
}

impl BitOr for UpdateFlags {
    type Output = UpdateFlags;
    #[inline]
    fn bitor(self, rhs: UpdateFlags) -> UpdateFlags {
        UpdateFlags(self.0 | rhs.0)
    }
}

/// 形状更新の残り回数の初期値 (V04 §3.2。Block の UPDATE_LIMIT)。
pub const UPDATE_LIMIT: i32 = 512;

impl<R: Rules> Level<R> {
    /// 書き込む。残り回数は 512 から始める (V04 §4.7)。
    pub fn set_block(&mut self, pos: Pos, state: StateId, flags: UpdateFlags) -> bool {
        self.set_block_with(pos, state, flags, UPDATE_LIMIT)
    }

    /// 書き込む (V04 §4.1。Level.setBlock)。`left` は形状更新の残り回数。
    ///
    /// 偽を返すのは、書けなかった時と、変化が無かった時。その時は通知を 1 つも出さない。
    pub fn set_block_with(
        &mut self,
        pos: Pos,
        state: StateId,
        flags: UpdateFlags,
        left: i32,
    ) -> bool {
        // 手順 1: 高さの外。
        if !self.world.in_bounds(pos) {
            return false;
        }
        // 手順 3・4: チャンクへの書き込み。
        let Some(old) = self.write_and_run_hooks(pos, state, flags) else {
            return false;
        };
        // 手順 5: 読み直す。フックの中で同じ座標が書き換えられていたら、何も通知しない。
        // 最外でフックが連鎖を回し切る場合に効く (V04 §5.5)。
        if self.world.get(pos) != state {
            return true;
        }
        // 手順 8: NC。送り元は古いブロック (V04 §5.4)。続けて CU。送り元は新しいブロック。
        // 最外では、NC の連鎖を回し切ってから CU を積む。その間に `pos` が別のブロックになっていても、CU を出すかと
        // 送り元は、書いた状態で決め、世界を読み直さない (V04 §4.8 の CU の送り元)。読み直すのは、NC の前の 1 回
        // (手順 5) だけである。
        if flags.has(UpdateFlags::NEIGHBORS) {
            self.update_neighbors_at(pos, old.block(), None);
            if state.has(flag::ANALOG_OUTPUT) {
                self.update_neighbour_for_output_signal(pos, state.block());
            }
        }
        // 手順 9: SU。フラグから 1 と 32 を落とし、残り回数を 1 減らして渡す。
        // 1 を落とすので、SU の結果で起きた書き込みは NC を出さない (V04 §5.3)。
        if !flags.has(UpdateFlags::KNOWN_SHAPE) && left > 0 {
            let passed = flags
                .without(UpdateFlags::NEIGHBORS)
                .without(UpdateFlags::SUPPRESS_DROPS);
            R::update_indirect_shapes(self, pos, old, passed, left - 1);
            self.update_neighbour_shapes(pos, state, passed, left - 1);
            R::update_indirect_shapes(self, pos, state, passed, left - 1);
        }
        true
    }

    /// チャンクへの書き込みとフック (V04 §4.2。LevelChunk.setBlockState)。
    /// 変化があれば古い状態を返す。`None` は「無し」(通知を出さない)。
    fn write_and_run_hooks(
        &mut self,
        pos: Pos,
        state: StateId,
        flags: UpdateFlags,
    ) -> Option<StateId> {
        // 手順 1〜3: 同じ状態なら何もしない。状態は番号なので、整数の比較で済む (V04 §5.1)。
        let old = self.world.get(pos);
        if old == state {
            return None;
        }
        if self.world.set(pos, state).is_none() {
            // 格子の枠 (エンジンの決めた広さ) の外で、書けなかった。実機なら書ける。
            self.raise(Status::SAFETY);
            return None;
        }
        let block_changed = old.block() != state.block();
        let moved = flags.has(UpdateFlags::MOVE_BY_PISTON);
        // 手順 6: 古い BE を外す。ブロックの種類が変わり、古い状態が BE を持ち、引き継がない時だけ。フラグ 1 は見ない。
        // 同じ種類の状態変更では外さない (値を保つ。V07 §3.2)。
        if block_changed && old.has(flag::HAS_BE) && !R::keeps_block_entity(self, state, old) {
            // 手順 6 の 1: 外す前の口。フラグ 256 が無い時だけ。世界はもう新しい状態で、BE はまだ表にある。
            // UNVERIFIED: 表に BE が無い時 (入れ子の書き込みで、外側の手順 10 より前に来た時) は呼ばない。メモの手順は
            // 「古い BE の外す前の処理を呼ぶ」だけで、無い時を書いていない (redstone-sim#467。#45 のチェックリストで持つ)。
            // 手元の 26.3 では、この仮の実装と同じだった。コンパレーターの口は空なので、今の表では結果に効かない。
            if !flags.has(UpdateFlags::SKIP_BLOCK_ENTITY_SIDEEFFECTS)
                && self.block_entities.get(pos).is_some()
            {
                R::pre_remove_side_effects(self, pos, old);
            }
            // 口の中で何が書かれていても、外す。
            self.block_entities.remove(pos);
        }
        // 手順 7: 撤去フック。「ブロックが変わった、または新しいブロックがレール系」かつ
        // 「フラグ 1 か 64 がある」時だけ呼ぶ。フラグ 2 だけの置き換えでは呼ばない (V04 §5.8)。
        if (block_changed || state.behavior().is_rail())
            && (flags.has(UpdateFlags::NEIGHBORS) || moved)
        {
            R::on_remove(self, pos, old, moved);
        }
        // 手順 8: 読み直す。撤去フックの中で別のブロックに変わっていたら「無し」。
        if self.world.get(pos).block() != state.block() {
            return None;
        }
        // 手順 9: 設置フック。プロパティだけ変わった時も呼ぶ。フラグ 512 があれば呼ばない。
        if !flags.has(UpdateFlags::SKIP_ON_PLACE) {
            R::on_place(self, pos, state, old, moved);
        }
        // 手順 10: 新しい状態が BE を持ち、その位置がまだ同じ種類のブロックなら (設置フックの後に読み直す)、BE を
        // そろえる。設置フックは、新しい BE がまだ無い世界で走る (V07 §4.13)。
        if state.has(flag::HAS_BE) && self.world.get(pos).block() == state.block() {
            // 10 の 1: 表の BE が、新しい状態のブロックを受け付けないなら外す (V01 §4.7。外す前の口は呼ばない)。
            let unfit = self
                .block_entities
                .get(pos)
                .is_some_and(|be| !R::block_entity_fits(self, be, state));
            if unfit {
                self.block_entities.remove(pos);
            }
            // 10 の 2: 無ければ作る。あれば保つ (同じ種類の状態変更と、入れ子の書き込みが先に作った時)。
            if self.block_entities.get(pos).is_none() {
                self.make_block_entity(pos, state);
            }
        }
        Some(old)
    }

    /// 取り除く (V04 §4.10。Level.removeBlock)。流体が無いので、空気をフラグ 3 で書く。
    /// 「ピストンで動いた」が真なら 64 を足す。
    pub fn remove_block(&mut self, pos: Pos, moved: bool) -> bool {
        let flags = if moved {
            UpdateFlags::ALL | UpdateFlags::MOVE_BY_PISTON
        } else {
            UpdateFlags::ALL
        };
        self.set_block(pos, StateId::AIR, flags)
    }

    /// 壊す (V04 §4.10。Level.destroyBlock)。今の状態が空気なら偽。
    /// 空気をフラグ 3 と、渡された残り回数で書く。だから撤去フックも NC も出る。
    /// ドロップ・パーティクル・ゲームイベントは持たない。
    pub fn destroy_block(&mut self, pos: Pos, drop: bool, left: i32) -> bool {
        let _ = drop;
        if self.world.get(pos).is_air() {
            return false;
        }
        self.set_block_with(pos, StateId::AIR, UpdateFlags::ALL, left)
    }

    /// 6 方向の NC を出す (V04 §4.5。ServerLevel.updateNeighborsAt)。6 方向で 1 件になる。
    pub fn update_neighbors_at(
        &mut self,
        center: Pos,
        src: BlockId,
        ori: Option<crate::update::Orientation>,
    ) {
        self.add_update(crate::update::Update::multi(center, src, None, ori));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::be::BlockEntity;
    use crate::state::block;
    use crate::testing::{Act, Ev, be_value, level, lit_lamp};
    use rse_java::Dir::{self, *};

    const P: Pos = Pos::new(0, 0, 0);

    // フラグのビットは実機と同じ値 (V04 §3.1)。
    #[test]
    fn flag_bits_are_fixed() {
        let bits = [
            UpdateFlags::NEIGHBORS,
            UpdateFlags::CLIENTS,
            UpdateFlags::INVISIBLE,
            UpdateFlags::IMMEDIATE,
            UpdateFlags::KNOWN_SHAPE,
            UpdateFlags::SUPPRESS_DROPS,
            UpdateFlags::MOVE_BY_PISTON,
            UpdateFlags::SKIP_SHAPE_UPDATE_ON_WIRE,
            UpdateFlags::SKIP_BLOCK_ENTITY_SIDEEFFECTS,
            UpdateFlags::SKIP_ON_PLACE,
        ]
        .map(|f| f.0);
        assert_eq!(bits, [1, 2, 4, 8, 16, 32, 64, 128, 256, 512]);
        assert_eq!(UpdateFlags::ALL.0, 3);
        assert_eq!(UpdateFlags::ALL_IMMEDIATE.0, 11);
        assert_eq!(UpdateFlags::NONE.0, 260);
        assert_eq!(UpdateFlags::SKIP_ALL_SIDEEFFECTS.0, 816);
        assert_eq!(UPDATE_LIMIT, 512);
    }

    fn nc(pos: Pos, src: BlockId) -> Ev {
        Ev::Nc { pos, src }
    }
    fn su(pos: Pos, dir: Dir, other: StateId) -> Ev {
        Ev::Su { pos, dir, other }
    }

    // 別のブロックへ、フラグ 3: 撤去フック → 設置フック → NC → 古い状態の間接 SU →
    // 6 方向の SU → 新しい状態の間接 SU (V04 §7.2 の 1)。
    // NC は西・東・下・上・北・南、SU は西・東・北・南・下・上 (V04 §7.2 の 2・3)。
    // NC の送り元は古いブロック (V04 §5.4)。SU の方向は「受け手から見た相手の方向」(V04 §4.6)。
    #[test]
    fn flag3_replace_runs_in_fixed_order() {
        let mut lv = level();
        let stone = block::STONE.default_state();
        let lamp = block::REDSTONE_LAMP.default_state();
        lv.set_state_raw(P, stone);
        assert!(lv.set_block(P, lamp, UpdateFlags::ALL));
        let mut expect = vec![
            Ev::Remove {
                pos: P,
                old: stone,
                moved: false,
            },
            Ev::Place {
                pos: P,
                state: lamp,
                old: stone,
                moved: false,
            },
        ];
        for d in [West, East, Down, Up, North, South] {
            expect.push(nc(P.offset(d), block::STONE));
        }
        expect.push(Ev::Indirect {
            pos: P,
            state: stone,
            flags: UpdateFlags(2),
            left: 511,
        });
        for d in [West, East, North, South, Down, Up] {
            expect.push(su(P.offset(d), d.opposite(), lamp));
        }
        expect.push(Ev::Indirect {
            pos: P,
            state: lamp,
            flags: UpdateFlags(2),
            left: 511,
        });
        assert_eq!(lv.rules.log, expect);
        assert!(lv.take_status().is_ok());
    }

    // 同じ状態を書くと何も起きない (V04 §5.1)。
    #[test]
    fn same_state_does_nothing() {
        let mut lv = level();
        let stone = block::STONE.default_state();
        lv.set_state_raw(P, stone);
        assert!(!lv.set_block(P, stone, UpdateFlags::ALL));
        assert!(!lv.set_block(Pos::new(5, 5, 5), StateId::AIR, UpdateFlags::ALL));
        assert_eq!(lv.rules.log, []);
    }

    #[test]
    fn out_of_height_is_refused() {
        let mut lv = level();
        let stone = block::STONE.default_state();
        assert!(!lv.set_block(Pos::new(0, 320, 0), stone, UpdateFlags::ALL));
        assert!(!lv.set_block(Pos::new(0, -65, 0), stone, UpdateFlags::ALL));
        assert_eq!(lv.rules.log, []);
        assert!(lv.take_status().is_ok());
    }

    /// フックだけを抜き出す。
    fn hooks(log: &[Ev]) -> Vec<&'static str> {
        log.iter()
            .filter_map(|e| match e {
                Ev::Remove { .. } => Some("remove"),
                Ev::Place { .. } => Some("place"),
                _ => None,
            })
            .collect()
    }
    fn count_nc(log: &[Ev]) -> usize {
        log.iter().filter(|e| matches!(e, Ev::Nc { .. })).count()
    }
    /// 近隣更新の口に届いた物 (NC と CU) のうち、受け手が `at` の物。
    fn received(log: &[Ev], at: Pos) -> Vec<Ev> {
        let here = |e: &&Ev| match e {
            Ev::Nc { pos, .. } | Ev::NcState { pos, .. } => *pos == at,
            _ => false,
        };
        log.iter().filter(here).copied().collect()
    }
    fn count_su(log: &[Ev]) -> usize {
        log.iter().filter(|e| matches!(e, Ev::Su { .. })).count()
    }

    // フックが呼ばれる条件の表 (V04 §4.2)。
    #[test]
    fn hook_conditions_table() {
        let stone = block::STONE.default_state();
        let lamp = block::REDSTONE_LAMP.default_state();
        // (古い状態, 新しい状態, フラグ, フック, NC の数, SU の数)
        type Case = (StateId, StateId, u16, &'static [&'static str], usize, usize);
        let cases: [Case; 8] = [
            // 別のブロックへ、フラグ 3
            (stone, lamp, 3, &["remove", "place"], 6, 6),
            // 別のブロックへ、フラグ 2: 撤去フックを呼ばない。NC は出ず、SU は出る
            (stone, lamp, 2, &["place"], 0, 6),
            // 別のブロックへ、フラグ 67 (1+2+64)
            (stone, lamp, 67, &["remove", "place"], 6, 6),
            // 別のブロックへ、フラグ 324 (4+64+256): 64 があるので撤去フックを呼ぶ。NC は出ない
            (stone, lamp, 324, &["remove", "place"], 0, 6),
            // 別のブロックへ、フラグ 276 (4+16+256): SU も出ない
            (stone, lamp, 276, &["place"], 0, 0),
            // 同じブロックでプロパティだけ、フラグ 3: 撤去フックを呼ばない
            (lamp, lit_lamp(), 3, &["place"], 6, 6),
            // 同じブロックでプロパティだけ、フラグ 2
            (lamp, lit_lamp(), 2, &["place"], 0, 6),
            // フラグ 512 付き: 設置フックを呼ばない
            (stone, lamp, 3 | 512, &["remove"], 6, 6),
        ];
        for (old, new, flags, expect_hooks, expect_nc, expect_su) in cases {
            let mut lv = level();
            lv.set_state_raw(P, old);
            assert!(lv.set_block(P, new, UpdateFlags(flags)));
            let log = &lv.rules.log;
            assert_eq!(hooks(log), expect_hooks, "フラグ {flags}");
            assert_eq!(count_nc(log), expect_nc, "フラグ {flags}");
            assert_eq!(count_su(log), expect_su, "フラグ {flags}");
        }
    }

    // フラグ 64 は、フックへ「ピストンで動いた」を真で渡す (V04 §3.1)。
    #[test]
    fn moved_flag_reaches_hooks() {
        let mut lv = level();
        let stone = block::STONE.default_state();
        let lamp = block::REDSTONE_LAMP.default_state();
        lv.set_state_raw(P, stone);
        lv.set_block(P, lamp, UpdateFlags(67));
        assert_eq!(
            lv.rules.log[..2],
            [
                Ev::Remove {
                    pos: P,
                    old: stone,
                    moved: true
                },
                Ev::Place {
                    pos: P,
                    state: lamp,
                    old: stone,
                    moved: true
                },
            ]
        );
    }

    // 残り回数が 0 なら SU を出さない。書き込みとフックは起きる (V04 §4.7 の表の 513 世代目)。
    #[test]
    fn no_shape_updates_when_budget_is_zero() {
        let mut lv = level();
        let lamp = block::REDSTONE_LAMP.default_state();
        assert!(lv.set_block_with(P, lamp, UpdateFlags::ALL, 0));
        assert_eq!(lv.get_state(P), lamp);
        assert_eq!(hooks(&lv.rules.log), ["remove", "place"]);
        assert_eq!(count_nc(&lv.rules.log), 6);
        assert_eq!(count_su(&lv.rules.log), 0);
        assert!(
            !lv.rules
                .log
                .iter()
                .any(|e| matches!(e, Ev::Indirect { .. }))
        );
    }

    // 設置フックが自分の座標を書き換えたら、外側の書き込みは NC も SU も出さず、真を返す
    // (V04 §4.1 の手順 5・§5.5 のオブザーバーの例)。内側はフラグ 18 (2+16) なので SU を出さない。
    #[test]
    fn rewrite_in_place_hook_suppresses_outer_updates() {
        let mut lv = level();
        let lamp = block::REDSTONE_LAMP.default_state();
        lv.rules
            .on_place
            .insert(P, vec![Act::Set(P, lamp, UpdateFlags(18))]);
        assert!(lv.set_block(P, lit_lamp(), UpdateFlags::ALL));
        assert_eq!(lv.get_state(P), lamp);
        assert_eq!(hooks(&lv.rules.log), ["remove", "place", "place"]);
        assert_eq!(count_nc(&lv.rules.log), 0);
        assert_eq!(count_su(&lv.rules.log), 0);
        assert!(
            !lv.rules
                .log
                .iter()
                .any(|e| matches!(e, Ev::Indirect { .. }))
        );
    }

    // 撤去フックの中で別のブロックに変わっていたら、設置フックも通知も無い (V04 §4.2 の手順 8)。
    #[test]
    fn replaced_in_remove_hook_returns_none() {
        let mut lv = level();
        let stone = block::STONE.default_state();
        let lamp = block::REDSTONE_LAMP.default_state();
        lv.set_state_raw(P, stone);
        // 撤去フックが、フックも更新も出さないフラグ (816) でレバーを置く。
        let lever = block::LEVER.default_state();
        lv.rules
            .on_remove
            .insert(P, vec![Act::Set(P, lever, UpdateFlags(816))]);
        assert!(!lv.set_block(P, lamp, UpdateFlags::ALL));
        assert_eq!(lv.get_state(P), lever);
        assert_eq!(hooks(&lv.rules.log), ["remove"]);
        assert_eq!(count_nc(&lv.rules.log), 0);
        assert_eq!(count_su(&lv.rules.log), 0);
    }

    // 取り除く: 空気をフラグ 3 (動いたなら 67) で書く (V04 §4.10)。
    #[test]
    fn remove_block_writes_air_with_flag3() {
        let mut lv = level();
        let stone = block::STONE.default_state();
        lv.set_state_raw(P, stone);
        assert!(lv.remove_block(P, true));
        assert_eq!(lv.get_state(P), StateId::AIR);
        assert_eq!(
            lv.rules.log[0],
            Ev::Remove {
                pos: P,
                old: stone,
                moved: true
            }
        );
        assert_eq!(count_nc(&lv.rules.log), 6);
        // 何も無い所を取り除いても、何も起きない。
        assert!(!lv.remove_block(Pos::new(3, 3, 3), false));
    }

    #[test]
    fn destroy_block_is_false_on_air() {
        let mut lv = level();
        assert!(!lv.destroy_block(P, true, 512));
        lv.set_state_raw(P, block::STONE.default_state());
        assert!(lv.destroy_block(P, true, 512));
        assert_eq!(lv.get_state(P), StateId::AIR);
        assert_eq!(hooks(&lv.rules.log), ["remove", "place"]);
    }

    fn comparator() -> StateId {
        block::COMPARATOR.default_state()
    }
    fn lit_comparator() -> StateId {
        StateId::parse("comparator[powered=true]").unwrap()
    }
    fn stone() -> StateId {
        block::STONE.default_state()
    }
    /// 値 `output` の BE を持つコンパレーターを P に置いた世界。
    fn level_with_be(output: i32) -> Level<crate::testing::Probe> {
        let mut lv = level();
        lv.set_state_raw(P, comparator());
        put_be(&mut lv, output);
        lv
    }
    /// P の BE を、この値にする (状態の印は見ない)。
    fn put_be(lv: &mut Level<crate::testing::Probe>, output: i32) {
        lv.block_entities
            .insert(P, BlockEntity::Comparator { output });
    }
    /// 外す前の口の記録。
    fn pre_removes(log: &[Ev]) -> Vec<Ev> {
        let is = |e: &&Ev| matches!(e, Ev::PreRemove { .. });
        log.iter().filter(is).copied().collect()
    }
    fn be_at(value: Option<i32>) -> Ev {
        Ev::Be { pos: P, value }
    }
    /// 撤去フックと設置フックの中で、P の BE を記録させる。
    fn log_be_in_hooks(lv: &mut Level<crate::testing::Probe>) {
        lv.rules.on_remove.insert(P, vec![Act::LogBe(P)]);
        lv.rules.on_place.insert(P, vec![Act::LogBe(P)]);
    }

    // BE の順 (V04 §4.2 の手順 6〜10): 外す側は「外す前の口 → 外す → 撤去フック」、作る側は「設置フック → 作る」。
    // - 外す前の口が呼ばれる時、世界はもう新しい状態で、BE はまだ表にある。渡るのは古い状態。
    // - 撤去フックの中では、古い BE はもう無い。設置フックの中では、新しい BE はまだ無い (V07 §4.13)。
    #[test]
    fn be_is_removed_before_the_hooks_and_made_after() {
        // 外す側: コンパレーター → 石。
        let mut lv = level_with_be(7);
        log_be_in_hooks(&mut lv);
        assert!(lv.set_block(P, stone(), UpdateFlags::ALL));
        assert_eq!(
            lv.rules.log[..5],
            [
                Ev::PreRemove {
                    pos: P,
                    old: comparator(),
                    world: stone(),
                    be: Some(7),
                },
                Ev::Remove {
                    pos: P,
                    old: comparator(),
                    moved: false,
                },
                be_at(None),
                Ev::Place {
                    pos: P,
                    state: stone(),
                    old: comparator(),
                    moved: false,
                },
                be_at(None),
            ]
        );
        assert_eq!(pre_removes(&lv.rules.log).len(), 1);
        assert_eq!(be_value(&lv, P), None);
        assert!(lv.take_status().is_ok());

        // 作る側: 石 → コンパレーター。値は既定。
        let mut lv = level();
        lv.set_state_raw(P, stone());
        log_be_in_hooks(&mut lv);
        assert!(lv.set_block(P, comparator(), UpdateFlags::ALL));
        assert_eq!(
            lv.rules.log[..4],
            [
                Ev::Remove {
                    pos: P,
                    old: stone(),
                    moved: false,
                },
                be_at(None),
                Ev::Place {
                    pos: P,
                    state: comparator(),
                    old: stone(),
                    moved: false,
                },
                be_at(None),
            ]
        );
        assert_eq!(pre_removes(&lv.rules.log), []);
        assert_eq!(be_value(&lv, P), Some(0));
        assert!(lv.take_status().is_ok());
    }

    // どのフラグのどの書き込みでも、状態コードは 0 で、書いた後の表には、BE を持つ状態の所にだけ BE がある
    // (前は、BE の席が UNIMPLEMENTED を立てていた)。816 はフックも SU も飛ばすが、BE は外れて作られる。
    #[test]
    fn every_write_leaves_a_be_only_on_be_states() {
        let lamp = block::REDSTONE_LAMP.default_state();
        for flags in [
            UpdateFlags::ALL,
            UpdateFlags::ALL | UpdateFlags::MOVE_BY_PISTON,
            UpdateFlags::CLIENTS,
            UpdateFlags::SKIP_ALL_SIDEEFFECTS,
        ] {
            let mut lv = level();
            for state in [
                comparator(),
                // 同じ種類で、プロパティだけ。
                lit_comparator(),
                // 同じ状態 (書かない)。
                lit_comparator(),
                stone(),
                lamp,
                comparator(),
                StateId::AIR,
                stone(),
            ] {
                lv.set_block(P, state, flags);
                assert_eq!(lv.get_state(P), state);
                let case = format!("{state} フラグ {}", flags.0);
                assert_eq!(lv.take_status(), Status::OK, "{case}");
                let expect = state.has(flag::HAS_BE).then_some(0);
                assert_eq!(be_value(&lv, P), expect, "{case}");
                assert_eq!(lv.block_entities.len(), expect.iter().len(), "{case}");
            }
        }
    }

    // フラグ 2 だけの置き換え: 撤去フックは呼ばれないが、BE は外れて作られる (手順 6・10 はフラグ 1 を見ない)。
    #[test]
    fn flag2_replace_still_swaps_the_be() {
        let mut lv = level_with_be(7);
        assert!(lv.set_block(P, stone(), UpdateFlags::CLIENTS));
        assert_eq!(hooks(&lv.rules.log), ["place"]);
        assert_eq!(pre_removes(&lv.rules.log).len(), 1);
        assert_eq!(be_value(&lv, P), None);
        assert!(lv.set_block(P, comparator(), UpdateFlags::CLIENTS));
        assert_eq!(be_value(&lv, P), Some(0));
        assert!(lv.take_status().is_ok());
    }

    // 外す前の口を飛ばすのはフラグ 256 だけ (V04 §3.1)。256 があっても、BE は外す。
    #[test]
    fn flag256_skips_only_the_side_effects() {
        for flags in [0, 2, 3, 15, 19, 35, 66, 67, 131, 515, 562] {
            let mut lv = level_with_be(7);
            assert!(lv.set_block(P, stone(), UpdateFlags(flags)));
            let expect = [Ev::PreRemove {
                pos: P,
                old: comparator(),
                world: stone(),
                be: Some(7),
            }];
            assert_eq!(pre_removes(&lv.rules.log), expect, "フラグ {flags}");
            assert_eq!(be_value(&lv, P), None, "フラグ {flags}");
        }
        for flags in [256, 260, 324, 816] {
            let mut lv = level_with_be(7);
            assert!(lv.set_block(P, stone(), UpdateFlags(flags)));
            assert_eq!(pre_removes(&lv.rules.log), [], "フラグ {flags}");
            assert_eq!(be_value(&lv, P), None, "フラグ {flags}");
        }
    }

    // 同じ種類の状態変更では、BE を外さず、外す前の口も呼ばず、値を保つ (V07 §3.2)。設置フックの中でも値が見える
    // (いったん外して、後で戻すのでもない)。
    #[test]
    fn same_block_change_keeps_the_value() {
        for flags in [3, 2, 816] {
            let mut lv = level_with_be(7);
            log_be_in_hooks(&mut lv);
            assert!(lv.set_block(P, lit_comparator(), UpdateFlags(flags)));
            let seen: Vec<Ev> = lv
                .rules
                .log
                .iter()
                .filter(|e| matches!(e, Ev::Be { .. } | Ev::PreRemove { .. }))
                .copied()
                .collect();
            // 816 は設置フックを呼ばない。
            let expect: &[Ev] = if flags == 816 { &[] } else { &[be_at(Some(7))] };
            assert_eq!(seen, expect, "フラグ {flags}");
            assert_eq!(be_value(&lv, P), Some(7), "フラグ {flags}");
            assert!(lv.take_status().is_ok());
        }
    }

    // フックの中でその位置が別のブロックになっていたら、外側は BE を作らない (手順 8 と、手順 10 の読み直し)。
    #[test]
    fn no_be_is_made_when_a_hook_changed_the_block() {
        let lamp = block::REDSTONE_LAMP.default_state();
        // 撤去フックの中: 書き込みは偽。
        let mut lv = level();
        lv.set_state_raw(P, stone());
        lv.rules
            .on_remove
            .insert(P, vec![Act::Set(P, lamp, UpdateFlags(816))]);
        assert!(!lv.set_block(P, comparator(), UpdateFlags::ALL));
        assert_eq!(lv.get_state(P), lamp);
        assert_eq!(be_value(&lv, P), None);
        // 設置フックの中: 書き込みは真。
        let mut lv = level();
        lv.set_state_raw(P, stone());
        lv.rules
            .on_place
            .insert(P, vec![Act::Set(P, lamp, UpdateFlags(816))]);
        assert!(lv.set_block(P, comparator(), UpdateFlags::ALL));
        assert_eq!(lv.get_state(P), lamp);
        assert_eq!(be_value(&lv, P), None);
        assert_eq!(lv.block_entities.len(), 0);
        assert!(lv.take_status().is_ok());
    }

    // 引き継ぐ口が真なら、種類が変わっても、外す前の口を呼ばず、外さず、値を保つ (手順 6)。撤去フックも設置フックも走り、
    // どちらの中でも BE が見える。口に渡るのは (新しい状態, 古い状態) の順。
    #[test]
    fn kept_be_survives_a_block_change() {
        let mut lv = level_with_be(7);
        lv.rules.keeps.push((stone(), comparator()));
        log_be_in_hooks(&mut lv);
        assert!(lv.set_block(P, stone(), UpdateFlags::ALL));
        assert_eq!(hooks(&lv.rules.log), ["remove", "place"]);
        let seen: Vec<Ev> = lv
            .rules
            .log
            .iter()
            .filter(|e| matches!(e, Ev::Be { .. } | Ev::PreRemove { .. }))
            .copied()
            .collect();
        assert_eq!(seen, [be_at(Some(7)), be_at(Some(7))]);
        assert_eq!(be_value(&lv, P), Some(7));
        assert!(lv.take_status().is_ok());
    }

    // 表に残っている BE が新しい状態に合わなければ、外して作り直す。合えば保つ (手順 10 の 1・V01 §4.7)。
    // 外すのは設置フックの後で (フックの中では古い BE が見える)、外す前の口は呼ばない。作り直しは、作る口の答えのとおり。
    #[test]
    fn unfit_be_is_replaced_and_fit_be_is_kept() {
        use crate::rules::NewBlockEntity;
        let made = NewBlockEntity::Made(BlockEntity::Comparator { output: 0 });
        // (合わない値, 作る口の答え, 後の値, 状態コード)
        let cases = [
            (Some(7), made.clone(), Some(0), Status::OK),
            (Some(7), NewBlockEntity::None, None, Status::OK),
            (
                Some(7),
                NewBlockEntity::Unimplemented,
                None,
                Status::UNIMPLEMENTED,
            ),
            // 合う BE は保つ。作る口は呼ばれない (答えが「規則が無い」でも、状態コードは立たない)。
            (None, made, Some(7), Status::OK),
            (None, NewBlockEntity::Unimplemented, Some(7), Status::OK),
        ];
        for (unfit, answer, after, status) in cases {
            let case = format!("{unfit:?} {answer:?}");
            let mut lv = level();
            // 石の上に BE が残った形 (引き継ぐ置き換えの後)。
            lv.set_state_raw(P, stone());
            put_be(&mut lv, 7);
            lv.rules.unfit.extend(unfit);
            lv.rules.maker.insert(P, answer);
            log_be_in_hooks(&mut lv);
            assert!(lv.set_block(P, comparator(), UpdateFlags::ALL), "{case}");
            let seen: Vec<Ev> = lv
                .rules
                .log
                .iter()
                .filter(|e| matches!(e, Ev::Be { .. } | Ev::PreRemove { .. }))
                .copied()
                .collect();
            assert_eq!(seen, [be_at(Some(7)), be_at(Some(7))], "{case}");
            assert_eq!(be_value(&lv, P), after, "{case}");
            assert_eq!(lv.take_status(), status, "{case}");
        }
    }

    // 入れ子: 設置フックの中で、同じ種類の別の状態を書く。内側の手順 10 が BE を作り、外側の手順 10 は「ある」ので保つ
    // (内側の後に書いた値が残る)。残った BE が合わなければ、外側が作り直す。手順 10 の条件は「まだ同じ種類のブロック」で、
    // 「書いた状態のまま」ではない。
    #[test]
    fn nested_write_in_the_place_hook_makes_the_be_once() {
        for (unfit, after) in [(None, Some(5)), (Some(5), Some(0))] {
            let mut lv = level();
            lv.set_state_raw(P, stone());
            lv.rules.unfit.extend(unfit);
            lv.rules.on_place.insert(
                P,
                vec![
                    Act::Set(P, lit_comparator(), UpdateFlags::CLIENTS),
                    Act::LogBe(P),
                    Act::SetBe(P, 5),
                ],
            );
            assert!(lv.set_block(P, comparator(), UpdateFlags::ALL));
            assert_eq!(lv.get_state(P), lit_comparator());
            // 内側の書き込みが、既定の値で作っていた。
            assert!(lv.rules.log.contains(&be_at(Some(0))), "{unfit:?}");
            assert_eq!(be_value(&lv, P), after, "{unfit:?}");
            // 外側の NC と SU は出ない (書き込みの手順 5)。
            assert_eq!(count_nc(&lv.rules.log), 0);
            assert!(lv.take_status().is_ok());
        }
    }

    // 作る口の 3 つの答え: 作る・作らない (実機でも無い)・規則が無い (UNIMPLEMENTED を立て、黙って BE なしにしない)。
    #[test]
    fn a_be_block_without_a_maker_raises_unimplemented() {
        use crate::rules::NewBlockEntity;
        let cases = [
            (
                NewBlockEntity::Made(BlockEntity::Comparator { output: 3 }),
                Some(3),
                Status::OK,
            ),
            (NewBlockEntity::None, None, Status::OK),
            (NewBlockEntity::Unimplemented, None, Status::UNIMPLEMENTED),
        ];
        for (answer, after, status) in cases {
            let mut lv = level();
            lv.rules.maker.insert(P, answer.clone());
            assert!(lv.set_block(P, comparator(), UpdateFlags::ALL));
            assert_eq!(be_value(&lv, P), after, "{answer:?}");
            assert_eq!(lv.take_status(), status, "{answer:?}");
        }
    }

    // 書けなかった時 (高さの外・格子の枠の外・同じ状態) は、表も動かない。
    #[test]
    fn refused_writes_keep_the_table() {
        let mut lv = level_with_be(7);
        let before = lv.block_entities.clone();
        for y in [320, -65] {
            assert!(!lv.set_block(Pos::new(0, y, 0), comparator(), UpdateFlags::ALL));
        }
        assert!(lv.take_status().is_ok());
        // 枠 (1 辺 256 セクション) の外。
        assert!(!lv.set_block(Pos::new(4096, 0, 0), comparator(), UpdateFlags::ALL));
        assert_eq!(lv.take_status(), Status::SAFETY);
        assert!(!lv.set_block(P, comparator(), UpdateFlags::ALL));
        assert_eq!(lv.block_entities, before);
        assert_eq!(lv.rules.log, []);
    }

    // 古い状態が BE を持つ印でも、表に BE が無ければ、外す前の口を呼ばない。
    // - 設置フックの中で石を書く (外側の手順 10 がまだ走っていないので、BE が無い)。
    // - 作る口が作らないマスを、石に替える。
    #[test]
    fn pre_remove_is_not_called_without_a_be_in_the_table() {
        let mut lv = level();
        lv.rules
            .on_place
            .insert(P, vec![Act::Set(P, stone(), UpdateFlags::ALL)]);
        assert!(lv.set_block(P, comparator(), UpdateFlags::ALL));
        assert_eq!(lv.get_state(P), stone());
        assert_eq!(pre_removes(&lv.rules.log), []);
        assert_eq!(be_value(&lv, P), None);

        let mut lv = level();
        lv.rules.maker.insert(P, crate::rules::NewBlockEntity::None);
        assert!(lv.set_block(P, comparator(), UpdateFlags::ALL));
        assert_eq!(be_value(&lv, P), None);
        assert!(lv.set_block(P, stone(), UpdateFlags::ALL));
        assert_eq!(pre_removes(&lv.rules.log), []);
        assert!(lv.take_status().is_ok());
    }

    // 外す前の口の中で、その位置を別の種類に書き換えても、外側は続ける: BE を外し、撤去フックを 1 回呼び、
    // 読み直し (手順 8) で「無し」になる。
    #[test]
    fn a_write_inside_pre_remove_still_drops_the_be() {
        let lamp = block::REDSTONE_LAMP.default_state();
        let mut lv = level_with_be(7);
        lv.rules
            .on_pre_remove
            .insert(P, vec![Act::Set(P, lamp, UpdateFlags(816))]);
        assert!(!lv.set_block(P, stone(), UpdateFlags::ALL));
        assert_eq!(lv.get_state(P), lamp);
        assert_eq!(be_value(&lv, P), None);
        assert_eq!(pre_removes(&lv.rules.log).len(), 1);
        assert_eq!(hooks(&lv.rules.log), ["remove"]);
        assert!(lv.take_status().is_ok());

        // 書き戻す先が BE を持つ同じ種類でも同じ: 内側の手順 10 は表に残った古い BE を保ち、外側の手順 6 がそれを外す。
        // 手順 8 で「無し」になり手順 10 に来ないので、BE の印のある状態が、表に BE の無いまま残る (今の口は空で、この形に
        // ならない。[`Level::block_entity`] の注の例外)。
        let mut lv = level_with_be(7);
        lv.rules
            .on_pre_remove
            .insert(P, vec![Act::Set(P, comparator(), UpdateFlags(816))]);
        assert!(!lv.set_block(P, stone(), UpdateFlags::ALL));
        assert_eq!(lv.get_state(P), comparator());
        assert_eq!(be_value(&lv, P), None);
        assert_eq!(pre_removes(&lv.rules.log).len(), 1);
        assert!(lv.take_status().is_ok());
    }

    // 手順 8 の CU を出すのは、新しい状態がアナログ出力を持つ時だけ (V04 §4.1)。持たない状態の書き込みでは、隣のコンパレーターに
    // 届くのは書き込みの NC の 1 件 (送り元は古いブロック) だけで、石越しのコンパレーターには 1 件も届かない。
    // アナログ出力を持つ状態の書き込みは、その行が表に入る時に足す (段 3 の PR 20)。
    #[test]
    fn a_write_without_analog_output_sends_no_cu() {
        let comparator = block::COMPARATOR.default_state();
        let (east, behind) = (P.offset(East), P.offset(North).offset(North));
        let (mut conductors, mut sources, mut with_be) = (0, 0, 0);
        for s in 0..crate::state::STATE_COUNT as u16 {
            let state = StateId(s);
            if state.is_air() || state.has(flag::ANALOG_OUTPUT) {
                continue;
            }
            let mut lv = level();
            lv.set_state_raw(east, comparator);
            lv.set_state_raw(P.offset(North), block::STONE.default_state());
            lv.set_state_raw(behind, comparator);
            assert!(lv.set_block(P, state, UpdateFlags::ALL), "{state}");
            let log = &lv.rules.log;
            assert_eq!(received(log, east), [nc(east, block::AIR)], "{state}");
            assert_eq!(received(log, behind), [], "{state}");
            conductors += usize::from(state.is_conductor());
            sources += usize::from(state.has(flag::SIGNAL_SOURCE));
            with_be += usize::from(state.has(flag::HAS_BE));
        }
        // 印で出し分ける誤りを見分けられる状態が、どれも 1 つはあった。
        assert!(conductors > 0 && sources > 0 && with_be > 0);
    }

    // 上と同じことを、古い状態とフラグを替えて見る。手順 8 の CU は、新しい状態だけで決まる (V04 §4.1)。古い状態が何でも
    // (同じ種類のプロパティだけの書き込み・空気を書く破壊も)、フラグが何でも、アナログ出力を持たない状態の書き込みでは出ない。
    // 消した時の CU は撤去フックが出す物で、手順 8 からは出ない。東の隣に届くのは、フラグ 1 がある時の書き込みの NC の 1 件だけ。
    #[test]
    fn a_rewrite_without_analog_output_sends_no_cu() {
        let states = [
            "air",
            "stone",
            "redstone_lamp",
            "redstone_lamp[lit=true]",
            "lever",
            "redstone_wire",
            "redstone_wire[power=15]",
            "repeater",
            "comparator",
            "comparator[powered=true]",
        ]
        .map(|text| StateId::parse(text).unwrap());
        let comparator = block::COMPARATOR.default_state();
        let (east, behind) = (P.offset(East), P.offset(North).offset(North));
        for old in states {
            for state in states.into_iter().filter(|state| *state != old) {
                for flags in [
                    UpdateFlags::ALL,
                    UpdateFlags::ALL | UpdateFlags::MOVE_BY_PISTON,
                    UpdateFlags::CLIENTS,
                    UpdateFlags::SKIP_ALL_SIDEEFFECTS,
                ] {
                    let case = format!("{old} → {state} フラグ {}", flags.0);
                    let mut lv = level();
                    lv.set_state_raw(P, old);
                    lv.set_state_raw(east, comparator);
                    lv.set_state_raw(P.offset(North), block::STONE.default_state());
                    lv.set_state_raw(behind, comparator);
                    assert!(lv.set_block(P, state, flags), "{case}");
                    let mut expect = Vec::new();
                    if flags.has(UpdateFlags::NEIGHBORS) {
                        expect.push(nc(east, old.block()));
                    }
                    assert_eq!(received(&lv.rules.log, east), expect, "{case}");
                    assert_eq!(received(&lv.rules.log, behind), [], "{case}");
                }
            }
        }
    }

    // 正味の変化が書き出しに出る (19 §3.8)。
    #[test]
    fn writes_show_up_in_changes() {
        let mut lv = level();
        let stone = block::STONE.default_state();
        lv.set_block(P, stone, UpdateFlags::ALL);
        lv.set_block(P, lit_lamp(), UpdateFlags::CLIENTS);
        assert_eq!(
            lv.drain_changes(),
            [crate::world::Change {
                pos: P,
                state: lit_lamp()
            }]
        );
    }
}
