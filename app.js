"use strict";
// 英語学習アプリ（スマホ版）の画面。計算は engine.js が端末の中で行い、記録は store.js が Google に送る。
// パソコン版と同じ /api/* の道順で engine を呼ぶので、画面の作りはパソコン版と同じ。

var VERSION = "2026-12-02 13:41";  // release.py が書き換える

const PART_SIZES = { 1: 6, 2: 25, 3: 39, 4: 30, 5: 30, 6: 16, 7: 54 };
const PART_TIPS = {
  1: "写真描写。人や物の「状態」と「動作」の言い方（is being ～ed / has been ～ed）を聞き分ける。",
  2: "応答。最初の疑問詞を聞き逃さない。質問に直接答えない、遠回しな応答が正解になりやすい。",
  3: "会話。音声が流れる前に設問を読み、何を聞き取るかを決めておく。",
  4: "説明文。設問の先読みと、本文の言い換えに気づくこと。",
  5: "短文穴埋め。品詞・時制の問題は空欄の前後だけで解き、1問20秒を目安に。",
  6: "長文穴埋め。つなぎの言葉や文を入れる問題は、前後の文の流れで決める。",
  7: "読解。設問を先に読み、答えの根拠を本文で探す。1問1分を目安に、時間を測って解く。",
};
const DOW = "日月火水木金土";
const KIND_LABEL = { new: "新しい", review: "復習", again: "もう一度" };

// 状態（描画から呼ばれるので先に宣言しておく）
let todayData = null;
let planData = null;
let statsData = null;
let decks = {};
let queue = [];
let idx = 0;
let sessionTotal = 0;
let sessionDone = 0;
let retried = new Set();
let busy = false;
let session = null;          // { taskId, title, start }
let currentDeck = "tv";
let currentPage = 0;
let itemsData = null;
let sheetItem = null;
let toastTimer = null;
let recog = null;

const $ = (id) => document.getElementById(id);
const SR = window.SpeechRecognition || window.webkitSpeechRecognition || null;
// マイクは https（か localhost）でしか許可されない。iPhone のホーム画面アプリでも使えないので出さない
const CAN_MIC = !!SR && window.isSecureContext && !navigator.standalone;

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function key(it) { return it.book + ":" + it.num; }
// 回答ごとの ID。http（Tailscale 経由）では crypto.randomUUID が使えないので自前で作る
function newRid() { return Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 12); }
function deckInfo(book) { return decks[book] || { name: book, short: book, kind: "word" }; }
function numLabel(book, num) {
  if (book === "kinfre") return String(num).padStart(4, "0");
  if (book === "kami") return "No." + num;
  return "#" + num;
}
function jpDate(iso, withDow = true) {
  const d = new Date(iso + "T00:00:00");
  return `${d.getMonth() + 1}月${d.getDate()}日` + (withDow ? `（${DOW[d.getDay()]}）` : "");
}
function shortDate(iso) { const d = new Date(iso + "T00:00:00"); return `${d.getMonth() + 1}/${d.getDate()}`; }
function isoToday() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function toast(msg) {
  const t = $("toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 2200);
}

// ---------- 端末の中の計算（engine）と同期 ----------
let engine = null;
let cfg = null;
let syncTimer = null;
let syncing = false;
let lastSync = null;
let syncError = "";
let pendingData = null;  // 学習中に届いた新しいデータ（学習が終わったら入れ替える）
let choice = null;       // 4択の状態 { opts, answered, rating }

async function api(path, body) {
  if (!engine) throw new Error("まだ準備中です");
  try {
    return engine.call(path, body);
  } catch (e) {
    toast(e.message || "エラー");
    throw e;
  }
}

// 記録を Google に送る（数秒まとめてから）。電波がなければ outbox に残り、次の機会に送る
function scheduleSync(ms) {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => syncNow().catch(() => {}), ms ?? 4000);
}
let syncAgain = false;
async function syncNow() {
  if (!cfg || !engine) return;
  if (syncing) { syncAgain = true; return; }  // 送っている最中に増えた分は、終わってからもう一度
  syncing = true;
  try {
    const r = await EigoStore.syncEvents(cfg);
    syncError = r.rejected ? `送れない記録が ${r.rejected} 件ありました` : "";
    lastSync = new Date();
    if (r.received.length && engine.addEvents(r.received) && $("study").hidden) refreshView();  // ほかの端末の記録
  } catch (e) {
    syncError = e.code === "bad_key" || e.code === "unknown_action" ? e.message : "未送信（電波が戻ったら送ります）";
  } finally {
    syncing = false;
    renderSyncStatus();
    if (syncAgain) { syncAgain = false; scheduleSync(1000); }
  }
}
async function renderSyncStatus() {
  const n = (await EigoStore.Store.outbox().catch(() => [])).length;
  const el = $("sync-status");
  if (el) {
    el.textContent = syncError ? `${syncError}・未送信 ${n} 件` :
      n ? `送信待ち ${n} 件` : lastSync ? `同期済み（${lastSync.getHours()}:${String(lastSync.getMinutes()).padStart(2, "0")}）` : "";
  }
  const b = $("offline");
  b.hidden = !(syncError && n >= 20);  // たまったときだけ帯で知らせる
  b.textContent = `記録 ${n} 件がまだ送れていません。電波のあるところで開くと送ります。`;
}
function refreshView() {
  if (!$("tab-today").hidden && $("study").hidden) loadToday().catch(() => {});
  else if (!$("tab-plan").hidden) loadPlan().catch(() => {});
  else if (!$("tab-stats").hidden) loadStats().catch(() => {});
}

// ---------- 今日 ----------

async function loadToday() {
  todayData = await api("/api/today");
  decks = todayData.decks || decks;
  renderToday();
}

