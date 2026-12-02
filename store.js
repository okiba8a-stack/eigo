/* store.js — 端末の保存（IndexedDB）と、裏方（Saba Deck の Apps Script）との同期。
   データ（単語帳・辞書・計画）は最初に一度ダウンロードして端末に置く。版が変わったときだけ取り直す。
   記録は「出来事」を端末にためて送る（送れなかった分は outbox に残り、次の機会に送る）。 */
(function (root) {
  "use strict";
  const DB_NAME = "eigo", DB_VER = 1;
  const FILES = ["plan", "decks", "dict", "sent"];  // この順で取る（計画と単語帳があれば先に使い始められる）

  function req2p(r) { return new Promise((ok, ng) => { r.onsuccess = () => ok(r.result); r.onerror = () => ng(r.error); }); }

  const Store = {
    db: null,
    async open() {
      if (this.db) return this.db;
      const r = indexedDB.open(DB_NAME, DB_VER);
      r.onupgradeneeded = () => {
        const db = r.result;
        if (!db.objectStoreNames.contains("kv")) db.createObjectStore("kv");
        if (!db.objectStoreNames.contains("events")) db.createObjectStore("events", { keyPath: "id" });
        if (!db.objectStoreNames.contains("outbox")) db.createObjectStore("outbox", { keyPath: "id" });
      };
      this.db = await req2p(r);
      return this.db;
    },
    async tx(store, mode, fn) {
      const db = await this.open();
      return new Promise((ok, ng) => {
        const t = db.transaction(store, mode);
        const s = t.objectStore(store);
        let out;
        Promise.resolve(fn(s)).then((v) => { out = v; });
        t.oncomplete = () => ok(out);
        t.onerror = () => ng(t.error);
        t.onabort = () => ng(t.error);
      });
    },
    get(key) { return this.tx("kv", "readonly", (s) => req2p(s.get(key))); },
    set(key, val) { return this.tx("kv", "readwrite", (s) => { s.put(val, key); }); },
    del(key) { return this.tx("kv", "readwrite", (s) => { s.delete(key); }); },
    allEvents() { return this.tx("events", "readonly", (s) => req2p(s.getAll())); },
    putEvents(list) { return this.tx("events", "readwrite", (s) => { list.forEach((e) => s.put(e)); }); },
    outbox() { return this.tx("outbox", "readonly", (s) => req2p(s.getAll())); },
    // 新しい出来事：送る箱（outbox）と、手元の出来事の両方に、1つのトランザクションで入れる
    async addOutbox(e) {
      const db = await this.open();
      return new Promise((ok, ng) => {
        const t = db.transaction(["outbox", "events"], "readwrite");
        t.objectStore("outbox").put(e);
        t.objectStore("events").put(e);
        t.oncomplete = () => ok();
        t.onerror = () => ng(t.error);
        t.onabort = () => ng(t.error || new Error("保存を取り消されました"));
      });
    },
    removeOutbox(ids) { return this.tx("outbox", "readwrite", (s) => { ids.forEach((id) => s.delete(id)); }); },
  };

  // ---------- 接続先（?c= の設定） ----------
  const CFG_KEY = "eigo.cfg";
  function readCfgFromUrl() {
    const c = new URLSearchParams(location.search).get("c");
    if (!c) return null;
    try {
      const s = atob(c.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((c.length + 3) % 4));
      const bytes = Uint8Array.from(s, (ch) => ch.charCodeAt(0));
      const cfg = JSON.parse(new TextDecoder().decode(bytes));
      const okApi = /^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(cfg.api || "") ||
        // 手元での試し（パソコンの試し用サーバー）だけは http://127.0.0.1 を許す
        (location.hostname === "127.0.0.1" && /^http:\/\/127\.0\.0\.1:\d+\/fakegas$/.test(cfg.api || ""));
      if (!okApi || !cfg.key) return null;
      return { api: cfg.api, key: String(cfg.key), src: c };
    } catch (e) { return null; }
  }
  function loadCfg() {
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(CFG_KEY) || "null"); } catch (e) { saved = null; }
    const fromUrl = readCfgFromUrl();
    if (fromUrl) {
      // 前に読んだのと同じリンクなら、端末で直した設定を優先。違う接続先なら確かめる
      if (saved && saved.src === fromUrl.src) return saved;
      if (saved && saved.api && saved.api !== fromUrl.api &&
          !confirm("別の接続先のリンクです。切り替えますか？")) return saved;
      try { localStorage.setItem(CFG_KEY, JSON.stringify(fromUrl)); } catch (e) { /* 保存できなくても今回は使う */ }
      return fromUrl;
    }
    return saved;
  }

  // ---------- 裏方を呼ぶ ----------
  async function call(cfg, action, ...args) {
    const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), 60000) : null;
    try {
      const res = await fetch(cfg.api, { method: "POST", body: JSON.stringify({ key: cfg.key, action, args }),
                                         signal: ctrl ? ctrl.signal : undefined });
      const data = await res.json();
      if (!data.ok) {
        const err = new Error(data.error === "bad_key" ? "合言葉が違います" :
          data.error === "unknown_action" ? "裏方（Apps Script）の更新が必要です" : (data.error || "失敗しました"));
        err.code = data.error;
        throw err;
      }
      return data.data;
    } finally { if (timer) clearTimeout(timer); }
  }

  async function gunzipB64(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
    return await new Response(stream).text();
  }

  /* データを用意する。progress(文字列) で様子を知らせる。
     手元にあれば手元のものを返し、版が変わっていれば取り直す（ネットがなければ手元のまま）。 */
  async function ensureData(cfg, progress, onlyIfMissing) {
    const data = {};
    for (const f of FILES) data[f] = await Store.get("file_" + f);
    const missing = FILES.filter((f) => !data[f]);
    if (onlyIfMissing && !missing.length) return { data, updated: false };
    let info;
    try { info = await call(cfg, "apiToeicInfo"); }
    catch (e) { if (missing.length) throw e; return { data, updated: false }; }
    let updated = false;
    for (const f of FILES) {
      const meta = info.files[f];
      if (!meta) { if (!data[f]) throw new Error("データ「" + f + "」がまだ送られていません"); continue; }
      const ver = await Store.get("ver_" + f);
      if (data[f] && ver === meta.version) continue;
      const parts = [];
      while (parts.length < meta.parts) {
        progress && progress(`データを取っています：${f}（${parts.length}/${meta.parts}）`);
        const r = await call(cfg, "apiToeicFile", f, parts.length, 20);
        if (r.version !== meta.version) throw new Error("取っている途中でデータが更新されました。開き直してください");
        if (!r.parts.length) break;
        parts.push(...r.parts);
      }
      progress && progress(`データを広げています：${f}`);
      const obj = JSON.parse(await gunzipB64(parts.join("")));
      await Store.set("file_" + f, obj);
      await Store.set("ver_" + f, meta.version);
      data[f] = obj;
      updated = true;
    }
    return { data, updated };
  }

  /* 記録の同期：outbox を送り、まだ持っていない出来事を受け取る。受け取った出来事を返す。 */
  async function syncEvents(cfg) {
    let cursor = (await Store.get("cursor")) || 0;
    let pending = await Store.outbox();
    const received = [];
    let rejected = 0;
    for (let guard = 0; guard < 100; guard++) {
      const push = pending.slice(0, 1500);
      const r = await call(cfg, "apiToeicSync", cursor, push);
      // 送れたもの（と、裏方が受け付けなかったもの）は送る箱から出す。受け付けなかった数は知らせる
      if (push.length) await Store.removeOutbox(push.map((e) => e.id));
      rejected += (r.rejected || []).length;
      pending = pending.slice(push.length);
      if (r.events.length) { await Store.putEvents(r.events); received.push(...r.events); }
      cursor = r.cursor;  // reset のときは 0 に戻る（重なった出来事は id で取り除かれる）
      await Store.set("cursor", cursor);
      if (!r.more && !pending.length) break;
    }
    return { received, rejected };
  }

  root.EigoStore = { Store, loadCfg, call, ensureData, syncEvents, gunzipB64 };
})(typeof self !== "undefined" ? self : this);
