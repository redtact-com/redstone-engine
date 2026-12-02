//! BlockEntity (BE) の値と表 (19 §3.3・V04 §4.2 の手順 6・10)。
//!
//! 表は位置から引くだけの物で、[`Level`] が持つ。入れる・外すのは骨格だけで、決まった位置でしか起きない:
//!
//! - 書き込みの手順 6 (外す) と 10 (作る)。[`crate::set_block`]
//! - 更新を出さない書き込み ([`Level::set_state_raw`])。古い BE を外し、新しい状態の既定の BE を作る
//!
//! 素子は、[`Level::block_entity`] と [`Level::block_entity_mut`] で値を読み書きする。値つきの BE を素子が入れる口
//! (moving_piston) は、要る段で足す。
//!
//! - 中身は、鍵 (y・z・x) の順に並べた列。回る順が、入れた履歴に依らない (状態の要約が全部を回る。[`crate::summary`])。
//!   19 §3.3 の「開番地の表・反復しない」からは外れる。
//! - BE が「覚えている状態」(実機の BE は自分の状態を持つ。V04 §4.2 の手順 10 の 3) は持たない。要る所では呼び手が渡す
//!   ([`Level::block_entity_changed`])。世界の状態と食い違う窓があるためである: 種類が食い違うのは、手順 6 の 1 (外す前。
//!   世界は新しい状態・BE は古い物) と、引き継ぐ置き換えの手順 6〜10。プロパティだけなら、同じ種類の書き込みの
//!   手順 2〜10 の間にもある。
//! - ticker の列 (V01 §4.7) は持たない。最初の使い手の段 (段 4 以降) で、表とは別の列として足す。
//! - BE の出し入れは、変化の記録 (19 §3.8) に載せない。

use crate::level::Level;
use crate::rules::{NewBlockEntity, Rules};
use crate::state::{Behavior, StateId, flag};
use crate::status::Status;
use alloc::vec::Vec;
use core::fmt;
use rse_java::Pos;

/// BE の値。種類ごとに 1 つ。
#[derive(Clone, PartialEq, Eq, Debug)]
pub enum BlockEntity {
    /// コンパレーター。出力値を 1 つ持つ。0〜15 に丸めない (V07 §3.2・§7.1)。
    Comparator { output: i32 },
}

impl BlockEntity {
    /// BE の種類の名前 (ブロックの名前ではない)。状態の要約が書く。
    pub fn kind_name(&self) -> &'static str {
        match self {
            BlockEntity::Comparator { .. } => "comparator",
        }
    }

    /// 値を、状態の要約の字で書く (種類の名前の後ろに続く分)。
    pub(crate) fn write_value(&self, out: &mut impl fmt::Write) -> fmt::Result {
        match self {
            BlockEntity::Comparator { output } => write!(out, "{output}"),
        }
    }
}

/// 並べる鍵。y・z・x の順 (状態の要約のマスの節と同じ)。
type Key = (i32, i32, i32);

#[inline]
fn key(pos: Pos) -> Key {
    (pos.y, pos.z, pos.x)
}

/// BE の表。位置から引く。
#[derive(Clone, PartialEq, Eq, Debug, Default)]
pub struct BlockEntities {
    /// 鍵の昇順。同じ鍵は 1 つ。
    items: Vec<(Key, BlockEntity)>,
}

impl BlockEntities {
    pub fn new() -> BlockEntities {
        BlockEntities::default()
    }

    fn find(&self, pos: Pos) -> Result<usize, usize> {
        let k = key(pos);
        self.items.binary_search_by(|(at, _)| at.cmp(&k))
    }

    pub fn get(&self, pos: Pos) -> Option<&BlockEntity> {
        self.find(pos).ok().map(|i| &self.items[i].1)
    }

    pub fn get_mut(&mut self, pos: Pos) -> Option<&mut BlockEntity> {
        self.find(pos).ok().map(|i| &mut self.items[i].1)
    }

    /// 入れる。前にあった物を返す。
    pub(crate) fn insert(&mut self, pos: Pos, be: BlockEntity) -> Option<BlockEntity> {
        match self.find(pos) {
            Ok(i) => Some(core::mem::replace(&mut self.items[i].1, be)),
            Err(i) => {
                self.items.insert(i, (key(pos), be));
                None
            }
        }
    }

