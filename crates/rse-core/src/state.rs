//! 状態表: StateId・BlockId・性質のビット・混合基数 (V05・19 §3.1)。
//!
//! - 状態は [`StateId`] (u16) で持つ。エンジンの内部だけの番号で、実機の状態 ID とは合わせない
//!   (版でずれる。V05 §5 の 15)。番号はビルドの時に決まり、世界ごとに振らない。
//! - ブロックの同一性は [`BlockId`] で持つ。予約 tick とブロックイベントの照合 (V02 §4.6・V03 §4.3)、
//!   撤去フックの条件 (V04 §4.2)、近隣更新の送り元 (V04 §5.4) が同一性で決まる。
//! - ブロックの中の状態の添字は、名前順のプロパティの混合基数 (V05 §3.3)。
//!   プロパティの書き換えは桁の差し替えで済む。
//! - 性質は状態ごとの密な表で引く。ビットは別々に持ち、1 つに畳まない (19 §3.1)。
//!
//! 表の中身は [`crate::table`] にある。面の支えの列は [`support`] のビットで持つ (V05 §4.7.5)。
//! ダストの接続先の列は [`wire_connect`] のビットで持つ (V06 §4.1)。
//! 押し反応の列は、使う素子 (ピストン) が入る PR で足す (値は V05 §4.6.3 にある)。

use crate::table::BLOCKS;
use core::fmt;
use rse_java::Dir;

/// 性質のビット (状態ごと)。
pub mod flag {
    /// 導体 (V05 §4.4)。強い信号を受けて、周りの読み手に見せる。
    pub const CONDUCTOR: u16 = 1 << 0;
    /// 信号源の印 (V05 §2.1)。ダストが繋がるか・ダイオードの側面入力になるかを決める。
    pub const SIGNAL_SOURCE: u16 = 1 << 1;
    /// 当たり判定がちょうど 1 ブロック (V05 §4.4.1)。
    pub const FULL_COLLISION: u16 = 1 << 2;
    /// BlockEntity を持つ (V04 §4.2 の手順 6・10)。
    pub const HAS_BE: u16 = 1 << 3;
    /// 硬さが -1 (ピストンで動かない。V05 §3.6)。
    pub const UNBREAKABLE: u16 = 1 << 4;
    /// 置き換えられる (V05 §4.7.1)。
    pub const REPLACEABLE: u16 = 1 << 5;
    /// legacy solid (V05 §4.7.2)。
    pub const SOLID: u16 = 1 << 6;
    /// アナログ出力を持つ (V04 §4.1 の手順 8。コンパレーター更新を出す条件)。
    pub const ANALOG_OUTPUT: u16 = 1 << 7;
    /// 空気 (V04 §4.6。形状更新の結果が空気なら壊す)。
    pub const AIR: u16 = 1 << 8;

    /// 一覧 (ビットの番号の順)。状態表の JSON の書き出し (rse-cli) が名前を引く。
    pub const ALL: [(u16, &str); 9] = [
        (CONDUCTOR, "CONDUCTOR"),
        (SIGNAL_SOURCE, "SIGNAL_SOURCE"),
        (FULL_COLLISION, "FULL_COLLISION"),
        (HAS_BE, "HAS_BE"),
        (UNBREAKABLE, "UNBREAKABLE"),
        (REPLACEABLE, "REPLACEABLE"),
        (SOLID, "SOLID"),
        (ANALOG_OUTPUT, "ANALOG_OUTPUT"),
        (AIR, "AIR"),
    ];
}

/// 面の支えの種類 (V05 §4.7.4。SupportType)。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[repr(u8)]
pub enum SupportType {
    /// 面がすべて覆われる。ダストの足元・レバーの取り付け面が求める。
    Full = 0,
    /// 面の中央 2×2 ピクセルが覆われる。
    Center = 1,
    /// 面の外周 2 ピクセル幅が覆われる。
    Rigid = 2,
}

/// 面の支えのビット (状態ごと。V05 §4.7.5)。
///
/// 値は 1 状態につき 6 方向 × 3 種 = 18 個で、位置にも周りのブロックにも依らない。
/// ビットの番号は「種類 × 6 + 方向の宣言順の番号」。
/// 位置で変わる支え (開いたシュルカーボックス) は、その素子が入る時に関数を通す。
pub mod support {
    use super::SupportType;
    use rse_java::Dir;

    /// どの面も支えない (支えの形が空。当たり判定の無いブロック)。
    pub const NONE: u32 = 0;
    /// 6 面 × 3 種とも支える (支えの形が立方体)。
    pub const ALL: u32 = (1 << 18) - 1;

    /// 1 つの面・1 つの種類のビット。
    #[inline]
    pub const fn bit(dir: Dir, kind: SupportType) -> u32 {
        1 << (kind as u32 * 6 + dir.index() as u32)
    }
}

/// ダストの接続先になるかの規則 (V06 §4.1 の表。BlockBehaviour.shouldRedstoneWireConnectTo の既定と、上書きの 3 通り)。
///
/// ブロックごとに 1 つ選ぶ。状態ごとの答え ([`wire_connect`] のビット) は、ここと信号源の印と facing の値から、
/// ビルドの時に作る。ダストの族は、相手の種類を見ずに [`StateId::connects_to_wire`] で引く
/// (族どうしは依存しない。docs/architecture.md §2)。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum WireConnect {
    /// 既定: 信号源の印を持つ状態が、向きのある問い合わせにだけ真。
    Source,
    /// ダスト: いつも真。向きの無い問い合わせ (斜めの相手) にも真。
    Always,
    /// リピーター: 向きが facing と同じか、その逆の時だけ真 (前後の軸。V07 §4.16)。
    FacingAxis,
    /// オブザーバー: 向きが facing と同じ時だけ真 (ダストが背面の側にある)。
    Facing,
}

/// ダストの接続先のビット (状態ごと。V06 §4.1)。
///
/// 下の 6 ビットは、ダストから相手へ向かう方向 (宣言順の番号) ごとの答え。その上の 1 ビットが、向きの無い問い合わせの答え。
pub mod wire_connect {
    use super::WireConnect;
    use rse_java::Dir;

    /// 向きの無い問い合わせ (斜め上と斜め下の相手) に真。
    pub const NO_DIR: u8 = 1 << 6;
    /// 6 方向とも真。
    pub const ALL_DIRS: u8 = (1 << 6) - 1;

    /// 1 つの方向のビット。
    #[inline]
    pub const fn bit(dir: Dir) -> u8 {
        1 << dir.index()
    }

