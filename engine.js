/* engine.js — 英語学習アプリの計算（間隔反復・今日のメニュー・計画・記録）。
   パソコン版の srs.py・server.py と同じ結果になるように書いている。
   データ（単語帳・辞書・計画）は Data に、記録は「出来事」（events）として持ち、順にたどって状態を作る。
   ブラウザでも node（テスト）でも動く。 */
(function (root) {
  "use strict";

  const AGAIN = 0, HARD = 1, GOOD = 2, KNOWN = 3;
  const MAX_INTERVAL = 120;
  const MARGIN = 14;  // 初めての項目は試験の2週間前までに一周させる
  const FIELDS = ["word", "sub", "meaning", "example", "example_ja", "note"];
  const PART_SIZES = { 1: 6, 2: 25, 3: 39, 4: 30, 5: 30, 6: 16, 7: 54 };
  // 実際の値（受験日・スコア）は「設定」の出来事で入る。ここは何も決まっていないときの値
  const DEFAULT_SETTINGS = { test_date: null, current_score: null, target_score: null, daily_minutes: 60 };
  const APPEND_ONLY = new Set(["answer", "study", "test", "content", "settings"]);
  function cmpEv(a, b) { return a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0; }
  function cmpTest(a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; }
  const DICT_DECKS = ["tv", "pv", "idiom", "my", "tsl", "bsl"];

  class ApiError extends Error {
    constructor(msg, status) { super(msg); this.status = status || 400; }
  }

  // ---------- 日付（文字列 YYYY-MM-DD のまま扱う。時差の影響を受けないよう UTC で計算） ----------
  function isoAdd(iso, days) {
    const d = new Date(iso + "T00:00:00Z");
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
  }
  function daysBetween(a, b) { return Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / 86400000); }
  function weekdayMon0(iso) { return (new Date(iso + "T00:00:00Z").getUTCDay() + 6) % 7; }  // 月=0
  function validIso(s) { return typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s + "T00:00:00Z")); }
  function localIsoToday() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }
  function localTs() {
    const d = new Date();
    const p = (n, w = 2) => String(n).padStart(w, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
  }
  function newId() { return Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 12); }

  // Python の round（ちょうど .5 は偶数へ）
  function pyRound(x) {
    const f = Math.floor(x), d = x - f;
    if (d > 0.5) return f + 1;
    if (d < 0.5) return f;
    return f % 2 === 0 ? f : f + 1;
  }

  // ---------- 間隔反復（srs.schedule と同じ） ----------
  function schedule(card, rating, today) {
    const c = card ? { ...card } : { reps: 0, interval: 0, ease: 2.5, due: null, lapses: 0, last: null };
    if (rating === AGAIN) {
      c.reps = 0; c.lapses += 1; c.ease = Math.max(1.3, c.ease - 0.2); c.interval = 1;
    } else if (rating === HARD) {
      c.interval = c.reps === 0 ? 1 : Math.max(c.interval + 1, pyRound(c.interval * 1.2));
      c.ease = Math.max(1.3, c.ease - 0.15); c.reps += 1;
    } else if (rating === GOOD) {
      if (c.reps === 0) c.interval = 3;
      else if (c.reps === 1) c.interval = 7;
      else c.interval = Math.max(c.interval + 1, pyRound(c.interval * c.ease));
      c.reps += 1;
    } else if (rating === KNOWN) {
      c.interval = Math.max(30, pyRound(c.interval * c.ease * 1.5));
      c.ease = Math.min(3.0, c.ease + 0.15); c.reps += 1;
    } else {
      throw new ApiError("評価が不正です");
    }
    c.interval = Math.min(c.interval, MAX_INTERVAL);
    c.due = isoAdd(today, c.interval);
    c.last = rating;
    return c;
  }
  function isMastered(c) { return !!c && c.interval >= 21 && (c.last === GOOD || c.last === KNOWN); }

  function newQuota(info, unseen, today, testDate) {
    if (unseen <= 0) return 0;
    const maxN = info.max_new ?? 30, minN = info.min_new ?? 1;
    const days = testDate ? daysBetween(today, isoAdd(testDate, -MARGIN)) + 1 : 60;
    if (days <= 0) return Math.min(unseen, maxN);
    const q = Math.ceil(unseen / days);
    return Math.min(unseen, Math.max(minN, Math.min(maxN, q)));
  }

  /* srs.build_menu と同じ。cards: {deck: Map(num → card)}、exists: {deck: Set} */
  function buildMenu(decks, cards, today, testDate, minutes, opts) {
    const started = opts.started || {}, reviewed = opts.reviewed || {}, caps = opts.caps, exists = opts.exists || {};
    const reviewCap = opts.reviewCap ?? 150;
    let budget = minutes * 60;
    const plan = {}, result = {};
    const order = Object.keys(caps);
    for (const book of order) {
      const b = decks[book];
      const seen = cards[book] || new Map();
      const doneNew = started[book] || 0;
      const due = [];
      for (const [n, c] of seen) {
        if (c.due && c.due <= today && (!exists[book] || exists[book].has(n))) due.push([n, c]);
      }
      due.sort((x, y) => (x[1].due < y[1].due ? -1 : x[1].due > y[1].due ? 1 : 0) || (y[1].lapses - x[1].lapses) || (x[0] - y[0]));
      const dueNums = due.slice(0, reviewCap).map((x) => x[0]);
      let pool;
      if (exists[book]) pool = [...exists[book]].sort((a, z) => a - z);
      else { pool = []; for (let i = 1; i <= b.count; i++) pool.push(i); }
      const unseen = pool.filter((n) => !seen.has(n));
      const cap = caps[book];
      const q = cap == null ? newQuota(b, unseen.length + doneNew, today, testDate) : Math.min(cap, unseen.length + doneNew);
      plan[book] = { due: dueNums, dueTotal: due.length, unseen, quota: q, left: Math.max(0, q - doneNew), started: doneNew };
      budget -= (dueNums.length + (reviewed[book] || 0)) * b.sec_review;
      budget -= doneNew * b.sec_new;
    }
    for (const book of order) {
      const b = decks[book], p = plan[book];
      let want = p.left;
      if (budget < want * b.sec_new) {
        want = Math.max(0, Math.floor(budget / b.sec_new));
        if (want === 0 && p.left > 0 && p.started === 0 && b.min_one) want = 1;
      }
      budget -= want * b.sec_new;
      const newNums = p.unseen.slice(0, want);
      const est = p.due.length * b.sec_review + newNums.length * b.sec_new;
      result[book] = { review: p.due, review_total: p.dueTotal, new: newNums, quota: p.quota, started: p.started,
                       unseen: p.unseen.length, minutes: Math.ceil(est / 60) };
    }
    return result;
  }

  function partAccuracy(tests) {
    const acc = {};
    const latest = tests.slice().sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0)).slice(0, 2);
    for (const t of latest) {
      for (const [k, v] of Object.entries(t.parts || {})) {
        const c = parseInt(v && v[0], 10), n = parseInt(v && v[1], 10);
        if (isNaN(c) || isNaN(n) || n <= 0) continue;
        const a = acc[k] || (acc[k] = [0, 0]);
        a[0] += c; a[1] += n;
      }
    }
    const out = {};
    for (const k of Object.keys(acc).sort((a, b) => a - b)) out[k] = Math.round((acc[k][0] / acc[k][1]) * 1000) / 1000;
    return out;
  }
  function weakParts(tests, k = 2) {
    const acc = partAccuracy(tests);
    return Object.entries(acc).sort((a, b) => a[1] - b[1] || a[0] - b[0]).slice(0, k).map((x) => Number(x[0]));
  }
  function streak(daysSet, today) {
    let d = daysSet.has(today) ? today : isoAdd(today, -1);
    let n = 0;
    while (daysSet.has(d)) { n++; d = isoAdd(d, -1); }
    return n;
  }

  // ---------- 本体 ----------
  class Engine {
    /* data = { decks: {meta, data}, sent: {data}, dict: [[w,m,rank]], plan: {...} } */
    constructor(data, events, opts) {
      opts = opts || {};
      this.today = opts.today || localIsoToday;   // テストでは日付を固定できる
      this.data = data;
      this.decks = {};
      for (const [k, v] of Object.entries(data.decks.meta)) this.decks[k] = { ...v, count: v.count || 0 };
      this.base = { ...data.decks.data, sent: (data.sent && data.sent.data) || [] };
      this.events = [];
      this.ids = new Set();
      this.addEvents(events || []);
    }

    // 出来事を足して、状態を更新する。
    // いちばん新しい時刻より後の「足すだけ」の出来事は1件ずつ当てはめる（速い）。
    // 取り消し・削除や、時刻が前に入る出来事（ほかの端末の記録など）があれば、全部たどり直す。
    addEvents(list) {
      const fresh = [];
      for (const e of list) {
        if (!e || !e.id || this.ids.has(e.id)) continue;
        this.ids.add(e.id);
        const ev = { id: e.id, type: e.type, ts: e.ts || "", body: typeof e.json === "string" ? safeJson(e.json) : (e.body || {}) };
        this.events.push(ev);
        fresh.push(ev);
      }
      if (!this.cards) { this.rebuild(); return fresh.length > 0; }
      if (!fresh.length) return false;
      fresh.sort(cmpEv);
      const simple = fresh.every((e, i) => APPEND_ONLY.has(e.type) && !(e.type === "content" && !(e.body || {}).f) &&
        e.ts > (i ? fresh[i - 1].ts : this.maxTs));
      if (simple) {
        for (const e of fresh) this.apply(e, null, null);
        this.maxTs = fresh[fresh.length - 1].ts;
        if (fresh.some((e) => e.type === "test")) this.tests.sort(cmpTest);
        if (fresh.some((e) => e.type === "content")) this.refreshCounts();
      } else {
        this.rebuild();
      }
      return true;
    }

    rebuild() {
      const evs = this.events.slice().sort(cmpEv);
      const undone = new Set(evs.filter((e) => e.type === "undo").map((e) => e.body.t));
      const testDel = new Set(evs.filter((e) => e.type === "test_del").map((e) => e.body.t));
      this.cards = {};
      for (const d of Object.keys(this.decks)) this.cards[d] = new Map();
      this.answers = [];      // {id, ts, day, book, num, rating, isNew}
      this.study = [];
      this.tests = [];
      this.settings = { ...DEFAULT_SETTINGS };
      this.over = new Map();  // "deck:num" → 中身 | null（消した）
      this.myMax = 0;
      for (const e of evs) this.apply(e, undone, testDel);
      this.maxTs = evs.length ? evs[evs.length - 1].ts : "";
      this.tests.sort(cmpTest);
      this.refreshCounts();
    }

    // 出来事1件を状態に当てはめる（rebuild の中と、足すだけの出来事で使う）
    apply(e, undone, testDel) {
      const b = e.body || {};
      if (e.type === "answer") {
        if ((undone && undone.has(e.id)) || !this.decks[b.b]) return;
        const m = this.cards[b.b];
        const prev = m.get(b.n) || null;
        let next;
        try { next = schedule(prev, b.r, b.d); } catch (err) { return; }
        m.set(b.n, next);
        this.answers.push({ id: e.id, ts: e.ts, day: b.d, book: b.b, num: b.n, rating: b.r, isNew: !prev });
        if (b.b === "my") this.myMax = Math.max(this.myMax, b.n);
      } else if (e.type === "study") {
        this.study.push({ id: e.id, ts: e.ts, day: b.d, minutes: b.m, kind: b.k || "", task: b.task || "", memo: b.memo || "" });
      } else if (e.type === "task_undo") {
        this.study = this.study.filter((s) => !(s.day === b.d && s.task === b.task && s.ts <= e.ts));
      } else if (e.type === "test") {
        if (!(testDel && testDel.has(e.id))) this.tests.push({ id: e.id, ...b });
      } else if (e.type === "content") {
        if (!this.decks[b.b]) return;
        this.over.set(b.b + ":" + b.n, b.f ? cleanFields(b.f) : null);
        if (b.b === "my") this.myMax = Math.max(this.myMax, b.n);
        if (!b.f && this.decks[b.b].kind !== "number") this.cards[b.b].delete(b.n);  // 中身のない番号は記録も消す
      } else if (e.type === "settings") {
        Object.assign(this.settings, b);
      }
    }

    refreshCounts() {
      for (const [d, info] of Object.entries(this.decks)) {
        if (info.kind === "number") continue;
        let mx = (this.base[d] || []).length;
        for (const [k, v] of this.over) {
          const [dk, n] = k.split(":");
          if (dk === d && v) mx = Math.max(mx, Number(n));
        }
        // 自分の単語帳は、後ろの語を消したら件数も減る
        if (d === "my") { mx = 0; for (const [k, v] of this.over) { const [dk, n] = k.split(":"); if (dk === "my" && v) mx = Math.max(mx, Number(n)); } }
        info.count = mx;
      }
    }

    content(book, num) {
      const k = book + ":" + num;
      if (this.over.has(k)) return this.over.get(k);
      const row = (this.base[book] || [])[num - 1];
      if (!row) return null;
      const o = {};
      FIELDS.forEach((f, i) => { o[f] = row[i] || ""; });
      return o;
    }
    existsSet(book) {
      const s = new Set();
      const n = (this.base[book] || []).length;
      for (let i = 1; i <= n; i++) s.add(i);
      for (const [k, v] of this.over) {
        const [dk, nn] = k.split(":");
        if (dk !== book) continue;
        if (v) s.add(Number(nn)); else s.delete(Number(nn));
      }
      return s;
    }
    /* 4択の選択肢：正しい意味と、同じデッキのほかの語の意味3つ（品詞がわかれば同じ品詞から）。
       並びは毎回混ぜる。意味がない項目は null。 */
    choices(book, num, n = 3, rnd = Math.random) {
      const right = this.content(book, num);
      if (!right || !right.meaning) return null;
      const pos = (s) => (String(s || "").trim().split(/\s+/)[0] || "").replace(/\/.*$/, "");
      const myPos = /^[a-z]+\.$/.test(pos(right.sub)) ? pos(right.sub) : "";
      const rightText = shortMeaning(right.meaning);
      const seen = new Set([rightText]);
      const wrong = [];
      // 自分の単語帳など、語が少ないデッキは TOEIC 単語からも選ぶ
      const pools = [book];
      if ((this.decks[book] || {}).count < 30 && book !== "tv") pools.push("tv");
      for (let tries = 0; tries < 300 && wrong.length < n; tries++) {
        const d = pools[tries % pools.length];
        const cnt = (this.decks[d] || {}).count || 0;
        if (!cnt) continue;
        const k = 1 + Math.floor(rnd() * cnt);
        if (d === book && k === num) continue;
        const c = this.content(d, k);
        if (!c || !c.meaning) continue;
        if (myPos && tries < 150 && pos(c.sub) !== myPos) continue;  // はじめは同じ品詞から探す
        const t = shortMeaning(c.meaning);
        if (!t || seen.has(t)) continue;
        seen.add(t);
        wrong.push(t);
      }
      const opts = [{ text: rightText, correct: true }, ...wrong.map((t) => ({ text: t, correct: false }))];
      for (let i = opts.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [opts[i], opts[j]] = [opts[j], opts[i]]; }
      return opts;
    }

    itemView(book, num) {
      const c = this.cards[book].get(num) || null;
      return { book, num, card: c ? { ...c } : null, content: this.content(book, num), mastered: isMastered(c) };
    }
    checkBookNum(book, num) {
      if (!this.decks[book]) throw new ApiError("本の指定が不正です");
      num = parseInt(num, 10);
      if (isNaN(num)) throw new ApiError("番号が不正です");
      if (num < 1 || num > this.decks[book].count) throw new ApiError("番号が範囲外です");
      return num;
    }

    // 出来事を作って足す（呼び出し側が outbox に入れて送る）
    emit(type, body, id) {
      // 時刻は必ず前の出来事より後にする（同じミリ秒に続けて押す・時計がずれていても順番が入れ替わらない）。
      // 前より前なら、前の時刻の後ろに「#連番」を付ける（長さは増えない）
      let ts = localTs();
      const last = this.maxTs || "";
      if (ts <= last) {
        const m = /^(.*)#(\d{4})$/.exec(last);
        ts = m ? `${m[1]}#${String(Number(m[2]) + 1).padStart(4, "0")}` : `${last}#0001`;
      }
      const e = { id: id || newId(), type, ts, json: JSON.stringify(body) };
      this.addEvents([e]);
      if (this.onEvent) this.onEvent(e);
      return e;
    }

    dayState(day) {
      const started = {}, reviewed = {}, done = new Set(), newToday = new Set();
      for (const a of this.answers) {
        if (a.day !== day) continue;
        done.add(a.book + ":" + a.num);
        if (a.isNew) { started[a.book] = (started[a.book] || 0) + 1; newToday.add(a.book + ":" + a.num); }
      }
      const revSeen = new Set();
      for (const a of this.answers) {
        if (a.day !== day || a.isNew) continue;
        const k = a.book + ":" + a.num;
        if (newToday.has(k) || revSeen.has(k)) continue;
        revSeen.add(k);
        reviewed[a.book] = (reviewed[a.book] || 0) + 1;
      }
      return { started, reviewed, done };
    }

    deckQueue(day, testDate, caps, minutes, st, reviewCap) {
      const c2 = {};
      for (const [d, v] of Object.entries(caps)) if (this.decks[d]) c2[d] = v;
      const exists = {};
      for (const d of Object.keys(c2)) if (this.decks[d].kind !== "number") exists[d] = this.existsSet(d);
      const menu = buildMenu(this.decks, this.cards, day, testDate, minutes,
        { started: st.started, reviewed: st.reviewed, caps: c2, exists, reviewCap });
      const queue = [];
      for (const [book, m] of Object.entries(menu)) {
        for (const kind of ["review", "new"]) {
          for (const n of m[kind]) {
            if (st.done.has(book + ":" + n)) continue;
            const v = this.itemView(book, n);
            v.kind = kind;
            v.deck_kind = this.decks[book].kind;
            queue.push(v);
          }
        }
      }
      return { menu, queue };
    }

    tasksFor(day) {
      const p = this.data.plan;
      const d = p.days[day];
      if (d) return { phase: p.phases.find((x) => x.id === d.phase) || p.phases[0], tasks: d.tasks };
      if (day < Object.keys(p.days).sort()[0]) {
        const first = Object.keys(p.days).sort()[0];
        return { phase: p.phases[0], tasks: p.days[first].tasks };
      }
      return { phase: { ...p.phases[p.phases.length - 1], name: p.after_name }, tasks: p.after[String(weekdayMon0(day))] };
    }

    studyByTask(day) {
      const m = {};
      for (const s of this.study) if (s.day === day && s.task) m[s.task] = (m[s.task] || 0) + s.minutes;
      return m;
    }

    // ---------- 画面から呼ぶ（パソコン版の /api/* と同じ形を返す） ----------
    apiToday() {
      const t = this.today();
      const s = this.settings;
      const st = this.dayState(t);
      const testD = validIso(s.test_date) ? s.test_date : null;
      const { phase, tasks } = this.tasksFor(t);
      const tm = this.studyByTask(t);
      const out = [], covered = new Set();
      let all = [];
      const menuAll = {};
      for (const task of tasks) {
        const v = { id: task.id, title: task.title, minutes: task.minutes, type: task.type, how: task.how,
                    minutes_done: tm[task.id] || 0 };
        if (task.type === "deck") {
          const { menu, queue } = this.deckQueue(t, testD, task.decks, task.minutes, st);
          Object.keys(task.decks).forEach((d) => covered.add(d));
          Object.assign(menuAll, menu);
          v.decks = Object.keys(task.decks);
          v.queue = queue;
          v.review_count = queue.filter((q) => q.kind === "review").length;
          v.new_count = queue.filter((q) => q.kind === "new").length;
          const work = Object.values(menu).some((m) => m.review.length || m.new.length);
          v.done = !queue.length && (v.minutes_done > 0 || v.decks.some((d) => st.started[d] || st.reviewed[d]) || !work);
          all = all.concat(queue);
        } else {
          v.done = v.minutes_done > 0;
        }
        out.push(v);
      }
      const extra = {};
      for (const [d, m] of Object.entries(this.cards)) {
        if (covered.has(d)) continue;
        for (const c of m.values()) if (c.due && c.due <= t) { extra[d] = 0; break; }
      }
      if (Object.keys(extra).length) {
        const { menu, queue } = this.deckQueue(t, testD, extra, 30, st);
        if (queue.length) {
          const mins = Math.max(1, Math.round(queue.reduce((a, q) => a + this.decks[q.book].sec_review, 0) / 60));
          out.push({ id: "extra", title: "ほかの単語帳の復習", minutes: mins, type: "deck",
                     how: "計画の外で始めた単語帳の復習。時間がなければ飛ばしてよい。", decks: Object.keys(extra), queue,
                     review_count: queue.length, new_count: 0, minutes_done: tm.extra || 0, done: false, optional: true });
          all = all.concat(queue);
          Object.assign(menuAll, menu);
        }
      }
      const tests = this.tests;
      const nextTest = this.data.plan.tests.map((x) => x.date).filter((d) => d >= t).sort()[0] || null;
      const menuView = {};
      for (const [b, m] of Object.entries(menuAll)) {
        menuView[b] = { review_total: m.review_total, quota: m.quota, started: m.started, unseen: m.unseen,
                        minutes: m.minutes, review_count: m.review.length, new_count: m.new.length };
      }
      const decksView = {};
      for (const [d, i] of Object.entries(this.decks)) decksView[d] = { name: i.name, short: i.short, kind: i.kind, count: i.count };
      return {
        today: t, settings: { ...s }, phase, tasks: out,
        planned_minutes: out.filter((x) => !x.optional).reduce((a, x) => a + x.minutes, 0),
        days_left: testD ? daysBetween(t, testD) : null,
        next_test: nextTest ? { date: nextTest, days: daysBetween(t, nextTest) } : null,
        days_to_join: daysBetween(t, this.data.plan.join),
        menu: menuView, queue: all,
        answered_today: this.answers.filter((a) => a.day === t).length,
        studied_minutes: this.study.filter((x) => x.day === t).reduce((a, x) => a + x.minutes, 0),
        weak_parts: weakParts(tests), part_accuracy: partAccuracy(tests),
        decks: decksView, version: "mobile",
      };
    }

    apiAnswer(body) {
      const book = body.book;
      const num = this.checkBookNum(book, body.num);
      const r = parseInt(body.rating, 10);
      if (![0, 1, 2, 3].includes(r)) throw new ApiError("評価が不正です");
      const rid = String(body.rid || "").slice(0, 64) || newId();
      if (this.ids.has(rid)) {  // 押し直し：もう一度は採点しない
        const c = this.cards[book].get(num) || null;
        return { ok: true, card: c, mastered: isMastered(c), duplicate: true };
      }
      this.emit("answer", { b: book, n: num, r, d: this.today() }, rid);
      const c = this.cards[book].get(num);
      return { ok: true, card: { ...c }, mastered: isMastered(c) };
    }

    apiUndo(body) {
      const live = this.answers;
      if (!live.length) throw new ApiError("取り消せる記録がありません");
      const last = live.reduce((a, x) => (x.ts > a.ts || (x.ts === a.ts && x.id > a.id) ? x : a));
      if (body.book != null) {
        const num = this.checkBookNum(body.book, body.num);
        if (last.book !== body.book || last.num !== num) throw new ApiError("ほかの端末で答えた記録が新しいので、戻せません", 409);
      }
      this.emit("undo", { t: last.id });
      return { ok: true, item: this.itemView(last.book, last.num) };
    }

    apiItems(q) {
      const book = q.book || "kinfre";
      if (!this.decks[book]) throw new ApiError("本の指定が不正です");
      const page = Math.max(0, parseInt(q.page || "0", 10) || 0);
      const count = this.decks[book].count;
      const items = [];
      for (let n = page * 100 + 1; n <= Math.min(count, (page + 1) * 100); n++) items.push(this.itemView(book, n));
      return { book, count, page, pages: Math.ceil(count / 100), kind: this.decks[book].kind, items };
    }

    apiContent(body) {
      const book = body.book;
      const num = this.checkBookNum(book, body.num);
      const f = {};
      FIELDS.forEach((k) => { f[k] = String(body[k] || "").trim().slice(0, 2000); });
      const any = FIELDS.some((k) => f[k]);
      this.emit("content", { b: book, n: num, f: any ? f : null });
      return { ok: true };
    }

    apiDeck(q) {
      const deck = q.deck;
      if (!this.decks[deck]) throw new ApiError("デッキの指定が不正です");
      let n = parseInt(q.new || "10", 10);
      n = isNaN(n) ? 10 : Math.max(0, Math.min(50, n));
      const t = this.today();
      const st = this.dayState(t);
      const testD = validIso(this.settings.test_date) ? this.settings.test_date : null;
      const { queue } = this.deckQueue(t, testD, { [deck]: (st.started[deck] || 0) + n }, 600, st, 100);
      return { deck, queue };
    }

    apiDict(q) {
      const word = String(q.q || "").normalize("NFKC").trim().slice(0, 60);
      if (!word) return { q: "", dict: [], decks: [] };
      const dict = this.data.dict || [];
      let rows, hits = [];
      const jp = /[^\x00-\x7f]/.test(word);
      if (jp) {
        const cand = [];
        for (const r of dict) {
          const m = r[1] || "";
          const pos = m.indexOf(word);
          if (pos < 0) continue;
          const cut = (m + " / ").indexOf(" / ");
          const head = m.slice(0, cut + 1);
          cand.push([head.indexOf(word) < 0 ? 1 : 0, r[2] ?? 5, pos, m.length, r]);
        }
        cand.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || a[3] - b[3]);
        rows = cand.slice(0, 40).map((x) => x[4]);
      } else {
        const lw = word.toLowerCase();
        const cand = [];
        for (const r of dict) {
          const w = r[0].toLowerCase();
          if (w.startsWith(lw)) cand.push(r);
        }
        cand.sort((a, b) => (Number(b[0].toLowerCase() === lw) - Number(a[0].toLowerCase() === lw)) ||
          a[0].length - b[0].length || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
        rows = cand.slice(0, 40);
      }
      for (const d of DICT_DECKS) {
        if (hits.length >= 20) break;
        const n = this.decks[d] ? this.decks[d].count : 0;
        for (let i = 1; i <= n && hits.length < 20; i++) {
          const c = this.content(d, i);
          if (!c) continue;
          const ok = jp ? (c.meaning || "").includes(word)
            : ((c.word || "").toLowerCase() === word.toLowerCase() || (c.word || "").toLowerCase().startsWith(word.toLowerCase() + " "));
          if (ok) {
            const card = this.cards[d].get(i);
            hits.push({ book: d, num: i, word: c.word, meaning: c.meaning, deck: this.decks[d].short, card: card ? { ...card } : null });
          }
        }
      }
      return { q: word, dict: rows.map((r) => ({ word: r[0], meaning: r[1] })), decks: hits };
    }

    apiMyAdd(body) {
      const word = String(body.word || "").trim().slice(0, 200);
      if (!word) throw new ApiError("単語を入れてください");
      for (const [k, v] of this.over) {
        if (k.startsWith("my:") && v && v.word.toLowerCase() === word.toLowerCase()) throw new ApiError("もう自分の単語帳に入っています");
      }
      let mx = this.myMax;
      for (const k of this.cards.my.keys()) mx = Math.max(mx, k);
      const num = mx + 1;  // 消した語の番号は使い回さない
      this.emit("content", { b: "my", n: num, f: { word, sub: "", meaning: String(body.meaning || "").trim().slice(0, 2000),
        example: String(body.example || "").slice(0, 2000), example_ja: "", note: String(body.note || "").slice(0, 2000) } });
      return { ok: true, num };
    }

    apiImport(body) {
      const book = body.book;
      if (!this.decks[book]) throw new ApiError("本の指定が不正です");
      const rows = parseCsv(String(body.csv || ""));
      if (book === "my") {
        if (!rows.length || !("word" in rows[0])) throw new ApiError("1行目に word を含む見出しが必要です");
        let n = 0;
        for (const r of rows) {
          if (!(r.word || "").trim()) continue;
          try { this.apiMyAdd(r); n++; } catch (e) { /* もう入っている語は飛ばす */ }
        }
        return { ok: true, imported: n, rows: rows.length };
      }
      if (!rows.length || !("num" in rows[0])) throw new ApiError("1行目に num を含む見出しが必要です");
      const parsed = [];
      rows.forEach((r, i) => {
        let num;
        try { num = this.checkBookNum(book, (r.num || "").trim()); } catch (e) { throw new ApiError(`${i + 2}行目: ${e.message}`); }
        const f = {};
        FIELDS.forEach((k) => { f[k] = String(r[k] || "").trim().slice(0, 2000); });
        if (FIELDS.some((k) => f[k])) parsed.push([num, f]);
      });
      let n = 0;
      for (const [num, f] of parsed) {
        if (!body.overwrite && this.content(book, num)) continue;
        this.emit("content", { b: book, n: num, f });
        n++;
      }
      return { ok: true, imported: n, rows: parsed.length };
    }

    exportCsv(book) {
      const lines = ["num," + ["word", "meaning", "example", "example_ja", "note", "sub"].join(",")];
      const n = this.decks[book] ? this.decks[book].count : 0;
      for (let i = 1; i <= n; i++) {
        const c = this.content(book, i);
        if (!c) continue;
        lines.push([i, c.word, c.meaning, c.example, c.example_ja, c.note, c.sub].map(csvCell).join(","));
      }
      return "﻿" + lines.join("\n") + "\n";
    }

    apiSettings(body) {
      const ch = {};
      if ("test_date" in body) {
        if (body.test_date && !validIso(body.test_date)) throw new ApiError("試験日が不正です");
        ch.test_date = body.test_date || null;
      }
      for (const [k, lo, hi] of [["current_score", 10, 990], ["target_score", 10, 990], ["daily_minutes", 5, 600]]) {
        if (!(k in body)) continue;
        const v = parseInt(body[k], 10);
        if (isNaN(v)) throw new ApiError(`${k} が不正です`);
        if (v < lo || v > hi) throw new ApiError(`${k} は ${lo}〜${hi} で入れてください`);
        ch[k] = v;
      }
      this.emit("settings", ch);
      return { ok: true, settings: { ...this.settings } };
    }

    apiTestAdd(body) {
      if (!validIso(body.date)) throw new ApiError("日付が不正です");
      const raw = body.parts || {};
      if (typeof raw !== "object" || Array.isArray(raw)) throw new ApiError("parts の形が不正です");
      const parts = {};
      for (const [k, v] of Object.entries(raw)) {
        const p = parseInt(k, 10), c = parseInt(v && v[0], 10), n = parseInt(v && v[1], 10);
        if (PART_SIZES[p] && !isNaN(c) && !isNaN(n) && c >= 0 && c <= n && n > 0) parts[String(p)] = [c, n];
      }
      const score = (k, hi) => {
        const v = body[k];
        if (v == null || v === "") return null;
        const x = parseInt(v, 10);
        if (isNaN(x)) throw new ApiError(`${k} が不正です`);
        if (x < 0 || x > hi) throw new ApiError(`${k} が範囲外です`);
        return x;
      };
      const lis = score("listening", 495), rea = score("reading", 495);
      let tot = score("total", 990);
      if (tot == null && lis != null && rea != null) tot = lis + rea;
      if (!Object.keys(parts).length && tot == null) throw new ApiError("Part の正答数かスコアのどちらかを入れてください");
      const e = this.emit("test", { date: body.date, label: String(body.label || "").slice(0, 100), parts, listening: lis, reading: rea, total: tot });
      return { ok: true, id: e.id };
    }

    apiTestDelete(body) {
      this.emit("test_del", { t: String(body.id || "") });
      return { ok: true };
    }

    apiStudyAdd(body) {
      const day = validIso(body.day) ? body.day : this.today();
      const m = parseInt(body.minutes, 10);
      if (isNaN(m)) throw new ApiError("分が不正です");
      if (m < 1 || m > 600) throw new ApiError("分は 1〜600 で入れてください");
      this.emit("study", { d: day, m, k: String(body.kind || "").slice(0, 50), task: String(body.task || "").slice(0, 30),
                           memo: String(body.memo || "").slice(0, 500) });
      return { ok: true };
    }

    taskTitle(id) {
      const { tasks } = this.tasksFor(this.today());
      const t = tasks.find((x) => x.id === id);
      return t ? t.title : (id === "extra" ? "ほかの単語帳の復習" : "");
    }

    apiTaskDone(body) {
      const tid = String(body.task || "").slice(0, 30);
      const title = this.taskTitle(tid);
      if (!title) throw new ApiError("今日のタスクではありません");
      const m = parseInt(body.minutes || 0, 10);
      if (isNaN(m) || m < 1 || m > 600) throw new ApiError("分は 1〜600 で入れてください");
      const t = this.today();
      if (this.study.some((s) => s.day === t && s.task === tid)) throw new ApiError("このタスクはもう記録しています", 409);
      this.emit("study", { d: t, m, k: title, task: tid, memo: String(body.memo || "").slice(0, 500) });
      return { ok: true };
    }

    apiTaskUndo(body) {
      this.emit("task_undo", { d: this.today(), task: String(body.task || "").slice(0, 30) });
      return { ok: true };
    }

    apiStats() {
      const t = this.today();
      const books = {};
      for (const [b, info] of Object.entries(this.decks)) {
        const cs = this.cards[b];
        let mastered = 0, due = 0;
        for (const c of cs.values()) { if (isMastered(c)) mastered++; if (c.due && c.due <= t) due++; }
        let content = 0;
        if (info.kind === "number") { for (const [k, v] of this.over) if (k.startsWith(b + ":") && v) content++; }
        else content = this.existsSet(b).size;
        books[b] = { name: info.name, count: info.count, seen: cs.size, mastered, due, content };
      }
      const start = isoAdd(t, -29);
      const perDay = {};
      for (const a of this.answers) {
        if (a.day < start) continue;
        const p = perDay[a.day] || (perDay[a.day] = { answers: 0, correct: 0 });
        p.answers++; if (a.rating >= 2) p.correct++;
      }
      for (const s of this.study) {
        if (s.day < start) continue;
        const p = perDay[s.day] || (perDay[s.day] = { answers: 0, correct: 0 });
        p.minutes = (p.minutes || 0) + s.minutes;
      }
      const days = new Set([...this.answers.map((a) => a.day), ...this.study.map((s) => s.day)]);
      const hard = [];
      for (const b of Object.keys(this.decks)) for (const [n, c] of this.cards[b]) if (c.lapses >= 2) hard.push({ book: b, num: n, lapses: c.lapses });
      hard.sort((a, b) => b.lapses - a.lapses);
      const tests = this.tests;
      return { books, per_day: perDay, streak: streak(days, t), hard: hard.slice(0, 30), tests,
               part_accuracy: partAccuracy(tests), weak_parts: weakParts(tests),
               study: this.study.slice(-20).reverse(), settings: { ...this.settings } };
    }

    apiPlan() {
      const t = this.today();
      const p = this.data.plan;
      const monday = isoAdd(t, -weekdayMon0(t));
      const weeks = [];
      for (let i = 7; i >= 0; i--) {
        const s0 = isoAdd(monday, -7 * i), s1 = isoAdd(s0, 6);
        const inW = (d) => d >= s0 && d <= s1;
        const minutes = this.study.filter((s) => inW(s.day)).reduce((a, s) => a + s.minutes, 0);
        const answers = this.answers.filter((a) => inW(a.day)).length;
        const ds = new Set([...this.study.filter((s) => inW(s.day)).map((s) => s.day), ...this.answers.filter((a) => inW(a.day)).map((a) => a.day)]);
        weeks.push({ start: s0, minutes, answers, days: ds.size });
      }
      const decks = [];
      for (const [d, info] of Object.entries(this.decks)) {
        if (!info.count) continue;
        let mastered = 0;
        for (const c of this.cards[d].values()) if (isMastered(c)) mastered++;
        decks.push({ deck: d, name: info.name, kind: info.kind, count: info.count, seen: this.cards[d].size, mastered });
      }
      return { phases: p.phases, tests: p.tests, join: p.join, daily_minutes: 60, notes: p.notes, today: t,
               phase: this.tasksFor(t).phase, weeks, decks, tests_done: this.tests, settings: { ...this.settings },
               total_minutes: this.study.reduce((a, s) => a + s.minutes, 0) };
    }

    // パソコン版の /api/* の道順と同じ名前で呼べるようにする
    call(path, body) {
      const [p, qs] = path.split("?");
      const q = {};
      new URLSearchParams(qs || "").forEach((v, k) => { q[k] = v; });
      const GET = { "/api/today": () => this.apiToday(), "/api/items": () => this.apiItems(q), "/api/stats": () => this.apiStats(),
                    "/api/deck": () => this.apiDeck(q), "/api/dict": () => this.apiDict(q), "/api/plan": () => this.apiPlan() };
      const POST = { "/api/answer": "apiAnswer", "/api/undo": "apiUndo", "/api/content": "apiContent", "/api/import": "apiImport",
                     "/api/settings": "apiSettings", "/api/test": "apiTestAdd", "/api/test/delete": "apiTestDelete",
                     "/api/study": "apiStudyAdd", "/api/task/done": "apiTaskDone", "/api/task/undo": "apiTaskUndo",
                     "/api/my/add": "apiMyAdd" };
      if (body === undefined) {
        if (!GET[p]) throw new ApiError("not_found", 404);
        return GET[p]();
      }
      if (!POST[p]) throw new ApiError("not_found", 404);
      if (typeof body !== "object" || body === null || Array.isArray(body)) throw new ApiError("JSON のオブジェクトを送ってください");
      return this[POST[p]](body);
    }
  }

  // 選択肢に出す短い意味：辞書の注（《》）を外し、最初の2つまで・40字まで
  function shortMeaning(m) {
    const s = String(m || "").replace(/《[^》]*》/g, "").replace(/\s+/g, " ").trim();
    const parts = s.split(/\s*[\/／]\s*/).filter(Boolean).slice(0, 2).join(" / ");
    return parts.length > 40 ? parts.slice(0, 39) + "…" : parts;
  }
  function safeJson(s) { try { return JSON.parse(s); } catch (e) { return {}; } }
  function cleanFields(f) { const o = {}; FIELDS.forEach((k) => { o[k] = String(f[k] || ""); }); return o; }
  function csvCell(v) { v = String(v ?? ""); return /[",\n\r]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; }
  function parseCsv(text) {
    text = text.replace(/^﻿/, "");
    const rows = [];
    let row = [], cell = "", q = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (q) {
        if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; }
        else cell += ch;
      } else if (ch === '"') q = true;
      else if (ch === ",") { row.push(cell); cell = ""; }
      else if (ch === "\n" || ch === "\r") {
        if (ch === "\r" && text[i + 1] === "\n") i++;
        row.push(cell); rows.push(row); row = []; cell = "";
      } else cell += ch;
    }
    if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
    const nonEmpty = rows.filter((r) => r.some((c) => c !== ""));
    if (!nonEmpty.length) return [];
    const head = nonEmpty[0].map((h) => h.trim());
    return nonEmpty.slice(1).map((r) => { const o = {}; head.forEach((h, i) => { o[h] = r[i] ?? ""; }); return o; });
  }

  const api = { Engine, ApiError, schedule, buildMenu, newQuota, partAccuracy, weakParts, streak, isoAdd, daysBetween,
                pyRound, parseCsv, localIsoToday, newId, isMastered, shortMeaning };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.EigoEngine = api;
})(typeof self !== "undefined" ? self : this);
