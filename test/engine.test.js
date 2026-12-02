// engine.js の記録（出来事）の扱いのテスト。node test/engine.test.js
const assert = require("assert");
const E = require("../engine.js");

const meta = {
  kinfre: { name: "金", short: "金", kind: "number", count: 1000, sec_new: 25, sec_review: 10, min_new: 10, max_new: 60 },
  kami: { name: "神", short: "神", kind: "number", count: 100, sec_new: 300, sec_review: 90, min_new: 1, max_new: 5, min_one: true },
  tv: { name: "TOEIC", short: "TOEIC", kind: "word", sec_new: 20, sec_review: 8 },
  my: { name: "自分", short: "自分", kind: "word", sec_new: 20, sec_review: 8 },
  sent: { name: "英作文", short: "英作文", kind: "speak", sec_new: 30, sec_review: 15 },
};
const tasks = [{ id: "words", title: "単語", minutes: 15, type: "deck", decks: { tv: 5, kinfre: null, my: 10 }, how: "" },
               { id: "listen", title: "リスニング", minutes: 15, type: "free", how: "" }];
const plan = { days: { "2026-12-02": { phase: "p1", tasks }, "2026-12-03": { phase: "p1", tasks } },
               after: Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((i) => [String(i), tasks])),
               phases: [{ id: "p1", name: "基礎", start: "2026-12-02", end: "2026-12-31", goal: "", milestone: "" }],
               tests: [{ date: "2027-02-14", label: "" }], join: "2027-04-01", notes: [], after_name: "続ける" };
const data = { decks: { meta, data: { tv: Array.from({ length: 20 }, (_, i) => [`w${i + 1}`, "", `意味${i + 1}`]) } },
               sent: { data: [["Hello there.", "", "こんにちは"]] }, dict: [["plan", "計画", 1]], plan };

let day = "2026-12-02";
const mk = (events) => new E.Engine(data, events || [], { today: () => day });
let n = 0;
function test(name, fn) { fn(); n++; console.log("✓", name); }

test("回答と押し直し（同じ rid は1回だけ）", () => {
  const e = mk();
  const r1 = e.apiAnswer({ book: "tv", num: 1, rating: 2, rid: "r1" });
  const r2 = e.apiAnswer({ book: "tv", num: 1, rating: 2, rid: "r1" });
  assert.strictEqual(r1.card.interval, 3);
  assert.ok(r2.duplicate);
  assert.strictEqual(e.answers.length, 1);
});

test("取り消し：直前の番号だけ。ほかの番号を指定すると断る", () => {
  const e = mk();
  e.apiAnswer({ book: "tv", num: 1, rating: 2 });
  e.apiAnswer({ book: "tv", num: 2, rating: 0 });
  assert.throws(() => e.apiUndo({ book: "tv", num: 1 }), /ほかの端末/);
  const u = e.apiUndo({ book: "tv", num: 2 });
  assert.strictEqual(u.item.card, null);
  assert.strictEqual(e.apiUndo({ book: "tv", num: 1 }).item.card, null);
  assert.throws(() => e.apiUndo({}), /取り消せる記録/);
});

test("2台の記録を混ぜても、時刻の順にたどって同じ状態になる", () => {
  const a = mk(), b = mk();
  const outA = [], outB = [];
  a.onEvent = (ev) => outA.push(ev);
  b.onEvent = (ev) => outB.push(ev);
  a.apiAnswer({ book: "tv", num: 1, rating: 2 });
  day = "2026-12-03";
  b.addEvents(outA);  // b が a の記録を受け取る
  b.apiAnswer({ book: "tv", num: 1, rating: 2 });
  a.addEvents(outB);
  assert.deepStrictEqual(a.cards.tv.get(1), b.cards.tv.get(1));
  assert.strictEqual(a.cards.tv.get(1).interval, 7);
  day = "2026-12-02";
});

test("完了は1日1回。取り消すとまた完了できる", () => {
  const e = mk();
  e.apiTaskDone({ task: "listen", minutes: 15 });
  assert.throws(() => e.apiTaskDone({ task: "listen", minutes: 15 }), /もう記録/);
  assert.strictEqual(e.apiToday().studied_minutes, 15);
  e.apiTaskUndo({ task: "listen" });
  assert.strictEqual(e.apiToday().studied_minutes, 0);
  e.apiTaskDone({ task: "listen", minutes: 10 });
  assert.strictEqual(e.apiToday().studied_minutes, 10);
});