    /// 規則・信号源の印・facing の値から、1 状態のビットを作る。
    /// 向きを見る規則を、facing を持たないブロックに付けた表は、ビルドで落とす。
    pub const fn bits(rule: WireConnect, signal_source: bool, facing: Option<Dir>) -> u8 {
        match (rule, facing) {
            (WireConnect::Source, _) => {
                if signal_source {
                    ALL_DIRS
                } else {
                    0
                }
            }
            (WireConnect::Always, _) => ALL_DIRS | NO_DIR,
            (WireConnect::FacingAxis, Some(facing)) => bit(facing) | bit(facing.opposite()),
            (WireConnect::Facing, Some(facing)) => bit(facing),
            (WireConnect::FacingAxis | WireConnect::Facing, None) => {
                panic!("向きを見る接続の規則を、facing を持たないブロックに付けた")
            }
        }
    }
}

/// 振る舞いの種類。素子の関数は、これを match して振り分ける (19 §2.4・docs/architecture.md §3)。
///
/// 種類は全部ここに席として置く。腕の無い種類は、rse-engine が UNIMPLEMENTED を返す。
/// 並びは 19 §2.4 のモジュールの表 (メモの番号) に合わせた。素子の族を足す PR で、足りない種類を足す。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[repr(u8)]
pub enum Behavior {
    /// 振る舞いを持たない (材料と飾り)。
    Inert,
    // V06
    Wire,
    // V07
    Repeater,
    Comparator,
    // V08
    Torch,
    WallTorch,
    Observer,
    RedstoneBlock,
    // V09
    Lever,
    Button,
    PressurePlate,
    WeightedPressurePlate,
    TripwireHook,
    Tripwire,
    DaylightDetector,
    Target,
    Lectern,
    LightningRod,
    // V10
    SculkSensor,
    CalibratedSculkSensor,
    // V11
    Lamp,
    CopperBulb,
    NoteBlock,
    Door,
    Trapdoor,
    FenceGate,
    Bell,
    Tnt,
    Jukebox,
    CommandBlock,
    // V12
    Dispenser,
    Dropper,
    Crafter,
    // V13
    Piston,
    StickyPiston,
    PistonHead,
    MovingPiston,
    // V14
    Container,
    TrappedChest,
    Hopper,
    // V15
    Rail,
    PoweredRail,
    DetectorRail,
    ActivatorRail,
    // V16
    Fluid,
    BubbleColumn,
    FallingBlock,
}

impl Behavior {
    /// レール系か。撤去フックを呼ぶ条件が見る (V04 §4.2 の手順 7・§5.7)。
    #[inline]
    pub const fn is_rail(self) -> bool {
        matches!(
            self,
            Behavior::Rail
                | Behavior::PoweredRail
                | Behavior::DetectorRail
                | Behavior::ActivatorRail
        )
    }

    /// ダイオードか (V05 §4.1。DiodeBlock.isDiode)。リピーターの側面の入力は、ダイオードだけを読む (V07 §4.3)。
    #[inline]
    pub const fn is_diode(self) -> bool {
        matches!(self, Behavior::Repeater | Behavior::Comparator)
    }
}

/// プロパティ 1 つ。値は実機の値の並び (V05 §3.2)。
#[derive(Debug)]
pub struct PropDef {
    pub name: &'static str,
    pub values: &'static [&'static str],
}

/// ブロック 1 種。
#[derive(Debug)]
pub struct BlockDef {
    /// 名前 (名前空間なし)。
    pub name: &'static str,
    /// プロパティ。名前の辞書順 (V05 §3.3 の 1)。
    pub props: &'static [PropDef],
    /// 既定の状態 (プロパティごとの値の添字)。
    pub default: &'static [u8],
    pub behavior: Behavior,
    /// 性質のビット。今の表のブロックは状態によらない。状態で割れるブロックは、生成器が状態ごとの表を作る。
    pub flags: u16,
    /// 面の支えのビット ([`support`])。今の表のブロックは状態によらない (V05 §4.7.5 の表)。
    pub support: u32,
    /// ダストの接続先になるかの規則 (V06 §4.1)。状態ごとの答えは、facing の値と合わせてビルドの時に作る。
    pub wire: WireConnect,
}

/// ブロックの数。
pub const BLOCK_COUNT: usize = BLOCKS.len();

const fn count_states(def: &BlockDef) -> usize {
    let mut n = 1;
    let mut i = 0;
    while i < def.props.len() {
        n *= def.props[i].values.len();
        i += 1;
    }
    n
}

/// ブロックごとの最初の StateId。末尾は状態の総数。
const BASES: [u16; BLOCK_COUNT + 1] = {
    let mut out = [0u16; BLOCK_COUNT + 1];
    let mut i = 0;
    while i < BLOCK_COUNT {
        let next = out[i] as usize + count_states(&BLOCKS[i]);
        assert!(next <= u16::MAX as usize, "状態の総数が u16 を超えた");
        out[i + 1] = next as u16;
        i += 1;
    }
    out
};

/// 状態の総数。
pub const STATE_COUNT: usize = BASES[BLOCK_COUNT] as usize;

/// 状態 → ブロック。
static STATE_BLOCK: [u16; STATE_COUNT] = {
    let mut out = [0u16; STATE_COUNT];
    let mut b = 0;
    while b < BLOCK_COUNT {
        let mut s = BASES[b] as usize;
        while s < BASES[b + 1] as usize {
            out[s] = b as u16;
            s += 1;
        }
        b += 1;
    }
    out
};

/// 状態 → 性質のビット。
static STATE_FLAGS: [u16; STATE_COUNT] = {
    let mut out = [0u16; STATE_COUNT];
    let mut s = 0;
    while s < STATE_COUNT {
        out[s] = BLOCKS[STATE_BLOCK[s] as usize].flags;
        s += 1;
    }
    out
};

/// 状態 → 面の支えのビット。
static STATE_SUPPORT: [u32; STATE_COUNT] = {
    let mut out = [0u32; STATE_COUNT];
    let mut s = 0;
    while s < STATE_COUNT {
        out[s] = BLOCKS[STATE_BLOCK[s] as usize].support;
        s += 1;
    }
    out
};

const fn str_eq(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    let mut i = 0;
    while i < a.len() {
        if a[i] != b[i] {
            return false;
        }
        i += 1;
    }
    true
}

/// 方向の名前 (blockstate の値)。並びは宣言順 ([`Dir::ALL`])。
const DIR_NAMES: [&str; 6] = ["down", "up", "north", "south", "west", "east"];

/// ブロックの facing の桁。混合基数の中の重みと、値の添字ごとの方向。
/// 値の並びはプロパティごとに違う (V05 §3.2) ので、方向は値の名前から引いて持つ。
#[derive(Clone, Copy)]
struct FacingDigit {
    weight: usize,
    count: usize,
    /// 値の添字 → 方向。使うのは先頭の `count` 個。
    dirs: [Dir; 6],
}

