//! trace: 実行した操作の列と、tick ごとの順序の指紋 (19 §4.4)。
//!
//! trace の feature で組む時だけある。既定にも配る版にも入れない (docs/architecture.md §3)。
//! feature を外すと、記録を取る所 (下の表の各所の 1 行) は全部消え、組んだ物は、このモジュールが無い時と同じになる。
//!
//! # 記録する事象
//!
//! 19 §4.4 の 4 種のうち、今ある 3 種と、入力と、積んだ予約。積んだ予約 (`sched`) のほかは、**受け手の口を呼ぶ直前**に
//! 1 件を記録する (積んだ時ではない)。受け手の口が中で積んだ物は、その後ろに並ぶ。だから列の順は、実行した順そのものになる。
//!
//! | 種類 | 記録する所 | 持つ物 |
//! |---|---|---|
//! | 入力 (`input`) | 入力の始め ([`Level::input`]) | 入力 (種類・位置。置くと setblock は状態も) |
//! | NC (`nc`) | 更新器が受け手の近隣更新の口を呼ぶ直前。6 方向の NC は 1 方向が 1 件 (V04 §4.4・§4.5) | 受け手の位置と状態・送り元のブロック・ピストンで動いたか |
//! | SU (`su`) | 更新器が受け手の形状更新の口を呼ぶ直前 (V04 §4.6) | 受け手の位置と状態・受け手から見た送り元の向き・送り元の位置と状態 |
//! | CU (`cu`) | 更新器が受け手 (コンパレーター) の近隣更新の口を呼ぶ直前 (V04 §4.8) | 受け手の位置と状態・送り元のブロック・ピストンで動いたか |
//! | 予約 tick (`tick`) | L6 の配送で、種類が合って予約 tick の口を呼ぶ直前 (V02 §4.6) | 位置・状態 (ブロックはその種類)・優先度 |
//! | ブロックイベント (`event`) | L10 の配送で、種類が合ってブロックイベントの口を呼ぶ直前 (V03 §4.3) | 位置・状態・A・B・処理の関数の戻り値 |
//! | 積んだ予約 (`sched`) | 予約を積んだ時 ([`Level::schedule_tick`]。V02 §4.1) | 位置・種類 (ブロック)・遅延・優先度・入ったか (偽は重複で捨てた。V02 §4.2) |
//! | BE の tick (`be`) | 出す所はまだ無い (席だけ) | 出す所と一緒に決める |
//!
//! - 状態は、受け手の口に渡す物である。NC と SU と予約 tick とブロックイベントは、呼ぶ時点の世界の状態。
//!   CU は、積んだ時点の状態 (V04 §5.6)。SU の送り元の状態も、積んだ時点の物 (V04 §5.5)。
//!   位置だけでは、同じ位置への NC が、書き込みの前に届いたか後に届いたか (受け手が違う) を見分けられない。
//! - ブロックイベントの戻り値は、処理の関数が返した後に、呼ぶ直前に記録した 1 件へ書き足す。
//!   挙動には使わない (V03 §7.2 の 3)。列の位置は呼ぶ直前のまま。
//! - 受け手を呼ばない物は記録しない: フラグ 128 で捨てた SU (V04 §4.6 の 2)・種類が合わずに空振りした予約 tick と
//!   ブロックイベント (V02 §4.6・V03 §4.3)・上限で捨てた更新 (V04 §4.3。状態コード CHAIN_LIMIT が立つ)。
//! - 書き込みの中のフック (設置・撤去・間接の SU) と、信号の問い合わせは記録しない。19 §4.4 の列に無く、
//!   どれも書き込みと受け手の口の中で決まった順に走る。書き込みの結果は、状態の要約 ([`crate::summary`]) が見る。
//! - 積んだ予約は、積んだ瞬間の位置に並ぶ。予約 tick の口の中 (いちばん外) で積むと、その前の書き込みの連鎖の NC と SU の後に、
//!   NC や SU の受け手の口の中で積むと、その口の中で積んだ更新 (まだ走っていない。V04 §4.4) の前に並ぶ。
//!   - 重複で捨てた予約も 1 件。捨てても予約順の番号を 1 つ使う (V02 §3.6)。素子が「入れ物にあるか」(hasScheduledTick。V02 §4.5) を
//!     見てから積むかどうかの違いは、捨てた予約の有無と予約順のカウンターにしか出ない。どの位置・種類・優先度の予約が
//!     列のどこで捨てられたかは、この事象にしか出ない。
//!   - 発火 tick は持たない。その tick のゲーム時刻 + 遅延で出る。予約順の番号も持たない。その世界のそれまでの `sched` の件数で
//!     出る (カウンターが 0 から始まる世界の話)。絶対の値は、状態の要約がもう見ている。
//!   - 積んだ予約に入るのは scheduleTick の口 (V02 §4.1) で積んだ物だけ。読み込み (V02 §4.7) と /clone (V02 §4.8) の予約は、
//!     番号をカウンターから取らないので入れない。流体の口 (カウンターを共有する。V02 §3.6) は、入る段で同じ種類に足す。
//! - BE の tick (L13。19 §4.4 の 4 種目) は、ticker を持つ BE が入る段 (段 4) で出す。コンパレーターの BE は ticker を持たない (V07 §3.2)。
//!   種類 ([`Kind::Be`]) だけを先に置いたのは、後で種類を足すと、golden の列が増えて全部の行が動くため。
//! - Orientation (V04 §4.9) は持たない。既定の設定では、どの NC でも常に無しである。
//! - 「ピストンで動いたか」は持つ。呼び元が渡す値 (V04 §3.4・§4.5) で、既定の設定でも真になりうる
//!   (直線レールの設置フックが、真を運ぶ NC を出す。V04 §5.6・V15 §4.2 の手順 2)。今の表には真で出す素子が無いので、
//!   今はいつも偽。後で足すと golden の全部の行のハッシュが動くので、先に欄を置いた。
//!
//! # 区間の印
//!
//! 入力の事象と、入力の連鎖の中で記録した事象には、その入力の区間の印 (19 §4.1 の B5・C・A・B1) を付ける
//! ([`Record::section`])。入力の外 (tick の相と、外から直に呼んだ口) で記録した事象は、印を持たない (`None`)。
//! 入力は入れ子にならず (入れ子にすると debug の組み立てで止まる)、tick の相の中でも走らないので、印のある事象の並びは、
//! 入力の事象から次の入力の事象か印の無い事象の前までが、その入力 1 つの連鎖である。
//! 何もしなかった入力も、入力の事象 1 件として残る。
//!
//! # 指紋
//!
//! [`Fingerprint::of`] が、列から「ハッシュ」と「種類ごとの件数」を作る。
//! ハッシュは、事象ごとの正規の文 ([`Record`] の Display。1 件 1 行) を並べた字の列の FNV-1a (64 ビット)。
//! 外部の crate は使わない。
//! - 字の列を先頭から 1 バイトずつ畳むので、同じ事象でも順が違えば、ハッシュが変わる (試験が、NC の 6 方向の
//!   2 つを入れ替えた列ほかで見る。64 ビットなので、衝突はありうるが、まず起きない)。件数は順で変わらない。
//! - 文はブロックと状態を名前で書く。番号 (BlockId・StateId) は表の並びで変わるので使わない。
//! - 指紋は自分の実装の記録で、正しさは保証しない。正しさは実機の fixture で決める (19 §4.4)。