function renderToday() {
  const d = todayData;
  const ph = d.phase;
  $("today-date").textContent = jpDate(d.today);
  $("phase-name").textContent = ph ? `${ph.name}` : "—";
  let cd = "";
  if (d.next_test) cd += `<div>試験まで <b>${d.next_test.days}</b> 日</div><div class="small">${jpDate(d.next_test.date, false)}</div>`;
  else cd += `<div>入社まで <b>${d.days_to_join}</b> 日</div>`;
  $("countdown").innerHTML = cd;

  const planned = d.planned_minutes || 60;
  const doneMin = d.studied_minutes || 0;
  $("today-minutes").textContent = `${doneMin} / ${planned} 分`;
  $("today-bar").style.width = Math.min(100, (doneMin / planned) * 100) + "%";

  $("task-list").innerHTML = d.tasks.map((t, i) => {
    let action = "";
    let status = "";
    if (t.type === "deck") {
      const n = t.queue.length;
      status = n ? `復習 ${t.review_count}・新しく ${t.new_count}` : "今日の分は終わり";
      action = n ? `<button class="primary task-go" data-i="${i}">始める</button>` : `<span class="check">✓</span>`;
    } else if (t.done) {
      status = `${t.minutes_done}分 記録済み`;
      action = `<button class="ghost small task-undo" data-id="${esc(t.id)}">取り消し</button>`;
    } else {
      status = "本・問題集・アプリの外でやる";
      action = `<span class="done-wrap"><input type="number" inputmode="numeric" class="min-in" id="min-${i}" value="${t.minutes}" min="1" max="600">分
        <button class="primary task-done" data-i="${i}">完了</button></span>`;
    }
    const spent = t.type === "deck" && t.minutes_done ? `・${t.minutes_done}分` : "";
    return `<div class="task${t.done ? " done" : ""}${t.optional ? " optional" : ""}">
      <div class="task-main">
        <div class="task-title"><b>${esc(t.title)}</b> <span class="muted small">${t.minutes}分</span></div>
        <div class="small muted">${esc(status)}${spent}</div>
        <details class="how"><summary>やり方</summary><div class="small">${esc(t.how)}</div></details>
      </div>
      <div class="task-act">${action}</div>
    </div>`;
  }).join("");

  const weak = d.weak_parts || [];
  $("weak-card").hidden = weak.length === 0;
  $("weak-list").innerHTML = weak.map((p) =>
    `<div class="weak-item"><b>Part ${p}</b><span class="muted">${Math.round((d.part_accuracy[p] || 0) * 100)}%</span><div class="small">${esc(PART_TIPS[p])}</div></div>`
  ).join("");
}

function startSession(items, taskId, title) {
  if (!items || !items.length) { toast("今は出す項目がありません"); return; }
  showTab("today", true);
  queue = items.slice();
  idx = 0;
  sessionTotal = queue.length;
  sessionDone = 0;
  retried = new Set();
  session = { taskId, title, start: Date.now(), acc: 0 };
  warmUpSpeech();  // ボタンを押したこの瞬間に、読み上げを起動しておく
  $("session-title").textContent = title || "";
  $("today-home").hidden = true;
  $("done").hidden = true;
  $("study").hidden = false;
  document.body.classList.add("studying");  // 下のタブを隠し、評価ボタンを画面の下に固定
  showCard();
}

// 学習画面にいた時間を記録する（30秒未満は次に持ち越す）。
// 記録は端末に残るので、アプリを閉じる直前でも消えない（送るのは次の同期）
async function recordTime(s) {
  if (!s) return;
  let ms = s.acc || 0;
  if (s.start) ms += Date.now() - s.start;
  s.start = null;
  s.acc = 0;
  const min = ms / 60000;
  if (min < 0.5) { s.acc = ms; return; }
  const body = { minutes: Math.min(90, Math.max(1, Math.round(min))), kind: s.title || "学習", task: s.taskId || "" };
  await api("/api/study", body).catch(() => {});
}

function cardFace(it) {
  // 種類ごとに「表」と「裏」を決める
  const c = it.content || {};
  const kind = it.deck_kind || deckInfo(it.book).kind;
  const hasContent = !!(c.word || c.meaning || c.note);
  if (kind === "speak") {
    return { prompt: "英語で言ってみよう（声に出す）", front: c.meaning || "", sub: "", answer: c.word || "",
             answerJa: "", example: "", exampleJa: "", note: c.note || "", english: c.word || "", hasContent };
  }
  if (kind === "number" && !hasContent) {
    return { prompt: "", front: "", sub: "", hasContent: false };
  }
  return { prompt: "", front: c.word || "（単語なし）", sub: c.sub || "", answer: c.meaning || "",
           example: c.example || "", exampleJa: c.example_ja || "", note: c.note || "",
           english: c.word || "", hasContent };
}

function showCard() {
  if (idx >= queue.length) return finishSession();
  const it = queue[idx];
  const f = cardFace(it);
  const info = deckInfo(it.book);
  $("f-book").textContent = info.short || info.name;
  $("f-kind").textContent = KIND_LABEL[it.kind] || "";
  $("f-num").textContent = numLabel(it.book, it.num);
  $("f-prompt").textContent = f.prompt || "";
  const w = $("f-word");
  if (f.hasContent) {
    w.textContent = f.front;
    w.classList.toggle("ja", (it.deck_kind || info.kind) === "speak");
    w.classList.remove("placeholder");
  } else {
    w.textContent = `本で ${numLabel(it.book, it.num)} を開いてください`;
    w.classList.add("placeholder");
    w.classList.remove("ja");
  }
  $("f-sub").textContent = f.sub || "";
  $("f-meaning").textContent = f.answer || "";
  $("f-meaning").classList.toggle("en", (it.deck_kind || info.kind) === "speak");
  $("f-example").textContent = f.example || "";
  $("f-example-ja").textContent = f.exampleJa || "";
  // 長い説明（語根・関連・ヒント）はたたんでおく
  const note = f.note || "";
  $("f-note").innerHTML = note.length > 40
    ? `<details><summary>語根・関連・ヒント</summary><div>${esc(note)}</div></details>` : esc(note);
  $("f-answer").hidden = true;
  $("heard").hidden = true;
  $("f-hint").textContent = f.hasContent ? "" : "本を見て、覚えていたかどうかで選んでください。";
  const kind = it.deck_kind || info.kind;
  const canSpeak = "speechSynthesis" in window && !!f.english;
  $("speak-btn").hidden = !canSpeak || kind === "speak";  // 英作文は答えを見てから
  $("slow-btn").hidden = !canSpeak || kind === "speak";
  $("mic-btn").hidden = !(CAN_MIC && f.english);
  $("mic-btn").textContent = "🎤 言ってみる";
  $("after").hidden = true;
  // 単語・熟語は4択。選択肢が作れないとき（意味がない・語が少なすぎる）は、今までどおり答えを見る形
  choice = null;
  if ((kind === "word" || kind === "phrase" || kind === "number") && f.hasContent && engine) {
    const opts = engine.choices(it.book, it.num);
    if (opts && opts.length >= 3) choice = { opts, answered: false, rating: null };
  }
  $("choices").hidden = !choice;
  if (choice) {
    $("choices").innerHTML = choice.opts.map((o, i) =>
      `<button class="choice" data-i="${i}"><span class="choice-n">${i + 1}</span>${esc(o.text)}</button>`).join("") +
      `<button class="choice dunno" data-i="-1">わからない</button>`;
  }
  $("reveal-btn").hidden = !f.hasContent || !!choice;
  $("rate").hidden = f.hasContent || !!choice;
  $("known-btn").hidden = !!it.card;
  $("rate").classList.toggle("three", !!it.card);
  // 英語が表に出るカードは、出たときに自動で読み上げる（英作文は答えを見たときに読む）。
  // 画面が切り替わった直後は出だしが欠けやすいので、少しだけ待つ
  if (canSpeak && kind !== "speak") speak(f.english, 0.9, SPEAK_DELAY.show);
  $("undo-btn").disabled = sessionDone === 0;
  const done = Math.min(sessionDone, sessionTotal);
  $("progress-bar").style.width = (sessionTotal ? (done / sessionTotal) * 100 : 0) + "%";
  $("progress-text").textContent = `${done} / ${sessionTotal}`;
}