impl FacingDigit {
    /// ブロックの facing の桁を求める。facing を持たないブロックは `None`。
    /// 名前を文字で比べるのはここだけで、ブロックにつき 1 回で済む。
    const fn of(def: &BlockDef) -> Option<FacingDigit> {
        // 末尾のプロパティが最下位の桁 (V05 §3.3 の 2)。
        let mut weight = 1;
        let mut p = def.props.len();
        while p > 0 {
            p -= 1;
            let prop = &def.props[p];
            if str_eq(prop.name, "facing") {
                let count = prop.values.len();
                assert!(count <= 6, "facing の値が 6 個を超えた");
                let mut dirs = [Dir::Down; 6];
                let mut v = 0;
                while v < count {
                    let mut d = 0;
                    while !str_eq(prop.values[v], DIR_NAMES[d]) {
                        d += 1;
                        assert!(d < DIR_NAMES.len(), "facing の値が方向の名前でない");
                    }
                    dirs[v] = Dir::ALL[d];
                    v += 1;
                }
                return Some(FacingDigit {
                    weight,
                    count,
                    dirs,
                });
            }
            weight *= prop.values.len();
        }
        None
    }

    /// ブロックの中の添字 `index` の状態の、facing の方向。割り算と表引きだけ。
    const fn dir(&self, index: usize) -> Dir {
        self.dirs[index / self.weight % self.count]
    }
}

/// 状態 → ダストの接続先のビット。
///
/// ブロックごとに回す。facing の桁はブロックにつき 1 回だけ求め、状態ごとには割り算と表引きだけにする
/// (表が大きくなっても、ビルドの時の計算が状態の数に比例するだけで済む)。
static STATE_WIRE: [u8; STATE_COUNT] = {
    let mut out = [0u8; STATE_COUNT];
    let mut b = 0;
    while b < BLOCK_COUNT {
        let def = &BLOCKS[b];
        let source = def.flags & flag::SIGNAL_SOURCE != 0;
        let digit = FacingDigit::of(def);
        let base = BASES[b] as usize;
        let count = BASES[b + 1] as usize - base;
        let mut i = 0;
        while i < count {
            let facing = match &digit {
                Some(digit) => Some(digit.dir(i)),
                None => None,
            };
            out[base + i] = wire_connect::bits(def.wire, source, facing);
            i += 1;
        }
        b += 1;
    }
    out
};

/// ブロックの同一性。名前ごとに 1 つ (19 §3.1)。
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug)]
pub struct BlockId(pub u16);

/// ブロックの状態。エンジンの内部だけの番号 (19 §3.1)。
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug)]
pub struct StateId(pub u16);

/// 表のブロックの BlockId (縦切りの 5 種と、リピーター・ボタン 2 種・コンパレーター・レッドストーンブロック)。
pub mod block {
    use super::BlockId;
    pub const AIR: BlockId = BlockId(0);
    pub const STONE: BlockId = BlockId(1);
    pub const LEVER: BlockId = BlockId(2);
    pub const REDSTONE_WIRE: BlockId = BlockId(3);
    pub const REDSTONE_LAMP: BlockId = BlockId(4);
    pub const REPEATER: BlockId = BlockId(5);
    pub const STONE_BUTTON: BlockId = BlockId(6);
    pub const OAK_BUTTON: BlockId = BlockId(7);
    pub const COMPARATOR: BlockId = BlockId(8);
    pub const REDSTONE_BLOCK: BlockId = BlockId(9);
}

impl BlockId {
    #[inline]
    pub fn def(self) -> &'static BlockDef {
        &BLOCKS[self.0 as usize]
    }

    /// 名前 (名前空間なし) から引く。先頭の `minecraft:` は読み飛ばす。
    pub fn by_name(name: &str) -> Option<BlockId> {
        let name = name.strip_prefix("minecraft:").unwrap_or(name);
        BLOCKS
            .iter()
            .position(|b| b.name == name)
            .map(|i| BlockId(i as u16))
    }

    #[inline]
    pub fn name(self) -> &'static str {
        self.def().name
    }

    #[inline]
    pub fn behavior(self) -> Behavior {
        self.def().behavior
    }

    /// 最初の状態 (全プロパティが最初の値)。
    #[inline]
    pub fn first_state(self) -> StateId {
        StateId(BASES[self.0 as usize])
    }

    #[inline]
    pub fn state_count(self) -> u16 {
        BASES[self.0 as usize + 1] - BASES[self.0 as usize]
    }

    /// 既定の状態 (V05 §3.3 の 4)。
    pub fn default_state(self) -> StateId {
        self.state_from_values(self.def().default)
    }

    /// プロパティの名前から、名前順の添字を引く。
    pub fn prop(self, name: &str) -> Option<usize> {
        self.def().props.iter().position(|p| p.name == name)
    }

    /// 値の添字の列 (名前順) から状態を作る。
    /// 添字は、先頭のプロパティを最上位の桁とする混合基数 (V05 §3.3 の 3)。
    pub fn state_from_values(self, values: &[u8]) -> StateId {
        let props = self.def().props;
        debug_assert_eq!(values.len(), props.len());
        let mut index: u16 = 0;
        for (p, v) in props.iter().zip(values) {
            debug_assert!((*v as usize) < p.values.len());
            index = index * p.values.len() as u16 + *v as u16;
        }
        StateId(BASES[self.0 as usize] + index)
    }
}

impl StateId {
    /// 空気。範囲外と、まだ何も置いていないマスの読みにも使う。
    pub const AIR: StateId = StateId(0);

    #[inline]
    pub fn block(self) -> BlockId {
        BlockId(STATE_BLOCK[self.0 as usize])
    }

    #[inline]
    pub fn flags(self) -> u16 {
        STATE_FLAGS[self.0 as usize]
    }

    #[inline]
    pub fn has(self, flag: u16) -> bool {
        self.flags() & flag != 0
    }

    #[inline]
    pub fn is_air(self) -> bool {
        self.has(flag::AIR)
    }

    /// 導体か (V05 §4.4)。位置で変わる導体 (開いたシュルカーボックス) は、その素子が入る時に関数を通す。
    #[inline]
    pub fn is_conductor(self) -> bool {
        self.has(flag::CONDUCTOR)
    }

    /// 面が支えになるか (V05 §4.7.5。BlockStateBase.isFaceSturdy)。
    /// `dir` は、この状態のブロックから見た面の方向 (上面なら上)。
    #[inline]
    pub fn is_face_sturdy(self, dir: Dir, kind: SupportType) -> bool {
        STATE_SUPPORT[self.0 as usize] & support::bit(dir, kind) != 0
    }