use crate::input::{Input, InputSection};
use crate::level::Level;
use crate::rules::Rules;
use crate::state::{BlockId, StateId};
use crate::summary::{FNV_OFFSET, Fnv};
use crate::ticks::TickPriority;
use alloc::vec::Vec;
use core::fmt;
use rse_java::{Dir, Pos};

/// 記録する事象 1 件 (冒頭の表)。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Event {
    /// 入力の始め。
    Input(Input),
    /// 近隣更新。`pos` と `state` は受け手、`src` は送り元のブロック (V04 §4.5。座標は運ばない)、
    /// `moved` はピストンで動いたか (呼び元が渡す値。V04 §3.4)。
    Nc {
        pos: Pos,
        state: StateId,
        src: BlockId,
        moved: bool,
    },
    /// 形状更新。`pos` と `state` は受け手、`dir` は受け手から見た送り元の向き、`src` と `src_state` は送り元の
    /// 位置と、積んだ時点の状態 (V04 §4.6・§5.5)。
    Su {
        pos: Pos,
        state: StateId,
        dir: Dir,
        src: Pos,
        src_state: StateId,
    },
    /// コンパレーター更新。`pos` と `state` (積んだ時点の物) は受け手、`src` は送り元のブロック、
    /// `moved` はピストンで動いたか (V04 §4.8。CU はいつも偽で届ける)。
    Cu {
        pos: Pos,
        state: StateId,
        src: BlockId,
        moved: bool,
    },
    /// 予約 tick の配送。`state` のブロックが、予約した種類 (V02 §3.1・§4.6)。
    Tick {
        pos: Pos,
        state: StateId,
        priority: TickPriority,
    },
    /// ブロックイベントの配送。`state` のブロックが、積んだ種類。`handled` は処理の関数の戻り値 (V03 §7.2 の 3)。
    BlockEvent {
        pos: Pos,
        state: StateId,
        a: i32,
        b: i32,
        handled: bool,
    },
    /// 積んだ予約。`kind` は積んだ種類 (その位置の今のブロックとは限らない。V02 §3.1)、`delay` は呼び手が渡した遅延
    /// (0 や負もそのまま。V02 §4.1)、`added` は入れ物に入ったか (偽は重複で捨てた。V02 §4.2)。
    Sched {
        pos: Pos,
        kind: BlockId,
        delay: i32,
        priority: TickPriority,
        added: bool,
    },
}

/// 事象の種類。件数の並び ([`Fingerprint::counts`]) の添字は、この宣言の順。
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug)]
#[repr(u8)]
pub enum Kind {
    Nc = 0,
    Su = 1,
    Cu = 2,
    Tick = 3,
    BlockEvent = 4,
    Input = 5,
    Sched = 6,
    /// BE の tick の席。この種類の事象はまだ無い (冒頭の注)。
    Be = 7,
}

impl Kind {
    pub const ALL: [Kind; 8] = [
        Kind::Nc,
        Kind::Su,
        Kind::Cu,
        Kind::Tick,
        Kind::BlockEvent,
        Kind::Input,
        Kind::Sched,
        Kind::Be,
    ];

    /// 正規の文と、golden の列の名前。
    pub const fn name(self) -> &'static str {
        match self {
            Kind::Nc => "nc",
            Kind::Su => "su",
            Kind::Cu => "cu",
            Kind::Tick => "tick",
            Kind::BlockEvent => "event",
            Kind::Input => "input",
            Kind::Sched => "sched",
            Kind::Be => "be",
        }
    }
}

impl Event {
    pub const fn kind(&self) -> Kind {
        match self {
            Event::Input(_) => Kind::Input,
            Event::Nc { .. } => Kind::Nc,
            Event::Su { .. } => Kind::Su,
            Event::Cu { .. } => Kind::Cu,
            Event::Tick { .. } => Kind::Tick,
            Event::BlockEvent { .. } => Kind::BlockEvent,
            Event::Sched { .. } => Kind::Sched,
        }
    }
}