function reveal() {
  if ($("reveal-btn").hidden) return;
  const it = queue[idx];
  $("f-answer").hidden = false;
  $("reveal-btn").hidden = true;
  $("rate").hidden = false;
  const f = cardFace(it);
  if ("speechSynthesis" in window && f.english) {
    $("speak-btn").hidden = false;
    $("slow-btn").hidden = false;
    // 英作文は答えを見たら自動で読み上げる（真似して言う）
    if ((it.deck_kind || deckInfo(it.book).kind) === "speak") speak(f.english, 0.9, SPEAK_DELAY.answer);
  }
}

// 4択で選んだ：正解・不正解を見せ、解説を開いて例文を読み上げる。評価は「次へ」で送る
function choose(i) {
  if (!choice || choice.answered || busy) return;
  const it = queue[idx];
  const picked = i >= 0 ? choice.opts[i] : null;
  const ok = !!(picked && picked.correct);
  choice.answered = true;
  choice.rating = ok ? 2 : 0;
  $("choices").querySelectorAll(".choice").forEach((b) => {
    const j = Number(b.dataset.i);
    b.disabled = true;
    if (j >= 0 && choice.opts[j].correct) b.classList.add("ok");
    else if (j === i && j >= 0) b.classList.add("ng");
    else b.hidden = true;  // 正解と選んだもの以外はたたみ、解説が画面に入るようにする
  });
  $("f-answer").hidden = false;
  requestAnimationFrame(() => $("flash").scrollIntoView({ block: "start", behavior: "smooth" }));
  $("after").hidden = false;
  $("after-msg").textContent = ok ? "正解" : (i >= 0 ? "ちがいます" : "答え");
  $("after-msg").className = "after-msg " + (ok ? "ok" : "ng");
  $("hard-btn").hidden = !ok;
  $("known2-btn").hidden = !ok || !!it.card;  // 初めての語で正解したときだけ
  // 例文があれば例文を、なければ単語をもう一度読み上げる
  const f = cardFace(it);
  if ("speechSynthesis" in window) speak(f.example || f.english, 0.9, SPEAK_DELAY.answer);
}

async function rate(r, fromChoice) {
  if (busy || idx >= queue.length || ($("rate").hidden && !fromChoice)) return;
  const it = queue[idx];
  if (r === 3 && it.card) return;
  busy = true;
  // 応答が届かず押し直したときは同じ ID を送り、二重に採点されないようにする
  if (!it.rid || it.ridRating !== r) { it.rid = newRid(); it.ridRating = r; }
  try {
    const res = await api("/api/answer", { book: it.book, num: it.num, rating: r, rid: it.rid });
    it.card = res.card;
    it.rid = null;
    if (!session) return;  // 送信中に「やめる」が押された：画面はもう戻っている
    if (r === 0 && !retried.has(key(it))) {
      // 忘れた項目は、この回の最後にもう一度出す
      retried.add(key(it));
      queue.push({ ...it, kind: "again" });
      sessionTotal++;
    }
    idx++;
    sessionDone++;
    if (recog) { try { recog.abort(); } catch (e) { /* なし */ } recog = null; }
    showCard();
  } catch (e) { /* toast 済み */ } finally { busy = false; }
}

async function undo() {
  if (busy || sessionDone === 0 || idx === 0) return;
  busy = true;
  try {
    const last = queue[idx - 1];
    const res = await api("/api/undo", { book: last.book, num: last.num });
    if (!session) return;  // 送信中に「やめる」が押された
    const it = res.item;
    const k = key(it);
    for (let i = queue.length - 1; i >= idx; i--) {
      if (key(queue[i]) === k && queue[i].kind === "again") {
        queue.splice(i, 1);
        sessionTotal--;
        retried.delete(k);
      }
    }
    idx--;
    queue[idx] = { ...queue[idx], card: it.card, content: it.content };
    sessionDone = Math.max(0, sessionDone - 1);
    $("study").hidden = false;
    $("done").hidden = true;
    $("today-home").hidden = true;
    showCard();
    toast("ひとつ戻しました");
  } catch (e) { /* toast 済み */ } finally { busy = false; }
}

async function finishSession() {
  const s = session;
  session = null;
  $("study").hidden = true;
  document.body.classList.remove("studying");
  $("done").hidden = false;
  $("done-title").textContent = "おつかれさまでした";
  $("done-text").textContent = `${sessionDone} 回答えました。忘れた項目は明日また出ます。`;
  await recordTime(s);
  if (pendingData) { const d = pendingData; pendingData = null; await makeEngine(d).catch(() => {}); }
  await loadToday().catch(() => {});
}

async function quitSession() {
  const s = session;
  session = null;
  backHome();
  await recordTime(s);
  await loadToday().catch(() => {});
}

function backHome() {
  $("study").hidden = true;
  document.body.classList.remove("studying");
  $("done").hidden = true;
  $("today-home").hidden = false;
  session = null;
  if (pendingData) { const d = pendingData; pendingData = null; makeEngine(d).then(() => loadToday()).catch(() => {}); return; }
  loadToday().catch(() => {});
}

// ---------- 読み上げ ----------
// iPhone の読み上げは、止めた直後に読む・起動したてで読む・声が決まっていないと、出だしが欠けやすい。
// そこで ①読んでいるときだけ止め、止めたら少し待つ ②学習を始めたときに無音で起動しておく ③声を決めておく。
const VOICE_KEY = "eigo.voice";
// 読み上げまでの待ち時間（ミリ秒）。出だしが欠けないよう、少しあけてから読む（2026-12-02 本人の希望で +0.3秒）
const SPEAK_DELAY = { show: 550, answer: 450, button: 300 };
let ttsVoice = null;
let ttsWarm = false;
let ttsTimer = null;