    /// ダストの接続先になるか (V06 §4.1。BlockBehaviour.shouldRedstoneWireConnectTo)。
    /// `dir` はダストから、この状態のブロックへ向かう方向。斜めの相手を調べる問い合わせは向き無し (`None`) で、
    /// 真になるのはダストだけ。
    ///
    /// 表の値で、世界を読まない。既定の規則が見る信号源の印も表の値である。信号源の印が評価中だけ偽になる
    /// ダスト (V05 §7.2) は「いつも真」の規則なので、評価中かどうかは答えに効かない。
    #[inline]
    pub fn connects_to_wire(self, dir: Option<Dir>) -> bool {
        let bit = match dir {
            Some(dir) => wire_connect::bit(dir),
            None => wire_connect::NO_DIR,
        };
        STATE_WIRE[self.0 as usize] & bit != 0
    }

    #[inline]
    pub fn behavior(self) -> Behavior {
        self.block().behavior()
    }

    /// ブロックの中の添字。
    #[inline]
    pub fn index_in_block(self) -> u16 {
        self.0 - BASES[STATE_BLOCK[self.0 as usize] as usize]
    }

    /// プロパティ `prop` (名前順の添字) の桁の重みと、値の個数。
    fn digit(self, prop: usize) -> (u16, u16) {
        let props = self.block().def().props;
        let weight: u16 = props[prop + 1..]
            .iter()
            .map(|p| p.values.len() as u16)
            .product();
        (weight, props[prop].values.len() as u16)
    }

    /// プロパティの値の添字を読む。
    pub fn value(self, prop: usize) -> u8 {
        let (weight, count) = self.digit(prop);
        (self.index_in_block() / weight % count) as u8
    }

    /// プロパティの値を差し替えた状態。桁の差し替えで求める (V05 §7.1)。
    pub fn with_value(self, prop: usize, value: u8) -> StateId {
        let (weight, count) = self.digit(prop);
        debug_assert!((value as u16) < count);
        let current = self.index_in_block() / weight % count;
        StateId(self.0 - current * weight + value as u16 * weight)
    }

    /// 値の並びで次の値へ進めた状態。末尾なら先頭へ戻る (V05 §3.2。StateHolder.cycle)。
    pub fn cycle(self, prop: usize) -> StateId {
        let (_, count) = self.digit(prop);
        self.with_value(prop, ((self.value(prop) as u16 + 1) % count) as u8)
    }

    /// プロパティの値の名前を読む。
    pub fn value_name(self, prop: usize) -> &'static str {
        self.block().def().props[prop].values[self.value(prop) as usize]
    }

    /// blockstate の文字列から引く。形は `名前` か `名前[k=v,k=v]`。
    /// 先頭の `minecraft:` は読み飛ばす。書いていないプロパティは既定の値になる。
    pub fn parse(text: &str) -> Result<StateId, ParseError> {
        let (name, rest) = match text.find('[') {
            Some(at) => (&text[..at], Some(&text[at + 1..])),
            None => (text, None),
        };
        let block = BlockId::by_name(name).ok_or(ParseError::UnknownBlock)?;
        let mut state = block.default_state();
        let Some(rest) = rest else {
            return Ok(state);
        };
        let body = rest.strip_suffix(']').ok_or(ParseError::Syntax)?;
        if body.is_empty() {
            return Ok(state);
        }
        for pair in body.split(',') {
            let (key, value) = pair.split_once('=').ok_or(ParseError::Syntax)?;
            let prop = block.prop(key.trim()).ok_or(ParseError::UnknownProperty)?;
            let value = value.trim();
            let at = block.def().props[prop]
                .values
                .iter()
                .position(|v| *v == value)
                .ok_or(ParseError::UnknownValue)?;
            state = state.with_value(prop, at as u8);
        }
        Ok(state)
    }
}

/// blockstate の文字列。プロパティは名前順で、全部書く (`redstone_lamp[lit=false]`)。
impl fmt::Display for StateId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let def = self.block().def();
        f.write_str(def.name)?;
        for (i, p) in def.props.iter().enumerate() {
            f.write_str(if i == 0 { "[" } else { "," })?;
            write!(f, "{}={}", p.name, self.value_name(i))?;
        }
        if !def.props.is_empty() {
            f.write_str("]")?;
        }
        Ok(())
    }
}