test("自分の単語帳：消した語の番号と記録を引き継がない", () => {
  const e = mk();
  assert.strictEqual(e.apiMyAdd({ word: "alpha", meaning: "a" }).num, 1);
  e.apiAnswer({ book: "my", num: 1, rating: 2 });
  e.apiContent({ book: "my", num: 1 });  // 空にして消す
  assert.strictEqual(e.cards.my.has(1), false);
  assert.strictEqual(e.apiMyAdd({ word: "beta", meaning: "b" }).num, 2);
  assert.throws(() => e.apiMyAdd({ word: "BETA" }), /もう自分の単語帳/);
  const q = e.apiToday().tasks[0].queue.filter((x) => x.book === "my").map((x) => x.num);
  assert.deepStrictEqual(q, [2]);
});

test("CSV：自分の単語帳は追記、金フレは番号どおり", () => {
  const e = mk();
  assert.strictEqual(e.apiImport({ book: "my", csv: "word,meaning\nfoo,ふー\n\"a, b\",x\nfoo,y\n" }).imported, 2);
  assert.strictEqual(e.apiImport({ book: "kinfre", csv: "num,word\n3,abc\n" }).imported, 1);
  assert.strictEqual(e.content("kinfre", 3).word, "abc");
  assert.ok(e.exportCsv("my").includes('"a, b"'));
  assert.throws(() => e.apiImport({ book: "kinfre", csv: "num,word\n1001,x\n" }), /2行目/);
});

test("模試の削除、設定", () => {
  const e = mk();
  const id = e.apiTestAdd({ date: "2026-12-02", parts: { 2: [10, 25] }, listening: 300, reading: 250 }).id;
  assert.strictEqual(e.apiStats().tests[0].total, 550);
  e.apiTestDelete({ id });
  assert.strictEqual(e.apiStats().tests.length, 0);
  e.apiSettings({ test_date: "2027-02-14", target_score: 750 });
  assert.strictEqual(e.apiToday().days_left, 74);
  assert.throws(() => e.apiSettings({ daily_minutes: 0 }), /5〜600/);
});

test("計画の期間のあとは、曜日の形を使う", () => {
  day = "2027-06-01";
  const t = mk().apiToday();
  assert.strictEqual(t.phase.name, "続ける");
  day = "2026-12-02";
});

test("1件ずつ当てはめた状態と、全部たどり直した状態が同じ", () => {
  const e = mk();
  for (let i = 1; i <= 15; i++) e.apiAnswer({ book: "tv", num: (i % 6) + 1, rating: i % 4 });
  e.apiStudyAdd({ minutes: 5 });
  e.apiTestAdd({ date: "2026-12-02", total: 600 });
  e.apiMyAdd({ word: "gamma", meaning: "g" });
  const snap = (x) => JSON.stringify([[...x.cards.tv], x.answers.map((a) => a.isNew), x.study.length, x.tests.length, x.decks.my.count]);
  const before = snap(e);
  e.rebuild();
  assert.strictEqual(snap(e), before);
});

test("時計が戻っても、時刻は前より後になり、長さが伸び続けない", () => {
  const e = mk([{ id: "future", type: "study", ts: "2099-01-01T00:00:00.000", json: JSON.stringify({ d: "2026-12-02", m: 1 }) }]);
  for (let i = 0; i < 12; i++) e.apiStudyAdd({ minutes: 1 });
  const ts = e.events.map((x) => x.ts).sort();
  assert.strictEqual(new Set(ts).size, ts.length);
  assert.ok(ts.every((t) => t.length <= 30), ts[ts.length - 1]);
  assert.strictEqual(ts[ts.length - 1], "2099-01-01T00:00:00.000#0012");
});

test("4択：正解1つ＋ほか3つ、重ならない。自分の単語帳は TOEIC 単語からも選ぶ", () => {
  const e = mk();
  for (let k = 0; k < 20; k++) {
    const o = e.choices("tv", 5);
    assert.strictEqual(o.length, 4);
    assert.strictEqual(o.filter((x) => x.correct).length, 1);
    assert.strictEqual(o.find((x) => x.correct).text, "意味5");
    assert.strictEqual(new Set(o.map((x) => x.text)).size, 4);
  }
  e.apiMyAdd({ word: "solo", meaning: "ひとり《口語》 / 単独 / 独唱" });
  const o = e.choices("my", 1);
  assert.strictEqual(o.length, 4);
  assert.strictEqual(o.find((x) => x.correct).text, "ひとり / 単独");  // 注を外して2つまで
  assert.strictEqual(e.choices("kinfre", 1), null);  // 中身がない
});

test("Python と同じ丸め", () => {
  assert.strictEqual(E.pyRound(2.5), 2);
  assert.strictEqual(E.pyRound(3.5), 4);
  assert.strictEqual(E.pyRound(17.5), 18);
});

console.log(`${n} 件 OK`);