function englishVoices() {
  if (!("speechSynthesis" in window)) return [];
  return speechSynthesis.getVoices().filter((v) => /^en[-_]US/i.test(v.lang));
}
function pickVoice() {
  const vs = englishVoices();
  let saved = null;
  try { saved = localStorage.getItem(VOICE_KEY); } catch (e) { saved = null; }
  ttsVoice = vs.find((v) => v.voiceURI === saved) ||
    vs.find((v) => v.localService && /enhanced|premium|拡張|高品質/i.test(v.name)) ||
    vs.find((v) => v.localService && /Samantha|Ava|Allison|Susan|Zoe|Evan|Nathan|Tom/i.test(v.name)) ||
    vs.find((v) => v.localService) || vs[0] || null;
  renderVoiceSelect();
}
function renderVoiceSelect() {
  const sel = $("voice-select");
  if (!sel) return;
  const vs = englishVoices();
  sel.innerHTML = vs.length ? vs.map((v) => `<option value="${esc(v.voiceURI)}"${ttsVoice && v.voiceURI === ttsVoice.voiceURI ? " selected" : ""}>${esc(v.name)}${v.localService ? "" : "（ネット）"}</option>`).join("")
    : `<option>（英語の声が見つかりません）</option>`;
}
// 学習を始めたとき（ボタンを押した瞬間）に呼ぶ：無音で読み上げを起動しておく
function warmUpSpeech() {
  if (ttsWarm || !("speechSynthesis" in window)) return;
  ttsWarm = true;
  const u = new SpeechSynthesisUtterance(" ");
  u.volume = 0;
  u.lang = "en-US";
  if (ttsVoice) u.voice = ttsVoice;
  speechSynthesis.speak(u);
}
function speak(text, rateV, delay) {
  if (!text || !("speechSynthesis" in window)) return;
  clearTimeout(ttsTimer);
  const busyNow = speechSynthesis.speaking || speechSynthesis.pending;
  if (busyNow) speechSynthesis.cancel();
  const go = () => {
    const u = new SpeechSynthesisUtterance(text);
    if (ttsVoice) { u.voice = ttsVoice; u.lang = ttsVoice.lang; } else u.lang = "en-US";
    u.rate = rateV || 0.9;
    speechSynthesis.speak(u);
  };
  const wait = Math.max(delay || 0, busyNow ? 180 : 0);
  if (wait) ttsTimer = setTimeout(go, wait); else go();
}
if ("speechSynthesis" in window) {
  pickVoice();
  speechSynthesis.addEventListener ? speechSynthesis.addEventListener("voiceschanged", pickVoice) : (speechSynthesis.onvoiceschanged = pickVoice);
}

function speakCurrent(slow) {
  const it = queue[idx];
  if (!it) return;
  const f = cardFace(it);
  const revealed = !$("f-answer").hidden;
  const kind = it.deck_kind || deckInfo(it.book).kind;
  // 押すたびに同じ音声をもう一度流す。答えたあとは、単語と例文を続けて読む
  const text = kind !== "speak" && revealed && f.example ? `${f.english}. ${f.example}` : f.english;
  speak(text, slow ? 0.6 : 0.9, SPEAK_DELAY.button);
}

