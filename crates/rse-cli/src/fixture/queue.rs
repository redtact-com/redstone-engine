//! 予約の列: fixture の `queue` と `orderTotal` を読み、毎 tick、世界に残っている予約と比べる。
//!
//! 形と比べ方は redstone-sim の conformance/26.3/README.md「予約の列」(redstone-sim#461) のとおり。
//!
//! - `queue` が無ければ比べない。`[]` は「全 tick 0 件」。書いていない tick は 0 件で、前の tick の列を引き継がない。
//! - 列は expect と同じ境目 (tick t の相と、tick t の入力の後) の物。鍵 (位置, 種類) の集合で比べ、書いてある並びは見ない。
//! - 残り遅延は発火 tick − その時の gameTime。番号は、両側とも「初めて空でなくなった列の最小の番号」を引いて比べる。
//!   世界の側の基準は、回し始めのカウンターでもある (記録の側は redstone-sim の queueProblems が見る)。違えば合わないとする。
//! - `orderTotal` は、回し終えた予約順のカウンター − 回し始めの値。回し始めは、初めの盤面を組んだ後・tick 0 の入力の前に読む。
//! - 読むだけで、世界も変化の列も動かさない。
//!
//! wasm の実行器 (packages/engine-js/test/fixture.ts) も、同じ物を同じ文で断り、同じ行を書く。

use super::{Key, MAX_SAFE, field, key, list, only_known, pos_of, text};
use rse_engine::rse_core::state::{BlockId, StateId};
use rse_engine::rse_core::ticks::ScheduledTick;
use rse_engine::{Pos, World};
use serde_json::Value;
use std::collections::BTreeSet;
use std::collections::btree_map::{BTreeMap, Entry};
use std::fmt;

const COLUMN_KEYS: &[&str] = &["tick", "entries"];
const ENTRY_KEYS: &[&str] = &["pos", "block", "fluid", "delay", "priority", "order"];

/// 予約 1 件の値。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Due {
    /// 残り遅延。
    pub delay: i64,
    pub priority: i8,
    /// 予約順の番号。
    pub order: i64,
}

impl fmt::Display for Due {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "残り {}・優先度 {}・番号 {}",
            self.delay, self.priority, self.order
        )
    }
}

/// 1 tick の列。鍵は位置 (y・z・x の順) と、種類の名前。
pub type Column = BTreeMap<(Key, String), Due>;
/// 鍵の重なった 2 件目から。
type Doubled = Vec<((Key, String), Due)>;

/// 読んだ `queue` と `orderTotal`。
#[derive(Clone, PartialEq, Eq, Debug, Default)]
pub struct Queue {
    /// 列のある tick の昇順。
    pub columns: Vec<(u32, Column)>,
    pub total: i64,
}

/// 番号の基準: 列の中で最小の番号。空の列には無い。
fn base_of(column: &Column) -> Option<i64> {
    column.values().map(|due| due.order).min()
}

/// 世界に残っている予約の一覧 (キューの並び) を、列にする。番号は引く前の値。
/// 1 つの世界で鍵は重ならない (V02 §4.2) が、それも比べる規則なので、鍵ごとに一覧の 1 件目を列に入れ、
/// 重なった 2 件目からは別に返す (畳まない)。
fn column_of(ticks: &[ScheduledTick<BlockId>], now: i64) -> (Column, Doubled) {
    let (mut column, mut doubled) = (Column::new(), Doubled::new());
    for t in ticks {
        let due = Due {
            delay: t.trigger - now,
            priority: t.priority as i8,
            order: t.sub,
        };
        match column.entry((key(t.pos), t.kind.name().to_owned())) {
            Entry::Vacant(e) => _ = e.insert(due),
            Entry::Occupied(e) => doubled.push((e.key().clone(), due)),
        }
    }
    (column, doubled)
}

fn integer(
    value: &Value,
    name: &str,
    range: std::ops::RangeInclusive<i64>,
    what: &str,
) -> Result<i64, String> {
    field(value, name)?
        .as_i64()
        .filter(|n| range.contains(n))
        .ok_or(format!("欄 {name} が {what}でない"))
}

