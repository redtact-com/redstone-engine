//! 手で書いた状態表 (縦切りの 5 種と、リピーター・ボタン 2 種)。
//!
//! 後の PR で、生成器 (19 §3.1 の「生成の手順」) の出力に置き換える。表の形 ([`BlockDef`]) は、欄を足す時の
//! ほかは変えない。足した欄は 1 つで、ダストの接続先の規則 (`wire`。#32) である。
//!
//! 書き方の決まり (V05 §3.2・§3.3):
//! - プロパティは**名前の辞書順**に並べる。状態の添字は、この順の混合基数で決まる。
//! - 値は実機の値の並びで書く。真偽は true → false、整数は昇順、face は floor → wall → ceiling、
//!   水平の向きは north → south → west → east (水平の反復の順 北・東・南・西 とは違う)。
//! - 既定の状態は、値の添字の列で書く (V05 §3.4 の表)。
//! - 面の支えは、縦切りの 5 種は V05 §4.7.5 の表のとおり (石とランプは 6 面 × 3 種とも支え、空気・レバー・ダストは支えない)。
//!   ボタンは、その表に無い。当たり判定が無い (V09 §3.6) ので、同じ節の求め方 (支えの形は当たり判定の形で、空なら
//!   どの面も空) で、18 個とも偽になる。
//!   リピーターの値は、答えのメモが develop に入るまで、印を付けて置いてある (下の `REPEATER_SUPPORT`)。
//! - ダストの接続先の規則は V06 §4.1 の表のとおり。上書きを持つのはダスト・リピーター・オブザーバーだけで、
//!   ほかは既定 (信号源なら、向きのある問い合わせに真)。

use crate::state::{Behavior, BlockDef, PropDef, SupportType, WireConnect, flag, support};
use rse_java::Dir;

const BOOL: &[&str] = &["true", "false"];
/// ダストの接続 (V06 §3.1)。
const WIRE_SIDE: &[&str] = &["up", "side", "none"];
const POWER: &[&str] = &[
    "0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12", "13", "14", "15",
];
const ATTACH_FACE: &[&str] = &["floor", "wall", "ceiling"];
const HORIZONTAL_FACING: &[&str] = &["north", "south", "west", "east"];
/// リピーターの遅延 (V07 §3.1)。
const DELAY: &[&str] = &["1", "2", "3", "4"];

/// 面に付く入力の素子 (レバーとボタン) のプロパティ。名前順に face・facing・powered (V09 §3.1)。
/// 2 つの素子で添字が同じことを、族の共通の関数 (rse-blocks-redstone の attached) が前提にする。
const ATTACHED_SWITCH: &[PropDef] = &[
    PropDef {
        name: "face",
        values: ATTACH_FACE,
    },
    PropDef {
        name: "facing",
        values: HORIZONTAL_FACING,
    },
    PropDef {
        name: "powered",
        values: BOOL,
    },
];

/// 当たり判定がちょうど 1 ブロックの、ふつうの立方体。既定の導体の判定で導体になる (V05 §4.4.1)。
const FULL_CUBE: u16 = flag::CONDUCTOR | flag::FULL_COLLISION | flag::SOLID;

/// リピーターの面の支え: 下面だけが 3 種とも支え、上面と側面の 4 つは支えない。
///
/// UNVERIFIED: 答えは来た (redstone-sim#448 の 4 問目)。値は 26.3 と同じで、64 状態のどれでも変わらない。
/// 答えのメモ (redstone-sim#450 の V07 §3.4) は、まだ develop に入っていない。入ったら、この印を外して、
/// 典拠を V07 §3.4・V05 §4.7.5 にする。ここの値は、V07 §3.3 の当たり判定の形 (16 × 2 × 16 の板。
/// 底に付いているとした) に、V05 §4.7.5 の求め方を当てて導いた。導き方も答えと合っている。
/// - 支えの形は当たり判定の形 (上書きするクラスの表に、ダイオードは無い)。
/// - 下面: 板が底の境界に全面で接するので、面の形は全面。FULL・CENTER・RIGID とも真。
/// - 上面: 板は高さ 2 で、上の境界に届かない。面の形は空で、3 種とも偽。
/// - 側面: 面の形は、下から高さ 2 の帯。全面でなく、中央の 2×2 (7〜9) も、外周の枠の上と左右も含まない。3 種とも偽。
///
/// 今の表でこの値を読むのは、ダストの足元と上り (上面と側面の FULL) と、レバーの取り付け (レバーに向いた面の FULL)
/// である (V05 §4.7.5 の「縦切りで支えを求める所」)。仮の値で真になるのは下面だけなので、結果に効くのは、
/// リピーターの真下に天井付けのレバーを付ける時だけである。
const REPEATER_SUPPORT: u32 = support::bit(Dir::Down, SupportType::Full)
    | support::bit(Dir::Down, SupportType::Center)
    | support::bit(Dir::Down, SupportType::Rigid);

