//! wasm の窓口 (C ABI。19 §2.5)。表と決まりは docs/wasm-abi.md にある。
//!
//! JS とは、素の C ABI の関数と線形メモリだけでやり取りする。wasm-bindgen を使わず、
//! wasm の import は 0 個にする。Node・ブラウザで同じに動く。
//!
//! | 関数 | 役 |
//! |---|---|
//! | `rse_abi_version` | 窓口の版 ([`ABI_VERSION`]) を返す (前からある) |
//! | `rse_scratch` | 作業領域を広げ、その先頭の番地を返す (19 §2.5 の 7 関数に足した物) |
//! | `rse_world_new`・`rse_world_free` | 世界を作る・捨てる。世界はハンドル (番号) で持つ |
//! | `rse_resolve` | blockstate の名前を StateId に解決する。文字列が境界を越えるのはここだけ |
//! | `rse_load` | マスの記録の列 ([`CellRec`]) を世界に置く |
//! | `rse_step` | n tick 進める |
//! | `rse_input` | tick の外の入力を 1 件入れる (使う・置く・壊す。区間の印つき。19 §4.1) |
//! | `rse_changes` | 前に取り出した後の正味の変化を、マスの記録の列で返す (19 §3.8) |
//! | `rse_game_time` | 世界のゲーム時刻 (L5 で進む時計。V01 §2.3) を返す (版 2 で足した) |
//! | `rse_scheduled_ticks` | 残っている予約の全部を、予約の記録の列 ([`TickRec`]) で返す (版 3 で足した) |
//! | `rse_state_summary` | 状態の要約 (rse-core の `Level::state_summary`) の値を書く (版 3 で足した) |
//!
//! 決まり:
//! - JS が書いてよい所は作業領域だけにする。ポインタの引数は、作業領域の内でなければ
//!   [`status::ARGUMENT`] を返し (番地を返す `rse_changes` と `rse_scheduled_ticks` は null を返し)、何も読み書きしない。
//!   JS の誤りでエンジンの値を壊さない。
//! - エラーは状態コード (ビットの集合) で返し、黙って捨てない。下の 16 ビットはエンジンの状態コード
//!   (rse-core の `Status`)、上の 16 ビットは窓口の状態コード ([`status`])。文は JS 側の表で引く。
//! - unsafe のブロックは scratch.rs だけに置く (作業領域の読み書き)。exports.rs は
//!   `#[unsafe(no_mangle)]` のために unsafe_code を許すが、unsafe のブロックは書かない
//!   (tools/ip-hygiene.test.ts が見張る)。
//! - std のまま組む。割り当て器 (std の dlmalloc) と、世界の表を持つ thread_local を std から借りる。
//!   no_std にすると、割り当て器を自分で書く (unsafe が増える) か外部の crate を足すことになる。
#![deny(unsafe_code)]
#![deny(
    clippy::undocumented_unsafe_blocks,
    clippy::multiple_unsafe_ops_per_block
)]

use rse_engine::rse_core::state::BlockId;
use rse_engine::rse_core::ticks::ScheduledTick;

mod exports;
mod registry;
mod scratch;

#[cfg(test)]
mod tests;

pub use exports::*;

// 配る版に trace を入れない (docs/architecture.md §3)。cargo の feature の合流で trace の入った rse-core が混ざると、
// ここで組めなくなる (`cargo test --workspace --features rse-cli/trace` や、trace を既定に入れた時)。
const _: () = assert!(
    !rse_engine::rse_core::TRACE,
    "配る版 (rse-wasm) に trace の feature を入れない"
);

/// 窓口の版。JS 側は読み込んだ wasm がこの版と合うかを確かめる。
/// 関数の形・記録の並び・状態コードのビット・種類 / 区間 / 型の番号 (`input_kind`・区間の印・`load_mode`)・
/// ハンドルの形を変えたら上げる。
///
/// - 1: 19 §2.5 の 7 関数と作業領域 (#9)。
/// - 2: 置く・壊すの入力 (`input_kind` の 2 と 3) と、時計を読む `rse_game_time` (#13)。
/// - 3: 世界を読むだけの `rse_scheduled_ticks` (予約の一覧) と `rse_state_summary` (状態の要約) (#58)。
pub const ABI_VERSION: u32 = 3;

/// マスの記録 (16 バイト)。読み込みの列 (`rse_load`) と変化の列 (`rse_changes`) で同じ形を使う。
///
/// 4 つとも 32 ビットの整数で、詰め物は無い。JS は `Int32Array` の窓で 4 つずつ読む。
/// `state` は StateId (u16) を 32 ビットに広げた物。
#[repr(C)]
#[derive(Clone, Copy, PartialEq, Eq, Debug, Default)]
pub struct CellRec {
    pub x: i32,
    pub y: i32,
    pub z: i32,
    pub state: u32,
}

const _: () = assert!(core::mem::size_of::<CellRec>() == 16);
const _: () = assert!(core::mem::align_of::<CellRec>() == 4);

/// 予約の記録 (36 バイト)。予約の一覧 (`rse_scheduled_ticks`) の 1 件で、予約 1 件 (V02 §3.1) が持つ物をそのまま運ぶ。
///
/// 9 つとも 32 ビットの整数で、詰め物は無い。JS は `Int32Array` の窓で 9 つずつ読む。64 ビットの 2 つは、下の 32 ビット (符号なし) と
/// 上の 32 ビット (符号つき) に割る (i64 の欄にすると 8 バイト揃えになり、窓がもう 1 つ要る)。
///
/// - `block`: 予約した種類。そのブロックの既定の StateId で渡す (境界を越える番号を StateId だけにする)。今そこにあるブロックとは限らない
///   (V02 §5.3・§5.6)。
/// - `priority`: 優先度の値 (−3〜3。V02 §3.2)。
/// - `trigger`: 発火するゲーム時刻 (絶対)。残り遅延にしないので、期限切れ (V02 §5.4) もそのまま見える。
/// - `order`: 予約順の番号 (V02 §3.6)。
#[repr(C)]
#[derive(Clone, Copy, PartialEq, Eq, Debug, Default)]
pub struct TickRec {
    pub x: i32,
    pub y: i32,
    pub z: i32,
    pub block: u32,
    pub priority: i32,
    pub trigger_lo: u32,
    pub trigger_hi: i32,
    pub order_lo: u32,
    pub order_hi: i32,
}