/// 記録 1 件: 区間の印と事象。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Record {
    /// 入力の区間の印 (冒頭の「区間の印」)。入力の外 (tick の相と、外から直に呼んだ口) は `None`。
    pub section: Option<InputSection>,
    pub event: Event,
}

/// 区間の印の名前 (19 §4.1)。
pub const fn section_name(section: InputSection) -> &'static str {
    match section {
        InputSection::B5 => "B5",
        InputSection::C => "C",
        InputSection::A => "A",
        InputSection::B1 => "B1",
    }
}

/// 向きの名前 (blockstate の値の書き方)。
pub const fn dir_name(dir: Dir) -> &'static str {
    match dir {
        Dir::Down => "down",
        Dir::Up => "up",
        Dir::North => "north",
        Dir::South => "south",
        Dir::West => "west",
        Dir::East => "east",
    }
}

/// 入力の種類の名前 (fixture の action と同じ書き方)。
pub const fn input_name(input: &Input) -> &'static str {
    match input {
        Input::Use { .. } => "use",
        Input::SetBlock { .. } => "setblock",
        Input::Place { .. } => "place",
        Input::Break { .. } => "break",
    }
}

/// 位置を 1 語で書く (`x,y,z`)。
struct At(Pos);

impl fmt::Display for At {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{},{},{}", self.0.x, self.0.y, self.0.z)
    }
}

/// 正規の文 (1 行)。区間の印 (無ければ `-`)・種類・欄を、空白で区切って書く。指紋はこの文から作る。
/// 欄の並びは [`Event`] の欄の並び。状態は blockstate の文字列、ブロックは名前で書く。
///
/// 例: `A input use 0,1,0`・`A nc 1,1,0 air lever false`・`- su 1,0,0 stone up 1,1,0 air`・
/// `- tick 3,1,0 redstone_lamp[lit=true] 0`・`A sched 4,1,0 redstone_lamp 4 0 false`。
impl fmt::Display for Record {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let section = self.section.map_or("-", section_name);
        write!(f, "{section} {}", self.event.kind().name())?;
        match self.event {
            Event::Input(input) => {
                write!(f, " {}", input_name(&input))?;
                match input {
                    Input::Use { pos } | Input::Break { pos } => write!(f, " {}", At(pos)),
                    Input::Place { pos, state } => write!(f, " {} {state}", At(pos)),
                    Input::SetBlock { pos, state, strict } => {
                        write!(f, " {} {state} {strict}", At(pos))
                    }
                }
            }
            Event::Nc {
                pos,
                state,
                src,
                moved,
            }
            | Event::Cu {
                pos,
                state,
                src,
                moved,
            } => write!(f, " {} {state} {} {moved}", At(pos), src.name()),
            Event::Su {
                pos,
                state,
                dir,
                src,
                src_state,
            } => write!(
                f,
                " {} {state} {} {} {src_state}",
                At(pos),
                dir_name(dir),
                At(src)
            ),
            Event::Tick {
                pos,
                state,
                priority,
            } => write!(f, " {} {state} {}", At(pos), priority as i8),
            Event::BlockEvent {
                pos,
                state,
                a,
                b,
                handled,
            } => write!(f, " {} {state} {a} {b} {handled}", At(pos)),
            Event::Sched {
                pos,
                kind,
                delay,
                priority,
                added,
            } => write!(
                f,
                " {} {} {delay} {} {added}",
                At(pos),
                kind.name(),
                priority as i8
            ),
        }
    }
}

/// 列 1 本 (ふつうは 1 tick 分) の指紋。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Fingerprint {
    /// 正規の文を 1 件 1 行で並べた字の列の FNV-1a。空の列は FNV-1a の初めの値。
    pub hash: u64,
    /// 種類ごとの件数。添字は [`Kind`] の宣言の順。
    pub counts: [u32; Kind::ALL.len()],
}

impl Fingerprint {
    pub fn of(records: &[Record]) -> Fingerprint {
        use core::fmt::Write;
        let mut hash = Fnv(FNV_OFFSET);
        let mut counts = [0; Kind::ALL.len()];
        for record in records {
            // Fnv の書き込みは失敗しない。
            let _ = writeln!(hash, "{record}");
            counts[record.event.kind() as usize] += 1;
        }
        Fingerprint {
            hash: hash.0,
            counts,
        }
    }

    pub fn count(&self, kind: Kind) -> u32 {
        self.counts[kind as usize]
    }
}

/// 世界 1 つ分の記録。取り出すまで溜める。
pub(crate) struct Trace {
    records: Vec<Record>,
    /// 今走っている入力の区間。入力の外は `None`。
    section: Option<InputSection>,
}

impl Trace {
    pub(crate) const fn new() -> Trace {
        Trace {
            records: Vec::new(),
            section: None,
        }
    }

    /// 1 件を記録し、列の中の位置を返す。区間の印は、今走っている入力の物。
    pub(crate) fn record(&mut self, event: Event) -> usize {
        self.records.push(Record {
            section: self.section,
            event,
        });
        self.records.len() - 1
    }

    /// 記録したブロックイベントへ、処理の関数の戻り値を書き足す (冒頭の表の下の注)。
    pub(crate) fn set_handled(&mut self, at: usize, value: bool) {
        if let Some(Record {
            event: Event::BlockEvent { handled, .. },
            ..
        }) = self.records.get_mut(at)
        {
            *handled = value;
        }
    }

    /// 入力の始め。入力の事象を記録し、終わりまでの事象に区間の印を付ける。
    pub(crate) fn enter_input(&mut self, section: InputSection, input: Input) {
        // 入力は入れ子にならない (冒頭の「区間の印」の前提)。
        debug_assert!(self.section.is_none(), "入力の中で入力を始めた");
        self.section = Some(section);
        self.record(Event::Input(input));
    }

