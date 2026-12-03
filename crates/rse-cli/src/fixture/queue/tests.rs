use super::super::{Fixture, run_json};
use super::*;
use crate::golden;
use rse_engine::rse_core::TickPriority;
use rse_engine::rse_core::state::block;
use rse_engine::{Config, new_world};

/// 1 件の予約の JSON。
fn entry(pos: &str, kind: &str, delay: i64, priority: i64, order: i64) -> String {
    format!(r#"{{"pos":[{pos}],{kind},"delay":{delay},"priority":{priority},"order":{order}}}"#)
}

fn repeater(pos: &str, delay: i64, priority: i64, order: i64) -> String {
    entry(pos, r#""block":"repeater""#, delay, priority, order)
}

fn column(tick: i64, entries: &[String]) -> String {
    format!(r#"{{"tick":{tick},"entries":[{}]}}"#, entries.join(","))
}

/// redstone-sim#461 §1 の見本 1 (26.3 の実物)。queue と orderTotal は引数。
fn sample1(queue: &[String], total: &str) -> String {
    let floor: Vec<String> = (-17..=-13)
        .flat_map(|x| (-4..=-1).map(move |z| format!(r#"{{"pos":[{x},0,{z}],"block":"stone"}}"#)))
        .collect();
    format!(
        r#"{{"name":"s1","mcVersion":"26.3","ticks":34,"region":{{"from":[-17,0,-4],"to":[-13,1,-1]}},"blocks":[{},
        {{"pos":[-16,1,-3],"block":"lever[face=floor,facing=north,powered=false]"}},
        {{"pos":[-15,1,-3],"block":"repeater[delay=1,facing=west,locked=false,powered=false]"}},
        {{"pos":[-14,1,-3],"block":"repeater[delay=2,facing=south,locked=false,powered=false]"}},
        {{"pos":[-14,1,-2],"block":"lever[face=floor,facing=north,powered=false]"}}],
        "inputs":[{{"tick":4,"pos":[-16,1,-3],"action":"use"}},{{"tick":4,"pos":[-14,1,-2],"action":"use"}},{{"tick":5,"pos":[-16,1,-3],"action":"use"}}],
        "expect":[
        {{"tick":4,"changes":[{{"pos":[-14,1,-2],"block":"lever[face=floor,facing=north,powered=true]"}},{{"pos":[-16,1,-3],"block":"lever[face=floor,facing=north,powered=true]"}}]}},
        {{"tick":5,"changes":[{{"pos":[-16,1,-3],"block":"lever[face=floor,facing=north,powered=false]"}}]}},
        {{"tick":6,"changes":[{{"pos":[-14,1,-3],"block":"repeater[delay=2,facing=south,locked=true,powered=false]"}},{{"pos":[-15,1,-3],"block":"repeater[delay=1,facing=west,locked=false,powered=true]"}}]}},
        {{"tick":8,"changes":[{{"pos":[-14,1,-3],"block":"repeater[delay=2,facing=south,locked=false,powered=true]"}},{{"pos":[-15,1,-3],"block":"repeater[delay=1,facing=west,locked=false,powered=false]"}}]}}],
        "queue":[{}],"orderTotal":{total}}}"#,
        floor.join(","),
        queue.join(",")
    )
}

type Row = (i64, &'static str, i64, i64, i64);
const ROWS: [Row; 8] = [
    (4, "-15,1,-3", 2, -3, 0),
    (4, "-14,1,-3", 4, -1, 2),
    (5, "-15,1,-3", 1, -3, 0),
    (5, "-14,1,-3", 3, -1, 2),
    (6, "-15,1,-3", 2, -2, 4),
    (6, "-14,1,-3", 2, -1, 2),
    (7, "-15,1,-3", 1, -2, 4),
    (7, "-14,1,-3", 1, -1, 2),
];

/// 行を列にまとめた JSON。0 件の tick は書かない。
fn columns(rows: &[Row]) -> Vec<String> {
    let mut ticks: Vec<i64> = rows.iter().map(|r| r.0).collect();
    ticks.dedup();
    ticks
        .iter()
        .map(|t| {
            let of: Vec<String> = rows
                .iter()
                .filter(|r| r.0 == *t)
                .map(|r| repeater(r.1, r.2, r.3, r.4))
                .collect();
            column(*t, &of)
        })
        .collect()
}

fn text_of(json: &str) -> String {
    run_json(json).map_or_else(|e| e, |r| r.to_string())
}

const PASSED: &str = "s1: 一致 (tick 0〜34・1400 マス・予約 8 件・番号の合計 5)";

#[test]
fn sample_matches_and_the_written_order_does_not_matter() {
    assert_eq!(text_of(&sample1(&columns(&ROWS), "5")), PASSED);
    // 列の中の並びを逆にする。
    let mut back = ROWS;
    for pair in back.chunks_mut(2) {
        pair.reverse();
    }
    assert_eq!(text_of(&sample1(&columns(&back), "5")), PASSED);
    // 番号は基準を引いて比べる (撮ったままの番号でも同じ)。
    let raw = ROWS.map(|(t, p, d, pr, o)| (t, p, d, pr, o + 1000));
    assert_eq!(text_of(&sample1(&columns(&raw), "5")), PASSED);
    // 次の tick に番号を使う所 (tick 6 に積む番号 4) の手前で切る。番号 1 と 3 は tick 4 に重複で捨てられた (redstone-sim#461 §1) ので、
    // tick 5 までの合計は 4 (最後の tick の後に世界を進めてから合計を読むと 5 になる)。
    let mut cut = Fixture::parse(&sample1(&columns(&ROWS[..4]), "4")).unwrap();
    cut.ticks = 5;
    cut.expect.retain(|(t, _)| *t <= 5);
    assert_eq!(
        cut.run().unwrap().to_string(),
        "s1: 一致 (tick 0〜5・240 マス・予約 4 件・番号の合計 4)"
    );
    // 欄が無ければ比べない。
    let json = sample1(&[], "0").replace(r#""queue":[],"orderTotal":0"#, r#""skipReason":"x""#);
    assert_eq!(text_of(&json), "s1: 一致 (tick 0〜34・1400 マス)");
}

/// 素朴な比べ: 2 つの行の列を、(tick, y, z, x) の順に並べて違いの行を作る。
fn naive(want: &[Row], total: i64) -> String {
    let at = |p: &str| -> Vec<i32> { p.split(',').map(|n| n.parse().unwrap()).collect() };
    // 基準: 初めの列の最小の番号。
    let base = want
        .iter()
        .filter(|r| r.0 == want[0].0)
        .map(|r| r.4)
        .min()
        .unwrap();
    let mut keys: Vec<(i64, i32, i32, i32, &str)> = want
        .iter()
        .chain(&ROWS)
        .map(|r| {
            let p = at(r.1);
            (r.0, p[1], p[2], p[0], r.1)
        })
        .collect();
    keys.sort();
    keys.dedup();
    let show = |row: Option<&Row>, base: i64| {
        row.map_or("なし".to_owned(), |r| {
            format!("残り {}・優先度 {}・番号 {}", r.2, r.3, r.4 - base)
        })
    };
    let mut lines = Vec::new();
    for (t, _, _, _, p) in keys {
        let of = |rows: &[Row]| rows.iter().find(|r| r.0 == t && r.1 == p).copied();
        let (a, b) = (show(of(want).as_ref(), base), show(of(&ROWS).as_ref(), 0));
        if a != b {
            lines.push(format!(
                "\n  tick {t} の予約 ({}) repeater: 期待 {a} / 実際 {b}",
                p.replace(',', ", ")
            ));
        }
    }
    let wrong = if lines.is_empty() {
        String::new()
    } else {
        format!("・合わない予約 {} 件", lines.len())
    };
    let (mark, last) = if total == 5 {
        ("", String::new())
    } else {
        (
            "・番号の合計が違う",
            format!("\n  番号の合計: 期待 {total} / 実際 5"),
        )
    };
    format!(
        "s1: 不一致 0 マス・状態コード 0 件{wrong}{mark}{}{last}",
        lines.concat()
    )
}

// 1 か所だけ崩した物は、どれも落ち、文も素朴な比べと同じ。
#[test]
fn every_single_break_is_reported() {
    let mut broken: Vec<(Vec<Row>, i64)> = vec![(ROWS.to_vec(), 4), (ROWS.to_vec(), 6)];
    for i in 0..ROWS.len() {
        let (t, p, d, pr, o) = ROWS[i];
        let mut edits: Vec<Row> = vec![
            (t, p, d + 1, pr, o),
            (t, p, d, pr + 1, o),
            (t, p, d, pr, o + 1),
            (t, "-16,1,-3", d, pr, o),
            (t, "-15,1,-4", d, pr, o),
            (t, "-15,0,-3", d, pr, o),
        ];
        if d > 1 {
            edits.push((t, p, d - 1, pr, o));
        }
        if pr > -3 {
            edits.push((t, p, d, pr - 1, o));
        }
        if o > 0 {
            edits.push((t, p, d, pr, o - 1));
        }
        for edit in edits {
            let mut rows = ROWS.to_vec();
            rows[i] = edit;
            broken.push((rows, 5));
        }
        let mut rows = ROWS.to_vec();
        rows.remove(i);
        broken.push((rows, 5));
        // 余り 2 件 (行の並びが y・z・x の順であること)。
        let mut rows = ROWS.to_vec();
        rows.extend([
            (t, "-20,9,1", 1, 0, 9),
            (t, "5,9,-1", 1, 0, 10),
            (t, "9,-3,9", 1, 0, 11),
        ]);
        rows.sort_by_key(|r| r.0);
        broken.push((rows, 5));
        for extra in [(t, "-13,1,-1", 1, 0, 9), (9, p, d, pr, o)] {
            let mut rows = ROWS.to_vec();
            rows.push(extra);
            rows.sort_by_key(|r| r.0);
            broken.push((rows, 5));
        }
    }
    assert!(broken.len() > 80, "{}", broken.len());
    for (rows, total) in broken {
        assert_eq!(
            text_of(&sample1(&columns(&rows), &total.to_string())),
            naive(&rows, total),
            "{rows:?}"
        );
    }
}

// 読む所の断り。
#[test]
fn bad_queues_are_refused() {
    let good = repeater("0,1,0", 2, -1, 0);
    let with = |from: &str, to: &str| {
        assert!(good.contains(from), "{from}");
        format!("[{}]", column(1, &[good.replace(from, to)]))
    };
    let one = format!("[{}]", column(1, std::slice::from_ref(&good)));
    let two = |a: i64, b: i64| {
        format!(
            "[{},{}]",
            column(a, std::slice::from_ref(&good)),
            column(b, std::slice::from_ref(&good))
        )
    };
    let many = |ticks: &[i64]| {
        let of: Vec<String> = ticks
            .iter()
            .map(|t| column(*t, std::slice::from_ref(&good)))
            .collect();
        format!("[{}]", of.join(","))
    };
    let fields = |q: &str, t: &str| {
        let json = sample1(&[], "0");
        text_of(
            &json.replace(
                r#""queue":[],"orderTotal":0"#,
                &[q, t]
                    .iter()
                    .filter(|s| !s.is_empty())
                    .copied()
                    .collect::<Vec<_>>()
                    .join(","),
            ),
        )
    };
    let queue = |q: &str| fields(&format!(r#""queue":{q}"#), r#""orderTotal":9"#);
    assert_eq!(
        fields(r#""queue":[]"#, ""),
        "queue があるのに orderTotal が無い"
    );
    assert_eq!(
        fields("", r#""orderTotal":0"#),
        "orderTotal があるのに queue が無い"
    );
    for bad in [
        "-1",
        "-0",
        "1.0",
        "1e0",
        "null",
        r#""1""#,
        "9007199254740992",
        "18446744073709551616",
    ] {
        assert_eq!(
            fields(r#""queue":[]"#, &format!(r#""orderTotal":{bad}"#)),
            "欄 orderTotal が 0 以上の整数でない",
            "{bad}"
        );
    }
    assert!(
        fields(r#""queue":[]"#, r#""orderTotal":9007199254740991"#)
            .contains("番号の合計: 期待 9007199254740991 / 実際 5")
    );
    let negative = "queue に負の tick がある (初めの盤面に残る予約は、実行器が作れない)";
    let not_tick = "欄 tick が 0 以上の整数でない";
    for (q, want) in [
        ("null".to_owned(), "欄 queue が配列でない"),
        ("{}".to_owned(), "欄 queue が配列でない"),
        ("[null]".to_owned(), "queue の項目 がオブジェクトでない"),
        ("[{}]".to_owned(), "欄 tick が無い"),
        (r#"[{"tick":1}]"#.to_owned(), "欄 entries が無い"),
        (
            r#"[{"tick":1,"entries":{}}]"#.to_owned(),
            "欄 entries が配列でない",
        ),
        (
            r#"[{"tick":1,"entries":[]}]"#.to_owned(),
            "queue の tick 1 の entries が空 (0 件の tick は書かない)",
        ),
        (r#"[{"tick":-1,"entries":[]}]"#.to_owned(), negative),
        (two(-1, 1), negative),
        (
            r#"[{"tick":-2147483648,"entries":[]}]"#.to_owned(),
            negative,
        ),
        (
            r#"[{"tick":-2147483649,"entries":[]}]"#.to_owned(),
            not_tick,
        ),
        (r#"[{"tick":-0,"entries":[]}]"#.to_owned(), not_tick),
        (r#"[{"tick":4294967296,"entries":[]}]"#.to_owned(), not_tick),
        (r#"[{"tick":1.0,"entries":[]}]"#.to_owned(), not_tick),
        (
            r#"[{"tick":1,"entries":[],"count":0}]"#.to_owned(),
            "queue の項目 に読まない欄がある: count",
        ),
        (two(3, 3), "queue の tick 3 が、前の 3 より大きくない"),
        (two(3, 2), ""),
        (
            r#"[{"tick":1,"entries":[1]}]"#.to_owned(),
            "queue の予約 がオブジェクトでない",
        ),
        (
            with(r#""order":0"#, r#""order":0,"name":1"#),
            "queue の予約 に読まない欄がある: name",
        ),
        (with("[0,1,0]", "[0,1]"), "欄 pos が整数 3 つの配列でない"),
        (
            with(r#""block":"repeater","#, ""),
            "queue の予約が block か fluid の一方だけを持っていない",
        ),
        (
            with(
                r#""block":"repeater""#,
                r#""block":"repeater","fluid":"water""#,
            ),
            "queue の予約が block か fluid の一方だけを持っていない",
        ),
        (with(r#""repeater""#, "1"), "欄 block が文字列でない"),
        (
            with(r#""block":"repeater""#, r#""fluid":1"#),
            "欄 fluid が文字列でない",
        ),
        (
            with(r#""block""#, r#""fluid""#),
            "queue に流体の予約がある: repeater",
        ),
        (
            with("repeater", "no_such_block"),
            "queue に状態表に無いブロック: no_such_block",
        ),
        (
            with("repeater", "minecraft:repeater"),
            "queue に状態表に無いブロック: minecraft:repeater",
        ),
        (
            with("repeater", "repeater[delay=2]"),
            "queue に状態表に無いブロック: repeater[delay=2]",
        ),
        (with("repeater", ""), "queue に状態表に無いブロック: "),
        (
            with(r#""delay":2"#, r#""delay":0"#),
            "欄 delay が 1 以上の整数でない",
        ),
        (
            with(r#""delay":2"#, r#""delay":2.0"#),
            "欄 delay が 1 以上の整数でない",
        ),
        (
            with(r#""delay":2"#, r#""delay":2147483648"#),
            "欄 delay が 1 以上の整数でない",
        ),
        (with(r#""delay":2,"#, ""), "欄 delay が無い"),
        (with(r#""pos":[0,1,0],"#, ""), "欄 pos が無い"),
        (with(r#""priority":-1,"#, ""), "欄 priority が無い"),
        (with(r#","order":0"#, ""), "欄 order が無い"),
        (
            with(r#""priority":-1"#, r#""priority":-4"#),
            "欄 priority が -3〜3 の整数でない",
        ),
        (
            with(r#""priority":-1"#, r#""priority":4"#),
            "欄 priority が -3〜3 の整数でない",
        ),
        (
            with(r#""priority":-1"#, r#""priority":-0"#),
            "欄 priority が -3〜3 の整数でない",
        ),
        (
            with(r#""order":0"#, r#""order":-1"#),
            "欄 order が 0 以上の整数でない",
        ),
        (
            with(r#""order":0"#, r#""order":9007199254740992"#),
            "欄 order が 0 以上の整数でない",
        ),
        (
            format!("[{}]", column(1, &[good.clone(), good.clone()])),
            "queue の tick 1 に、(0, 1, 0) の repeater の予約が 2 つある",
        ),
        (
            format!("[{}]", column(35, std::slice::from_ref(&good))),
            "queue の tick 35 が ticks (34) を超える",
        ),
        // 名前は全部集めて、出た順に 1 回ずつ。流体を先に断る。
        (
            format!(
                "[{}]",
                column(
                    1,
                    &[
                        with_kind(&good, r#""block":"no_such_block""#, 1),
                        with_kind(&good, r#""block":"another_unknown""#, 2),
                        with_kind(&good, r#""block":"no_such_block""#, 3)
                    ]
                )
            ),
            "queue に状態表に無いブロック: no_such_block, another_unknown",
        ),
        (
            format!(
                "[{}]",
                column(
                    1,
                    &[
                        with_kind(&good, r#""block":"no_such_block""#, 1),
                        with_kind(&good, r#""fluid":"water""#, 2),
                        with_kind(&good, r#""fluid":"lava""#, 3),
                        with_kind(&good, r#""fluid":"water""#, 4)
                    ]
                )
            ),
            "queue に流体の予約がある: water, lava",
        ),
        // 同じ位置の block と fluid は別の鍵。流体の文で断る。
        (
            format!(
                "[{}]",
                column(
                    1,
                    &[
                        with_kind(&good, r#""block":"water""#, 1),
                        with_kind(&good, r#""fluid":"water""#, 1)
                    ]
                )
            ),
            "queue に流体の予約がある: water",
        ),
        (
            format!(
                "[{}]",
                column(
                    1,
                    &[
                        with_kind(&good, r#""fluid":"water""#, 1),
                        with_kind(&good, r#""fluid":"water""#, 1)
                    ]
                )
            ),
            "queue の tick 1 に、(1, 1, 0) の water の予約が 2 つある",
        ),
        // 列が 3 つ・隣でない重なり・2 つ目の列の ticks 超え。
        (
            many(&[1, 2, 2]),
            "queue の tick 2 が、前の 2 より大きくない",
        ),
        (
            many(&[0, 2, 1]),
            "queue の tick 1 が、前の 2 より大きくない",
        ),
        (many(&[1, 35]), "queue の tick 35 が ticks (34) を超える"),
        (
            many(&[1, 35, 36]),
            "queue の tick 35 が ticks (34) を超える",
        ),
        (
            format!(
                "[{}]",
                column(
                    1,
                    &[good.clone(), repeater("1,1,0", 2, -1, 1), good.clone()]
                )
            ),
            "queue の tick 1 に、(0, 1, 0) の repeater の予約が 2 つある",
        ),
    ] {
        let want = if q == two(3, 2) {
            "queue の tick 2 が、前の 3 より大きくない"
        } else {
            want
        };
        assert_eq!(queue(&q), want, "{q}");
    }
    assert!(queue(&one).contains("合わない予約"));
}

fn with_kind(good: &str, kind: &str, x: i32) -> String {
    good.replace(r#""block":"repeater""#, kind)
        .replace("[0,1,0]", &format!("[{x},1,0]"))
}

// 回し始めのカウンター・基準・鍵 (同じマスの 2 種)・負の残り (期限切れ) を、世界を直に組んで見る。
#[test]
fn the_watch_reads_the_start_and_the_base() {
    let mut world = new_world(Config::default());
    let at = Pos::new(1, 2, 3);
    for _ in 0..3 {
        world.schedule_tick(at, block::REDSTONE_LAMP, 9, TickPriority::Normal);
    }
    let json = format!(
        "[{}]",
        column(
            0,
            &[
                entry("1,2,3", r#""block":"redstone_lamp""#, 9, 0, 0),
                repeater("1,2,3", 2, 3, 3)
            ]
        )
    );
    let root: Value =
        serde_json::from_str(&format!(r#"{{"queue":{json},"orderTotal":1}}"#)).unwrap();
    let queue = Queue::read(&root).unwrap().unwrap();
    let mut watch = Watch::new(&queue, &world);
    world.schedule_tick(at, block::REPEATER, 2, TickPriority::ExtremelyLow);
    watch.tick(0, &world);
    let report = watch.finish(&world);
    assert_eq!(
        report,
        QueueReport {
            compared: 2,
            wrong: vec![],
            // 回す前に積んだ予約 (番号 0) が残っている。
            base: -3,
            total: (1, 1)
        }
    );
    // 次の tick には列が無い (前の列を引き継がない)。
    let mut watch = Watch::new(&queue, &world);
    watch.tick(0, &world);
    world.tick();
    watch.tick(1, &world);
    let report = watch.finish(&world);
    assert_eq!(
        (report.compared, report.wrong.len(), report.total),
        (4, 2, (1, 0))
    );
    assert_eq!(
        report
            .wrong
            .iter()
            .map(|w| (w.tick, w.kind.as_str(), w.expect, w.actual.map(|d| d.delay)))
            .collect::<Vec<_>>(),
        [
            (1, "redstone_lamp", None, Some(8)),
            (1, "repeater", None, Some(1))
        ]
    );
}

// 残り遅延は、その時の時計から引く (tick の数からではない)。実行器では 2 つがいつも同じなので、世界を直に進めて見る。
#[test]
fn the_delay_is_read_from_the_clock() {
    let mut world = new_world(Config::default());
    for _ in 0..3 {
        world.tick();
    }
    let json = format!("[{}]", column(0, &[repeater("0,0,0", 2, 0, 0)]));
    let root: Value =
        serde_json::from_str(&format!(r#"{{"queue":{json},"orderTotal":1}}"#)).unwrap();
    let queue = Queue::read(&root).unwrap().unwrap();
    let mut watch = Watch::new(&queue, &world);
    world.schedule_tick(Pos::new(0, 0, 0), block::REPEATER, 2, TickPriority::Normal);
    watch.tick(0, &world);
    assert_eq!(
        watch.finish(&world),
        QueueReport {
            compared: 1,
            wrong: vec![],
            base: 0,
            total: (1, 1)
        }
    );
}

// 最初の列が tick 0 でない時も、基準はその列から取る。期限切れ (残り 0 以下) も実際の列に入る。
#[test]
fn the_base_comes_from_the_first_column() {
    let mut world = new_world(Config::default());
    let (a, b) = (Pos::new(0, 0, 0), Pos::new(0, 0, 1));
    world.schedule_tick(a, block::REDSTONE_LAMP, 1, TickPriority::Normal);
    world.tick();
    let json = format!(
        "[{}]",
        column(1, &[repeater("0,0,0", 3, 0, 5), repeater("0,0,1", 1, 0, 6)])
    );
    let root: Value =
        serde_json::from_str(&format!(r#"{{"queue":{json},"orderTotal":2}}"#)).unwrap();
    let queue = Queue::read(&root).unwrap().unwrap();
    let mut watch = Watch::new(&queue, &world);
    watch.tick(0, &world);
    world.schedule_tick(a, block::REPEATER, 3, TickPriority::Normal);
    world.schedule_tick(b, block::REPEATER, -2, TickPriority::Normal);
    world.schedule_tick(Pos::new(0, 0, 2), block::REPEATER, 0, TickPriority::Normal);
    watch.tick(1, &world);
    let report = watch.finish(&world);
    let due = |delay, order| {
        Some(Due {
            delay,
            priority: 0,
            order,
        })
    };
    let wrong = Wrong {
        tick: 1,
        pos: b,
        kind: "repeater".to_owned(),
        expect: due(1, 1),
        actual: due(-2, 1),
    };
    let zero = Wrong {
        tick: 1,
        pos: Pos::new(0, 0, 2),
        kind: "repeater".to_owned(),
        expect: None,
        actual: due(0, 2),
    };
    assert_eq!(
        report,
        QueueReport {
            compared: 3,
            wrong: vec![wrong, zero],
            base: 0,
            total: (2, 3)
        }
    );
}

// 列が空になってから、また積まれても、基準は動かさず、比べるのもやめない。
#[test]
fn the_base_stays_after_an_empty_column() {
    let mut world = new_world(Config::default());
    let at = Pos::new(0, 0, 0);
    let json = format!(
        "[{},{}]",
        column(0, &[repeater("0,0,0", 1, 0, 0)]),
        column(2, &[repeater("0,0,0", 2, 0, 1)])
    );
    let root: Value =
        serde_json::from_str(&format!(r#"{{"queue":{json},"orderTotal":2}}"#)).unwrap();
    let queue = Queue::read(&root).unwrap().unwrap();
    let mut watch = Watch::new(&queue, &world);
    world.schedule_tick(at, block::REPEATER, 1, TickPriority::Normal);
    watch.tick(0, &world);
    world.tick();
    assert!(world.scheduled_ticks().is_empty());
    watch.tick(1, &world);
    world.tick();
    world.schedule_tick(at, block::REPEATER, 2, TickPriority::Normal);
    watch.tick(2, &world);
    // 書いていない tick 3 の余りも見る。
    world.tick();
    watch.tick(3, &world);
    let report = watch.finish(&world);
    assert_eq!((report.compared, report.base, report.total), (3, 0, (2, 2)));
    assert_eq!(
        report.wrong,
        [Wrong {
            tick: 3,
            pos: at,
            kind: "repeater".to_owned(),
            expect: None,
            actual: Some(Due {
                delay: 1,
                priority: 0,
                order: 1
            }),
        }]
    );
}

// 世界の側の鍵の重なりと、期限切れ (残り 0 以下) は、畳まず・落とさずに出す。基準は畳む前の全部から取り、回し始めと違えば言う。
// wasm の試験も同じ字を見る。
#[test]
fn doubled_and_overdue_entries_are_reported() {
    let want = column(
        0,
        &[
            entry("1,2,3", r#""block":"redstone_lamp""#, 4, 0, 0),
            repeater("3,2,3", 5, 0, 5),
        ],
    );
    let root: Value =
        serde_json::from_str(&format!(r#"{{"queue":[{want}],"orderTotal":4}}"#)).unwrap();
    let queue = Queue::read(&root).unwrap().unwrap();
    let mut world = new_world(Config::default());
    for _ in 0..9 {
        world.schedule_tick(Pos::new(0, 0, 0), block::REPEATER, 1, TickPriority::Normal);
    }
    let mut watch = Watch::new(&queue, &world);
    let at = |x: i32, kind, trigger: i64, sub: i64| ScheduledTick {
        kind,
        pos: Pos::new(x, 2, 3),
        trigger,
        priority: TickPriority::Normal,
        sub,
    };
    let lamp = block::REDSTONE_LAMP;
    let mut late = at(2, block::REPEATER, 100, 14);
    late.priority = TickPriority::ExtremelyLow;
    let list = [
        at(0, block::REPEATER, 98, 13),
        late,
        at(1, lamp, 104, 11),
        at(1, lamp, 104, 12),
        at(3, block::REPEATER, 105, 15),
        at(3, block::REPEATER, 105, 16),
        at(1, lamp, 108, 10),
        at(4, block::REPEATER, 2_147_483_747, 4_294_967_316),
    ];
    watch.compare(0, &list, 100);
    let report = crate::fixture::Report {
        name: "r".to_owned(),
        ticks: 0,
        ticked: 0,
        compared: 1,
        mismatches: vec![],
        statuses: vec![],
        places: vec![],
        queue: Some(watch.finish(&world)),
    };
    assert_eq!(report.to_string(), LISTED);
    assert_eq!(report.queue.unwrap().compared, 8);
}

const LISTED: &str = "r: 不一致 0 マス・状態コード 0 件・合わない予約 7 件・番号の基準が違う・番号の合計が違う\n  tick 0 の予約 (0, 2, 3) repeater: 期待 なし / 実際 残り -2・優先度 0・番号 3\n  tick 0 の予約 (1, 2, 3) redstone_lamp: 期待 残り 4・優先度 0・番号 0 / 実際 残り 4・優先度 0・番号 1\n  tick 0 の予約 (1, 2, 3) redstone_lamp: 期待 なし / 実際 残り 4・優先度 0・番号 2\n  tick 0 の予約 (1, 2, 3) redstone_lamp: 期待 なし / 実際 残り 8・優先度 0・番号 0\n  tick 0 の予約 (2, 2, 3) repeater: 期待 なし / 実際 残り 0・優先度 3・番号 4\n  tick 0 の予約 (3, 2, 3) repeater: 期待 なし / 実際 残り 5・優先度 0・番号 6\n  tick 0 の予約 (4, 2, 3) repeater: 期待 なし / 実際 残り 2147483647・優先度 0・番号 4294967306\n  番号の基準: 期待 0 / 実際 1\n  番号の合計: 期待 4 / 実際 0";

// 回す前に番号を使っていても、列が 1 度も出なければ、基準の違いは無い。
#[test]
fn no_column_means_no_base() {
    let mut world = new_world(Config::default());
    world.schedule_tick(Pos::new(0, 0, 0), block::REPEATER, 1, TickPriority::Normal);
    world.tick();
    assert!(world.scheduled_ticks().is_empty() && world.sub_tick() == 1);
    let queue = Queue::default();
    let mut watch = Watch::new(&queue, &world);
    watch.tick(0, &world);
    let report = watch.finish(&world);
    assert!(report.passed());
    assert_eq!(report, QueueReport::default());
}

// 比べても、世界は動かない (順序の指紋・状態の要約・報告の残りが、欄の無い物と同じ)。
#[test]
fn comparing_moves_nothing() {
    let with = Fixture::parse(&sample1(&columns(&ROWS), "5")).unwrap();
    let mut without = with.clone();
    without.queue = None;
    let rows = |f: &Fixture| format!("{:?}", golden::observe(f).unwrap());
    assert_eq!(rows(&with), rows(&without));
    let (a, b) = (with.run().unwrap(), without.run().unwrap());
    assert_eq!(
        (a.compared, a.mismatches, a.statuses, a.places),
        (b.compared, b.mismatches, b.statuses, b.places)
    );
    assert!(a.queue.is_some() && b.queue.is_none());
}

// 盤面・状態コード・予約・合計の違いは、この順に並ぶ。
#[test]
fn lines_follow_the_board() {
    let mut f = Fixture::parse(&sample1(&columns(&ROWS[1..]), "7")).unwrap();
    f.expect.retain(|(t, _)| *t != 8);
    let text = f.run().unwrap().to_string();
    let lines: Vec<&str> = text.lines().collect();
    assert_eq!(
        lines[0],
        "s1: 不一致 54 マス・状態コード 0 件・合わない予約 8 件・番号の合計が違う"
    );
    assert_eq!(
        lines[55],
        "  tick 4 の予約 (-15, 1, -3) repeater: 期待 なし / 実際 残り 2・優先度 -3・番号 0"
    );
    assert_eq!(*lines.last().unwrap(), "  番号の合計: 期待 7 / 実際 5");
    assert_eq!(lines.len(), 1 + 54 + 8 + 1);
}
