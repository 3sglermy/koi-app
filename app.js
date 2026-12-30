(function () {
  "use strict";
  var BANK = null, IMAGES = window.__KOI_IMAGES || {};
  var HIST_CAP = 4000, CHUNK = 500, MARK_CARDS = 200, DAY = Math.floor((Date.now() - new Date().getTimezoneOffset() * 60000) / 86400000);
  var LETTERS = "ABCDE";
  var REFERENCE = window.__KOI_REFERENCE || [];

  function store(key, fallback) {
    try { var raw = localStorage.getItem(key); return raw ? JSON.parse(raw) : fallback; } catch (e) { return fallback; }
  }
  function save(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); return true; } catch (e) { return false; }
  }
  function el(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; }

  var filters = store("koi.off.filters.v1", { sec: "any", status: "any", diff: "any", size: 10, topics: [] });
  var view = store("koi.off.view.v1", "settings");
  var marks = store("koi.off.marks.v1", {});
  var hist = [];
  for (var i = 0; i < 8; i++) hist = hist.concat(store("koi.off.h.v1.c" + i, []));

  /* Spaced repetition, the same shape the Koi extension uses: a right answer
     pushes the card out 3, 7, 14, 30 then 60 days; a miss brings it back tomorrow. */
  var GAPS = [3, 7, 14, 30, 60], MISS_GAP = 1;
  var mode = store("koi.off.mode.v1", "exam");   /* exam: random like the real paper; adaptive: spaced repetition */
  var srs = store("koi.off.srs.v1", {});
  function saveSrs() { save("koi.off.srs.v1", srs); }
  function shuffle(a) {
    for (var i = a.length - 1; i > 0; i--) { var j = Math.floor(Math.random() * (i + 1)); var t = a[i]; a[i] = a[j]; a[j] = t; }
    return a;
  }
  /* Recent accuracy, used only by the adaptive mode to steer difficulty. */
  function recentAccuracy() {
    var tail = hist.slice(Math.max(0, hist.length - 40));
    if (!tail.length) return null;
    var r = 0;
    for (var i = 0; i < tail.length; i++) if (tail[i].charAt(0) === "r") r++;
    return r / tail.length;
  }
  /* Weighted pick without replacement, used for the difficulty mix. */
  function weightedTake(list, want, weightOf) {
    var pool = list.slice(), out = [];
    while (out.length < want && pool.length) {
      var total = 0, i;
      for (i = 0; i < pool.length; i++) total += weightOf(pool[i]);
      var x = Math.random() * total, pickAt = pool.length - 1;
      for (i = 0; i < pool.length; i++) { x -= weightOf(pool[i]); if (x <= 0) { pickAt = i; break; } }
      out.push(pool[pickAt]);
      pool.splice(pickAt, 1);
    }
    return out;
  }
  function difficultyWeight(acc) {
    return function (c) {
      var d = Number(c.d) || 2;
      if (acc === null) return 1;
      if (acc >= 0.75) return d === 3 ? 3 : d === 2 ? 2 : 1;      /* doing well: harder */
      if (acc <= 0.45) return d === 1 ? 3 : d === 2 ? 2 : 1;      /* struggling: easier */
      return 1;
    };
  }
  /* What to ask. Exam mode is a plain random draw, the way a real AKT paper reads:
     random cards, random difficulty mix, a new order every session and after a reset.
     Adaptive mode brings back what is due, misses before the merely overdue, and
     leans the difficulty towards what the last 40 answers say about him. */
  function selectSession(p, n) {
    if (mode !== "adaptive") return shuffle(p.slice()).slice(0, Math.min(n, p.length));
    var acc = recentAccuracy();
    var want = Math.min(n, p.length), out = [], seen = {}, today = DAY;
    var due = [], fresh = [];
    p.forEach(function (c) {
      var s = srs[shortId(c.id)];
      if (!s) fresh.push(c); else if (s.d <= today) due.push(c);
    });
    due.sort(function (a, b) {
      var A = srs[shortId(a.id)], B = srs[shortId(b.id)];
      return (!!B.w - !!A.w) || (A.d - B.d);
    });
    shuffle(fresh);
    var dueCap = Math.ceil(want * 2 / 3), sp = {};
    function add(c) { if (out.length >= want || seen[c.id]) return; out.push(c); seen[c.id] = 1; }
    for (var i = 0; i < due.length && out.length < dueCap; i++) add(due[i]);
    var weighted = weightedTake(fresh, want, difficultyWeight(acc));
    for (var j = 0; j < weighted.length && out.length < want; j++) { if (sp[weighted[j].sp]) continue; add(weighted[j]); sp[weighted[j].sp] = 1; }
    for (var k = 0; k < weighted.length && out.length < want; k++) add(weighted[k]);
    for (var m = 0; m < due.length && out.length < want; m++) add(due[m]);
    if (out.length < want) { var rest = shuffle(p.filter(function (c) { return !seen[c.id]; })); for (var q = 0; q < rest.length && out.length < want; q++) add(rest[q]); }
    var misses = out.filter(function (c) { var s = srs[shortId(c.id)]; return s && s.w && s.d <= today; });
    var others = shuffle(out.filter(function (c) { return misses.indexOf(c) < 0; }));
    return shuffle(misses).concat(others);
  }
  function dueCount(p) {
    var n = 0;
    for (var i = 0; i < p.length; i++) { var s = srs[shortId(p[i].id)]; if (s && s.d <= DAY) n++; }
    return n;
  }

  function histSets() {
    var w = {}, r = {};
    hist.forEach(function (rec) { var id = rec.slice(1); if (rec[0] === "r") { r[id] = 1; delete w[id]; } else { w[id] = 1; delete r[id]; } });
    return { w: w, r: r };
  }
  function pushHist(id, ok) {
    hist.push((ok ? "r" : "w") + id);
    if (hist.length > HIST_CAP) hist = hist.slice(hist.length - HIST_CAP);
    for (var c = 0; c < 8; c++) save("koi.off.h.v1.c" + c, hist.slice(c * CHUNK, (c + 1) * CHUNK));
  }
  function parseMarks(raw) { return raw ? raw.split(",").map(function (m) { return m.split("-").map(Number); }).filter(function (m) { return m.length === 2 && m[1] > m[0]; }) : []; }
  function shortId(id) { return id.slice(3); }
  function hash(s) { var h = 2166136261; for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
  function pick(pool, n, seed) {
    var s = seed >>> 0 || 1, out = [], taken = {}, want = Math.min(n, pool.length);
    function rnd() { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }
    while (out.length < want && Object.keys(taken).length < pool.length) {
      var i = Math.floor(rnd() * pool.length);
      if (taken[i]) continue;
      taken[i] = 1; out.push(pool[i]);
    }
    return out;
  }

  var state = { cards: [], at: 0, day: store("koi.off.day.v1", null), picked: store("koi.off.picked.v1", {}) };
  var resetStep = 0;

  function topicList(sec) {
    var counts = {};
    BANK.forEach(function (c) { if (sec !== "any" && (c.sec || "clinical") !== sec) return; counts[c.sp] = (counts[c.sp] || 0) + 1; });
    return Object.keys(counts).sort(function (a, b) { return counts[b] - counts[a] || a.localeCompare(b); }).map(function (t) { return [t, counts[t]]; });
  }
  function pool() {
    var sets = histSets(), topics = {}; (filters.topics || []).forEach(function (t) { topics[t] = 1; });
    return BANK.filter(function (c) {
      if (filters.sec !== "any" && (c.sec || "clinical") !== filters.sec) return false;
      if (Object.keys(topics).length && !topics[c.sp]) return false;
      if (filters.diff !== "any" && String(c.d || "") !== filters.diff) return false;
      var id = shortId(c.id);
      if (filters.status === "wrong") return !!sets.w[id];
      if (filters.status === "right") return !!sets.r[id];
      if (filters.status === "new") return !sets.w[id] && !sets.r[id];
      return true;
    });
  }
  function sig() { return [mode, filters.sec, filters.status, filters.diff, filters.size, (filters.topics || []).slice().sort().join("|")].join("~"); }
  function byId(id) { for (var i = 0; i < BANK.length; i++) if (BANK[i].id === id) return BANK[i]; return null; }
  function startSession() {
    var p = pool();
    var list = selectSession(p, filters.size);
    state.cards = list;
    state.day = { sig: sig(), day: DAY, ids: list.map(function (c) { return c.id; }) };
    state.at = 0;
    save("koi.off.day.v1", state.day);
    view = "study"; save("koi.off.view.v1", view); render();
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    window.scrollTo(0, 0);
  }
  function buildSession() {
    if (state.day && state.day.sig === sig() && state.day.day === DAY && state.day.ids.length) {
      var found = state.day.ids.map(byId).filter(Boolean);
      if (found.length === state.day.ids.length) { state.cards = found; return; }
    }
    var p = pool();
    state.cards = p.length ? selectSession(p, filters.size) : [];
    state.day = { sig: sig(), day: DAY, ids: state.cards.map(function (c) { return c.id; }) };
    save("koi.off.day.v1", state.day);
  }
  function score() {
    var sets = histSets(), r = Object.keys(sets.r).length, w = Object.keys(sets.w).length;
    return { r: r, n: r + w, pct: r + w ? Math.round((r / (r + w)) * 100) : null };
  }

  function stemHTML(card, pending) {
    var text = card.q, stored = parseMarks(marks[card.id]);
    var list = stored.map(function (m, i) { return [m[0], m[1], i, 0]; });
    if (pending && pending[1] > pending[0]) list.push([pending[0], pending[1], -1, 1]);
    if (!list.length) return document.createTextNode(text);
    list.sort(function (a, b) { return a[0] - b[0] || a[1] - b[1]; });
    var frag = document.createDocumentFragment(), cur = 0;
    list.forEach(function (m) {
      var s = Math.max(0, Math.min(m[0], text.length)), e = Math.max(s, Math.min(m[1], text.length));
      if (s > cur) frag.appendChild(document.createTextNode(text.slice(cur, s)));
      if (e > s) {
        var mk = el("mark", m[3] ? "is-pending" : null, text.slice(s, e));
        if (m[2] >= 0) mk.setAttribute("data-mi", String(m[2]));
        frag.appendChild(mk);
      }
      cur = Math.max(cur, e);
    });
    if (cur < text.length) frag.appendChild(document.createTextNode(text.slice(cur)));
    return frag;
  }

  function counts() {
    return { n: hist.length, m: Object.keys(marks).length, ses: state.cards.length };
  }
  function wipeProgress() {
    state.picked = {}; save("koi.off.picked.v1", state.picked);
    marks = {}; save("koi.off.marks.v1", marks);
    hist = []; for (var c = 0; c < 8; c++) save("koi.off.h.v1.c" + c, []);
    srs = {}; saveSrs();
    state.day = { sig: "", day: DAY, ids: [] }; save("koi.off.day.v1", state.day);
    state.cards = []; state.at = 0;
    resetStep = 0; render();
  }
  function resetBox() {
    var box = el("div", "koi-reset-box");
    var c = counts();
    if (resetStep === 0) {
      var row = el("div", "koi-reset-row");
      row.appendChild(el("span", "koi-label", "Progress"));
      var link = el("button", "koi-reset-link", "Reset progress");
      link.type = "button";
      link.addEventListener("click", function () { resetStep = 1; render(); });
      row.appendChild(link);
      box.appendChild(row);
      return box;
    }
    var panel = el("div", "koi-reset-panel");
    panel.appendChild(el("p", "koi-reset-title", resetStep === 1 ? "Reset progress is locked" : "Erase your progress?"));
    panel.appendChild(el("p", "koi-reset-copy", resetStep === 1
      ? "Resetting wipes your answers, your highlights and the current session on this device. It cannot be undone. Unlock it to see exactly what goes."
      : "This erases " + c.n + " answer" + (c.n === 1 ? "" : "s") + ", " + c.m + " highlight" + (c.m === 1 ? "" : "s") + " and the current session" + (c.ses ? " of " + c.ses + " question" + (c.ses === 1 ? "" : "s") : "") + " on this device. Your settings stay as they are. It cannot be undone."));
    var acts = el("div", "koi-reset-acts");
    var keep = el("button", "koi-reset-keep", resetStep === 1 ? "Cancel" : "Keep my progress");
    keep.type = "button";
    keep.addEventListener("click", function () { resetStep = 0; render(); });
    acts.appendChild(keep);
    var danger = el("button", "koi-reset-danger", resetStep === 1 ? "Unlock reset" : "Erase progress");
    danger.type = "button";
    danger.addEventListener("click", function () { if (resetStep === 1) { resetStep = 2; render(); } else { wipeProgress(); } });
    acts.appendChild(danger);
    panel.appendChild(acts);
    box.appendChild(panel);
    return box;
  }

  function renderSettings(root) {
    var wrap = el("section", "koi-panel");
    wrap.appendChild(el("h2", "koi-h", "Study settings"));

    function seg(label, options, value, onPick) {
      var row = el("div", "koi-row");
      row.appendChild(el("span", "koi-label", label));
      var group = el("div", "koi-seg");
      options.forEach(function (o) {
        var b = el("button", "koi-segbtn" + (o[0] === value ? " is-on" : ""), o[1]);
        b.type = "button";
        b.addEventListener("click", function () { onPick(o[0]); });
        group.appendChild(b);
      });
      row.appendChild(group);
      return row;
    }

    wrap.appendChild(seg("Sub-bank", [["any", "All " + BANK.length.toLocaleString("en-GB")], ["clinical", "Clinical"], ["preclinical", "Preclinical"], ["datainterpretation", "Data"]], filters.sec, function (v) {
      filters.sec = v; filters.topics = []; save("koi.off.filters.v1", filters); render();
    }));
    wrap.appendChild(seg("Status", [["any", "Any"], ["new", "New"], ["wrong", "Got wrong"], ["right", "Got right"]], filters.status, function (v) {
      filters.status = v; save("koi.off.filters.v1", filters); render();
    }));
    wrap.appendChild(seg("Selection", [["exam", "Exam"], ["adaptive", "Adaptive"]], mode, function (v) {
      mode = v; save("koi.off.mode.v1", mode); render();
    }));
    wrap.appendChild(el("p", "koi-pool-detail", mode === "adaptive"
      ? "Adaptive: cards you miss come back tomorrow, right answers come back after 3, 7, 14, 30 then 60 days, and the difficulty leans harder when you are doing well and easier when you are not."
      : "Exam: a random draw of cards and difficulties each session, the way a real AKT paper reads. Switch to Adaptive for spaced repetition of what you miss."));

    wrap.appendChild(seg("Difficulty", [["any", "Any"], ["1", "Core"], ["2", "Medium"], ["3", "Hard"]], filters.diff, function (v) {
      filters.diff = v; save("koi.off.filters.v1", filters); render();
    }));
    wrap.appendChild(seg("Cards this session", [["3", "3"], ["10", "10"], ["25", "25"]], String(filters.size), function (v) {
      filters.size = Number(v); save("koi.off.filters.v1", filters); render();
    }));

    var tRow = el("div", "koi-row koi-row-top");
    tRow.appendChild(el("span", "koi-label", "Topics"));
    var box = el("div", "koi-chips");
    var topics = topicList(filters.sec);
    var all = el("button", "koi-chip" + (!filters.topics.length ? " is-on" : ""), "All topics " + BANK.length.toLocaleString("en-GB"));
    all.type = "button";
    all.addEventListener("click", function () { filters.topics = []; save("koi.off.filters.v1", filters); render(); });
    box.appendChild(all);
    topics.forEach(function (t) {
      var on = filters.topics.indexOf(t[0]) >= 0;
      var b = el("button", "koi-chip" + (on ? " is-on" : ""), t[0] + " " + t[1]);
      b.type = "button";
      b.addEventListener("click", function () {
        var i = filters.topics.indexOf(t[0]);
        if (i >= 0) filters.topics.splice(i, 1); else filters.topics.push(t[0]);
        save("koi.off.filters.v1", filters); render();
      });
      box.appendChild(b);
    });
    tRow.appendChild(box);
    wrap.appendChild(tRow);

    var p = pool(), sets = histSets();
    var counts = { n: 0, r: 0, w: 0 };
    BANK.forEach(function (c) { var id = shortId(c.id); if (sets.w[id]) counts.w++; else if (sets.r[id]) counts.r++; else counts.n++; });
    wrap.appendChild(el("p", "koi-pool", p.length.toLocaleString("en-GB") + " cards match · " + (mode === "adaptive" ? dueCount(p).toLocaleString("en-GB") + " due today, " : "") + counts.n.toLocaleString("en-GB") + " new, " + counts.w.toLocaleString("en-GB") + " wrong, " + counts.r.toLocaleString("en-GB") + " right"));

    wrap.appendChild(resetBox());

    var start = el("button", "koi-primary", "Start: " + Math.min(filters.size, p.length) + " question" + (Math.min(filters.size, p.length) === 1 ? "" : "s"));
    start.type = "button";
    start.addEventListener("click", startSession);
    wrap.appendChild(start);
    root.appendChild(wrap);
  }

  function renderStudy(root) {
    var card = state.cards[state.at];
    if (!card) { root.appendChild(el("p", "koi-pool", "No cards match. Open settings.")); return; }
    var s = score(), picked = state.picked[card.id], answered = picked !== undefined;
    var doneCount = state.cards.filter(function (c) { return state.picked[c.id] !== undefined; }).length;

    var top = el("div", "koi-session-head");
    var line = el("p", "koi-progress-line");
    line.appendChild(el("strong", null, "Question " + (state.at + 1) + " of " + state.cards.length));
    line.appendChild(el("span", "koi-progress-sub", " · " + doneCount + " of " + state.cards.length + " done"));
    top.appendChild(line);
    var sheetBtn = el("button", "koi-sheet-open", state.sheet ? "Hide sheet" : "Sheet");
    sheetBtn.type = "button";
    sheetBtn.addEventListener("click", function () { state.sheet = !state.sheet; render(); });
    top.appendChild(sheetBtn);
    root.appendChild(top);

    if (state.sheet) root.appendChild(renderSheet());

    var track = el("div", "koi-track");
    var fill = el("span");
    fill.style.width = Math.round((doneCount / Math.max(1, state.cards.length)) * 100) + "%";
    track.appendChild(fill);
    root.appendChild(track);

    var dots = el("nav", "koi-dots");
    state.cards.forEach(function (c, i) {
      var b = el("button", "koi-dot" + (state.picked[c.id] === 0 ? " is-right" : state.picked[c.id] !== undefined ? " is-wrong" : "") + (i === state.at ? " is-now" : ""));
      b.type = "button";
      b.setAttribute("aria-label", "Question " + (i + 1));
      b.addEventListener("click", function () { state.at = i; render(); });
      dots.appendChild(b);
    });
    root.appendChild(dots);

    var art = el("article", "koi-card" + (answered ? " is-answered" : ""));
    var head = el("header", "koi-card-head");
    head.appendChild(el("span", "koi-kicker", card.sp + (card.d ? " · " + ["", "core", "medium", "hard"][card.d] : "")));
    head.appendChild(el("span", "koi-count", (state.at + 1) + " / " + state.cards.length));
    art.appendChild(head);

    var q = el("p", "koi-q");
    q.appendChild(stemHTML(card));
    attachHighlighter(q, card);
    art.appendChild(q);

    var hint = el("p", "koi-hint");
    var nMark = parseMarks(marks[card.id]).length;
    var pen = el("span", "koi-hint-pen");
    pen.setAttribute("aria-hidden", "true");
    pen.textContent = "\u25AE";
    hint.appendChild(pen);
    hint.appendChild(el("span", "koi-hint-text", nMark
      ? nMark + (nMark === 1 ? " highlight" : " highlights") + " on this card \u00b7 tap one to remove it"
      : "Drag across the question to highlight it."));
    if (nMark) {
      var clear = el("button", "koi-hint-btn", "Clear all");
      clear.type = "button";
      clear.addEventListener("click", function (e) {
        e.preventDefault(); e.stopPropagation();
        delete marks[card.id]; save("koi.off.marks.v1", marks); render();
      });
      hint.appendChild(clear);
    }
    art.insertBefore(hint, q);   /* above the question: a long stem would push it off screen */

    if (card.i && IMAGES[(card.i || "").split("/").pop()]) {
      var img = el("img", "koi-img"); img.src = IMAGES[card.i.split("/").pop()]; img.alt = "Image for the question"; art.appendChild(img);
    }

    var opts = el("div", "koi-opts");
    card.o.forEach(function (text, i) {
      var st = !answered ? "idle" : i === 0 ? "right" : i === picked ? "wrong" : "off";
      var b = el("button", "koi-opt is-" + st);
      b.type = "button";
      b.disabled = answered;
      b.appendChild(el("span", "koi-key", LETTERS[i]));
      b.appendChild(el("span", "koi-opt-text", text));
      b.appendChild(el("span", "koi-mark", answered ? (i === 0 ? "✓" : i === picked ? "✕" : "") : ""));
      b.addEventListener("click", function () { choose(card, i); });
      opts.appendChild(b);
    });
    art.appendChild(opts);

    if (answered) {
      var ans = el("div", "koi-answer");
      ans.appendChild(el("p", "koi-verdict " + (picked === 0 ? "is-right" : "is-wrong"), picked === 0 ? "Correct" : "Not quite"));
      var line1 = el("div", "koi-answer-line");
      line1.appendChild(el("span", "koi-answer-label", "Answer"));
      line1.appendChild(el("strong", "koi-answer-text", card.o[0]));
      ans.appendChild(line1);
      if (picked !== 0) {
        var line2 = el("div", "koi-answer-line is-yours");
        line2.appendChild(el("span", "koi-answer-label", "You chose"));
        line2.appendChild(el("span", "koi-answer-text", card.o[picked]));
        ans.appendChild(line2);
      }
      var notes = el("div", "koi-notes");
      card.ox.forEach(function (note, i) {
        var d = el("details", "koi-note" + (i === 0 ? " is-key" : ""));
        if (i === 0) d.open = true;
        var sum = el("summary");
        if (i === 0) {
          sum.appendChild(el("span", "koi-why", "Why"));
        } else {
          sum.appendChild(el("span", "koi-key", LETTERS[i]));
          sum.appendChild(document.createTextNode(card.o[i]));
        }
        d.appendChild(sum);
        d.appendChild(el("p", null, note));
        notes.appendChild(d);
      });
      ans.appendChild(notes);
      art.appendChild(ans);
    }

    var nav = el("div", "koi-nav");
    var prev = el("button", "koi-step", "Previous"); prev.type = "button"; prev.disabled = state.at === 0;
    prev.addEventListener("click", function () { state.at = Math.max(0, state.at - 1); render(); });
    var next = el("button", "koi-step" + (answered ? " is-next" : ""), state.at + 1 < state.cards.length ? "Next question" : "Back to the first"); next.type = "button"; next.disabled = state.at >= state.cards.length - 1;
    next.addEventListener("click", function () { state.at = Math.min(state.cards.length - 1, state.at + 1); render(); });
    nav.appendChild(prev); nav.appendChild(next);
    art.appendChild(nav);
    root.appendChild(art);

    if (state.cards.every(function (c) { return state.picked[c.id] !== undefined; })) {
      var right = state.cards.filter(function (c) { return state.picked[c.id] === 0; }).length;
      var sum = el("div", "koi-summary");
      sum.appendChild(el("p", "koi-summary-score", right + " of " + state.cards.length + " right"));
      sum.appendChild(el("p", "koi-summary-sub", s.r + " of " + s.n + " right on this device · " + (s.pct === null ? 0 : s.pct) + "% overall"));
      var again = el("button", "koi-primary", "Start a new session");
      again.type = "button";
      again.addEventListener("click", startSession);
      sum.appendChild(again);
      root.appendChild(sum);
    }
  }

  /* Highlighting without the browser's own text selection: iOS never starts a selection from a
     plain drag, and its long-press callout gets in the way, so we read the caret under the finger
     ourselves and paint our own preview. Tap a highlight to remove it. */
  var drag = null, paintQueued = false;

  function caretOffset(node, x, y) {
    var range = null;
    if (document.caretRangeFromPoint) range = document.caretRangeFromPoint(x, y);
    else if (document.caretPositionFromPoint) {
      var pos = document.caretPositionFromPoint(x, y);
      if (pos) { range = document.createRange(); range.setStart(pos.offsetNode, pos.offset); range.collapse(true); }
    }
    if (!range || !node.contains(range.startContainer)) return null;
    var pre = document.createRange();
    pre.selectNodeContents(node);
    pre.setEnd(range.startContainer, range.startOffset);
    return pre.toString().length;
  }

  function paintPending() {
    if (paintQueued) return;
    paintQueued = true;
    requestAnimationFrame(function () {
      paintQueued = false;
      if (!drag) return;
      var a = Math.min(drag.a, drag.b), b = Math.max(drag.a, drag.b);
      drag.node.replaceChildren(stemHTML(drag.card, [a, b]));
    });
  }

  function addMark(card, start, end) {
    var list = parseMarks(marks[card.id]).concat([[start, end]]).sort(function (a, b) { return a[0] - b[0]; });
    var merged = [];
    list.forEach(function (m) { var last = merged[merged.length - 1]; if (last && m[0] <= last[1]) last[1] = Math.max(last[1], m[1]); else merged.push([m[0], m[1]]); });
    marks[card.id] = merged.map(function (m) { return m[0] + "-" + m[1]; }).join(",");
    var keys = Object.keys(marks);
    for (var i = 0; i < keys.length - MARK_CARDS; i++) delete marks[keys[i]];
    save("koi.off.marks.v1", marks);
    render();
  }

  function removeMark(card, index) {
    var list = parseMarks(marks[card.id]);
    if (index < 0 || index >= list.length) return;
    list.splice(index, 1);
    if (list.length) marks[card.id] = list.map(function (m) { return m[0] + "-" + m[1]; }).join(",");
    else delete marks[card.id];
    save("koi.off.marks.v1", marks);
    render();
  }

  function attachHighlighter(node, card) {
    node.addEventListener("pointerdown", function (e) {
      if (e.button != null && e.button !== 0) return;
      var off = caretOffset(node, e.clientX, e.clientY);
      if (off === null) return;
      drag = { node: node, card: card, a: off, b: off, moved: false };
      try { node.setPointerCapture(e.pointerId); } catch (err) { /* older browsers */ }
      e.preventDefault();
    });
    node.addEventListener("pointermove", function (e) {
      if (!drag || drag.node !== node) return;
      var off = caretOffset(node, e.clientX, e.clientY);
      if (off === null) return;
      if (Math.abs(off - drag.a) >= 2) drag.moved = true;
      drag.b = off;
      paintPending();
      e.preventDefault();
    });
    node.addEventListener("pointerup", function (e) {
      if (!drag || drag.node !== node) return;
      var d = drag;
      drag = null;
      var start = Math.min(d.a, d.b), end = Math.max(d.a, d.b);
      if (!d.moved || end - start < 2) {
        var hit = document.elementFromPoint(e.clientX, e.clientY);
        while (hit && hit !== node && !(hit.tagName === "MARK")) hit = hit.parentElement;
        if (hit && hit !== node && hit.tagName === "MARK" && hit.hasAttribute("data-mi")) {
          removeMark(card, Number(hit.getAttribute("data-mi")));
        } else {
          node.replaceChildren(stemHTML(card));
        }
        e.preventDefault();
        return;
      }
      e.preventDefault();
      addMark(card, start, end);
    });
    node.addEventListener("pointercancel", function () {
      if (!drag || drag.node !== node) return;
      drag = null;
      node.replaceChildren(stemHTML(card));
    });
  }

  function choose(card, index) {
    if (state.picked[card.id] !== undefined) return;
    var keepY = window.scrollY;
    state.picked[card.id] = index;
    save("koi.off.picked.v1", state.picked);
    pushHist(shortId(card.id), index === 0);
    var sid = shortId(card.id), ok = index === 0, cur = srs[sid] || { b: -1, n: 0, r: 0 };
    cur.n++; if (ok) cur.r++;
    cur.w = ok ? 0 : 1;
    cur.b = ok ? Math.min(GAPS.length - 1, cur.b + 1) : -1;
    cur.d = ok ? DAY + GAPS[cur.b] : DAY;   /* a miss is due straight away, so it comes back next session */
    srs[sid] = cur; saveSrs();
    render();
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    window.scrollTo(0, keepY);
    requestAnimationFrame(function () { window.scrollTo(0, keepY); });
    setTimeout(function () { window.scrollTo(0, keepY); }, 60);
  }

  function renderSheet() {
    var sheet = el("section", "koi-sheet");
    var head = el("div", "koi-sheet-head");
    head.appendChild(el("h2", null, "Reference sheet"));
    var close = el("button", "koi-sheet-close", "✕"); close.type = "button";
    close.setAttribute("aria-label", "Close reference sheet");
    close.addEventListener("click", function () { state.sheet = false; render(); });
    head.appendChild(close);
    sheet.appendChild(head);
    sheet.appendChild(el("p", "koi-sheet-note", "Adult ranges, quoted as published by UK NHS laboratories. Ranges vary between labs, so check your own trust's handbook before quoting a number in an exam answer."));
    var body = el("div", "koi-sheet-body");
    REFERENCE.forEach(function (g) {
      var sec = el("section", "koi-sheet-group");
      sec.appendChild(el("h3", null, g.group));
      var t = el("table"), tb = el("tbody");
      g.rows.forEach(function (r) {
        var tr = el("tr"), th = el("th"); th.setAttribute("scope", "row"); th.textContent = r[0];
        tr.appendChild(th); tr.appendChild(el("td", null, r[1])); tb.appendChild(tr);
      });
      t.appendChild(tb); sec.appendChild(t);
      var src = el("p", "koi-sheet-src");
      var a = el("a", null, g.src); a.href = g.url; a.target = "_blank"; a.rel = "noopener noreferrer";
      src.appendChild(a); sec.appendChild(src);
      body.appendChild(sec);
    });
    sheet.appendChild(body);
    return sheet;
  }

  function render() {
    var root = document.getElementById("root");
    root.replaceChildren();
    var sc = score();
    var bar = el("div", "koi-bar koi-topbar");
    var left = el("div", "koi-bar-left");
    left.appendChild(el("p", "koi-brand", "Quesmed"));
    left.appendChild(el("p", "koi-bar-sub", sc.pct === null ? "no score yet" : sc.pct + "% correct · " + sc.r + " of " + sc.n));
    bar.appendChild(left);
    var gear = el("button", "koi-gear", view === "study" ? "Settings" : "Questions");
    gear.type = "button";
    gear.addEventListener("click", function () { view = view === "study" ? "settings" : "study"; save("koi.off.view.v1", view); if (view === "study") buildSession(); render(); });
    bar.appendChild(gear);
    root.appendChild(bar);
    if (view === "settings") renderSettings(root); else { buildSession(); renderStudy(root); }
  }

  function start() {
    var b64 = document.getElementById("koi-bank").textContent.trim();
    var bin = atob(b64), bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    if (typeof DecompressionStream !== "function") {
      document.getElementById("root").textContent = "This browser cannot unpack the bank (no DecompressionStream). iOS 16.4 or later is needed.";
      return;
    }
    new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))).text().then(function (text) {
      BANK = JSON.parse(text);
      document.getElementById("loading").remove();
      render();
    }).catch(function (e) {
      document.getElementById("root").textContent = "The bank did not load: " + e.message;
    });
  }

  document.addEventListener("DOMContentLoaded", start);
})();