/// ブロックの一覧。添字が BlockId になる。番号はエンジンの内部だけの物で、実機の ID とは合わせない (19 §3.1)。
pub const BLOCKS: [BlockDef; 8] = [
    // 空気。置き換えられる (V05 §4.7.1)。
    BlockDef {
        name: "air",
        props: &[],
        default: &[],
        behavior: Behavior::Inert,
        flags: flag::AIR | flag::REPLACEABLE,
        support: support::NONE,
        wire: WireConnect::Source,
    },
    // 石。導体の代表。
    BlockDef {
        name: "stone",
        props: &[],
        default: &[],
        behavior: Behavior::Inert,
        flags: FULL_CUBE,
        support: support::ALL,
        wire: WireConnect::Source,
    },
    // レバー。24 状態。既定は wall・north・false (V05 §3.4)。
    // 信号源 (V05 §4.3)。当たり判定が無いので非導体で、legacy solid も偽 (V05 §4.7.2)。
    BlockDef {
        name: "lever",
        props: ATTACHED_SWITCH,
        default: &[1, 0, 1],
        behavior: Behavior::Lever,
        flags: flag::SIGNAL_SOURCE,
        support: support::NONE,
        wire: WireConnect::Source,
    },
    // ダスト。1296 状態。既定は四方 none・power 0 (V05 §3.3 の例・V06 §3.1)。
    // 信号源の印は表では真。評価中だけ偽になる分は Rules.is_signal_source が受け持つ (V05 §7.2)。
    // ダストどうしは、評価中でも、斜めでも接続する (V06 §4.1)。
    BlockDef {
        name: "redstone_wire",
        props: &[
            PropDef {
                name: "east",
                values: WIRE_SIDE,
            },
            PropDef {
                name: "north",
                values: WIRE_SIDE,
            },
            PropDef {
                name: "power",
                values: POWER,
            },
            PropDef {
                name: "south",
                values: WIRE_SIDE,
            },
            PropDef {
                name: "west",
                values: WIRE_SIDE,
            },
        ],
        default: &[2, 2, 0, 2, 2],
        behavior: Behavior::Wire,
        flags: flag::SIGNAL_SOURCE,
        support: support::NONE,
        wire: WireConnect::Always,
    },
    // ランプ。2 状態。既定は lit=false (V05 §3.4)。導体の上書きの一覧 (V05 §4.4.2) に無いので導体。
    BlockDef {
        name: "redstone_lamp",
        props: &[PropDef {
            name: "lit",
            values: BOOL,
        }],
        default: &[1],
        behavior: Behavior::Lamp,
        flags: FULL_CUBE,
        support: support::ALL,
        wire: WireConnect::Source,
    },
    // リピーター。64 状態。既定は delay 1・north・false・false (V07 §3.1・V05 §3.4)。facing は入力の側 (V07 §2.1)。
    // 信号源 (powered によらない。V07 §4.1・V05 §4.3)。当たり判定が薄い板なので非導体で、legacy solid も偽
    // (V05 §4.4.1・§4.7.2)。BE は持たない (V07 §3.2)。ダストは前後の軸の 2 方向にだけ接続する (V07 §4.16)。
    // 振る舞いの腕 (族の crate) は、まだ無い。置く・使う・NC は UNIMPLEMENTED になる (docs/architecture.md §3)。
    BlockDef {
        name: "repeater",
        props: &[
            PropDef {
                name: "delay",
                values: DELAY,
            },
            PropDef {
                name: "facing",
                values: HORIZONTAL_FACING,
            },
            PropDef {
                name: "locked",
                values: BOOL,
            },
            PropDef {
                name: "powered",
                values: BOOL,
            },
        ],
        default: &[0, 0, 1, 1],
        behavior: Behavior::Repeater,
        flags: flag::SIGNAL_SOURCE,
        support: REPEATER_SUPPORT,
        wire: WireConnect::FacingAxis,
    },
    // 石のボタン。24 状態。プロパティと既定 (wall・north・false) はレバーと同じ (V09 §3.1・V05 §3.4)。
    // 信号源 (V05 §4.3)。当たり判定が無いので非導体で、面の支えも 18 個とも偽 (V09 §3.6・V05 §4.7.5)。
    // legacy solid も偽 (V05 §4.7.2)。押されたままでいる長さは 20 gt で、振る舞いの族が持つ (V09 §3.3・§3.4)。
    BlockDef {
        name: "stone_button",
        props: ATTACHED_SWITCH,
        default: &[1, 0, 1],
        behavior: Behavior::Button,
        flags: flag::SIGNAL_SOURCE,
        support: support::NONE,
        wire: WireConnect::Source,
    },
    // 樫のボタン。性質は石のボタンと同じで、押されたままでいる長さだけが 30 gt (木系。V09 §3.3・§3.4)。
    BlockDef {
        name: "oak_button",
        props: ATTACHED_SWITCH,
        default: &[1, 0, 1],
        behavior: Behavior::Button,
        flags: flag::SIGNAL_SOURCE,
        support: support::NONE,
        wire: WireConnect::Source,
    },
];