impl Queue {
    /// 最上位の `queue` と `orderTotal` (1 組) を読む。どちらも無ければ `None`。
    pub fn read(root: &Value) -> Result<Option<Queue>, String> {
        match (root.get("queue"), root.get("orderTotal")) {
            (None, None) => return Ok(None),
            (Some(_), None) => return Err("queue があるのに orderTotal が無い".to_owned()),
            (None, Some(_)) => return Err("orderTotal があるのに queue が無い".to_owned()),
            (Some(_), Some(_)) => {}
        }
        let mut columns: Vec<(u32, Column)> = Vec::new();
        let (mut unknown, mut fluids) = (Vec::new(), Vec::new());
        for item in list(root, "queue")? {
            only_known(item, "queue の項目", COLUMN_KEYS)?;
            let tick = integer(
                item,
                "tick",
                i32::MIN as i64..=u32::MAX as i64,
                "0 以上の整数",
            )?;
            if tick < 0 {
                return Err(
                    "queue に負の tick がある (初めの盤面に残る予約は、実行器が作れない)"
                        .to_owned(),
                );
            }
            let tick = tick as u32;
            if let Some((last, _)) = columns.last()
                && *last >= tick
            {
                return Err(format!(
                    "queue の tick {tick} が、前の {last} より大きくない"
                ));
            }
            let entries = list(item, "entries")?;
            if entries.is_empty() {
                return Err(format!(
                    "queue の tick {tick} の entries が空 (0 件の tick は書かない)"
                ));
            }
            let mut column = Column::new();
            // 重なりを見る鍵には、block か fluid かの別も入れる (同じ位置に block の water と fluid の water が並ぶのは正しい記録)。
            let mut seen = BTreeSet::new();
            for entry in entries {
                only_known(entry, "queue の予約", ENTRY_KEYS)?;
                let pos = pos_of(entry, "pos")?;
                let (block, fluid) = (entry.get("block"), entry.get("fluid"));
                if block.is_some() == fluid.is_some() {
                    return Err("queue の予約が block か fluid の一方だけを持っていない".to_owned());
                }
                let (kind, missing) = if block.is_some() {
                    let name = text(entry, "block")?;
                    // 名前だけ (名前空間もプロパティも無い形)。
                    let known = StateId::parse(&name).is_ok_and(|s| s.block().name() == name);
                    (name, (!known).then_some(&mut unknown))
                } else {
                    (text(entry, "fluid")?, Some(&mut fluids))
                };
                if let Some(names) = missing
                    && !names.contains(&kind)
                {
                    names.push(kind.clone());
                }
                let due = Due {
                    delay: integer(entry, "delay", 1..=i32::MAX as i64, "1 以上の整数")?,
                    priority: integer(entry, "priority", -3..=3, "-3〜3 の整数")? as i8,
                    order: integer(entry, "order", 0..=MAX_SAFE as i64, "0 以上の整数")?,
                };
                if !seen.insert((key(pos), block.is_some(), kind.clone())) {
                    return Err(format!(
                        "queue の tick {tick} に、({}, {}, {}) の {kind} の予約が 2 つある",
                        pos.x, pos.y, pos.z
                    ));
                }
                column.insert((key(pos), kind), due);
            }
            columns.push((tick, column));
        }
        if !fluids.is_empty() {
            return Err(format!("queue に流体の予約がある: {}", fluids.join(", ")));
        }
        if !unknown.is_empty() {
            return Err(format!(
                "queue に状態表に無いブロック: {}",
                unknown.join(", ")
            ));
        }
        let total = integer(root, "orderTotal", 0..=MAX_SAFE as i64, "0 以上の整数")?;
        Ok(Some(Queue { columns, total }))
    }
}

/// 1 件の違い。どちらかに無ければ `None`。
#[derive(Clone, PartialEq, Eq, Debug)]
pub struct Wrong {
    pub tick: u32,
    pub pos: Pos,
    pub kind: String,
    pub expect: Option<Due>,
    pub actual: Option<Due>,
}

/// 比べた結果。
#[derive(Clone, PartialEq, Eq, Debug, Default)]
pub struct QueueReport {
    /// 比べた予約の数 (世界の側の、全 tick の合計)。
    pub compared: usize,
    pub wrong: Vec<Wrong>,
    /// 世界の側の基準 − 回し始めのカウンター (記録の側は 0 と決まっている。列が 1 度も出なければ 0)。
    pub base: i64,
    /// 番号の合計 (期待, 実際)。
    pub total: (i64, i64),
}

impl QueueReport {
    pub fn passed(&self) -> bool {
        self.wrong.is_empty() && self.base == 0 && self.total.0 == self.total.1
    }
}

/// 回しながら比べる所。
pub struct Watch<'a> {
    queue: &'a Queue,
    start: i64,
    want_base: i64,
    got_base: Option<i64>,
    report: QueueReport,
}

impl<'a> Watch<'a> {
    /// 初めの盤面を組んだ後・tick 0 の入力の前に作る。
    pub fn new(queue: &'a Queue, world: &World) -> Watch<'a> {
        Watch {
            queue,
            start: world.sub_tick(),
            want_base: queue
                .columns
                .first()
                .and_then(|(_, c)| base_of(c))
                .unwrap_or(0),
            got_base: None,
            report: QueueReport::default(),
        }
    }

    /// 状態を読む時点で呼ぶ。
    pub fn tick(&mut self, tick: u32, world: &World) {
        self.compare(tick, &world.scheduled_ticks(), world.game_time());
    }

    /// 予約の一覧 (キューの並び: 発火 tick・優先度・番号) と、その時の gameTime を、書いてある列と比べる。
    fn compare(&mut self, tick: u32, ticks: &[ScheduledTick<BlockId>], now: i64) {
        // 基準は、畳む前の全部から取る。
        self.got_base = self.got_base.or(ticks.iter().map(|t| t.sub).min());
        let got_base = self.got_base.unwrap_or(0);
        let (got, doubled) = column_of(ticks, now);
        self.report.compared += ticks.len();
        let empty = Column::new();
        let want = self
            .queue
            .columns
            .iter()
            .find(|(t, _)| *t == tick)
            .map_or(&empty, |(_, c)| c);
        let shifted = |due: Option<&Due>, base: i64| {
            due.map(|d| Due {
                order: d.order - base,
                ..*d
            })
        };
        let keys: BTreeSet<_> = want.keys().chain(got.keys()).collect();
        for k in keys {
            let expect = shifted(want.get(k), self.want_base);
            let actual = shifted(got.get(k), got_base);
            let ((y, z, x), kind) = k;
            let wrong = |expect, actual| Wrong {
                tick,
                pos: Pos::new(*x, *y, *z),
                kind: kind.clone(),
                expect,
                actual,
            };
            if expect != actual {
                self.report.wrong.push(wrong(expect, actual));
            }
            for (_, due) in doubled.iter().filter(|(d, _)| d == k) {
                let due = shifted(Some(due), got_base);
                self.report.wrong.push(wrong(None, due));
            }
        }
    }

    /// 回し終えた所で呼ぶ。
    pub fn finish(mut self, world: &World) -> QueueReport {
        self.report.base = self.got_base.map_or(0, |base| base - self.start);
        self.report.total = (self.queue.total, world.sub_tick() - self.start);
        self.report
    }
}

#[cfg(test)]
mod tests;