// 言ってみる：音声認識（使える端末だけ）。答えとどれだけ合っているかを出す
function normWords(s) { return String(s || "").toLowerCase().replace(/[^a-z0-9' ]+/g, " ").split(/\s+/).filter(Boolean); }
function matchRate(said, target) {
  const a = normWords(said), b = normWords(target);
  if (!b.length) return 0;
  const pool = a.slice();
  let hit = 0;
  for (const w of b) { const i = pool.indexOf(w); if (i >= 0) { hit++; pool.splice(i, 1); } }
  return Math.round((hit / b.length) * 100);
}
function listen() {
  if (!CAN_MIC || recog) return;
  const it = queue[idx];
  const target = cardFace(it).english;
  const mine = new SR();
  recog = mine;
  mine.lang = "en-US";
  mine.interimResults = false;
  mine.maxAlternatives = 1;
  $("mic-btn").textContent = "🎤 聞いています…";
  mine.onresult = (e) => {
    if (recog !== mine) return;
    const said = e.results[0][0].transcript;
    const r = matchRate(said, target);
    const h = $("heard");
    h.hidden = false;
    h.innerHTML = `聞こえた英語：<b>${esc(said)}</b>　<span class="${r >= 80 ? "ok" : r >= 50 ? "mid" : "ng"}">一致 ${r}%</span>`;
  };
  mine.onerror = (e) => {
    if (e.error === "aborted") return;  // 次のカードへ進んだときに止めたもの
    toast(e.error === "not-allowed" || e.error === "service-not-allowed" ? "マイクが許可されていません"
      : e.error === "no-speech" ? "声が聞こえませんでした" : "聞き取れませんでした");
  };
  mine.onend = () => {
    if (recog !== mine) return;  // 古い認識の終わりで、新しい認識を消さない
    recog = null;
    $("mic-btn").textContent = "🎤 言ってみる";
  };
  try { mine.start(); } catch (e) { recog = null; $("mic-btn").textContent = "🎤 言ってみる"; }
}

// ---------- 1項目のシート ----------

function cardState(card) {
  if (!card) return "まだ";
  const due = card.due ? `次は ${jpDate(card.due)}` : "";
  return `${card.reps}回連続で正解・間隔 ${card.interval}日・忘れた回数 ${card.lapses}　${due}`;
}

function openSheet(it) {
  sheetItem = it;
  const kind = deckInfo(it.book).kind;
  $("sheet-title").textContent = `${deckInfo(it.book).name} ${numLabel(it.book, it.num)}`;
  $("sheet-state").textContent = cardState(it.card);
  $("lbl-word").textContent = it.book === "kami" ? "項目名" : kind === "speak" ? "英語" : "単語・フレーズ";
  $("lbl-meaning").textContent = kind === "speak" ? "日本語" : "意味";
  $("lbl-note").textContent = it.book === "kami" ? "解説・ポイント" : "メモ";
  const f = $("content-form");
  const c = it.content || {};
  for (const n of ["word", "sub", "meaning", "example", "example_ja", "note"]) f.elements[n].value = c[n] || "";
  $("sheet").hidden = false;
}

const FIELDS = ["word", "meaning", "example", "example_ja", "note", "sub"];

async function saveContent(e) {
  e.preventDefault();
  const f = e.target;
  const body = { book: sheetItem.book, num: sheetItem.num };
  for (const n of FIELDS) body[n] = f.elements[n].value;
  await api("/api/content", body);
  const filled = FIELDS.some((n) => body[n].trim());
  const content = filled ? Object.fromEntries(FIELDS.map((n) => [n, body[n].trim()])) : null;
  sheetItem.content = content;
  for (const q of queue) if (key(q) === key(sheetItem)) q.content = content;
  $("sheet").hidden = true;
  toast("保存しました");
  if (!$("study").hidden) {
    const rateShown = !$("rate").hidden;
    showCard();
    if (rateShown) reveal();
  }
  if (!$("tab-books").hidden) renderItems();
}

// ---------- 計画 ----------

async function loadPlan() {
  planData = await api("/api/plan");
  renderPlan();
}

function renderPlan() {
  const p = planData;
  const today = p.today;
  const next = p.tests.find((t) => t.date >= today);
  $("plan-count").innerHTML = next ? `<div>${esc(next.label)}まで <b>${daysBetween(today, next.date)}</b> 日</div>` :
    `<div>入社まで <b>${daysBetween(today, p.join)}</b> 日</div>`;

  $("phase-list").innerHTML = p.phases.map((ph, i) => {
    const cur = ph.start <= today && today <= ph.end;
    const past = ph.end < today;
    const total = daysBetween(ph.start, ph.end) + 1;
    const gone = cur ? daysBetween(ph.start, today) + 1 : past ? total : 0;
    return `<div class="phase${cur ? " cur" : ""}${past ? " past" : ""}">
      <div class="row-between"><b>${i + 1}. ${esc(ph.name)}</b><span class="small muted">${shortDate(ph.start)}〜${shortDate(ph.end)}（${total}日）</span></div>
      <div class="bar"><div style="width:${(gone / total) * 100}%"></div></div>
      <div class="small">${esc(ph.goal)}</div>
      <div class="small muted">目安：${esc(ph.milestone)}</div>
    </div>`;
  }).join("") + `<div class="small muted">試験：${p.tests.map((t) => `${jpDate(t.date, false)}（${esc(t.label)}）`).join("、")}　入社：${jpDate(p.join, false)}ごろ</div>`;

  // 週の時間
  const W = 600, H = 150, pad = 24;
  const maxM = Math.max(480, ...p.weeks.map((w) => w.minutes));
  const bw = (W - pad * 2) / p.weeks.length;
  const yT = H - 22 - (420 / maxM) * (H - 40);
  let svg = `<line x1="${pad}" x2="${W - pad}" y1="${yT}" y2="${yT}" stroke="var(--good)" stroke-dasharray="4 4"/>`;
  p.weeks.forEach((w, i) => {
    const h = (w.minutes / maxM) * (H - 40);
    const x = pad + i * bw;
    svg += `<rect x="${x + 6}" y="${H - 22 - h}" width="${bw - 12}" height="${h}" rx="3" fill="var(--accent)"><title>${w.minutes}分</title></rect>`;
    svg += `<text x="${x + bw / 2}" y="${H - 6}" font-size="11" text-anchor="middle" fill="var(--sub)">${shortDate(w.start)}</text>`;
    if (w.minutes) svg += `<text x="${x + bw / 2}" y="${H - 26 - h}" font-size="11" text-anchor="middle" fill="var(--ink)">${w.minutes}</text>`;
  });
  $("week-chart").innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="週ごとの勉強時間">${svg}</svg>`;
  const tw = p.weeks[p.weeks.length - 1];
  $("week-text").textContent = `今週 ${tw.minutes}分・${tw.days}日（点線が目標の420分）。これまでの合計 ${Math.round(p.total_minutes / 60 * 10) / 10} 時間。`;

  // スコア
  const tests = p.tests_done.filter((t) => t.total != null);
  const target = p.settings.target_score, cur = p.settings.current_score;
  // 設定がまだ届いていない端末では、開始時の点と目標の線を出さない
  const pts = [...(cur != null ? [{ date: "start", total: cur, label: "開始時" }] : []), ...tests];
  const lo = 400, hi = 990;
  const y = (v) => H - 20 - ((v - lo) / (hi - lo)) * (H - 36);
  let s2 = target == null ? "" : `<line x1="${pad}" x2="${W - pad}" y1="${y(target)}" y2="${y(target)}" stroke="var(--good)" stroke-dasharray="4 4"/>
    <text x="${W - pad}" y="${y(target) - 4}" font-size="11" text-anchor="end" fill="var(--good)">目標 ${target}</text>`;
  const step = (W - pad * 2) / Math.max(1, pts.length - 1 || 1);
  let path = "";
  pts.forEach((t, i) => {
    const x = pts.length === 1 ? W / 2 : pad + i * step;
    path += (i ? " L" : "M") + `${x} ${y(t.total)}`;
    s2 += `<circle cx="${x}" cy="${y(t.total)}" r="4" fill="var(--accent)"/><text x="${x}" y="${y(t.total) - 8}" font-size="11" text-anchor="middle" fill="var(--ink)">${t.total}</text>
      <text x="${x}" y="${H - 4}" font-size="10" text-anchor="middle" fill="var(--sub)">${t.date === "start" ? "開始" : shortDate(t.date)}</text>`;
  });
  s2 = `<path d="${path}" fill="none" stroke="var(--accent)" stroke-width="2"/>` + s2;
  $("score-chart").innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="スコアの推移">${s2}</svg>`;
  $("score-text").textContent = tests.length ? `最新 ${tests[tests.length - 1].total}点。模試や本番の結果は「記録」から入れる。` :
    "模試や本番の結果を「記録」に入れると、ここに推移が出ます。";

  $("deck-progress").innerHTML = p.decks.map((d) => {
    const m = (d.mastered / d.count) * 100, l = ((d.seen - d.mastered) / d.count) * 100;
    return `<div class="prog"><div class="row-between"><span>${esc(d.name)}</span><span class="small">定着 <b>${d.mastered}</b>・覚え中 ${d.seen - d.mastered} / ${d.count}</span></div>
      <div class="bar two"><div class="m" style="width:${m}%"></div><div class="l" style="width:${l}%"></div></div></div>`;
  }).join("");
  $("plan-notes").innerHTML = p.notes.map((n) => `<li>${esc(n)}</li>`).join("");
}

function daysBetween(a, b) { return Math.round((new Date(b + "T00:00:00") - new Date(a + "T00:00:00")) / 86400000); }

// ---------- 単語帳 ----------

function renderDeckSeg() {
  const order = ["tv", "kinfre", "kami", "my", "pv", "idiom", "sent", "biz", "tsl", "bsl"];
  $("book-seg").innerHTML = order.filter((d) => decks[d] && (decks[d].count || decks[d].kind === "number" || d === "my"))
    .map((d) => `<button data-book="${d}" class="${d === currentDeck ? "on" : ""}">${esc(decks[d].short)}</button>`).join("");
}

async function loadItems() {
  if (!decks[currentDeck]) await loadToday();
  renderDeckSeg();
  itemsData = await api(`/api/items?book=${currentDeck}&page=${currentPage}`);
  renderItems();
}

function stateClass(it) {
  const c = it.card;
  if (!c) return "s-none";
  if (it.mastered) return "s-master";
  if (c.lapses >= 2) return "s-hard";
  return "s-learn";
}

function renderItems() {
  const d = itemsData;
  if (!d) return;
  const info = deckInfo(d.book);
  $("deck-title").textContent = info.name;
  $("deck-stat").textContent = `${d.count} ${d.kind === "speak" ? "文" : "件"}`;
  $("deck-study").disabled = d.count === 0;
  $("pager").hidden = d.pages <= 1;
  $("page-select").innerHTML = Array.from({ length: d.pages }, (_, i) =>
    `<option value="${i}"${i === d.page ? " selected" : ""}>${i * 100 + 1}–${Math.min(d.count, (i + 1) * 100)}</option>`).join("");
  $("page-prev").disabled = d.page === 0;
  $("page-next").disabled = d.page >= d.pages - 1;
  const grid = d.kind === "number";
  $("num-grid").hidden = !grid;
  $("item-list").hidden = grid;
  if (grid) {
    $("num-grid").innerHTML = d.items.map((it) =>
      `<button class="${stateClass(it)}${it.content ? " has" : ""}" data-num="${it.num}">${it.num}</button>`).join("");
  } else {
    $("item-list").innerHTML = d.items.map((it) => {
      const c = it.content || {};
      const a = d.kind === "speak" ? c.meaning : c.word;
      const b = d.kind === "speak" ? c.word : c.meaning;
      return `<button class="item" data-num="${it.num}"><i class="dot ${stateClass(it)}"></i>
        <span class="item-a">${esc(a)}</span><span class="item-b muted">${esc(b)}</span></button>`;
    }).join("") || `<div class="muted small">まだ入っていません。${d.book === "my" ? "辞書から「＋自分の単語帳」で足せます。" : ""}</div>`;
  }
  $("import-card").hidden = !(d.kind === "number" || d.book === "my");
}

async function studyDeck() {
  const res = await api(`/api/deck?deck=${currentDeck}&new=10`);
  startSession(res.queue, null, deckInfo(currentDeck).name);
}

async function importCsv() {
  const text = $("csv-text").value;
  if (!text.trim()) { toast("CSV を貼り付けるか、ファイルを選んでください"); return; }
  const res = await api("/api/import", { book: currentDeck, csv: text, overwrite: $("csv-overwrite").checked });
  $("csv-result").textContent = `${deckInfo(currentDeck).name}：${res.rows} 行のうち ${res.imported} 件を取り込みました`;
  await loadItems();
}

// ---------- 辞書 ----------

async function lookup(q) {
  if (!q.trim()) return;
  const d = await api("/api/dict?q=" + encodeURIComponent(q.trim()));
  $("dict-decks").innerHTML = d.decks.length ? `<div class="card"><h2>単語帳にあります</h2>${d.decks.map((h) =>
    `<div class="dict-row"><div><b>${esc(h.word)}</b> <span class="tag">${esc(h.deck)}</span>${h.card ? ` <span class="tag">学習中</span>` : ""}
      <div class="small">${esc(h.meaning)}</div></div></div>`).join("")}</div>` : "";
  $("dict-results").innerHTML = d.dict.length ? d.dict.map((r, i) =>
    `<div class="card dict-row"><div class="dict-main"><b class="dict-word">${esc(r.word)}</b>
      <button class="ghost small dict-say" data-w="${esc(r.word)}">🔊</button>
      <div class="small">${esc(r.meaning)}</div></div>
      <button class="ghost small dict-add" data-i="${i}">＋自分の単語帳</button></div>`).join("") :
    `<div class="muted small">見つかりませんでした。</div>`;
  $("dict-results").dataset.items = JSON.stringify(d.dict);
}

function shortMeaning(m) {
  // 辞書の訳は長いので、最初の2つまで
  return String(m || "").replace(/《[^》]*》/g, "").split(" / ").slice(0, 2).join(" / ").trim();
}

// ---------- 記録 ----------

function renderPartInputs() {
  $("parts-in").innerHTML = Object.entries(PART_SIZES).map(([p, n]) =>
    `<label>Part ${p}<input type="number" inputmode="numeric" min="0" max="${n}" data-part="${p}">/ ${n}</label>`
  ).join("");
}

async function saveTest(e) {
  e.preventDefault();
  const f = e.target;
  const parts = {};
  for (const inp of $("parts-in").querySelectorAll("input")) {
    if (inp.value !== "") parts[inp.dataset.part] = [Number(inp.value), PART_SIZES[inp.dataset.part]];
  }
  await api("/api/test", {
    date: f.elements.date.value, label: f.elements.label.value,
    listening: f.elements.listening.value, reading: f.elements.reading.value, parts,
  });
  f.reset();
  f.elements.date.value = isoToday();
  toast("保存しました");
  await loadStats();
}

async function loadStats() {
  statsData = await api("/api/stats");
  renderStats();
}

function renderStats() {
  const st = statsData;
  $("streak").innerHTML = `<b>${st.streak}</b> 日つづけて勉強`;
  $("chart").innerHTML = chartSvg(st.per_day);
  const acc = st.part_accuracy || {};
  const weak = new Set((st.weak_parts || []).map(String));
  const keys = Object.keys(acc);
  $("acc-card").hidden = keys.length === 0;
  $("acc-bars").innerHTML = keys.map((p) => {
    const v = Math.round(acc[p] * 100);
    return `<div class="bar-row"><span>Part ${p}</span><div class="bar${weak.has(p) ? " weak" : ""}"><div style="width:${v}%"></div></div><span>${v}%</span></div>`;
  }).join("");
  $("test-list").innerHTML = st.tests.slice().reverse().map((t) => {
    const parts = Object.entries(t.parts).map(([p, [c, n]]) => `P${p} ${c}/${n}`).join("　");
    const score = t.total != null ? `<b>${t.total}</b>点${t.listening != null ? `（L ${t.listening} / R ${t.reading}）` : ""}` : "";
    return `<div class="card test-item"><div><div>${jpDate(t.date)}　${esc(t.label)}</div><div>${score}</div><div class="tparts">${parts}</div></div>
      <button class="ghost small del" data-id="${t.id}">削除</button></div>`;
  }).join("");
  $("hard-card").hidden = st.hard.length === 0;
  $("hard-list").innerHTML = st.hard.map((h) =>
    `<button data-book="${h.book}" data-num="${h.num}">${esc(deckInfo(h.book).short)} ${numLabel(h.book, h.num)} ×${h.lapses}</button>`
  ).join("");
  const f = $("settings-form");
  for (const k of ["test_date", "current_score", "target_score", "daily_minutes"]) f.elements[k].value = st.settings[k] ?? "";
  $("version").textContent = "版 " + VERSION;
  renderSyncStatus();
  // パソコンのブラウザで開いているときは、iPhone に入れるための QR コードを出す
  const standalone = navigator.standalone || matchMedia("(display-mode: standalone)").matches;
  $("qr-wrap").hidden = standalone || typeof qrcode !== "function" || !cfg;
  if (!$("qr-wrap").hidden) {
    const url = location.origin + location.pathname + "?c=" + cfg.src;
    const qr = qrcode(0, "M");
    qr.addData(url);
    qr.make();
    $("qr").innerHTML = qr.createSvgTag({ cellSize: 4, margin: 2 });
  }
}

function chartSvg(perDay) {
  const W = 600, H = 150, pad = 20, n = 30;
  const days = [];
  const base = new Date(isoToday() + "T00:00:00");
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(base);
    d.setDate(d.getDate() - i);
    const iso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    days.push({ iso, d, ...(perDay[iso] || {}) });
  }
  const maxA = Math.max(10, ...days.map((x) => x.answers || 0));
  const maxM = Math.max(60, ...days.map((x) => x.minutes || 0));
  const bw = (W - pad * 2) / n;
  let bars = "", dots = "", labels = "";
  days.forEach((x, i) => {
    const h = ((x.answers || 0) / maxA) * (H - 40);
    const xx = pad + i * bw;
    bars += `<rect x="${xx + 2}" y="${H - 20 - h}" width="${bw - 4}" height="${h}" rx="2" fill="var(--accent)"><title>${x.iso} ${x.answers || 0}回</title></rect>`;
    if (x.minutes) {
      const y = H - 20 - (x.minutes / maxM) * (H - 40);
      dots += `<circle cx="${xx + bw / 2}" cy="${y}" r="3.5" fill="var(--hard)"><title>${x.minutes}分</title></circle>`;
    }
    if ((n - 1 - i) % 7 === 0) labels += `<text x="${xx + bw / 2}" y="${H - 4}" font-size="11" text-anchor="middle" fill="var(--sub)">${x.d.getMonth() + 1}/${x.d.getDate()}</text>`;
  });
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="この30日の記録">${bars}${dots}${labels}</svg>`;
}

async function saveSettings(e) {
  e.preventDefault();
  const f = e.target;
  const body = {};
  for (const k of ["test_date", "current_score", "target_score", "daily_minutes"]) body[k] = f.elements[k].value;
  await api("/api/settings", body);
  toast("保存しました");
  await loadToday();
}

// ---------- タブ ----------

function showTab(name, keepStudy) {
  for (const b of document.querySelectorAll(".tabs button")) b.classList.toggle("on", b.dataset.tab === name);
  for (const s of document.querySelectorAll(".tab")) s.hidden = s.id !== "tab-" + name;
  window.scrollTo(0, 0);
  if (keepStudy) return;
  if (name === "today" && $("study").hidden) loadToday().catch(() => {});
  if (name === "plan") loadPlan().catch(() => {});
  if (name === "books") loadItems().catch(() => {});
  if (name === "stats") loadStats().catch(() => {});
  if (name === "dict") setTimeout(() => $("dict-q").focus(), 50);
}

function bind() {
  for (const b of document.querySelectorAll(".tabs button")) b.addEventListener("click", () => showTab(b.dataset.tab));

  $("task-list").addEventListener("click", async (e) => {
    const go = e.target.closest(".task-go");
    if (go) {
      // ほかの端末で答えた分が混ざらないよう、始める前に読み直す
      warmUpSpeech();  // 読み直しを待つ前の、押した瞬間に読み上げを起動する（iPhone は押した瞬間でないと起動できない）
      const id = todayData.tasks[Number(go.dataset.i)].id;
      go.disabled = true;
      try {
        await loadToday();
        const t = todayData.tasks.find((x) => x.id === id);
        if (t && t.queue && t.queue.length) startSession(t.queue, t.id, t.title);
        else toast("このタスクは終わっています");
      } catch (err) { go.disabled = false; }
      return;
    }
    const dn = e.target.closest(".task-done");
    if (dn) {
      if (dn.disabled) return;
      dn.disabled = true;  // 連打で二重に記録しない
      const i = Number(dn.dataset.i);
      const t = todayData.tasks[i];
      const m = Number($("min-" + i).value) || t.minutes;
      try {
        await api("/api/task/done", { task: t.id, minutes: m });
        toast(`「${t.title}」を記録しました`);
      } catch (err) { /* toast 済み */ }
      await loadToday().catch(() => {});
      return;
    }
    const un = e.target.closest(".task-undo");
    if (un) {
      await api("/api/task/undo", { task: un.dataset.id }).catch(() => {});
      await loadToday().catch(() => {});
    }
  });

  $("quit-btn").addEventListener("click", () => quitSession());
  $("done-back").addEventListener("click", backHome);
  $("reveal-btn").addEventListener("click", reveal);
  $("flash").addEventListener("click", (e) => { if (!e.target.closest("button")) reveal(); });
  for (const b of $("rate").querySelectorAll("button")) b.addEventListener("click", () => rate(Number(b.dataset.r)));
  // 4択
  $("choices").addEventListener("click", (e) => {
    const b = e.target.closest(".choice");
    if (b) choose(Number(b.dataset.i));
  });
  $("next-btn").addEventListener("click", () => { if (choice && choice.answered) rate(choice.rating, true); });
  $("hard-btn").addEventListener("click", () => { if (choice && choice.answered) rate(1, true); });
  $("known2-btn").addEventListener("click", () => { if (choice && choice.answered) rate(3, true); });
  $("undo-btn").addEventListener("click", undo);
  $("speak-btn").addEventListener("click", () => speakCurrent(false));
  $("slow-btn").addEventListener("click", () => speakCurrent(true));
  $("mic-btn").addEventListener("click", listen);
  $("edit-btn").addEventListener("click", () => { if (queue[idx]) openSheet(queue[idx]); });
  $("sheet-close").addEventListener("click", () => { $("sheet").hidden = true; });
  $("sheet").addEventListener("click", (e) => { if (e.target.id === "sheet") $("sheet").hidden = true; });
  $("content-form").addEventListener("submit", (e) => saveContent(e).catch(() => {}));

  $("study-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = e.target;
    try {
      await api("/api/study", { minutes: f.elements.minutes.value, kind: f.elements.kind.value });
      f.elements.minutes.value = "";
      toast("記録しました");
      await loadToday();
    } catch (err) { /* toast 済み */ }
  });

  // 単語帳
  $("book-seg").addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    currentDeck = b.dataset.book;
    currentPage = 0;
    loadItems().catch(() => {});
  });
  $("page-select").addEventListener("change", () => { currentPage = Number($("page-select").value); loadItems().catch(() => {}); });
  $("page-prev").addEventListener("click", () => { if (currentPage > 0) { currentPage--; loadItems().catch(() => {}); } });
  $("page-next").addEventListener("click", () => { currentPage++; loadItems().catch(() => {}); });
  const openFromList = (e) => {
    const b = e.target.closest("button");
    if (!b || !itemsData) return;
    const it = itemsData.items.find((x) => x.num === Number(b.dataset.num));
    if (it) openSheet(it);
  };
  $("num-grid").addEventListener("click", openFromList);
  $("item-list").addEventListener("click", openFromList);
  $("deck-study").addEventListener("click", () => { warmUpSpeech(); studyDeck().catch(() => {}); });
  $("voice-select").addEventListener("change", () => {
    try { localStorage.setItem(VOICE_KEY, $("voice-select").value); } catch (e) { /* 保存できなくても今回は使う */ }
    pickVoice();
    speak("Please send the product catalog to all prospective clients by Friday.");
  });
  $("voice-test").addEventListener("click", () => speak("Please send the product catalog to all prospective clients by Friday."));
  $("csv-file").addEventListener("change", async (e) => {
    const file = e.target.files[0];
    if (file) $("csv-text").value = await file.text();
  });
  $("csv-import").addEventListener("click", () => importCsv().catch(() => {}));
  $("csv-export").addEventListener("click", (e) => {
    e.preventDefault();
    if (!engine) return;
    // 端末の中で CSV を作って保存する
    const blob = new Blob([engine.exportCsv(currentDeck)], { type: "text/csv;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${currentDeck}.csv`;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  });

  // 辞書
  $("dict-form").addEventListener("submit", (e) => { e.preventDefault(); lookup($("dict-q").value).catch(() => {}); });
  $("dict-results").addEventListener("click", async (e) => {
    const say = e.target.closest(".dict-say");
    if (say) { speak(say.dataset.w); return; }
    const add = e.target.closest(".dict-add");
    if (!add) return;
    const items = JSON.parse($("dict-results").dataset.items || "[]");
    const r = items[Number(add.dataset.i)];
    try {
      await api("/api/my/add", { word: r.word, meaning: shortMeaning(r.meaning), note: r.meaning });
      add.textContent = "追加しました";
      add.disabled = true;
    } catch (err) { /* toast 済み */ }
  });

  // 記録
  renderPartInputs();
  $("test-form").elements.date.value = isoToday();
  $("test-form").addEventListener("submit", (e) => saveTest(e).catch(() => {}));
  $("test-list").addEventListener("click", async (e) => {
    const b = e.target.closest(".del");
    if (!b) return;
    if (!b.classList.contains("armed")) {
      b.classList.add("armed");
      b.textContent = "もう一度で削除";
      setTimeout(() => { b.classList.remove("armed"); b.textContent = "削除"; }, 3000);
      return;
    }
    await api("/api/test/delete", { id: b.dataset.id }).catch(() => {});
    await loadStats().catch(() => {});
  });
  $("hard-list").addEventListener("click", async (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    try {
      const book = b.dataset.book, num = Number(b.dataset.num);
      const page = Math.floor((num - 1) / 100);
      const d = await api(`/api/items?book=${book}&page=${page}`);
      const it = d.items.find((x) => x.num === num);
      if (it) openSheet(it);
    } catch (err) { /* toast 済み */ }
  });
  $("settings-form").addEventListener("submit", (e) => saveSettings(e).catch(() => {}));

  // パソコンのキー操作：スペース＝答え、1〜4＝評価、Z＝戻す、S＝読み上げ
  document.addEventListener("keydown", (e) => {
    if ($("tab-today").hidden || $("study").hidden || !$("sheet").hidden || /INPUT|TEXTAREA|SELECT/.test(e.target.tagName)) return;
    if (choice) {
      // 4択：1〜4＝選ぶ、0＝わからない、スペース・Enter＝次へ
      if (!choice.answered && ["1", "2", "3", "4"].includes(e.key)) choose(Number(e.key) - 1);
      else if (!choice.answered && e.key === "0") choose(-1);
      else if (choice.answered && (e.key === " " || e.key === "Enter")) { e.preventDefault(); rate(choice.rating, true); }
      else if (e.key === "z" || e.key === "Z") undo();
      else if (e.key === "s" || e.key === "S") speakCurrent(false);
      return;
    }
    if (e.key === " ") { e.preventDefault(); reveal(); }
    else if (["1", "2", "3", "4"].includes(e.key)) rate(Number(e.key) - 1);
    else if (e.key === "z" || e.key === "Z") undo();
    else if (e.key === "s" || e.key === "S") speakCurrent(false);
  });

  // アプリを切り替えた・閉じたとき：離れていた時間は数えない。戻ったら読み直す
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      if (session && session.start) recordTime(session);
      syncNow().catch(() => {});
      return;
    }
    if (session && !$("study").hidden) {
      session.start = Date.now();
    } else if (engine && $("study").hidden && !$("tab-today").hidden) {
      loadToday().catch(() => {});
    }
    if (engine) { syncNow().catch(() => {}); checkVersion(); }
  });
  window.addEventListener("pagehide", () => { if (session) recordTime(session); });
  window.addEventListener("online", () => syncNow().catch(() => {}));

  $("sync-now").addEventListener("click", () => syncNow().then(() => toast("同期しました")).catch(() => {}));
  $("refetch").addEventListener("click", async () => {
    try {
      const updated = await prepareData(true);
      toast(updated ? "新しいデータに入れ替えました" : "データは最新です");
      refreshView();
    } catch (e) { toast(e.message); }
  });
}