/// blockstate の文字列を引けなかった理由。未知の名前は断る (19 §3.1 の「未知」の段)。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum ParseError {
    /// 表に無いブロックの名前。
    UnknownBlock,
    /// そのブロックに無いプロパティ。
    UnknownProperty,
    /// そのプロパティに無い値。
    UnknownValue,
    /// 形が崩れている。
    Syntax,
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloc::string::ToString;

    #[test]
    fn blocks_in_fixed_order() {
        let names: Vec<&str> = BLOCKS.iter().map(|b| b.name).collect();
        assert_eq!(
            names,
            [
                "air",
                "stone",
                "lever",
                "redstone_wire",
                "redstone_lamp",
                "repeater",
                "stone_button",
                "oak_button",
                "comparator",
                "redstone_block"
            ]
        );
        assert_eq!(block::AIR.name(), "air");
        assert_eq!(block::STONE.name(), "stone");
        assert_eq!(block::LEVER.name(), "lever");
        assert_eq!(block::REDSTONE_WIRE.name(), "redstone_wire");
        assert_eq!(block::REDSTONE_LAMP.name(), "redstone_lamp");
        assert_eq!(block::REPEATER.name(), "repeater");
        assert_eq!(block::STONE_BUTTON.name(), "stone_button");
        assert_eq!(block::OAK_BUTTON.name(), "oak_button");
        assert_eq!(block::COMPARATOR.name(), "comparator");
        assert_eq!(block::REDSTONE_BLOCK.name(), "redstone_block");
        assert_eq!(StateId::AIR, block::AIR.default_state());
    }

    // 状態の数は V05 §3.4 の表のとおり。
    #[test]
    fn state_counts_match_notes() {
        assert_eq!(block::AIR.state_count(), 1);
        assert_eq!(block::STONE.state_count(), 1);
        assert_eq!(block::LEVER.state_count(), 24);
        assert_eq!(block::REDSTONE_WIRE.state_count(), 1296);
        assert_eq!(block::REDSTONE_LAMP.state_count(), 2);
        assert_eq!(block::REPEATER.state_count(), 64);
        assert_eq!(block::STONE_BUTTON.state_count(), 24);
        assert_eq!(block::OAK_BUTTON.state_count(), 24);
        assert_eq!(block::COMPARATOR.state_count(), 16);
        assert_eq!(block::REDSTONE_BLOCK.state_count(), 1);
        assert_eq!(STATE_COUNT, 1 + 1 + 24 + 1296 + 2 + 64 + 24 + 24 + 16 + 1);
    }

    // 番号は表の並びで決まる。行は末尾に足すので、前の行の番号は動かない (19 §3.1)。
    #[test]
    fn earlier_rows_keep_their_numbers() {
        let first = |b: BlockId| b.first_state().0;
        assert_eq!(
            [
                block::AIR,
                block::STONE,
                block::LEVER,
                block::REDSTONE_WIRE,
                block::REDSTONE_LAMP,
                block::REPEATER,
                block::STONE_BUTTON,
                block::OAK_BUTTON,
                block::COMPARATOR,
                block::REDSTONE_BLOCK
            ]
            .map(first),
            [0, 1, 2, 26, 1322, 1324, 1388, 1412, 1436, 1452]
        );
    }

    // 表の書き方の決まり: プロパティは名前の辞書順で、既定の値は範囲の内 (V05 §3.3 の 1)。
    #[test]
    fn table_is_well_formed() {
        for def in &BLOCKS {
            assert!(
                def.props.windows(2).all(|w| w[0].name < w[1].name),
                "{} のプロパティが名前順でない",
                def.name
            );
            assert_eq!(def.default.len(), def.props.len(), "{}", def.name);
            for (p, v) in def.props.iter().zip(def.default) {
                assert!((*v as usize) < p.values.len(), "{}.{}", def.name, p.name);
            }
        }
    }

    // V05 §3.3 の例: ダストの既定 (四方 none・power 0) の添字は
    // 2×432 + 2×144 + 0×9 + 2×3 + 2 = 1160。
    #[test]
    fn mixed_radix_matches_wire_example() {
        let wire = block::REDSTONE_WIRE;
        assert_eq!(wire.default_state().index_in_block(), 1160);
        // 名前が最後のプロパティが一番速く回る (V05 §3.3 の 2)。
        let first = wire.first_state();
        assert_eq!(
            first.to_string(),
            "redstone_wire[east=up,north=up,power=0,south=up,west=up]"
        );
        assert_eq!(
            StateId(first.0 + 1).to_string(),
            "redstone_wire[east=up,north=up,power=0,south=up,west=side]"
        );
        assert_eq!(
            StateId(first.0 + 3).to_string(),
            "redstone_wire[east=up,north=up,power=0,south=side,west=up]"
        );
        assert_eq!(
            StateId(first.0 + 9).to_string(),
            "redstone_wire[east=up,north=up,power=1,south=up,west=up]"
        );
        assert_eq!(
            StateId(first.0 + 144).to_string(),
            "redstone_wire[east=up,north=side,power=0,south=up,west=up]"
        );
        assert_eq!(
            StateId(first.0 + 432).to_string(),
            "redstone_wire[east=side,north=up,power=0,south=up,west=up]"
        );
    }

    // 既定の状態 (V05 §3.4): レバーは wall・north・false、ランプは lit=false。
    #[test]
    fn defaults_match_notes() {
        assert_eq!(
            block::LEVER.default_state().to_string(),
            "lever[face=wall,facing=north,powered=false]"
        );
        assert_eq!(block::LEVER.default_state().index_in_block(), 9);
        assert_eq!(
            block::REDSTONE_LAMP.default_state().to_string(),
            "redstone_lamp[lit=false]"
        );
        assert_eq!(
            block::REDSTONE_WIRE.default_state().to_string(),
            "redstone_wire[east=none,north=none,power=0,south=none,west=none]"
        );
        assert_eq!(StateId::AIR.to_string(), "air");
    }

    // ボタンの行 (V09 §3.1・V05 §3.4): プロパティはレバーと同じ face・facing・powered で、添字も同じ。
    // 既定は wall・north・false (添字 9)。振る舞いは石も樫も Button。
    #[test]
    fn button_rows_match_notes() {
        let names = |b: BlockId| -> Vec<&str> { b.def().props.iter().map(|p| p.name).collect() };
        for (button, name) in [
            (block::STONE_BUTTON, "stone_button"),
            (block::OAK_BUTTON, "oak_button"),
        ] {
            assert_eq!(names(button), ["face", "facing", "powered"]);
            assert_eq!(names(button), names(block::LEVER));
            for (p, q) in button.def().props.iter().zip(block::LEVER.def().props) {
                assert_eq!(p.values, q.values, "{name}.{}", p.name);
            }
            assert_eq!(
                button.default_state().to_string(),
                format!("{name}[face=wall,facing=north,powered=false]")
            );
            assert_eq!(button.default_state().index_in_block(), 9);
            assert_eq!(button.behavior(), Behavior::Button);
        }
    }

    // リピーターの行 (V07 §3.1・V05 §3.4): プロパティは名前順に delay・facing・locked・powered で 64 状態。
    // 既定は delay 1・north・false・false。添字は 0×16 + 0×4 + 1×2 + 1 = 3。
    #[test]
    fn repeater_row_matches_notes() {
        let repeater = block::REPEATER;
        let props: Vec<&str> = repeater.def().props.iter().map(|p| p.name).collect();
        assert_eq!(props, ["delay", "facing", "locked", "powered"]);
        assert_eq!(
            repeater.default_state().to_string(),
            "repeater[delay=1,facing=north,locked=false,powered=false]"
        );
        assert_eq!(repeater.default_state().index_in_block(), 3);
        assert_eq!(
            repeater.first_state().to_string(),
            "repeater[delay=1,facing=north,locked=true,powered=true]"
        );
        // 末尾の状態は、どのプロパティも最後の値。水平の向きの値の並びは北・南・西・東 (V05 §3.2)。
        assert_eq!(
            StateId(repeater.first_state().0 + 63).to_string(),
            "repeater[delay=4,facing=east,locked=false,powered=false]"
        );
        // 遅延の切り替えは 1 → 2 → 3 → 4 → 1 (V05 §3.2 の cycle)。
        let delay = repeater.prop("delay").unwrap();
        let mut state = repeater.default_state();
        let mut seen = Vec::new();
        for _ in 0..5 {
            seen.push(state.value_name(delay));
            state = state.cycle(delay);
        }
        assert_eq!(seen, ["1", "2", "3", "4", "1"]);
        assert_eq!(repeater.behavior(), Behavior::Repeater);
    }

    // コンパレーターの行 (V07 §3.1・V05 §3.4): プロパティは名前順に facing・mode・powered で 16 状態。
    // 既定は north・compare・false。添字は 0×4 + 0×2 + 1 = 1。
    #[test]
    fn comparator_row_matches_notes() {
        let comparator = block::COMPARATOR;
        let props: Vec<&str> = comparator.def().props.iter().map(|p| p.name).collect();
        assert_eq!(props, ["facing", "mode", "powered"]);
        assert_eq!(
            comparator.default_state().to_string(),
            "comparator[facing=north,mode=compare,powered=false]"
        );
        assert_eq!(comparator.default_state().index_in_block(), 1);
        // 16 状態の並び。名前が最後の powered が一番速く回る。水平の向きの値の並びは 北・南・西・東、真偽は true が先 (V05 §3.2)。
        let mut expect = Vec::new();
        for facing in ["north", "south", "west", "east"] {
            for mode in ["compare", "subtract"] {
                for powered in ["true", "false"] {
                    expect.push(format!(
                        "comparator[facing={facing},mode={mode},powered={powered}]"
                    ));
                }
            }
        }
        let names: Vec<String> = (0..comparator.state_count())
            .map(|i| StateId(comparator.first_state().0 + i).to_string())
            .collect();
        assert_eq!(names, expect);
        // モードの切り替えは 比較 → 減算 → 比較 (V05 §3.2 の cycle)。
        let mode = comparator.prop("mode").unwrap();
        let mut state = comparator.default_state();
        let mut seen = Vec::new();
        for _ in 0..3 {
            seen.push(state.value_name(mode));
            state = state.cycle(mode);
        }
        assert_eq!(seen, ["compare", "subtract", "compare"]);
        assert_eq!(comparator.behavior(), Behavior::Comparator);
    }

    // 全状態で、値を読む → 同じ値で作り直す、が元に戻る。差し替えはその桁だけを変える。
    #[test]
    fn digits_round_trip_for_every_state() {
        for s in 0..STATE_COUNT as u16 {
            let state = StateId(s);
            let block = state.block();
            let props = block.def().props;
            let values: Vec<u8> = (0..props.len()).map(|i| state.value(i)).collect();
            assert_eq!(block.state_from_values(&values), state);
            for (i, p) in props.iter().enumerate() {
                for v in 0..p.values.len() as u8 {
                    let changed = state.with_value(i, v);
                    assert_eq!(changed.block(), block);
                    for (j, before) in values.iter().enumerate() {
                        let expect = if i == j { v } else { *before };
                        assert_eq!(changed.value(j), expect);
                    }
                }
            }
        }
    }

    // 全状態で、文字列にして読み直すと元に戻る。
    #[test]
    fn display_and_parse_round_trip() {
        for s in 0..STATE_COUNT as u16 {
            let state = StateId(s);
            assert_eq!(StateId::parse(&state.to_string()), Ok(state));
        }
    }

    #[test]
    fn parse_accepts_namespace_and_partial_props() {
        let lamp = block::REDSTONE_LAMP;
        let lit = lamp.prop("lit").unwrap();
        assert_eq!(
            StateId::parse("minecraft:redstone_lamp[lit=true]"),
            Ok(lamp.default_state().with_value(lit, 0))
        );
        assert_eq!(StateId::parse("redstone_lamp"), Ok(lamp.default_state()));
        assert_eq!(StateId::parse("redstone_lamp[]"), Ok(lamp.default_state()));
        // 書いていないプロパティは既定の値。
        let wire = StateId::parse("redstone_wire[power=15]").unwrap();
        assert_eq!(
            wire.to_string(),
            "redstone_wire[east=none,north=none,power=15,south=none,west=none]"
        );
    }

    #[test]
    fn parse_rejects_unknown() {
        // 実機に無い名前。素子や材料の行が増えても、表に入らない。
        assert_eq!(
            StateId::parse("no_such_block"),
            Err(ParseError::UnknownBlock)
        );
        assert_eq!(
            StateId::parse("redstone_lamp[power=1]"),
            Err(ParseError::UnknownProperty)
        );
        assert_eq!(
            StateId::parse("redstone_lamp[lit=maybe]"),
            Err(ParseError::UnknownValue)
        );
        assert_eq!(
            StateId::parse("redstone_lamp[lit=true"),
            Err(ParseError::Syntax)
        );
        assert_eq!(
            StateId::parse("redstone_lamp[lit]"),
            Err(ParseError::Syntax)
        );
    }

    // cycle は値の並びで次へ進み、末尾で先頭へ戻る (V05 §3.2)。真偽は true → false → true。
    #[test]
    fn cycle_follows_value_order() {
        let lever = block::LEVER.default_state();
        let powered = block::LEVER.prop("powered").unwrap();
        assert_eq!(lever.value_name(powered), "false");
        assert_eq!(lever.cycle(powered).value_name(powered), "true");
        assert_eq!(lever.cycle(powered).cycle(powered), lever);
        let wire = block::REDSTONE_WIRE.default_state();
        let power = block::REDSTONE_WIRE.prop("power").unwrap();
        assert_eq!(wire.with_value(power, 15).cycle(power), wire);
    }

    // 性質のビット (V05 §4.3・§4.4・§4.7)。
    #[test]
    fn flags_of_blocks() {
        let air = StateId::AIR;
        let stone = block::STONE.default_state();
        let lever = block::LEVER.default_state();
        let wire = block::REDSTONE_WIRE.default_state();
        let lamp = block::REDSTONE_LAMP.default_state();
        assert!(air.is_air() && air.has(flag::REPLACEABLE) && !air.is_conductor());
        assert!(stone.is_conductor() && stone.has(flag::SOLID) && !stone.has(flag::SIGNAL_SOURCE));
        assert!(!lever.is_conductor() && lever.has(flag::SIGNAL_SOURCE) && !lever.has(flag::SOLID));
        assert!(!wire.is_conductor() && wire.has(flag::SIGNAL_SOURCE) && !wire.has(flag::SOLID));
        assert!(lamp.is_conductor() && !lamp.has(flag::SIGNAL_SOURCE));
        for s in [air, stone, lever, wire, lamp] {
            assert!(!s.has(flag::HAS_BE) && !s.has(flag::ANALOG_OUTPUT));
        }
        assert_eq!(lever.behavior(), Behavior::Lever);
        assert_eq!(wire.behavior(), Behavior::Wire);
        assert_eq!(lamp.behavior(), Behavior::Lamp);
        assert_eq!(stone.behavior(), Behavior::Inert);
        // リピーターの 64 状態: 信号源 (powered によらない。V07 §4.1)。当たり判定は薄い板なので非導体で、
        // legacy solid も偽 (V05 §4.4.1・§4.7.2)。BE もアナログ出力も持たない。置き換えられない。
        let repeater = block::REPEATER;
        for i in 0..repeater.state_count() {
            let state = StateId(repeater.first_state().0 + i);
            assert_eq!(state.flags(), flag::SIGNAL_SOURCE, "{state}");
        }
        // ボタンの 24 状態 × 2 種: 信号源 (powered によらない。V09 §3.6)。当たり判定が無いので非導体で、
        // legacy solid も偽 (V05 §4.7.2)。BE もアナログ出力も持たない。置き換えられない。
        for button in [block::STONE_BUTTON, block::OAK_BUTTON] {
            for i in 0..button.state_count() {
                let state = StateId(button.first_state().0 + i);
                assert_eq!(state.flags(), flag::SIGNAL_SOURCE, "{state}");
            }
        }
    }

    // コンパレーターの 16 状態の性質は、信号源 (powered によらない。V07 §4.1) と BE (V07 §3.2) だけ。当たり判定は薄い板なので
    // 非導体で、legacy solid も偽 (V05 §4.4.1・§4.7.2)。置き換えられず、アナログ出力も持たない。
    // 今の表で BE を持つのはコンパレーターだけ。
    #[test]
    fn comparator_flags_match_notes() {
        let mut seen = 0;
        for s in 0..STATE_COUNT as u16 {
            let state = StateId(s);
            let hit = state.block() == block::COMPARATOR;
            assert_eq!(state.has(flag::HAS_BE), hit, "{state}");
            if hit {
                assert_eq!(state.flags(), flag::SIGNAL_SOURCE | flag::HAS_BE, "{state}");
                seen += 1;
            }
        }
        assert_eq!(seen, 16);
    }

    // レッドストーンブロックの行 (V08 §3.1・§4.3.1): プロパティ無しの 1 状態。信号源で、当たり判定は 1 ブロックの立方体、legacy solid も真。
    // 導体ではない (登録で常に偽。V05 §4.4.2)。6 面 × 3 種とも支える。導体と支えが割れるのは、今の表ではこの行だけ。
    #[test]
    fn redstone_block_row_matches_notes() {
        let state = block::REDSTONE_BLOCK.default_state();
        assert_eq!(state.to_string(), "redstone_block");
        assert_eq!(state.behavior(), Behavior::RedstoneBlock);
        assert_eq!(
            state.flags(),
            flag::SIGNAL_SOURCE | flag::FULL_COLLISION | flag::SOLID
        );
        assert!(!state.is_conductor());
        for s in 0..STATE_COUNT as u16 {
            let other = StateId(s);
            let full = Dir::ALL
                .into_iter()
                .all(|d| other.is_face_sturdy(d, SupportType::Full));
            assert_eq!(full != other.is_conductor(), other == state, "{other}");
        }
    }

    // 一覧は 1 ビットずつで、番号の順に隙間なく並ぶ。表のどの状態の性質も、一覧のビットだけでできている。
    #[test]
    fn flag_list_covers_every_bit() {
        let bits: Vec<u16> = flag::ALL.iter().map(|(b, _)| *b).collect();
        assert_eq!(bits, (0..9).map(|n| 1u16 << n).collect::<Vec<_>>());
        let known = bits.iter().fold(0, |acc, b| acc | b);
        for s in 0..STATE_COUNT as u16 {
            assert_eq!(StateId(s).flags() & !known, 0);
        }
    }

    // 面の支え (V05 §4.7.5 の「縦切りの 5 種の値」)。
    // 石とランプは 6 面 × 3 種とも真。空気・レバー (24 状態)・ダスト (1296 状態)・ボタン (24 状態 × 2 種) は 18 個とも偽
    // (ボタンは当たり判定が無い。V09 §3.6)。
    // リピーター (64 状態) とコンパレーター (16 状態) は、どの状態でも、下面の 3 種だけが真 (V07 §3.4)。
    // レッドストーンブロックは、石と同じく 6 面 × 3 種とも真 (V08 §4.3.1)。
    #[test]
    fn face_support_of_blocks() {
        for s in 0..STATE_COUNT as u16 {
            let state = StateId(s);
            let block = state.block();
            for dir in Dir::ALL {
                let expect = match block {
                    block::STONE | block::REDSTONE_LAMP | block::REDSTONE_BLOCK => true,
                    block::REPEATER | block::COMPARATOR => dir == Dir::Down,
                    _ => false,
                };
                for kind in [SupportType::Full, SupportType::Center, SupportType::Rigid] {
                    assert_eq!(state.is_face_sturdy(dir, kind), expect, "{state} {dir:?}");
                }
            }
        }
        // ビットは 18 個で、重ならない。
        let mut seen = 0u32;
        for dir in Dir::ALL {
            for kind in [SupportType::Full, SupportType::Center, SupportType::Rigid] {
                assert_eq!(seen & support::bit(dir, kind), 0);
                seen |= support::bit(dir, kind);
            }
        }
        assert_eq!(seen, support::ALL);
    }

    // 接続先の規則からビットを作る (V06 §4.1 の表の 4 行)。
    #[test]
    fn wire_connect_bits_follow_the_rules() {
        use wire_connect::{ALL_DIRS, NO_DIR, bit, bits};
        // 既定: 信号源なら 6 方向。向き無しは偽。facing は見ない。
        for facing in [None, Some(Dir::North)] {
            assert_eq!(bits(WireConnect::Source, true, facing), ALL_DIRS);
            assert_eq!(bits(WireConnect::Source, false, facing), 0);
        }
        // ダスト: 信号源の印によらず、向き無しも真。
        for source in [true, false] {
            assert_eq!(bits(WireConnect::Always, source, None), ALL_DIRS | NO_DIR);
        }
        for facing in Dir::ALL {
            // リピーター: facing とその逆だけ。信号源の印は見ない。
            assert_eq!(
                bits(WireConnect::FacingAxis, true, Some(facing)),
                bit(facing) | bit(facing.opposite())
            );
            assert_eq!(
                bits(WireConnect::FacingAxis, false, Some(facing)),
                bits(WireConnect::FacingAxis, true, Some(facing))
            );
            // オブザーバー: facing だけ。
            assert_eq!(bits(WireConnect::Facing, true, Some(facing)), bit(facing));
        }
        // ビットは 7 個で、重ならない。
        let dirs = Dir::ALL.iter().fold(0, |acc, d| {
            assert_eq!(acc & bit(*d), 0);
            acc | bit(*d)
        });
        assert_eq!(dirs, ALL_DIRS);
        assert_eq!(ALL_DIRS & NO_DIR, 0);
    }

    // 行の規則は、振る舞いの種類から決まる (V06 §4.1 の表): ダストは「いつも」、リピーターは「前後の軸」、
    // オブザーバーは「facing だけ」、ほかは既定。行を足す時に、規則を付け忘れた・付け違えた表を落とす。
    #[test]
    fn wire_rule_follows_the_behavior() {
        for def in &BLOCKS {
            let expect = match def.behavior {
                Behavior::Wire => WireConnect::Always,
                Behavior::Repeater => WireConnect::FacingAxis,
                Behavior::Observer => WireConnect::Facing,
                _ => WireConnect::Source,
            };
            assert_eq!(def.wire, expect, "{}", def.name);
        }
    }

    // facing の桁: 値の名前から引いた方向が、名前のとおりである。リピーターの全状態で、状態の文字列の facing と比べる
    // (前後の軸のビットは北と南を入れ替えても同じなので、列の試験では名前と方向の対応が固まらない)。
    #[test]
    fn facing_digit_maps_names_to_directions() {
        let repeater = block::REPEATER;
        let facing = repeater.prop("facing").unwrap();
        let digit = FacingDigit::of(repeater.def()).unwrap();
        assert_eq!((digit.weight, digit.count), (4, 4));
        for i in 0..repeater.state_count() {
            let state = StateId(repeater.first_state().0 + i);
            let expect = match state.value_name(facing) {
                "north" => Dir::North,
                "south" => Dir::South,
                "west" => Dir::West,
                "east" => Dir::East,
                other => panic!("{other}"),
            };
            assert_eq!(digit.dir(i as usize), expect, "{state}");
        }
        // 名前の表は、方向の宣言順と同じ並び。
        assert_eq!(DIR_NAMES.len(), Dir::ALL.len());
        for (name, dir) in DIR_NAMES.iter().zip(Dir::ALL) {
            assert_eq!(*name, format!("{dir:?}").to_lowercase());
        }
        // レバーの facing も水平の 4 値。facing を持たないブロックには桁が無い。
        assert!(FacingDigit::of(block::LEVER.def()).is_some());
        assert!(FacingDigit::of(block::STONE.def()).is_none());
        assert!(FacingDigit::of(block::REDSTONE_WIRE.def()).is_none());
    }

    // 規則が既定か「いつも」の行 (縦切りの 5 種・ボタン 2 種・コンパレーター・レッドストーンブロック) の接続先は、列にする前の式のまま
    // (V06 §4.1): ダストはいつも真。ほかは、信号源の印を持ち、向きがある時だけ真。レバーとボタンとコンパレーターとレッドストーンブロックは
    // 6 方向とも真で (V09 §3.6・V07 §4.16・V08 §4.3.1)、空気・石・ランプはどれも偽。
    // 向きを見る規則の行 (リピーター・オブザーバー) は、この式に当たらないので外す。
    #[test]
    fn source_and_always_rules_keep_the_plain_formula() {
        let dirs = || Dir::ALL.into_iter().map(Some).chain([None]);
        let mut blocks = Vec::new();
        for s in 0..STATE_COUNT as u16 {
            let state = StateId(s);
            if !matches!(
                state.block().def().wire,
                WireConnect::Source | WireConnect::Always
            ) {
                continue;
            }
            if !blocks.contains(&state.block()) {
                blocks.push(state.block());
            }
            for dir in dirs() {
                let expect = state.block() == block::REDSTONE_WIRE
                    || (dir.is_some() && state.has(flag::SIGNAL_SOURCE));
                assert_eq!(state.connects_to_wire(dir), expect, "{state} {dir:?}");
            }
        }
        assert!(block::LEVER.default_state().connects_to_wire(Some(Dir::Up)));
        assert_eq!(
            blocks,
            [
                block::AIR,
                block::STONE,
                block::LEVER,
                block::REDSTONE_WIRE,
                block::REDSTONE_LAMP,
                block::STONE_BUTTON,
                block::OAK_BUTTON,
                block::COMPARATOR,
                block::REDSTONE_BLOCK
            ]
        );
        assert!(!block::LEVER.default_state().connects_to_wire(None));
        for button in [block::STONE_BUTTON, block::OAK_BUTTON] {
            assert!(button.default_state().connects_to_wire(Some(Dir::West)));
            assert!(!button.default_state().connects_to_wire(None));
        }
        assert!(
            !block::STONE
                .default_state()
                .connects_to_wire(Some(Dir::East))
        );
    }

    // リピーターの 64 状態のどれでも、接続するのは facing の軸の 2 方向だけ (V06 §4.1・V07 §4.16)。
    // 上下と向き無しは偽。delay・locked・powered は効かない。
    #[test]
    fn repeater_connects_to_wire_on_its_facing_axis_only() {
        let repeater = block::REPEATER;
        let facing = repeater.prop("facing").unwrap();
        let mut seen = 0;
        for i in 0..repeater.state_count() {
            let state = StateId(repeater.first_state().0 + i);
            let axis = match state.value_name(facing) {
                "north" | "south" => [Dir::North, Dir::South],
                "west" | "east" => [Dir::West, Dir::East],
                other => panic!("{other}"),
            };
            for dir in Dir::ALL {
                assert_eq!(
                    state.connects_to_wire(Some(dir)),
                    axis.contains(&dir),
                    "{state} {dir:?}"
                );
            }
            assert!(!state.connects_to_wire(None), "{state}");
            seen += 1;
        }
        assert_eq!(seen, 64);
    }

    // コンパレーターの 16 状態のどれでも、向きがあれば接続し (ダストが問う水平 4 面とも)、向き無し (斜めの相手) には接続しない
    // (V06 §4.1・V07 §4.16)。facing・mode・powered は効かない。
    #[test]
    fn comparator_connects_to_wire_on_every_side() {
        let comparator = block::COMPARATOR;
        for i in 0..comparator.state_count() {
            let state = StateId(comparator.first_state().0 + i);
            for dir in Dir::HORIZONTAL {
                assert!(state.connects_to_wire(Some(dir)), "{state} {dir:?}");
            }
            assert!(!state.connects_to_wire(None), "{state}");
        }
        assert_eq!(comparator.state_count(), 16);
    }

    #[test]
    fn rail_kinds() {
        assert!(Behavior::Rail.is_rail() && Behavior::DetectorRail.is_rail());
        assert!(!Behavior::Wire.is_rail() && !Behavior::Inert.is_rail());
    }

    // ダイオードはリピーターとコンパレーターだけ (V05 §4.1)。
    #[test]
    fn diode_kinds() {
        assert!(Behavior::Repeater.is_diode() && Behavior::Comparator.is_diode());
        assert!(!Behavior::Wire.is_diode() && !Behavior::Observer.is_diode());
        assert!(!Behavior::Torch.is_diode() && !Behavior::RedstoneBlock.is_diode());
    }
}
