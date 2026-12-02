// パソコン版（server.py）と同じ結果になるかを比べる。
//   node test/parity.test.js <データのフォルダ（TOEIC学習/data/mobile）> <比べる材料（make_parity.py の出力）>
const fs = require("fs");
const path = require("path");
const assert = require("assert");
const E = require("../engine.js");

const [dataDir, parityDir] = process.argv.slice(2);
const load = (d, f) => JSON.parse(fs.readFileSync(path.join(d, f), "utf8"));
const data = { decks: load(dataDir, "decks.json"), sent: load(dataDir, "sent.json"), dict: load(dataDir, "dict.json"), plan: load(dataDir, "plan.json") };
const events = load(parityDir, "events.json");
const expected = load(parityDir, "expected.json");

let fails = 0, checks = 0;
function eq(a, b, label) {
  checks++;
  try { assert.deepStrictEqual(a, b); } catch (e) {
    fails++;
    console.log("✗ " + label);
    console.log("   パソコン版:", JSON.stringify(b).slice(0, 400));
    console.log("   スマホ版  :", JSON.stringify(a).slice(0, 400));
  }
}
const qkey = (q) => q.map((x) => `${x.book}:${x.num}:${x.kind}`);

for (const [day, exp] of Object.entries(expected)) {
  const eng = new E.Engine(data, events, { today: () => day });
  const t = eng.apiToday();
  const et = exp.today;
  eq(t.phase.id, et.phase.id, `${day} 期間`);
  eq(t.tasks.map((x) => x.id), et.tasks.map((x) => x.id), `${day} タスクの並び`);
  for (let i = 0; i < et.tasks.length; i++) {
    const a = t.tasks[i] || {}, b = et.tasks[i];
    eq(qkey(a.queue || []), qkey(b.queue || []), `${day} ${b.id} の出題の列`);
    eq([a.done, a.minutes_done, a.review_count ?? null, a.new_count ?? null],
       [b.done, b.minutes_done, b.review_count ?? null, b.new_count ?? null], `${day} ${b.id} の状態`);
    for (let j = 0; j < Math.min(5, (b.queue || []).length, (a.queue || []).length); j++) {
      eq(a.queue[j].card, b.queue[j].card, `${day} ${b.id} ${j}番目のカード状態`);
      eq(a.queue[j].content, b.queue[j].content, `${day} ${b.id} ${j}番目の中身`);
    }
  }
  eq([t.answered_today, t.studied_minutes, t.planned_minutes, t.days_left, t.next_test, t.days_to_join],
     [et.answered_today, et.studied_minutes, et.planned_minutes, et.days_left, et.next_test, et.days_to_join], `${day} 今日の数字`);
  eq(t.weak_parts, et.weak_parts, `${day} 弱い Part`);
  eq(t.part_accuracy, et.part_accuracy, `${day} 正答率`);
  eq(t.settings, et.settings, `${day} 設定`);

  const s = eng.apiStats(), es = exp.stats;
  for (const b of Object.keys(es.books)) {
    const x = s.books[b], y = es.books[b];
    eq([x.count, x.seen, x.mastered, x.due, x.content], [y.count, y.seen, y.mastered, y.due, y.content], `${day} 記録 ${b}`);
  }
  eq(s.per_day, es.per_day, `${day} この30日`);
  eq(s.streak, es.streak, `${day} 連続日数`);
  eq(s.hard.map((h) => `${h.book}:${h.num}:${h.lapses}`).sort(), es.hard.map((h) => `${h.book}:${h.num}:${h.lapses}`).sort(), `${day} 苦手`);

  const p = eng.apiPlan(), ep = exp.plan;
  eq(p.weeks, ep.weeks, `${day} 週ごとの時間`);
  eq(p.decks, ep.decks, `${day} 単語帳の進み具合`);
  eq(p.phase.id, ep.phase.id, `${day} 計画の期間`);
  eq(p.total_minutes, ep.total_minutes, `${day} 合計時間`);

  eq(qkey(eng.apiDeck({ deck: "pv", new: "5" }).queue), qkey(exp.deck_pv.queue), `${day} 単語帳タブの句動詞`);
  eq(eng.apiDict({ q: "sched" }).dict.map((r) => r.word), exp.dict_en.dict.map((r) => r.word), `${day} 辞書（英語）`);
  eq(eng.apiDict({ q: "会議" }).dict.map((r) => r.word), exp.dict_ja.dict.map((r) => r.word), `${day} 辞書（日本語）`);
}
console.log(`${checks} 項目を比べて、違い ${fails} 件`);
process.exit(fails ? 1 : 0);