impl TickRec {
    /// 予約 1 件を記録に詰める。
    pub(crate) fn of(tick: &ScheduledTick<BlockId>) -> TickRec {
        TickRec {
            x: tick.pos.x,
            y: tick.pos.y,
            z: tick.pos.z,
            block: tick.kind.default_state().0 as u32,
            priority: tick.priority as i32,
            trigger_lo: tick.trigger as u32,
            trigger_hi: (tick.trigger >> 32) as i32,
            order_lo: tick.sub as u32,
            order_hi: (tick.sub >> 32) as i32,
        }
    }
}

const _: () = assert!(core::mem::size_of::<TickRec>() == 36);
const _: () = assert!(core::mem::align_of::<TickRec>() == 4);
// 欄の位置も境界を越えるので固定する (入れ替えると組めない)。
const _: () = {
    use core::mem::offset_of;
    assert!(offset_of!(TickRec, x) == 0 && offset_of!(TickRec, y) == 4);
    assert!(offset_of!(TickRec, z) == 8 && offset_of!(TickRec, block) == 12);
    assert!(offset_of!(TickRec, priority) == 16);
    assert!(offset_of!(TickRec, trigger_lo) == 20 && offset_of!(TickRec, trigger_hi) == 24);
    assert!(offset_of!(TickRec, order_lo) == 28 && offset_of!(TickRec, order_hi) == 32);
};

/// 窓口の状態コード (上の 16 ビット)。エンジンの状態コード (下の 16 ビット) とは重ならない。
pub mod status {
    /// 世界のハンドルが無い (作っていない・もう捨てた)。
    pub const HANDLE: u32 = 1 << 16;
    /// 引数が決まりの外 (ポインタが作業領域の外・揃っていない・種類や区間の番号が無い・StateId が表の外)。
    pub const ARGUMENT: u32 = 1 << 17;
    /// 置けない (高さの外・格子の枠の外)。
    pub const OUT_OF_WORLD: u32 = 1 << 18;
    /// 状態表に無いブロックの名前 (19 §11 の 5)。
    pub const UNKNOWN_BLOCK: u32 = 1 << 19;
    /// そのブロックに無いプロパティ。
    pub const UNKNOWN_PROPERTY: u32 = 1 << 20;
    /// そのプロパティに無い値。
    pub const UNKNOWN_VALUE: u32 = 1 << 21;
    /// 名前の形が崩れている (UTF-8 でない時も含む)。
    pub const SYNTAX: u32 = 1 << 22;

    /// 一覧 (ビットの番号の順)。JS 側の表と突き合わせるために使う。
    pub const ALL: [(u32, &str); 7] = [
        (HANDLE, "HANDLE"),
        (ARGUMENT, "ARGUMENT"),
        (OUT_OF_WORLD, "OUT_OF_WORLD"),
        (UNKNOWN_BLOCK, "UNKNOWN_BLOCK"),
        (UNKNOWN_PROPERTY, "UNKNOWN_PROPERTY"),
        (UNKNOWN_VALUE, "UNKNOWN_VALUE"),
        (SYNTAX, "SYNTAX"),
    ];
}

/// 読み込みの型 (`rse_load` の `mode`。19 §4.2)。
pub mod load_mode {
    /// そのまま: 更新を出さずに置く。fixture が使う。
    pub const SETTLED: u32 = 0;
    /// 組み直し: 置いてから全ブロックへ NC を配り、静かになるまで進める。席だけで、UNIMPLEMENTED を返す。
    pub const REBUILD: u32 = 1;
}

/// 入力の種類 (`rse_input` の `kind`)。
pub mod input_kind {
    /// 使う (右クリック)。`arg` は 0。
    pub const USE: u32 = 0;
    /// setblock。`arg` の下の 16 ビットが StateId、ビット 16 が strict。席だけで、UNIMPLEMENTED を返す。
    ///
    /// StateId 1 つでは、26.3 の /setblock の「明記したプロパティだけを使い、ほかは周りに合わせる」
    /// (V06 §4.14.1) を運べない。中身を作る PR で `arg` の形を直し、版を上げる。
    pub const SET_BLOCK: u32 = 1;
    /// 置く (プレイヤーの設置。V04 §4.13)。`arg` の下の 16 ビットが置く StateId で、上の 16 ビットは 0。
    /// StateId は置くブロックと、プレイヤーの操作で決まる値 (レバーとボタンの face と facing・リピーターの facing) を運ぶ。
    /// 周りで決まる値 (ダストの 4 方向と power・ランプの lit・リピーターの locked) と、レバーとボタンの powered (いつも偽。
    /// V09 §3.1・§4.1) と、リピーターの powered (いつも偽。V07 §4.13) と delay (いつも 1。26.3 の実機でも 1 だったが、
    /// メモにはまだ無い仮置き) は、エンジンが決めるので、何を渡しても同じ。
    pub const PLACE: u32 = 2;
    /// 壊す (プレイヤーの破壊。V04 §4.14)。`arg` は 0。
    pub const BREAK: u32 = 3;
}