// ---------- 起動 ----------

function setupMsg(html, busyFlag) {
  $("setup").hidden = !html;
  $("setup-text").innerHTML = html || "";
  $("setup-spin").hidden = !busyFlag;
}

// データを用意して engine を作る（2回目からは端末のデータで、すぐ開く）
async function prepareData(force) {
  const r = await EigoStore.ensureData(cfg, (msg) => { if (!engine) setupMsg(esc(msg), true); }, !force);
  if (!engine || r.updated) await makeEngine(r.data);
  return r.updated;
}

async function makeEngine(data) {
  const events = await EigoStore.Store.allEvents();
  const e = new EigoEngine.Engine(data, events);
  e.onEvent = (ev) => {
    EigoStore.Store.addOutbox(ev)
      .then(() => { renderSyncStatus(); scheduleSync(); })
      // 端末に保存できなかった（容量不足など）：画面には出ているが、開き直すと消えることを知らせる
      .catch(() => toast("記録をこの端末に保存できませんでした。空き容量を確かめてください"));
  };
  engine = e;
}

async function boot() {
  bind();
  cfg = EigoStore.loadCfg();
  if (!cfg) {
    setupMsg("設定リンクから開いてください。<br><span class='small muted'>パソコンの Apps Script で <code>showToeicSetupLink</code> を実行すると、リンクがログに出ます。</span>");
    return;
  }
  // ホーム画面に追加したアイコンが ?c= つきのアドレスで開くように、アドレスに残しておく
  if (cfg.src && !location.search.includes("c=")) history.replaceState(null, "", "?c=" + cfg.src);
  try {
    setupMsg("準備しています…", true);
    await prepareData(false);
    setupMsg("");
    await loadToday();
    renderSyncStatus();
    syncNow().catch(() => {});
    // データの版が変わっていないかは、裏で確かめる。変わっていれば（学習中でなければ）すぐ入れ替える
    setTimeout(() => EigoStore.ensureData(cfg, null, false).then(async (r) => {
      if (!r.updated) return;
      if (session) { pendingData = r.data; return; }  // 学習が終わってから入れ替える
      await makeEngine(r.data);
      refreshView();
    }).catch(() => {}), 3000);
  } catch (e) {
    setupMsg(`データを用意できませんでした：${esc(e.message)}<br><span class="small muted">電波を確かめて、開き直してください。</span>
      <br><button class="primary" onclick="location.reload()">もう一度</button>`);
  }
  setInterval(checkVersion, 5 * 60 * 1000);
}

// 画面の新しい版が出ていたら読み直す（学習中は待つ）
async function checkVersion() {
  if (VERSION === "dev" || session) return;
  try {
    const r = await fetch("version.json", { cache: "no-store" });
    const v = (await r.json()).version;
    if (v && v !== VERSION) location.reload();
  } catch (e) { /* 電波がないときは何もしない */ }
}

if ("serviceWorker" in navigator && location.protocol === "https:") {
  navigator.serviceWorker.register("sw.js").catch(() => {});
}
boot();