    /// 外す。あった物を返す。
    pub(crate) fn remove(&mut self, pos: Pos) -> Option<BlockEntity> {
        self.find(pos).ok().map(|i| self.items.remove(i).1)
    }

    pub fn len(&self) -> usize {
        self.items.len()
    }

    pub fn is_empty(&self) -> bool {
        self.items.is_empty()
    }

    /// 全部を、y・z・x の順に回る。
    pub fn iter(&self) -> impl Iterator<Item = (Pos, &BlockEntity)> {
        self.items
            .iter()
            .map(|((y, z, x), be)| (Pos::new(*x, *y, *z), be))
    }
}

/// 状態だけでは BE の値が決まらないか。今は、点いたコンパレーター (V07 §5.6: powered と出力値は別物)。
fn is_lit_comparator(state: StateId) -> bool {
    state.behavior() == Behavior::Comparator
        && state
            .block()
            .prop("powered")
            .is_some_and(|powered| state.value_name(powered) == "true")
}

impl<R: Rules> Level<R> {
    /// その位置の BE を読む。無ければ `None`。
    ///
    /// 26.3 は、状態が BE を持つ位置を読むと、表に無くてもその場で既定の BE を作る。エンジンでは、作る口が
    /// [`NewBlockEntity::Made`] を返す種類に「置いた後の無し」が無い (書き込みの手順 10 と [`Level::set_state_raw`] が必ず
    /// 作る) ので、結果は同じである。
    ///
    /// 例外: 外す前の口の中 (その連鎖も含む) で同じ位置へ BE を持つ状態を書き戻した時は、手順 6 が後で外すので、表に BE の
    /// 無いまま残る。26.3 も書いた直後の表には無いが、次に読んだ時に既定の BE を作る。今の外す前の口は空で、メモにある 26.3 の
    /// 外す前の処理 (V14 §4.14・V09・V13 §4.10) もその位置を書かないので、今はこの形にならない。
    #[inline]
    pub fn block_entity(&self, pos: Pos) -> Option<&BlockEntity> {
        self.block_entities.get(pos)
    }

    /// その位置の BE を書き換えるために借りる。隣への知らせは出さない (要る素子は [`Level::block_entity_changed`] を呼ぶ)。
    #[inline]
    pub fn block_entity_mut(&mut self, pos: Pos) -> Option<&mut BlockEntity> {
        self.block_entities.get_mut(pos)
    }

    /// BE の全部を、y・z・x の順に回る。
    pub fn block_entities(&self) -> impl Iterator<Item = (Pos, &BlockEntity)> {
        self.block_entities.iter()
    }

    /// 「BE が変わった」を隣へ知らせる (BlockEntity.setChanged に当たる。V04 §4.8 の表の 2 行目・V14 §2.4)。
    ///
    /// `state` は BE が覚えている状態で、呼び手が渡す (置く手順は読み直した状態、外す前の口は古い状態)。
    /// 空気でなければ、そのブロックを送り元にして CU を出す。世界の今の状態は読まない (冒頭の注の「食い違う窓」)。
    pub fn block_entity_changed(&mut self, pos: Pos, state: StateId) {
        if !state.is_air() {
            self.update_neighbour_for_output_signal(pos, state.block());
        }
    }

    /// 更新を出さない書き込みの、BE の分 ([`Level::set_state_raw`] が、状態が変わった時にだけ呼ぶ)。
    /// 古い BE を外し、新しい状態が BE を持つなら既定の値で作る。外す前の口もフックも呼ばない。
    ///
    /// 同じ種類の別の状態を上に書いた時も、外して既定に戻す。書き込みの手順なら保つ所 (V04 §4.2 の手順 6 は種類が
    /// 変わった時だけ) だが、読み込みは「読んだ物を新しく置く」ので、値は読んだ物で決める (19 §4.2 の「strict と同じ」からは外れる)。
    /// 古い状態が BE を持たなくても外す (引き継がれて残った BE)。
    pub(crate) fn replace_block_entity_raw(&mut self, pos: Pos, state: StateId) {
        self.block_entities.remove(pos);
        if state.has(flag::HAS_BE) {
            self.make_block_entity(pos, state);
        }
    }

    /// 作る口の答えのとおりに入れる (V04 §4.2 の手順 10 の 2)。規則が無ければ UNIMPLEMENTED を立て、入れない。
    pub(crate) fn make_block_entity(&mut self, pos: Pos, state: StateId) {
        match R::new_block_entity(self, pos, state) {
            NewBlockEntity::Made(be) => {
                self.block_entities.insert(pos, be);
            }
            NewBlockEntity::None => {}
            NewBlockEntity::Unimplemented => self.raise(Status::UNIMPLEMENTED),
        }
    }