    /// 入力の終わり。
    pub(crate) fn leave_input(&mut self) {
        self.section = None;
    }
}

impl<R: Rules> Level<R> {
    /// 前に取り出した後の記録 (実行した順)。
    pub fn trace(&self) -> &[Record] {
        &self.trace.records
    }

    /// 前に取り出した後の記録を取り出して消す。fixture の実行器は、毎 tick の状態を読む時に取り出す。
    pub fn take_trace(&mut self) -> Vec<Record> {
        core::mem::take(&mut self.trace.records)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::input::InputSection::*;
    use crate::level::Config;
    use crate::set_block::UpdateFlags;
    use crate::state::block;
    use crate::testing::{Act, Ev, Probe, level, level_with, lit_lamp};

    const P: Pos = Pos::new(0, 0, 0);
    const STONE: BlockId = block::STONE;
    const LAMP: BlockId = block::REDSTONE_LAMP;
    const AIR: StateId = StateId::AIR;

    fn stone() -> StateId {
        STONE.default_state()
    }

    fn lamp() -> StateId {
        LAMP.default_state()
    }

    /// 動かない (ピストンで動いたかが偽の) NC と CU。
    fn nc(pos: Pos, state: StateId, src: BlockId) -> Event {
        Event::Nc {
            pos,
            state,
            src,
            moved: false,
        }
    }

    fn cu(pos: Pos, state: StateId, src: BlockId) -> Event {
        Event::Cu {
            pos,
            state,
            src,
            moved: false,
        }
    }

    fn sched(pos: Pos, kind: BlockId, delay: i32, priority: TickPriority, added: bool) -> Event {
        Event::Sched {
            pos,
            kind,
            delay,
            priority,
            added,
        }
    }

    fn events(lv: &Level<Probe>) -> Vec<Event> {
        lv.trace().iter().map(|r| r.event).collect()
    }

    fn lines(records: &[Record]) -> Vec<String> {
        records.iter().map(Record::to_string).collect()
    }

    /// 試験用の Rules (Probe) の記録のうち、受け手の口の呼び出し (NC・SU・予約 tick・ブロックイベント) の位置の列。
    fn probe_receivers(lv: &Level<Probe>) -> Vec<(char, Pos)> {
        lv.rules
            .log
            .iter()
            .filter_map(|e| match *e {
                Ev::Nc { pos, .. } | Ev::NcState { pos, .. } => Some(('n', pos)),
                Ev::Su { pos, .. } => Some(('s', pos)),
                Ev::Tick { pos, .. } => Some(('t', pos)),
                Ev::Event { pos, .. } => Some(('e', pos)),
                _ => None,
            })
            .collect()
    }

    /// trace の記録のうち、受け手を呼んだ物の位置の列 (`probe_receivers` と同じ形)。CU は NC の口を通る。
    fn trace_receivers(lv: &Level<Probe>) -> Vec<(char, Pos)> {
        lv.trace()
            .iter()
            .filter_map(|r| match r.event {
                Event::Nc { pos, .. } | Event::Cu { pos, .. } => Some(('n', pos)),
                Event::Su { pos, .. } => Some(('s', pos)),
                Event::Tick { pos, .. } => Some(('t', pos)),
                Event::BlockEvent { pos, .. } => Some(('e', pos)),
                Event::Input(_) | Event::Sched { .. } => None,
            })
            .collect()
    }

    // NC: 6 方向の NC は、受け手 1 つずつ、NC の並び (西・東・下・上・北・南) で記録する。
    // 受け手の状態は呼ぶ時点の物 (空気の受け手も呼ぶ)、送り元はブロック。
    #[test]
    fn nc_records_each_receiver_with_its_state_and_the_source_block() {
        let mut lv = level();
        lv.set_state_raw(P.offset(Dir::Up), lamp());
        lv.update_neighbors_at(P, STONE, None);
        let expect: Vec<Event> = Dir::NC_ORDER
            .map(|d| nc(P.offset(d), if d == Dir::Up { lamp() } else { AIR }, STONE))
            .to_vec();
        assert_eq!(events(&lv), expect);
        assert!(lv.trace().iter().all(|r| r.section.is_none()));
        assert_eq!(probe_receivers(&lv), trace_receivers(&lv));
        // 受け手 1 つの NC と、状態を持たせた NC も NC (CU ではない)。持たせた NC は、持たせた状態と、
        // 呼び元が渡した「ピストンで動いたか」を記録する。
        let mut lv = level();
        lv.neighbor_changed(P, LAMP, None);
        lv.neighbor_changed_with_state(lit_lamp(), P, STONE, None, false);
        lv.neighbor_changed_with_state(lit_lamp(), P, STONE, None, true);
        assert_eq!(
            events(&lv),
            [
                nc(P, AIR, LAMP),
                nc(P, lit_lamp(), STONE),
                Event::Nc {
                    pos: P,
                    state: lit_lamp(),
                    src: STONE,
                    moved: true
                }
            ]
        );
    }

    // 受け手の口の中で積んだ NC (受け手 1 つ・状態を持たせた物)・CU は、積んだ時ではなく、実行の時に記録する。
    // 先に積んだ 6 方向の NC が全部走ってから、積んだ順に並ぶ (V04 §4.4。同じ層は先入れ先出し)。
    // CU の状態は、積んだ時点の物 (走る時には、もうランプに替わっている)。
    #[test]
    fn queued_single_nc_and_cu_are_recorded_when_they_run() {
        let mut lv = level();
        let (c, a, b, d) = (
            Pos::new(10, 0, 0),
            Pos::new(20, 0, 0),
            Pos::new(30, 0, 0),
            Pos::new(40, 0, 0),
        );
        for pos in [a, b] {
            lv.set_state_raw(pos, lamp());
        }
        let queued = StateId::parse("comparator[mode=subtract]").unwrap();
        lv.set_state_raw(d, queued);
        lv.rules.on_nc.insert(
            P,
            vec![
                Act::UpdateNeighbors(c, LAMP),
                Act::NcWithState(lit_lamp(), a),
                Act::Nc(b, LAMP),
                Act::Cu(d.offset(Dir::South), STONE),
                Act::Set(d, lamp(), UpdateFlags::SKIP_ALL_SIDEEFFECTS),
            ],
        );
        lv.neighbor_changed(P, STONE, None);
        let mut expect = vec![nc(P, AIR, STONE)];
        expect.extend(Dir::NC_ORDER.map(|dir| nc(c.offset(dir), AIR, LAMP)));
        expect.extend([
            nc(a, lit_lamp(), STONE),
            nc(b, lamp(), LAMP),
            cu(d, queued, STONE),
        ]);
        assert_eq!(events(&lv), expect);
        assert_eq!(probe_receivers(&lv), trace_receivers(&lv));
    }

    // 連鎖の上限で捨てた更新は、受け手を呼ばないので記録しない (update.rs の chain_limit_drops_only_new_updates と同じ盤面)。
    // 上限 1 は、書き込みの 6 方向の NC (1 件) が捨てられる行。上限 7 は SU の 1 件、上限 2 は SU の全部、上限 0 は最外の 1 件から捨てる。
    #[test]
    fn dropped_updates_are_not_recorded() {
        for (limit, nc_count, su_count) in [(8, 7, 6), (7, 7, 5), (2, 7, 0), (1, 1, 0), (0, 0, 0)] {
            let mut lv = level_with(Config {
                max_chained_updates: limit,
                ..Config::default()
            });
            lv.rules.on_nc.insert(
                P,
                vec![Act::Set(Pos::new(10, 0, 0), stone(), UpdateFlags::ALL)],
            );
            lv.neighbor_changed(P, STONE, None);
            let print = Fingerprint::of(lv.trace());
            assert_eq!(
                (print.count(Kind::Nc), print.count(Kind::Su)),
                (nc_count, su_count),
                "上限 {limit}"
            );
            assert_eq!(probe_receivers(&lv), trace_receivers(&lv), "上限 {limit}");
        }
    }

    // NC の受け手の状態は呼ぶ時点の物なので、同じ位置への NC が、書き込みの前に届いたか後に届いたかで列が違う。
    #[test]
    fn nc_before_and_after_a_silent_write_differ() {
        let run = |write_first: bool| {
            let mut lv = level();
            lv.set_state_raw(P, lamp());
            // フラグ 2 + 16 の書き込みは、NC も SU も出さない (記録が増えない)。
            let silent = UpdateFlags(2 | 16);
            if write_first {
                lv.set_block(P, stone(), silent);
            }
            lv.neighbor_changed(P, STONE, None);
            if !write_first {
                lv.set_block(P, stone(), silent);
            }
            lv.take_trace()
        };
        let (before, after) = (run(false), run(true));
        assert_eq!(before.len(), 1);
        assert_eq!(after.len(), 1);
        assert_ne!(Fingerprint::of(&before).hash, Fingerprint::of(&after).hash);
    }

    // SU: 受け手 (位置・状態)・受け手から見た送り元の向き・送り元 (位置・積んだ時点の状態) を、
    // SU の並び (西・東・北・南・下・上) で記録する。
    // フラグ 128 で捨てた SU (受け手がダスト) は、受け手を呼ばないので記録しない (V04 §4.6 の 2)。
    #[test]
    fn su_records_receiver_direction_and_source() {
        let mut lv = level();
        // フラグ 2 なので NC は出ず、SU だけが出る。
        lv.set_block(P, stone(), UpdateFlags::CLIENTS);
        let expect: Vec<Event> = Dir::SU_ORDER
            .map(|d| Event::Su {
                pos: P.offset(d),
                state: AIR,
                dir: d.opposite(),
                src: P,
                src_state: stone(),
            })
            .to_vec();
        assert_eq!(events(&lv), expect);
        assert_eq!(probe_receivers(&lv), trace_receivers(&lv));

        let mut lv = level();
        let east = P.offset(Dir::East);
        lv.set_state_raw(east, block::REDSTONE_WIRE.default_state());
        lv.set_block(P, stone(), UpdateFlags(2 | 128));
        assert_eq!(events(&lv).len(), 5);
        assert!(
            !events(&lv)
                .iter()
                .any(|e| matches!(e, Event::Su { pos, .. } if *pos == east))
        );
    }

    // CU: 届け先の判定 (V04 §4.8) を通して、受け手 1 つにつき 1 件を、届いた順に記録する。直接 (北) と、導体越し (東の先) の
    // コンパレーターに届き、南のランプと上のコンパレーターには届かない。受け手の口 (NC の口) の呼び出しと、1 対 1 で並ぶ。
    #[test]
    fn cu_records_the_receiver_and_the_source_block() {
        let parse = |text| StateId::parse(text).unwrap();
        let (near, beyond) = (
            parse("comparator[facing=south]"),
            parse("comparator[mode=subtract,powered=true]"),
        );
        let (north, east) = (P.offset(Dir::North), P.offset(Dir::East));
        let mut lv = level();
        lv.set_state_raw(north, near);
        lv.set_state_raw(east, stone());
        lv.set_state_raw(east.offset(Dir::East), beyond);
        lv.set_state_raw(P.offset(Dir::South), lamp());
        lv.set_state_raw(P.offset(Dir::Up), near);
        lv.update_neighbour_for_output_signal(P, LAMP);
        assert_eq!(
            events(&lv),
            [
                cu(north, near, LAMP),
                cu(east.offset(Dir::East), beyond, LAMP)
            ]
        );
        assert_eq!(probe_receivers(&lv), trace_receivers(&lv));
        // 記録は、受け手の口を呼ぶ直前。口の中で積んだ予約は、CU の後ろに並ぶ。最外でも、入れ子 (NC の中で積む) でも。
        for nested in [false, true] {
            let mut lv = level();
            let start = Pos::new(0, 5, 0);
            lv.set_state_raw(north, near);
            lv.rules.on_nc.insert(
                north,
                vec![Act::Schedule(
                    north,
                    block::COMPARATOR,
                    2,
                    TickPriority::Normal,
                )],
            );
            let mut expect = Vec::new();
            if nested {
                lv.rules.on_nc.insert(start, vec![Act::Cu(P, LAMP)]);
                lv.neighbor_changed(start, STONE, None);
                expect.push(nc(start, AIR, STONE));
            } else {
                lv.update_neighbour_for_output_signal(P, LAMP);
            }
            expect.push(cu(north, near, LAMP));
            expect.push(sched(
                north,
                block::COMPARATOR,
                2,
                TickPriority::Normal,
                true,
            ));
            assert_eq!(events(&lv), expect, "入れ子 {nested}");
        }
        // 届け先が無ければ、何も記録しない。
        let mut lv = level();
        for d in Dir::HORIZONTAL {
            lv.set_state_raw(P.offset(d), stone());
        }
        lv.update_neighbour_for_output_signal(P, STONE);
        assert_eq!(events(&lv), []);
    }

    // 予約 tick: 配った物を、位置・状態・優先度で記録する。種類が合わずに空振りした物は記録しない (V02 §4.6)。
    #[test]
    fn tick_records_delivered_ticks_only() {
        let mut lv = level();
        let (a, b) = (Pos::new(0, 0, 0), Pos::new(1, 0, 0));
        lv.set_state_raw(a, lit_lamp());
        lv.set_state_raw(b, lamp());
        lv.schedule_tick(a, LAMP, 1, TickPriority::High);
        // b にはランプがあるが、予約した種類はレバー。
        lv.schedule_tick(b, block::LEVER, 1, TickPriority::Normal);
        // 積んだ予約の 2 件は、ここでは見ない。
        assert_eq!(lv.take_trace().len(), 2);
        lv.tick();
        assert_eq!(
            lv.trace(),
            [Record {
                section: None,
                event: Event::Tick {
                    pos: a,
                    state: lit_lamp(),
                    priority: TickPriority::High
                }
            }]
        );
        assert_eq!(probe_receivers(&lv), trace_receivers(&lv));
    }

    // 積んだ予約: 積んだ瞬間の位置に並ぶ。
    // 予約 tick の口の中 (いちばん外) では、書き込みの連鎖が終わってから次の行が走るので、NC の間に並ぶ。
    // NC の受け手の口の中では、更新は積まれるだけなので (V04 §4.4)、先に頼んだ更新より前に並ぶ。
    #[test]
    fn sched_is_recorded_at_the_moment_it_is_scheduled() {
        let (a, b) = (Pos::new(20, 0, 0), Pos::new(40, 0, 0));
        let around = |pos: Pos| Dir::NC_ORDER.map(|d| nc(pos.offset(d), AIR, LAMP));
        let mut lv = level();
        lv.set_state_raw(a, lamp());
        lv.schedule_tick(a, LAMP, 1, TickPriority::Normal);
        lv.take_trace();
        lv.rules.on_tick.insert(
            a,
            vec![
                Act::UpdateNeighbors(a, LAMP),
                Act::Schedule(b, LAMP, 4, TickPriority::VeryHigh),
                Act::UpdateNeighbors(b, LAMP),
            ],
        );
        lv.tick();
        let mut expect = vec![Event::Tick {
            pos: a,
            state: lamp(),
            priority: TickPriority::Normal,
        }];
        expect.extend(around(a));
        expect.push(sched(b, LAMP, 4, TickPriority::VeryHigh, true));
        expect.extend(around(b));
        assert_eq!(events(&lv), expect);

        let mut lv = level();
        lv.rules.on_nc.insert(
            P,
            vec![
                Act::UpdateNeighbors(a, LAMP),
                Act::Schedule(b, LAMP, 4, TickPriority::Normal),
            ],
        );
        lv.neighbor_changed(P, STONE, None);
        let mut expect = vec![
            nc(P, AIR, STONE),
            sched(b, LAMP, 4, TickPriority::Normal, true),
        ];
        expect.extend(around(a));
        assert_eq!(events(&lv), expect);
    }

    // 積んだ予約: 重複で捨てた物も 1 件で、予約順のカウンターを 1 つ進める (V02 §3.6)。欄は呼び手が渡した物
    // (遅延は 0 や負もそのまま。種類は、その位置の今のブロックでなくてよい)。
    #[test]
    fn sched_records_dropped_duplicates_too() {
        let mut lv = level();
        // 発火 tick (ゲーム時刻 + 遅延) と遅延が違う値になるように、1 tick 進めておく。
        lv.tick();
        assert!(lv.schedule_tick(P, LAMP, 3, TickPriority::Normal));
        assert!(!lv.schedule_tick(P, LAMP, -1, TickPriority::ExtremelyHigh));
        assert!(lv.schedule_tick(P, block::LEVER, 0, TickPriority::Low));
        assert_eq!(
            events(&lv),
            [
                sched(P, LAMP, 3, TickPriority::Normal, true),
                sched(P, LAMP, -1, TickPriority::ExtremelyHigh, false),
                sched(P, block::LEVER, 0, TickPriority::Low, true),
            ]
        );
        assert_eq!(lv.sub_tick(), 3);
    }

    // ブロックイベント: 配った物を、位置・状態・A・B と、処理の関数の戻り値で記録する。空振りは記録しない。
    // 戻り値は後から書き足すが、列の位置は呼ぶ直前のまま (中で積んだ NC より前)。
    #[test]
    fn block_event_records_delivered_events_and_the_result() {
        let mut lv = level();
        let (a, b) = (Pos::new(0, 0, 0), Pos::new(1, 0, 0));
        lv.set_state_raw(a, lamp());
        lv.set_state_raw(b, lamp());
        lv.block_event(a, LAMP, 1, 2);
        lv.block_event(b, block::LEVER, 3, 4);
        lv.rules
            .on_event
            .insert(a, vec![Act::UpdateNeighbors(a, LAMP)]);
        lv.tick();
        let got = events(&lv);
        assert_eq!(got.len(), 7);
        assert_eq!(
            got[0],
            Event::BlockEvent {
                pos: a,
                state: lamp(),
                a: 1,
                b: 2,
                handled: true
            }
        );
        assert!(got[1..].iter().all(|e| e.kind() == Kind::Nc));
        assert_eq!(probe_receivers(&lv), trace_receivers(&lv));
    }

    // 入力: 入力の事象と、その連鎖の事象に区間の印を付ける。tick の相の事象は印を持たない。
    // 何もしなかった入力と、席だけの入力 (setblock) も、入力の事象として残る。
    #[test]
    fn inputs_mark_their_events_with_the_section() {
        let mut lv = level();
        let lever = Pos::new(0, 0, 0);
        lv.set_state_raw(lever, block::LEVER.default_state());
        lv.rules.on_use.insert(
            lever,
            vec![
                Act::UpdateNeighbors(lever, block::LEVER),
                Act::Schedule(lever, block::LEVER, 1, TickPriority::Normal),
            ],
        );
        lv.input(A, Input::Use { pos: lever });
        let setblock = Input::SetBlock {
            pos: P,
            state: stone(),
            strict: false,
        };
        lv.input(C, setblock);
        lv.input(B5, Input::Use { pos: lever });
        let records = lv.take_trace();
        assert_eq!(records.len(), 1 + 6 + 1 + 1 + 1);
        assert_eq!(
            records[0],
            Record {
                section: Some(A),
                event: Event::Input(Input::Use { pos: lever })
            }
        );
        assert!(records[1..8].iter().all(|r| r.section == Some(A)));
        assert_eq!(
            records[7].event,
            sched(lever, block::LEVER, 1, TickPriority::Normal, true)
        );
        assert_eq!(
            records[8],
            Record {
                section: Some(C),
                event: Event::Input(setblock)
            }
        );
        // 2 回目の「使う」は、仕込みを使い切ったので何もしない。それでも入力の事象は残る。
        assert_eq!(
            records[9],
            Record {
                section: Some(B5),
                event: Event::Input(Input::Use { pos: lever })
            }
        );
        // 入力の外 (tick の相) は印を持たない。
        lv.tick();
        assert_eq!(
            lv.trace(),
            [Record {
                section: None,
                event: Event::Tick {
                    pos: lever,
                    state: block::LEVER.default_state(),
                    priority: TickPriority::Normal
                }
            }]
        );
    }

    // 入れ子の更新 (V04 §4.4 の例) も、受け手を呼んだ順のとおりに並ぶ。Probe が見た受け手の列と 1 対 1 で同じ。
    #[test]
    fn nested_updates_are_recorded_in_the_order_they_run() {
        let mut lv = level();
        let w = P.offset(Dir::West);
        lv.set_state_raw(w, lamp());
        lv.rules
            .on_nc
            .insert(w, vec![Act::Set(w, lit_lamp(), UpdateFlags::ALL)]);
        lv.update_neighbors_at(P, STONE, None);
        let receivers = trace_receivers(&lv);
        // P の西 → W の NC 6 件 → W の SU 6 件 → P の残り 5 件。
        assert_eq!(receivers.len(), 1 + 6 + 6 + 5);
        assert_eq!(receivers, probe_receivers(&lv));
        // W の NC の受け手は書き込みの前の状態 (ランプ)、W が出した NC の送り元は W の古いブロック (ランプ)。
        assert_eq!(
            events(&lv)[..2],
            [nc(w, lamp(), STONE), nc(w.offset(Dir::West), AIR, LAMP)]
        );
    }

    // 入力は入れ子にならない。入力の中で入力を始めると、debug の組み立てで止まる。
    #[cfg(debug_assertions)]
    #[test]
    #[should_panic(expected = "入力の中で入力を始めた")]
    fn nested_inputs_stop_in_debug_builds() {
        let mut lv = level();
        lv.trace.enter_input(A, Input::Use { pos: P });
        lv.trace.enter_input(C, Input::Break { pos: P });
    }

    // 取り出すと消える。取り出すまでは溜まる。
    #[test]
    fn take_trace_empties_the_record() {
        let mut lv = level();
        lv.neighbor_changed(P, STONE, None);
        lv.neighbor_changed(P, STONE, None);
        assert_eq!(lv.trace().len(), 2);
        assert_eq!(lv.take_trace().len(), 2);
        assert_eq!(lv.trace(), []);
    }

    // 正規の文。区間の印 (無ければ -)・種類・欄。ブロックと状態は名前で書く。
    #[test]
    fn canonical_text_of_each_kind() {
        let at = Pos::new(1, -2, 3);
        let none = |event| Record {
            section: None,
            event,
        };
        let records = [
            Record {
                section: Some(A),
                event: Event::Input(Input::Place {
                    pos: at,
                    state: lit_lamp(),
                }),
            },
            Record {
                section: Some(B5),
                event: Event::Input(Input::Break { pos: at }),
            },
            Record {
                section: Some(C),
                event: Event::Input(Input::SetBlock {
                    pos: at,
                    state: AIR,
                    strict: true,
                }),
            },
            Record {
                section: Some(B1),
                event: nc(at, lamp(), LAMP),
            },
            none(Event::Su {
                pos: at,
                state: AIR,
                dir: Dir::Up,
                src: P,
                src_state: stone(),
            }),
            none(cu(at, lit_lamp(), STONE)),
            none(Event::Tick {
                pos: at,
                state: lamp(),
                priority: TickPriority::VeryHigh,
            }),
            none(Event::BlockEvent {
                pos: at,
                state: lamp(),
                a: -1,
                b: 7,
                handled: false,
            }),
            none(sched(at, LAMP, -4, TickPriority::High, false)),
        ];
        assert_eq!(
            lines(&records),
            [
                "A input place 1,-2,3 redstone_lamp[lit=true]",
                "B5 input break 1,-2,3",
                "C input setblock 1,-2,3 air true",
                "B1 nc 1,-2,3 redstone_lamp[lit=false] redstone_lamp false",
                "- su 1,-2,3 air up 0,0,0 stone",
                "- cu 1,-2,3 redstone_lamp[lit=true] stone false",
                "- tick 1,-2,3 redstone_lamp[lit=false] -2",
                "- event 1,-2,3 redstone_lamp[lit=false] -1 7 false",
                "- sched 1,-2,3 redstone_lamp -4 -1 false",
            ]
        );
    }

    // ハッシュは FNV-1a (64 ビット)。公開の試験値 (「a」の 1 字) と合う。空の列は初めの値。
    #[test]
    fn hash_is_fnv1a_64() {
        use core::fmt::Write;
        let mut h = Fnv(FNV_OFFSET);
        h.write_str("a").unwrap();
        assert_eq!(h.0, 0xaf63_dc4c_8601_ec8c);
        assert_eq!(
            Fingerprint::of(&[]),
            Fingerprint {
                hash: FNV_OFFSET,
                counts: [0; 8]
            }
        );
    }

    // 件数は種類ごと。並びは Kind の宣言の順。
    #[test]
    fn counts_are_per_kind() {
        let mut lv = level();
        let target = Pos::new(9, 0, 0);
        lv.set_state_raw(target, lamp());
        lv.set_state_raw(target.offset(Dir::East), block::COMPARATOR.default_state());
        lv.input(A, Input::Use { pos: P });
        lv.update_neighbors_at(P, STONE, None);
        lv.set_block(P, stone(), UpdateFlags::CLIENTS);
        lv.update_neighbour_for_output_signal(target, LAMP);
        lv.schedule_tick(target, LAMP, 1, TickPriority::Normal);
        lv.block_event(target, LAMP, 0, 0);
        lv.tick();
        let print = Fingerprint::of(lv.trace());
        // 予約を 1 件積んだので sched が 1。be を出す所はまだ無い。
        assert_eq!(print.counts, [6, 6, 1, 1, 1, 1, 1, 0]);
        for kind in Kind::ALL {
            let n = lv.trace().iter().filter(|r| r.event.kind() == kind).count();
            assert_eq!(print.count(kind) as usize, n, "{}", kind.name());
        }
    }

    // 順だけが違う列で、ハッシュが変わる。件数は変わらない。同じ列は、いつも同じハッシュ。
    #[test]
    fn hash_changes_when_only_the_order_changes() {
        let mut lv = level();
        lv.update_neighbors_at(P, STONE, None);
        lv.set_block(Pos::new(10, 0, 0), stone(), UpdateFlags::CLIENTS);
        let base = lv.take_trace();
        let print = Fingerprint::of(&base);
        assert_eq!(Fingerprint::of(&base), print);
        let swapped = |i: usize, j: usize| {
            let mut list = base.clone();
            list.swap(i, j);
            list
        };
        // NC の 6 方向の 2 つ (西と東・下と上・北と南ほか) を入れ替えた列。
        for (i, j) in [(0, 1), (2, 3), (4, 5), (0, 5), (1, 4)] {
            let other = Fingerprint::of(&swapped(i, j));
            assert_ne!(other.hash, print.hash, "NC の {i} と {j}");
            assert_eq!(other.counts, print.counts);
        }
        // SU の 2 つ・NC と SU を入れ替えた列。
        for (i, j) in [(6, 7), (10, 11), (5, 6), (0, 11)] {
            let other = Fingerprint::of(&swapped(i, j));
            assert_ne!(other.hash, print.hash, "{i} と {j}");
            assert_eq!(other.counts, print.counts);
        }
        // 区間の印だけが違う列 (連鎖を入力の外へ出した時)。
        let mut marked = base.clone();
        marked[3].section = Some(A);
        assert_ne!(Fingerprint::of(&marked).hash, print.hash);
        // 予約 tick の 2 つと、ブロックイベントの戻り値。
        let tick = |x| Record {
            section: None,
            event: Event::Tick {
                pos: Pos::new(x, 0, 0),
                state: lamp(),
                priority: TickPriority::Normal,
            },
        };
        assert_ne!(
            Fingerprint::of(&[tick(1), tick(2)]).hash,
            Fingerprint::of(&[tick(2), tick(1)]).hash
        );
        let event = |handled| Record {
            section: None,
            event: Event::BlockEvent {
                pos: P,
                state: lamp(),
                a: 0,
                b: 0,
                handled,
            },
        };
        assert_ne!(
            Fingerprint::of(&[event(true)]).hash,
            Fingerprint::of(&[event(false)]).hash
        );
    }
}