    /// `cells` を順に、更新を出さずに置く時 ([`Level::set_state_raw`])、BE の値が決められない最初のマス。無ければ `None`。
    /// 何も書かない。読み込みを全部か無しかにするために、置く前に確かめる。
    ///
    /// 決められないのは、BE を持つ状態のうち、点いたコンパレーター (値を運ぶ欄がまだ無い。19 §4.2 と V07 §5.6 が食い違い、
    /// 入力から求めるか 0 のままかは段 4 で決める) と、作る口が「規則が無い」と答える状態。ただし、その件を書く時点の状態が
    /// 同じなら、書き込みは何もしないので断らない。
    ///
    /// 「書く時点の状態」は、列の前に同じ位置の件があればその最後の状態、無ければ今の世界である。
    /// [`Level::can_set_all_raw`] (途中の状態に依らない) と違い、列を 2 度回る。前の方を見直すのは、決められない件の時だけ。
    pub fn first_unloadable_raw<I>(&self, cells: I) -> Option<Pos>
    where
        I: IntoIterator<Item = (Pos, StateId)>,
        I::IntoIter: Clone,
    {
        let cells = cells.into_iter();
        for (i, (pos, state)) in cells.clone().enumerate() {
            if !state.has(flag::HAS_BE) {
                continue;
            }
            let undecided = is_lit_comparator(state)
                || R::new_block_entity(self, pos, state) == NewBlockEntity::Unimplemented;
            if !undecided {
                continue;
            }
            let before = cells
                .clone()
                .take(i)
                .filter(|(at, _)| *at == pos)
                .last()
                .map_or_else(|| self.world.get(pos), |(_, earlier)| earlier);
            if before != state {
                return Some(pos);
            }
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::block;
    use crate::testing::{Ev, Probe, be_value, comparators, level};
    use rse_java::Dir;

    const P: Pos = Pos::new(0, 0, 0);
    const Q: Pos = Pos::new(3, 0, 0);

    fn be(output: i32) -> BlockEntity {
        BlockEntity::Comparator { output }
    }
    fn comparator() -> StateId {
        block::COMPARATOR.default_state()
    }
    fn lit() -> StateId {
        StateId::parse("comparator[powered=true]").unwrap()
    }
    fn other_lit() -> StateId {
        StateId::parse("comparator[mode=subtract,powered=true]").unwrap()
    }
    fn stone() -> StateId {
        block::STONE.default_state()
    }
    /// P に、値 9 の BE を持つ点いたコンパレーターがある世界。
    fn level_with_lit() -> Level<Probe> {
        let mut lv = level();
        lv.set_state_raw(P, lit());
        *lv.block_entity_mut(P).unwrap() = be(9);
        lv.drain_changes();
        lv
    }

    // 表は位置から引く。隣・負の座標・軸の入れ替えを取り違えない。
    #[test]
    fn table_is_looked_up_by_position() {
        let mut table = BlockEntities::new();
        let at = [
            Pos::new(1, 2, 3),
            Pos::new(3, 2, 1),
            Pos::new(2, 1, 3),
            Pos::new(-1, 2, 3),
            Pos::new(1, -2, 3),
            Pos::new(1, 2, -3),
        ];
        for (i, pos) in at.into_iter().enumerate() {
            assert_eq!(table.insert(pos, be(i as i32)), None);
        }
        assert_eq!(table.len(), 6);
        for (i, pos) in at.into_iter().enumerate() {
            assert_eq!(table.get(pos), Some(&be(i as i32)), "{pos:?}");
        }
        assert_eq!(table.get(Pos::new(2, 2, 3)), None);
        // 同じ位置へ入れ直すと、前の物が返る。数は増えない。
        assert_eq!(table.insert(at[0], be(40)), Some(be(0)));
        *table.get_mut(at[1]).unwrap() = be(41);
        assert_eq!(table.remove(at[0]), Some(be(40)));
        assert_eq!(table.remove(at[0]), None);
        assert_eq!(table.get(at[1]), Some(&be(41)));
        assert_eq!(table.len(), 5);
        assert!(!table.is_empty());
    }

    // 回る順は y・z・x で、入れた順に依らない。
    #[test]
    fn table_iterates_in_y_z_x_order() {
        let sorted = [
            Pos::new(5, -1, 9),
            Pos::new(9, 0, -2),
            Pos::new(-3, 0, 4),
            Pos::new(0, 0, 4),
            Pos::new(-7, 1, -8),
        ];
        for order in [[0, 1, 2, 3, 4], [4, 3, 2, 1, 0], [2, 0, 4, 1, 3]] {
            let mut table = BlockEntities::new();
            for i in order {
                table.insert(sorted[i], be(i as i32));
            }
            let got: Vec<(Pos, BlockEntity)> =
                table.iter().map(|(pos, be)| (pos, be.clone())).collect();
            let expect: Vec<(Pos, BlockEntity)> =
                (0..5).map(|i| (sorted[i], be(i as i32))).collect();
            assert_eq!(got, expect, "{order:?}");
        }
    }

    // 写しは同じ値で、元とは別の物。
    #[test]
    fn table_clone_is_equal_and_separate() {
        let mut table = BlockEntities::new();
        table.insert(P, be(3));
        let mut copy = table.clone();
        assert_eq!(copy, table);
        *copy.get_mut(P).unwrap() = be(4);
        assert_ne!(copy, table);
        assert_eq!(table.get(P), Some(&be(3)));
        assert_eq!(be(3).kind_name(), "comparator");
    }

    /// 北の石の先 (導体越し) と、東の隣に、受け手のコンパレーターを置く。
    fn receivers(lv: &mut Level<Probe>) -> [Pos; 2] {
        let far = P.offset(Dir::North).offset(Dir::North);
        let near = P.offset(Dir::East);
        lv.set_state_raw(P.offset(Dir::North), stone());
        lv.set_state_raw(far, comparator());
        lv.set_state_raw(near, comparator());
        [far, near]
    }

    // 「BE が変わった」の CU は、渡した状態のブロックを送り元にする。空気を渡せば出ない。世界の今の状態は読まない。
    // 届け先と順は CU の決まりのまま (北の導体越し → 東の隣)。
    #[test]
    fn be_changed_sends_cu_from_the_given_state() {
        for world in [StateId::AIR, stone(), comparator()] {
            for given in [StateId::AIR, stone(), lit()] {
                let mut lv = level();
                lv.set_state_raw(P, world);
                let [far, near] = receivers(&mut lv);
                lv.block_entity_changed(P, given);
                let expect: Vec<Ev> = if given.is_air() {
                    Vec::new()
                } else {
                    [far, near]
                        .map(|pos| Ev::Nc {
                            pos,
                            src: given.block(),
                        })
                        .to_vec()
                };
                assert_eq!(lv.rules.log, expect, "{world} {given}");
                assert!(lv.take_status().is_ok());
            }
        }
    }

    // 更新を出さない書き込み: 同じ状態の上書きは、BE も変化の記録も動かさない。書けない所 (高さの外) は、空気でも偽。
    // 何も無い所への空気は、枠の外でも真 (格子を広げない)。
    #[test]
    fn raw_write_of_the_same_state_does_nothing() {
        let mut lv = level_with_lit();
        assert!(lv.set_state_raw(P, lit()));
        assert_eq!(lv.block_entity(P), Some(&be(9)));
        assert!(lv.drain_changes().is_empty());
        for y in [320, -65] {
            assert!(
                !lv.set_state_raw(Pos::new(0, y, 0), StateId::AIR),
                "y = {y}"
            );
        }
        assert!(lv.set_state_raw(Pos::new(0, 319, 0), StateId::AIR));
        assert!(lv.set_state_raw(Pos::new(4096, 0, 0), StateId::AIR));
        assert!(lv.drain_changes().is_empty());
        assert_eq!(lv.block_entities.len(), 1);
        assert!(lv.take_status().is_ok());
    }

    // 更新を出さない書き込み: 状態が変われば、古い BE を外し、新しい状態の既定の BE を作る。外す前の口もフックも呼ばない。
    #[test]
    fn raw_overwrite_drops_the_old_be_and_makes_the_default() {
        // 別の種類へ・別の種類から・同じ種類の別の状態へ (既定に戻す)。
        let mut lv = level_with_lit();
        assert!(lv.set_state_raw(P, stone()));
        assert_eq!(be_value(&lv, P), None);
        assert!(lv.set_state_raw(P, comparator()));
        assert_eq!(be_value(&lv, P), Some(0));
        *lv.block_entity_mut(P).unwrap() = be(9);
        assert!(lv.set_state_raw(P, lit()));
        assert_eq!(be_value(&lv, P), Some(0));
        assert_eq!(lv.rules.log, []);
        assert!(lv.take_status().is_ok());

        // 書けない所 (高さの外・枠の外) のコンパレーターは偽で、表に何も入らない。
        for pos in [
            Pos::new(0, 320, 0),
            Pos::new(0, -65, 0),
            Pos::new(4096, 0, 0),
        ] {
            assert!(!lv.set_state_raw(pos, comparator()), "{pos:?}");
        }
        assert_eq!(lv.block_entities.len(), 1);
        assert!(lv.take_status().is_ok());

        // 引き継がれて石の上に残った BE も、上に書けば外れる。
        let mut lv = level();
        lv.set_state_raw(P, stone());
        lv.block_entities.insert(P, be(7));
        assert!(lv.set_state_raw(P, block::REDSTONE_LAMP.default_state()));
        assert_eq!(be_value(&lv, P), None);

        // 作る口が作らない・規則が無い時は、BE は無し (古い BE も残らない)。規則が無い時だけ UNIMPLEMENTED が立つ。
        for (answer, status) in [
            (NewBlockEntity::None, Status::OK),
            (NewBlockEntity::Unimplemented, Status::UNIMPLEMENTED),
        ] {
            // 空気の上と、値 9 のコンパレーターの上。
            for start in [false, true] {
                let mut lv = if start { level_with_lit() } else { level() };
                lv.rules.maker.insert(P, answer.clone());
                assert!(lv.set_state_raw(P, comparator()), "{answer:?}");
                assert_eq!(be_value(&lv, P), None, "{answer:?} {start}");
                assert_eq!(lv.take_status(), status, "{answer:?} {start}");
            }
        }
    }

    // 読めないのは、点いたコンパレーターを、違う状態の上に書く時だけ。同じ状態の上なら読める。
    #[test]
    fn first_unloadable_is_a_lit_comparator_over_another_state() {
        let mut lit_count = 0;
        for state in comparators() {
            let is_lit = state.to_string().contains("powered=true");
            lit_count += usize::from(is_lit);
            for now in [StateId::AIR, stone()].into_iter().chain(comparators()) {
                let mut lv = level();
                lv.set_state_raw(P, now);
                let expect = (is_lit && now != state).then_some(P);
                assert_eq!(
                    lv.first_unloadable_raw([(P, state)]),
                    expect,
                    "{now} ← {state}"
                );
            }
        }
        assert_eq!(lit_count, 8);
        // 列の順で最初の物を返す。読める件は飛ばす。
        let lv = level();
        assert_eq!(lv.first_unloadable_raw([(Q, lit()), (P, lit())]), Some(Q));
        assert_eq!(
            lv.first_unloadable_raw([(Q, comparator()), (P, lit())]),
            Some(P)
        );
        assert_eq!(
            lv.first_unloadable_raw([(Q, stone()), (P, comparator())]),
            None
        );
        assert_eq!(lv.first_unloadable_raw([]), None);
    }

    // 比べる相手は、その件を書く時点の状態 (列の前に同じ位置があれば、その最後の状態)。同じマスが 2 度出る列でも、
    // 点いた物を違う状態の上に書く件があれば断る。
    #[test]
    fn first_unloadable_compares_with_the_state_at_write_time() {
        let lv = level_with_lit();
        let same = lit();
        for earlier in [stone(), StateId::AIR, comparator()] {
            assert_eq!(
                lv.first_unloadable_raw([(P, earlier), (P, same)]),
                Some(P),
                "{earlier}"
            );
        }
        assert_eq!(
            lv.first_unloadable_raw([(P, same), (P, stone()), (P, same)]),
            Some(P)
        );
        assert_eq!(lv.first_unloadable_raw([(P, same), (P, same)]), None);
        assert_eq!(lv.first_unloadable_raw([(P, same), (P, stone())]), None);
        // 別の位置の件は効かない。
        assert_eq!(lv.first_unloadable_raw([(Q, stone()), (P, same)]), None);
        assert_eq!(
            lv.first_unloadable_raw([(Q, same), (Q, stone()), (P, same)]),
            Some(Q)
        );
        // 新しい世界へ「点いていない物 → 点いた物」。
        let lv = level();
        assert_eq!(
            lv.first_unloadable_raw([(P, comparator()), (P, lit())]),
            Some(P)
        );
    }

    // 総当たり: 2 つの位置 × 5 状態の件を、長さ 3 までの全部の列で、書き進める素朴な模型と比べる。
    #[test]
    fn first_unloadable_matches_a_write_through_model() {
        let states = [StateId::AIR, stone(), comparator(), lit(), other_lit()];
        let cells: Vec<(Pos, StateId)> = [P, Q]
            .into_iter()
            .flat_map(|pos| states.map(|state| (pos, state)))
            .collect();
        let model = |start: [StateId; 2], list: &[(Pos, StateId)]| {
            let mut now = start;
            for (pos, state) in list {
                let slot = usize::from(*pos == Q);
                if is_lit_comparator(*state) && now[slot] != *state {
                    return Some(*pos);
                }
                now[slot] = *state;
            }
            None
        };
        let (mut lists, mut refused) = (0, 0);
        for at_p in states {
            for at_q in states {
                let mut lv = level();
                lv.set_state_raw(P, at_p);
                lv.set_state_raw(Q, at_q);
                let mut check = |list: &[(Pos, StateId)]| {
                    let expect = model([at_p, at_q], list);
                    assert_eq!(
                        lv.first_unloadable_raw(list.iter().copied()),
                        expect,
                        "{at_p} {at_q} {list:?}"
                    );
                    lists += 1;
                    refused += usize::from(expect.is_some());
                };
                check(&[]);
                for a in &cells {
                    check(&[*a]);
                    for b in &cells {
                        check(&[*a, *b]);
                        for c in &cells {
                            check(&[*a, *b, *c]);
                        }
                    }
                }
            }
        }
        assert_eq!(lists, 25 * 1111);
        assert!(refused > 0 && refused < lists);
    }

    // 作る口の答えも見る: 「規則が無い」状態は読めない (同じ状態の上を除く)。作らない・作る状態は読める。
    // 点いたコンパレーターは、口の答えに依らず読めない。
    #[test]
    fn first_unloadable_follows_the_maker_answer() {
        for (answer, unlit, lit_one) in [
            (NewBlockEntity::Made(be(0)), None, Some(P)),
            (NewBlockEntity::None, None, Some(P)),
            (NewBlockEntity::Unimplemented, Some(P), Some(P)),
        ] {
            let mut lv = level();
            lv.rules.maker.insert(P, answer.clone());
            assert_eq!(
                lv.first_unloadable_raw([(P, comparator())]),
                unlit,
                "{answer:?}"
            );
            assert_eq!(lv.first_unloadable_raw([(P, lit())]), lit_one, "{answer:?}");
            assert_eq!(lv.first_unloadable_raw([(P, stone())]), None, "{answer:?}");
            lv.set_state_raw(P, comparator());
            lv.take_status();
            assert_eq!(
                lv.first_unloadable_raw([(P, comparator())]),
                None,
                "{answer:?}"
            );
        }
    }

    // 同じ世界へ同じ盤面を読み直しても、BE の値・変化の記録・状態コード・状態の要約のどれも動かない。
    // 点いたコンパレーター (値 9) がいても、同じ状態の上なので断らない。
    #[test]
    fn reloading_the_same_world_moves_nothing() {
        let mut lv = level_with_lit();
        let cells = [
            (P, lit()),
            (Q, comparator()),
            (Pos::new(1, 0, 0), stone()),
            (Pos::new(2, 0, 0), StateId::AIR),
        ];
        for (pos, state) in cells {
            lv.set_state_raw(pos, state);
        }
        *lv.block_entity_mut(P).unwrap() = be(9);
        lv.drain_changes();
        let (summary, table) = (lv.state_summary(), lv.block_entities.clone());
        assert_eq!(lv.first_unloadable_raw(cells), None);
        assert!(lv.can_set_all_raw(cells));
        for (pos, state) in cells {
            assert!(lv.set_state_raw(pos, state));
        }
        assert!(lv.drain_changes().is_empty());
        assert!(lv.take_status().is_ok());
        assert_eq!(lv.block_entities, table);
        assert_eq!(lv.block_entity(P), Some(&be(9)));
        assert_eq!(lv.state_summary(), summary);
        assert_eq!(lv.rules.log, []);
    }
}
