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
  /* opened as a popup from the Koi extension: the query picks the view, and
     embed mode drops the chrome the popup already carries */
  var QP = (function () {
    var out = {}, q = location.search.replace(/^\?/, "").split("&");
    for (var i = 0; i < q.length; i++) {
      var kv = q[i].split("=");
      if (kv[0]) out[decodeURIComponent(kv[0])] = decodeURIComponent(kv[1] || "");
    }
    return out;
  })();
  var EMBED = QP.embed === "1";
  if (QP.view === "library") view = "library";
  if (EMBED) document.body.classList.add("koi-embed");
  /* the popup brings the library with it: the frame says what it holds, and
     accepts the notes from the extension when this device has none */
  function seedListener() {
    if (!EMBED) return;
    var seeded = false;
    var announce = function () {
      var hasBank = !!document.getElementById("koi-bank");
      try { parent.postMessage({ type: "koi-notes-ready", hasNotes: (window.__KOI_NOTES || []).length > 0, hasBank: hasBank, count: (window.__KOI_NOTES || []).length }, "*"); } catch (e) {}
    };
    window.addEventListener("message", function (e) {
      if (!/^chrome-extension:\/\//.test(String(e.origin || ""))) return;
      var d = e.data;
      /* the extension may have missed the first announcement; it asks again */
      if (d && d.type === "koi-notes-ping") { announce(); return; }
      /* the question bank, handed over the same way the notes are: this device keeps
         it in the extension, the framed app keeps it here, so the app opens ready */
      if (d && d.type === "koi-bank-seed" && typeof d.text === "string") {
        var bankText = d.text;
        var bad = function (why) { try { parent.postMessage({ type: "koi-bank-seed-failed", why: String(why) }, "*"); } catch (err) {} };
        if (bankText.length < 200) return bad("short payload");
        try { JSON.parse(bankText); } catch (err) { return bad("not json"); }
        seeded = true;
        return window.KoiStore.put("bankText", bankText).then(function () {
          return window.KoiStore.get("bankText");
        }).then(function (back) {
          if (typeof back !== "string" || back.length !== bankText.length) throw new Error("short write");
          try { parent.postMessage({ type: "koi-bank-seed-ack" }, "*"); } catch (err) {}
          setTimeout(function () { location.reload(); }, 200);
        }).catch(function (err) { bad(err && err.message ? err.message : "write failed"); });
      }
      if (!d || d.type !== "koi-notes-seed" || typeof d.text !== "string") return;
      seeded = true;
      var parsed = null;
      try { parsed = JSON.parse(d.text); } catch (err) { return; }
      var list = parsed && Array.isArray(parsed.notes) ? parsed.notes : Array.isArray(parsed) ? parsed : null;
      if (!list || !list.length) return;
      var rec = { text: d.text, version: (parsed && parsed.version) || "", count: list.length };
      window.KoiStore.put("notesText", rec).then(function () {
        return window.KoiStore.get("notesText");
      }).then(function (back) {
        if (!back || typeof back.text !== "string" || back.text.length !== rec.text.length) throw new Error("short write");
        try { parent.postMessage({ type: "koi-notes-seed-ack", count: rec.count }, "*"); } catch (err) {}
        setTimeout(function () { location.reload(); }, 200);
      }).catch(function () {
        try { parent.postMessage({ type: "koi-notes-seed-failed" }, "*"); } catch (err) {}
      });
    });
    announce();
    /* if the extension's listener was not attached yet when we announced, say it again */
    [1200, 3500].forEach(function (ms) { setTimeout(function () { if (!seeded) announce(); }, ms); });
  }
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

  var state = { cards: [], at: 0, day: store("koi.off.day.v1", null), picked: store("koi.off.picked.v1", {}), note: null, notesList: false,
    /* struck-through options, per card, for this session only: sessionStorage, not the
       long-lived store, because they are scratch work while deciding, not a result */
    crossed: (function () { try { return JSON.parse(sessionStorage.getItem("koi.off.crossed.v1")) || {}; } catch (e) { return {}; } })() };
  function crossedFor(id) { return state.crossed[id] || []; }
  function saveCrossed() { try { sessionStorage.setItem("koi.off.crossed.v1", JSON.stringify(state.crossed)); } catch (e) {} }
  function toggleCross(id, i) {
    var list = crossedFor(id).slice(), at = list.indexOf(i);
    if (at >= 0) list.splice(at, 1); else list.push(i);
    state.crossed[id] = list; saveCrossed(); render();
  }
  var resetStep = 0;

  function topicList(sec) {
    var counts = {};
    BANK.forEach(function (c) { if (sec !== "any" && (c.sec || "clinical") !== sec) return; counts[c.sp] = (counts[c.sp] || 0) + 1; });
    return Object.keys(counts).sort(function (a, b) { return counts[b] - counts[a] || a.localeCompare(b); }).map(function (t) { return [t, counts[t]]; });
  }
  function pool() {
    var sets = histSets(), topics = {}; (filters.topics || []).forEach(function (t) { topics[t] = 1; });
    var cond = filters.cond && noteBySlug(filters.cond) ? filters.cond : null;
    return BANK.filter(function (c) {
      if (cond) { var cn = noteForCard(c); if (!cn || cn.slug !== cond) return false; }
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

  /* ---- markdown-lite: Quesmed's stems and notes carry pipe tables, bullet lists and the odd heading ---- */
  function mdCells(L) {
    var line = L.line, cuts = [], i;
    for (i = 0; i < line.length; i++) if (line.charAt(i) === "|") cuts.push(i);
    var out = [];
    for (i = 0; i + 1 < cuts.length; i++) {
      var from = cuts[i] + 1, to = cuts[i + 1], raw = line.slice(from, to);
      var lead = raw.length - raw.replace(/^\s+/, "").length;
      out.push({ text: raw.trim(), s0: L.s0 + from + lead });
    }
    return out;
  }
  function isSep(row) { return row.length && row.every(function (c) { return c.text && /^[-: ]+$/.test(c.text); }); }
  function mdBlocks(text) {
    var lines = [], pos = 0, i;
    text.split("\n").forEach(function (line) { lines.push({ line: line, s0: pos }); pos += line.length + 1; });
    var blocks = [];
    i = 0;
    while (i < lines.length) {
      var L = lines[i], t = L.line.trim();
      if (!t) { i++; continue; }
      if (t.indexOf("```") === 0) {
        var lang = t.slice(3).trim().toLowerCase(), body = [];
        i++;
        while (i < lines.length && lines[i].line.trim().indexOf("```") !== 0) { body.push(lines[i].line); i++; }
        i++;                                     /* the closing fence */
        blocks.push({ kind: lang === "flow" ? "flow" : "code", lines: body });
        continue;
      }
      if (t.charAt(0) === "|") {
        var rows = [], head = null;
        while (i < lines.length && lines[i].line.trim().charAt(0) === "|") {
          var cells = mdCells(lines[i]);
          if (isSep(cells)) { if (!head && rows.length) head = rows.shift(); }
          else rows.push(cells);
          i++;
        }
        if (rows.length) blocks.push({ kind: "table", head: head, rows: rows });
        continue;
      }
      if (/^[-*]\s+/.test(t)) {
        var items = [];
        while (i < lines.length && /^\s*[-*]\s+/.test(lines[i].line)) {
          var m = lines[i].line.match(/^\s*[-*]\s+/);
          items.push({ text: lines[i].line.slice(m[0].length), s0: lines[i].s0 + m[0].length });
          i++;
        }
        blocks.push({ kind: "ul", items: items });
        continue;
      }
      if (/^\d+[.)]\s+/.test(t)) {
        var oitems = [];
        while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i].line)) {
          var om = lines[i].line.match(/^\s*\d+[.)]\s+/);
          oitems.push({ text: lines[i].line.slice(om[0].length), s0: lines[i].s0 + om[0].length });
          i++;
        }
        blocks.push({ kind: "ol", items: oitems });
        continue;
      }
      if (/^#{1,4}\s+/.test(t)) {
        var hm = L.line.match(/^\s*#{1,4}\s+/);
        blocks.push({ kind: "h", text: L.line.slice(hm[0].length), s0: L.s0 + hm[0].length });
        i++;
        continue;
      }
      var para = [];
      while (i < lines.length) {
        var tl = lines[i].line.trim();
        if (!tl || tl.charAt(0) === "|" || /^[-*]\s+/.test(tl) || /^\d+[.)]\s+/.test(tl) || /^#{1,4}\s+/.test(tl)) break;
        para.push(lines[i]);
        i++;
      }
      blocks.push({ kind: "p", lines: para });
    }
    return blocks;
  }
  /* a highlight earns a colour from what it says: management and doses green, investigations
     blue, warnings red, everything else the sheet's yellow learning point */
  function hlKind(raw) {
    var s = " " + String(raw || "").toLowerCase().replace(/\s+/g, " ") + " ";
    if (/\b(never|avoid|do not|don't|must not|must be|contraindicat\w*|red flag|urgent|immediate\w*|life-?threat\w*|fatal|emergenc\w*|caution|beware|danger\w*|warning|toxic\w*|arrest)\b/.test(s)) return "warn";
    if (/\d+(\.\d+)?\s*(mg|mcg|g|ml|l|mmol|mol|units?|iu|%|hours?|hrs?|minutes?|mins?|days?|weeks?|months?)\b/.test(s)
      || /\b(first[- ]line|second[- ]line|give|start|prescrib\w*|refer|admit|discharge|surgery|surgical|procedure|iv|im|oral|inhaled|nebulis\w*|infusion|dose|regimen|treat\w*|manag\w*)\b/.test(s)) return "mgmt";
    if (/\b(ct|mri|x-?ray|radiograph\w*|ultrasound|ecg|ekg|echo\w*|bloods?|fbc|u&e|crp|lfts|troponin|abg|vbg|cultures?|biopsy|biopsies|score|criteria|wells|curb-?65|news2?|peak flow|spirometry|serology|urinalysis|swab|screen\w*|test|tests|investigat\w*|monitor\w*)\b/.test(s)) return "inv";
    return "key";
  }
  /* one run of text, wrapped so a caret inside it can be mapped back to a character offset */
  function emitRun(parent, text, s0, markList, inline, rich) {
    var span = el("span", "koi-run");
    span.setAttribute("data-s0", String(s0));
    if (!text) { parent.appendChild(span); return span; }
    var len = text.length, cur = 0;
    var hits = (markList || []).filter(function (m) { return m[1] > s0 && m[0] < s0 + len; })
      .map(function (m) { return [Math.max(0, m[0] - s0), Math.min(len, m[1] - s0), m[2]]; })
      .sort(function (a, b) { return a[0] - b[0]; });
    function fmt(node, t) {
      var re2 = rich
        ? /~~([^~]+)~~|==([^=]+)==|\+\+([^+]+)\+\+|\*\*([^*]+)\*\*|__([^_]+)__|\*([^*\n]+)\*/g
        : /\*\*([^*]+)\*\*|__([^_]+)__|\*([^*\n]+)\*/g;
      var last2 = 0, m2, kid;
      while ((m2 = re2.exec(t))) {
        if (m2.index > last2) node.appendChild(document.createTextNode(t.slice(last2, m2.index)));
        if (m2[1]) { kid = el("s", "koi-md-strike"); kid.appendChild(document.createTextNode(m2[1])); }
        else if (m2[2]) { kid = el("mark", "koi-md-hl is-" + hlKind(m2[2])); fmt(kid, m2[2]); }
        else if (m2[3]) { kid = el("strong", "koi-md-s"); fmt(kid, m2[3]); }
        else if (m2[4]) { kid = el("strong", "koi-md-b"); fmt(kid, m2[4]); }
        else if (m2[5]) { kid = el("u", "koi-md-u"); fmt(kid, m2[5]); }
        else if (m2[6]) { kid = el("em", "koi-md-i"); fmt(kid, m2[6]); }
        if (kid) node.appendChild(kid);
        last2 = re2.lastIndex;
      }
      if (last2 < t.length) node.appendChild(document.createTextNode(t.slice(last2)));
    }
    function plain(t) {
      if (!inline) { if (t) span.appendChild(document.createTextNode(t)); return; }
      fmt(span, t);
    }
    hits.forEach(function (h) {
      if (h[0] > cur) plain(text.slice(cur, h[0]));
      var mk = el("mark", null, text.slice(h[0], h[1]));
      if (h[2] != null && h[2] >= 0) mk.setAttribute("data-mi", String(h[2]));
      span.appendChild(mk);
      cur = Math.max(cur, h[1]);
    });
    if (cur < len) plain(text.slice(cur));
    parent.appendChild(span);
    return span;
  }
  /* Flowcharts, as a fenced block in a note:

       ```flow
       Suspected ACS
       ? ECG: ST elevation?
         yes: STEMI -> primary PCI within 120 minutes
         no: NSTEMI or unstable angina -> risk score, angiography within 72 hours
       ```

     One step per line. Two spaces of indent per branch level, a trailing "?" makes it a
     decision box, and "yes: ...", "no: ..." or "if ...: ..." puts a label on the arrow. */
  function flowInto(host, lines) {
    var wrap = el("div", "koi-flow"), prev = null;
    lines.forEach(function (raw) {
      if (!raw.trim()) return;
      var depth = Math.min(3, Math.floor((raw.match(/^ */)[0] || "").length / 2));
      var text = raw.trim(), label = null;
      var m = text.match(/^(yes|no|if [A-Za-z0-9 ]{1,16}):\s+(.+)$/i);
      if (m) { label = m[1]; text = m[2]; }
      var row = el("div", "koi-flow-row" + (depth > 0 ? " is-branch" : ""));
      row.style.marginLeft = (depth * 16) + "px";
      if (prev) row.appendChild(el("span", "koi-flow-arrow", "\u2193"));
      if (label) row.appendChild(el("span", "koi-flow-label", label));
      var box = el("div", "koi-flow-box" + (/\?$/.test(text) ? " is-q" : ""));
      renderMarkdown(box, text, null, true, true);
      row.appendChild(box);
      wrap.appendChild(row);
      prev = row;
    });
    host.appendChild(wrap);
  }
  /* A section whose heading starts with "Flowchart" is an outline rather than prose:
     numbered steps, nested bullets for the branches. Draw it as boxes and arrows. */
  function flowFromOutline(text) {
    var rows = [];
    String(text || "").split("\n").forEach(function (raw) {
      var line = raw.replace(/\s+$/, "");
      if (!line.trim()) return;
      var mNum = line.match(/^(\d+)\.\s+(.*)$/);
      var mBul = line.match(/^(\s*)[-*]\s+(.*)$/);
      if (mNum) { rows.push({ depth: 0, n: mNum[1], text: mNum[2] }); return; }
      if (mBul) { rows.push({ depth: 1 + Math.floor(mBul[1].length / 2), text: mBul[2] }); return; }
      rows.push({ depth: 0, text: line.trim() });
    });
    return rows;
  }
  function splitStep(text) {
    var t = String(text).trim(), label = null, cap = null;
    var mb = t.match(/^\*\*(.+?)\*\*\s*[:.]?\s*(.*)$/);
    if (mb) {
      var head = mb[1], rest = mb[2];
      var parts = head.split(/\s*(?:\u2192|->)\s*/);
      if (parts.length > 1) {
        label = parts[0].replace(/[.:]+$/, "");
        t = parts.slice(1).join(" \u2192 ") + (rest ? ": " + rest : "");
      } else {
        label = head.replace(/[.:]+$/, "");
        t = rest || head;
      }
    } else {
      var idx = t.search(/\s*(?:\u2192|->)\s*/);
      if (idx > 0) {
        var left = t.slice(0, idx).replace(/\*\*/g, "").trim();
        var right = t.slice(idx).replace(/^\s*(?:\u2192|->)\s*/, "").trim();
        if (left.length <= 26) { label = left; t = right; }
        else { cap = left; t = right; }
      }
    }
    /* a marker that straddles the arrow (==under 55 -> ACE inhibitor ...==) gets split in two
       by the branch split above; drop the leftover halves so no raw == or ** reaches a box */
    function balance(str, m) {
      if (!str) return str;
      var c = str.split(m).length - 1;
      return (c % 2) ? str.split(m).join("") : str;
    }
    ["==", "++", "**"].forEach(function (m) { label = balance(label, m); cap = balance(cap, m); t = balance(t, m); });
    /* labels and captions are small print: markers there are structure, not emphasis, so strip them */
    function clean(str) { return str ? str.split("==").join("").split("**").join("").split("++").join("") : str; }
    label = clean(label); cap = clean(cap);
    t = t.replace(/^\s*(?:\u2192|->)\s*/, "");
    return { label: label, cap: cap, text: t.replace(/\s*(?:->)\s*/g, " \u2192 ") };
  }
  function renderOutlineFlow(host, text) {
    var rows = flowFromOutline(text);
    var root = { depth: -1, children: [] }, stack = [root];
    rows.forEach(function (r) {
      while (stack.length > 1 && stack[stack.length - 1].depth >= r.depth) stack.pop();
      var node = { depth: r.depth, n: r.n, text: r.text, children: [] };
      stack[stack.length - 1].children.push(node);
      stack.push(node);
    });
    var wrap = el("div", "koi-flow");
    function boxRow(node) {
      var s = splitStep(node.text);
      var row = el("div", "koi-flow-row");
      if (s.label || s.cap) {
        var head = el("div", "koi-flow-head");
        if (node.n) head.appendChild(el("span", "koi-flow-n", node.n));
        if (s.label) head.appendChild(el("span", "koi-flow-label", s.label));
        if (s.cap) head.appendChild(el("span", "koi-flow-cap", s.cap));
        row.appendChild(head);
      }
      var isQ = /\?\s*(?:==|\*\*|__)?\s*$/.test(s.text);
      var box = el("div", "koi-flow-box" + (isQ ? " is-q" : ""));
      if (node.n && !s.label && !s.cap) box.appendChild(el("span", "koi-flow-n", node.n));
      renderMarkdown(box, s.text, null, true, true);
      row.appendChild(box);
      return row;
    }
    function arrow(hostEl) { hostEl.appendChild(el("span", "koi-flow-arrow", "\u2193")); }
    /* every node owns a cell: its box and everything hanging under it, so a nested
       branch never becomes a sibling of the box it came from */
    function renderNode(node, hostEl, isAlt) {
      var cell = el("div", "koi-flow-cell" + (isAlt ? " is-alt" : ""));
      cell.appendChild(boxRow(node));
      var kids = node.children;
      if (kids.length === 1) {
        arrow(cell);
        renderNode(kids[0], cell, false);
      } else if (kids.length > 1) {
        arrow(cell);
        var fork = el("div", "koi-flow-fork");
        kids.forEach(function (k) { renderNode(k, fork, true); });
        cell.appendChild(fork);
      }
      hostEl.appendChild(cell);
    }
    root.children.forEach(function (node, i) {
      if (i > 0) arrow(wrap);
      renderNode(node, wrap, false);
    });
    host.appendChild(wrap);
  }
  function renderMarkdown(container, text, markList, inline, rich) {
    mdBlocks(text).forEach(function (b) {
      if (b.kind === "flow") { flowInto(container, b.lines); return; }
      if (b.kind === "code") {
        var pre = el("pre", "koi-md-pre");
        pre.textContent = b.lines.join("\n");
        container.appendChild(pre);
        return;
      }
      if (b.kind === "table") {
        var tbl = el("table", "koi-md-table");
        if (b.head) { var thead = el("thead"), htr = el("tr"); b.head.forEach(function (c) { var th = el("th"); emitRun(th, c.text, c.s0, markList, inline, rich); htr.appendChild(th); }); thead.appendChild(htr); tbl.appendChild(thead); }
        var tb = el("tbody");
        b.rows.forEach(function (row) { var tr = el("tr"); row.forEach(function (c) { var td = el("td"); emitRun(td, c.text, c.s0, markList, inline, rich); tr.appendChild(td); }); tb.appendChild(tr); });
        tbl.appendChild(tb);
        container.appendChild(tbl);
      } else if (b.kind === "ul" || b.kind === "ol") {
        var list = el(b.kind, "koi-md-list");
        b.items.forEach(function (it) { var li = el("li"); emitRun(li, it.text, it.s0, markList, inline, rich); list.appendChild(li); });
        container.appendChild(list);
      } else if (b.kind === "h") {
        var h = el("p", "koi-md-h");
        emitRun(h, b.text, b.s0, markList, inline, rich);
        container.appendChild(h);
      } else {
        var p = el("p", "koi-md-p");
        b.lines.forEach(function (l, idx) { if (idx) p.appendChild(document.createTextNode("\n")); emitRun(p, l.line, l.s0, markList, inline, rich); });
        container.appendChild(p);
      }
    });
  }
  function stemHTML(card, pending) {
    var frag = document.createDocumentFragment();
    var list = parseMarks(marks[card.id]).map(function (m, i) { return [m[0], m[1], i]; });
    if (pending && pending[1] > pending[0]) list.push([pending[0], pending[1], -1]);
    renderMarkdown(frag, card.q, list, false);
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

  /* ── condition notes ──────────────────────────────────────────────────────
     A Quesmed base with our corrections on the conditions the bank asks about, kept in a separate
     private file the reader imports. Nothing here comes from the bank. */
  var NOTES = (window.__KOI_NOTES || []).slice();
  /* Notes can arrive after this script runs - the hosted page reads them from
     storage in boot.js, and inside the extension the library is seeded by message -
     so the list has to be re-read, and every index built from it thrown away. */
  /* slug to note, looked up often enough to be worth a map */
  var noteBySlugMap = null;
  function noteBySlug(slug) {
    if (!slug) return null;
    if (!noteBySlugMap) {
      noteBySlugMap = {};
      for (var i = 0; i < NOTES.length; i++) noteBySlugMap[NOTES[i].slug] = NOTES[i];
    }
    return noteBySlugMap[slug] || null;
  }
  function refreshNotes() {
    var live = window.__KOI_NOTES || [];
    if (live.length === NOTES.length && NOTES.length) return false;
    NOTES = live.slice();
    noteKeys = null; noteTok = null; cardNoteCache = null; noteBySlugMap = null;
    return true;
  }
  function normText(s) {
    return String(s == null ? "" : s).toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/^\s+|\s+$/g, "");
  }
  /* the last paragraph of a stem is the question itself, the rest is the vignette */
  function questionLine(text) {
    var parts = String(text || "").split(/\n\s*\n/).filter(function (p) { return p.trim(); });
    return parts.length ? parts[parts.length - 1] : "";
  }
  /* ── which library page does a question belong to? ───────────────────────
     The bank carries no condition id, so the join is textual, and it has to be
     right in both directions: a question that names a condition must land on it,
     and a question that only mentions one in passing must not. Keys come from
     each note's condition and aliases. A key is scored by where it was found:
       1  in the question line or the correct answer   - the question is about it
       2  in the stem                                  - the vignette names it
       3  exactly an answer option (whole option)      - the option is the term
       4  first sentence of the correct explanation, and the key is specific
     Anything else is no link at all, which is the right answer when the library
     has no page for the question. */
  var noteKeys = null, noteTok = null;
  function buildNoteIndex() {
    noteKeys = []; noteTok = {};
    NOTES.forEach(function (n) {
      [n.condition].concat(n.aliases || []).forEach(function (k) {
        var key = normText(k);
        if (!key) return;
        var acronym = /^[A-Z]{3,}$/.test(String(k).replace(/[^A-Za-z]/g, ""));
        if (key.length < 4 && !(acronym && key.length >= 3)) return;
        if (/^(pain|disease|failure|attack|disorder|syndrome|patients)$/.test(key)) return;
        var entry = { key: key, padded: " " + key + " ", slug: n.slug, len: key.length, words: key.split(" ").length };
        noteKeys.push(entry);
        var first = key.split(" ")[0];
        (noteTok[first] = noteTok[first] || []).push(entry);
      });
    });
    noteKeys.sort(function (a, b) { return b.len - a.len; });
  }
  /* only keys whose first word is in the text can possibly be in it, so this stays
     cheap enough to run over the whole bank */
  function keysIn(text) {
    if (!text) return [];
    var seenWord = {}, out = [], seen = {};
    text.split(" ").forEach(function (w) { seenWord[w] = 1; });
    for (var w in seenWord) {
      var list = noteTok[w];
      if (!list) continue;
      for (var i = 0; i < list.length; i++) {
        var e = list[i], id = e.slug + "|" + e.key;
        if (seen[id]) continue;
        seen[id] = 1;
        if (text.indexOf(e.padded) >= 0) out.push(e);
      }
    }
    return out;
  }
  /* a condition named as a comorbidity ("history of hypertension") or inside a
     negated answer ("no CKD") is not what the card is about */
  var COMORB_CUES = ["history of", "background of", "known ", "well controlled", "well-controlled", "past medical", "suffers from", "on treatment for", "treated for", "longstanding", "long standing"];
  var NEGATION_CUES = ["no ", "not ", "never ", "without ", "nil "];

  /* Phase 2a: the diagnosis sentence. When neither the question line nor the
     answer names the condition, the correct option's explanation often does:
     "the most likely diagnosis is X", "consistent with X". Only a cue that
     names the subject counts, and the condition has to come straight after the
     cue, with nothing but filler words in between, so a list of causes or signs
     ("features of shock, syncope, ... or heart failure") cannot be picked up. A
     condition already named in the vignette is left alone: that is the
     comorbidity case phase 1 exists to kill. */
  var DIAG_CUES_A = ["likely has", "most likely has", "likely diagnosis of", "in keeping with a diagnosis of", "most likely diagnosis is", "most likely diagnosis", "the diagnosis is", "diagnosis is", "a diagnosis of", "diagnosis of", "is diagnosed with", "diagnosed with", "suffering from"];
  var DIAG_CUES_B = ["consistent with", "in keeping with", "suggestive of", "suggests", "features of"];
  var DIAG_FILL = { a: 1, an: 1, the: 1, acute: 1, chronic: 1, severe: 1, mild: 1, likely: 1, most: 1, probable: 1, probably: 1, typical: 1, classical: 1, classic: 1, underlying: 1, of: 1, this: 1, that: 1, is: 1, are: 1, was: 1, were: 1, his: 1, her: 1, their: 1, patient: 1, s: 1, diagnosis: 1, new: 1, onset: 1, primary: 1, secondary: 1 };
  var DIAG_BLOCK = ["not ", "no ", "never", "without", "nil ", "exclud", "differential", "unlike", "rather than", "instead", "risk", "complicat", "progress", "associated", "lead to", "causes", "may cause", "as in", "e g ", "eg ", "would be", "similar", "mimic", "possib", "unlikely", "cannot be", "consider"];
  /* Verified links: card id -> note slug, hand-judged one card at a time from
     the card's own text. Applied only when the matcher above finds nothing, so
     it can never override a matched link. Empty means the tier is off. */
  var VERIFIED_LINKS = {
    "1": "amphetamines",
    "10": "phase-1-and-2-reactions",
    "1000": "management-of-head-trauma",
    "10015": "induction-of-labour",
    "10017": "rash-in-pregnancy",
    "1002": "gallstones-and-biliary-colic",
    "10020": "pelvic-inflammatory-disease",
    "10021": "ovarian-cysts",
    "10023": "cervical-cancer",
    "10024": "ovarian-cancer",
    "10025": "vaginal-prolapse",
    "10026": "congenital-cytomegalovirus-infection",
    "10028": "antepartum-haemorrhage",
    "10030": "diabetes-in-pregnancy",
    "10035": "hiv-in-pregnancy",
    "10038": "post-coital-bleeding",
    "10040": "postpartum-haemorrhage",
    "10041": "menorrhagia",
    "1006": "gallstones-and-biliary-colic",
    "101": "accessory-molecules",
    "1010": "providing-and-withholding-information",
    "1011": "four-principles-of-biomedical-ethics",
    "1012": "four-principles-of-biomedical-ethics",
    "1014": "duty-of-care-and-medical-negligence",
    "1015": "confidentiality",
    "1016": "confidentiality",
    "1017": "euthanasia-and-assisted-dying",
    "10184": "observational-studies",
    "10185": "cross-sectional-studies",
    "10187": "randomised-controlled-trials",
    "10188": "systematic-reviews-and-meta-analyses",
    "10189": "systematic-reviews-and-meta-analyses",
    "10190": "risk-and-number-needed-to-treat",
    "10191": "risk-and-number-needed-to-treat",
    "10193": "cross-sectional-studies",
    "10198": "selection-bias",
    "10199": "selection-bias",
    "1020": "advanced-decisions-and-advanced-statements",
    "10201": "observational-studies",
    "10202": "observational-studies",
    "10203": "observational-studies",
    "10205": "cross-sectional-studies",
    "10206": "randomised-controlled-trials",
    "10207": "randomised-controlled-trials",
    "10208": "randomised-controlled-trials",
    "10209": "box-and-whisker-plots",
    "1021": "lasting-power-of-attorney-imca-and-court-of-protection",
    "10210": "box-and-whisker-plots",
    "10212": "measures-of-association",
    "10213": "measures-of-association",
    "10214": "statistical-significance",
    "10215": "statistical-significance",
    "10216": "measures-of-association",
    "10217": "measures-of-association",
    "10218": "statistical-significance",
    "10219": "statistical-significance",
    "1022": "criteria-for-assessing-capacity-in-adults",
    "10220": "statistical-significance",
    "10221": "evaluation-of-a-diagnostic-test",
    "10222": "evaluation-of-a-diagnostic-test",
    "10223": "evaluation-of-a-diagnostic-test",
    "10224": "evaluation-of-a-diagnostic-test",
    "10225": "type-i-and-type-ii-errors",
    "10227": "type-i-and-type-ii-errors",
    "10228": "type-i-and-type-ii-errors",
    "10229": "type-i-and-type-ii-errors",
    "1023": "best-interest-decisions-in-patients-who-lack-capacity",
    "10230": "selection-bias",
    "10231": "selection-bias",
    "10232": "selection-bias",
    "10233": "evaluation-of-a-diagnostic-test",
    "10235": "observational-studies",
    "10236": "selection-bias",
    "10237": "evaluation-of-a-diagnostic-test",
    "10238": "evaluation-of-a-diagnostic-test",
    "10239": "observational-studies",
    "1024": "withdrawing-and-withholding-treatment",
    "10240": "statistical-significance",
    "10241": "measures-of-association",
    "10242": "observational-studies",
    "10243": "observational-studies",
    "10245": "evaluation-of-a-diagnostic-test",
    "10246": "statistical-significance",
    "10247": "selection-bias",
    "10248": "statistical-concepts",
    "10249": "statistical-significance",
    "10250": "observational-studies",
    "10252": "statistical-significance",
    "10253": "statistical-significance",
    "10254": "measures-of-association",
    "10255": "evaluation-of-a-diagnostic-test",
    "10257": "statistical-significance",
    "10258": "evaluation-of-a-diagnostic-test",
    "10259": "evaluation-of-a-diagnostic-test",
    "1026": "treatments-that-may-be-limited-following-ceiling-of-care-decision",
    "10260": "statistical-significance",
    "10261": "randomised-controlled-trials",
    "10262": "statistical-significance",
    "10263": "observational-studies",
    "10264": "selection-bias",
    "10265": "statistical-significance",
    "10266": "measures-of-association",
    "10267": "measures-of-association",
    "10268": "evaluation-of-a-diagnostic-test",
    "10269": "measures-of-association",
    "1027": "survival-in-cardiac-arrest-rosc-of-cpr-2",
    "10270": "statistical-concepts",
    "10271": "randomised-controlled-trials",
    "10272": "statistical-concepts",
    "10273": "measures-of-association",
    "10274": "selection-bias",
    "10275": "evaluation-of-a-diagnostic-test",
    "10277": "type-i-and-type-ii-errors",
    "10278": "evaluation-of-a-diagnostic-test",
    "10279": "observational-studies",
    "10280": "observational-studies",
    "10281": "selection-bias",
    "10282": "innate-and-adaptive-immunity",
    "10286": "dendritic-cells",
    "10287": "natural-killer-cells",
    "10288": "cytokines",
    "1029": "duty-of-care-and-medical-negligence",
    "10292": "immunoglobulins",
    "10293": "immunoglobulins",
    "10294": "complement-pathways",
    "10296": "immunoglobulins",
    "10297": "b-and-t-lymphocytes",
    "10299": "immunoglobulins",
    "103": "cytokines",
    "1030": "requirements-of-a-successful-claim-for-clinical-negligence",
    "10300": "immunoglobulins",
    "10302": "cytokines",
    "10303": "complement-pathways",
    "10304": "b-and-t-lymphocytes",
    "10306": "cytokines",
    "10307": "complement-pathways",
    "10309": "immunoglobulins",
    "1031": "bolam-test",
    "10310": "immunoglobulins",
    "10311": "immunoglobulins",
    "10312": "immunoglobulins",
    "10313": "complement-pathways",
    "10314": "immunoglobulins",
    "10315": "cytokines",
    "10316": "cytokines",
    "10317": "b-and-t-lymphocytes",
    "10318": "immunoglobulins",
    "10321": "immunoglobulins",
    "10322": "b-and-t-lymphocytes",
    "10323": "immunoglobulins",
    "10325": "accessory-molecules",
    "10326": "innate-and-adaptive-immunity",
    "10328": "complement-pathways",
    "10330": "b-and-t-lymphocytes",
    "10331": "cytokines",
    "10332": "cytokines",
    "10333": "macrophages",
    "10337": "cytokines",
    "10338": "macrophages",
    "1034": "montgomery-ruling",
    "10343": "immunoglobulins",
    "10346": "immunoglobulins",
    "10347": "immunoglobulins",
    "10348": "b-and-t-lymphocytes",
    "1035": "medical-workplace-errors",
    "10350": "cytokines",
    "10351": "cytokines",
    "10352": "immunoglobulins",
    "10353": "b-and-t-lymphocytes",
    "10354": "immunoglobulins",
    "10355": "immunoglobulins",
    "10357": "major-histocompatibility-complex",
    "10358": "immunoglobulins",
    "10361": "immunoglobulins",
    "10363": "immunoglobulins",
    "10364": "immunoglobulins",
    "10366": "natural-killer-cells",
    "10367": "b-and-t-lymphocytes",
    "10369": "innate-and-adaptive-immunity",
    "10370": "immunoglobulins",
    "10371": "cytokines",
    "10373": "cytokines",
    "10374": "immunoglobulins",
    "10376": "b-and-t-lymphocytes",
    "10377": "b-and-t-lymphocytes",
    "10379": "immunoglobulins",
    "1038": "colorectal-cancer",
    "10380": "complement-pathways",
    "10382": "abnormal-blood-film",
    "10383": "blood-products-groups-and-transfusions",
    "10384": "methotrexate",
    "10386": "iron-deficiency-anaemia",
    "10389": "hyposplenism-splenectomy",
    "1039": "metastatic-cancer",
    "10390": "anaemia",
    "10391": "abnormal-blood-film",
    "10393": "high-inr",
    "10396": "haemoglobinopathies-sickle-cell-disease",
    "10397": "coagulation-disorders",
    "10399": "coagulation-disorders",
    "104": "accessory-molecules",
    "1040": "sepsis",
    "10401": "haemolytic-anaemia",
    "10407": "blood-products-groups-and-transfusions",
    "10409": "abnormal-blood-film",
    "1041": "metastatic-spinal-cord-compression",
    "10412": "sickle-cell-disease",
    "10416": "polycythaemia",
    "10417": "parvovirus-b19",
    "1042": "superior-vena-cava-obstruction",
    "10421": "non-hodgkin-lymphoma",
    "10422": "non-hodgkin-lymphoma",
    "10425": "bleeding-disorders-associated-with-liver-disease-and-malabsorption",
    "10429": "paraproteinaemias",
    "1043": "lung-cancer",
    "10430": "multiple-myeloma",
    "10431": "acute-myeloid-leukaemia-aml",
    "10434": "septic-arthritis",
    "10435": "giant-cell-arteritis",
    "10436": "polymyositis-dermatomyositis",
    "10439": "myalgic-encephalomyelitis-chronic-fatigue-syndrome",
    "10444": "antiphospholipid-syndrome",
    "10446": "calcium-pyrophosphate-deposition-disease",
    "10447": "polymyositis-dermatomyositis",
    "10449": "rheumatoid-arthritis",
    "10450": "crystal-arthropathy",
    "10451": "enteric-arthropathy",
    "10457": "crystal-arthropathy",
    "10458": "eosinophilic-granulomatosis-with-polyangiitis-churg-strauss",
    "1046": "specific-side-effects-of-chemotherapy",
    "10462": "methotrexate",
    "10464": "polymyositis-dermatomyositis",
    "10466": "side-effects-of-drugs-used-to-treat-rheumatoid-arthritis",
    "1047": "side-effects-of-radiotherapy",
    "10470": "side-effects-of-drugs-used-to-treat-rheumatoid-arthritis",
    "10471": "systemic-lupus-erythematosus",
    "10473": "scleroderma-and-mixed-connective-tissue-disease",
    "10479": "side-effects-of-drugs-used-to-treat-rheumatoid-arthritis",
    "10481": "sjogren-syndrome",
    "10482": "creutzfeldt-jakob-disease-cjd",
    "10484": "gastro-oesophageal-reflux-disease",
    "10487": "alzheimers-disease",
    "10490": "acute-coronary-syndrome",
    "10492": "blood-products-groups-and-transfusions",
    "10493": "renal-stones-and-renal-colic",
    "10494": "hiv-related-tumours",
    "10499": "diabetes-mellitus-type-1",
    "10501": "substance-use-disorder",
    "10502": "emergency-management-of-hypoglycaemia",
    "10503": "ischaemic-stroke",
    "10506": "lithium",
    "10508": "renal-transplant",
    "10511": "congenital-varicella-zoster-virus",
    "10512": "hepatitis-viruses",
    "10516": "delirium",
    "10518": "glomerulonephritis",
    "10519": "thyroid-cancer",
    "10520": "chronic-obstructive-pulmonary-disease-copd-2",
    "10521": "osteoporosis-and-fragility-fractures",
    "10522": "chronic-obstructive-pulmonary-disease-copd-2",
    "10523": "hypophosphataemia",
    "10526": "right-heart-valve-disease",
    "1053": "differentials-of-nausea-and-vomiting-in-oncology",
    "10531": "side-effects-of-drugs-used-to-treat-rheumatoid-arthritis",
    "10534": "systemic-lupus-erythematosus",
    "10537": "chronic-kidney-disease",
    "10540": "neisseria-gonorrhoea-infection-2",
    "10543": "tuberculosis",
    "10545": "varicella-zoster-virus",
    "10546": "breast-cancer",
    "10547": "cirrhosis",
    "10548": "acute-coronary-syndrome",
    "1055": "differential-diagnosis-of-mass-in-liver",
    "10550": "peptic-ulcer-disease-2",
    "10557": "blood-products-groups-and-transfusions",
    "1056": "tumour-markers",
    "10561": "chronic-heart-failure",
    "10565": "hereditary-haemorrhagic-telangiectasia",
    "10567": "development-in-children",
    "10568": "high-inr",
    "10569": "hypoglycaemia",
    "10571": "type-2-diabetes",
    "10575": "renovascular-disease-and-renal-artery-stenosis",
    "10578": "menopause-perimenopause",
    "10582": "vesicouretric-reflux",
    "10583": "marfan-syndrome",
    "10584": "management-of-head-trauma",
    "10588": "schizophrenia",
    "10589": "lithium",
    "10590": "urinary-tract-infection",
    "10593": "atrial-fibrillation",
    "10596": "bronchiectasis",
    "10599": "acute-kidney-injury",
    "106": "accessory-molecules",
    "1060": "superior-vena-cava-obstruction",
    "10602": "hypoglycaemia",
    "10605": "raynauds-phenomenon",
    "10606": "de-quervains-tenosynovitis",
    "10607": "myelofibrosis",
    "10608": "mitral-valve-disease",
    "10609": "aortic-dissection",
    "10610": "mesenteric-adenitis",
    "10611": "diabetic-retinopathy",
    "10612": "normal-pressure-hydrocephalus",
    "10613": "acute-coronary-syndrome",
    "10615": "fractured-neck-of-femur",
    "10616": "haemolytic-anaemia",
    "10617": "pericardial-disease",
    "10618": "metastatic-cancer",
    "1062": "thyroid-cancer",
    "10624": "advanced-life-support",
    "10625": "turner-syndrome",
    "10626": "acute-coronary-syndrome",
    "10627": "emergency-management-of-aspirin-overdose-2",
    "1066": "acid-base-abnormality",
    "10665": "booking-appointment-pregnancy-risk-assessment",
    "10666": "endometrial-cancer",
    "10667": "cervical-cancer",
    "10668": "infertility-subfertility",
    "10671": "second-stage-of-labour",
    "10673": "infertility-subfertility",
    "10675": "missed-combined-oral-contraceptive-pills",
    "1068": "hypovolaemia-volume-depletion",
    "10683": "emergency-management-of-pneumothorax",
    "10695": "epiglottitis",
    "107": "accessory-molecules",
    "10700": "haemolytic-anaemia",
    "10712": "coagulation-disorders",
    "10713": "interventional-studies",
    "10715": "antipsychotics",
    "10719": "granulomatosis-with-polyangiitis-wegeners-granulomatosis",
    "10720": "breast-cancer",
    "10728": "selection-bias",
    "1073": "potassium-disorders",
    "1076": "potassium-disorders",
    "1080": "hypercalcaemia-of-malignancy",
    "10857": "urinary-tract-infection",
    "10860": "complications-of-labour",
    "10863": "placenta-accreta-spectrum",
    "10869": "supplements-and-vitamins-in-pregnancy",
    "10871": "molar-pregnancy",
    "10872": "group-b-streptococcus-infection",
    "10874": "congenital-varicella-zoster-virus",
    "10875": "jaundice-in-pregnancy",
    "10878": "postpartum-depression",
    "10887": "hepatitis-b-in-pregnancy",
    "10891": "breastfeeding",
    "10892": "cord-prolapse",
    "10893": "complications-of-labour",
    "10894": "breech-presentation",
    "10897": "congenital-varicella-zoster-virus",
    "10899": "pre-eclampsia",
    "109": "accessory-molecules",
    "1090": "prediabetes",
    "10901": "postpartum-depression",
    "10904": "iron-deficiency-anaemia",
    "10907": "anaphylaxis",
    "1091": "prediabetes",
    "10915": "kawasaki-disease",
    "10916": "urinary-tract-infection-in-children",
    "10917": "neonatal-surgical-emergencies",
    "10918": "rashes-in-children",
    "10919": "transient-synovitis",
    "10920": "roseola-infantum",
    "10922": "paediatric-histories",
    "10923": "nocturnal-enuresis",
    "10926": "transient-tachypnoea-of-the-newborn",
    "10927": "patent-ductus-arteriosus",
    "10928": "rickets",
    "10929": "vesicouretric-reflux",
    "1093": "anti-diabetic-drugs",
    "10931": "muscular-dystrophies",
    "10932": "turner-syndrome",
    "10936": "sickle-cell-disease",
    "10937": "mesenteric-adenitis",
    "10938": "meningococcal-infection",
    "10939": "whooping-cough",
    "1094": "anti-diabetic-drugs",
    "10941": "neonatal-surgical-emergencies",
    "10942": "anaemia-in-infants-and-children",
    "10947": "cellulitis",
    "10948": "fluid-prescription-in-children",
    "10949": "impetigo",
    "1095": "type-2-diabetes",
    "10950": "transposition-of-great-arteries",
    "10952": "emergency-management-of-diabetic-ketoacidosis",
    "10955": "fluid-prescription-in-children",
    "10958": "testicular-torsion",
    "10960": "tanner-staging-of-puberty",
    "10964": "short-stature",
    "10969": "cellulitis",
    "10972": "wilms-tumour-nephroblastoma",
    "10975": "bronchiolitis",
    "10979": "turner-syndrome",
    "10982": "asthma-in-children",
    "10989": "vaccines",
    "1099": "hypoglycaemia",
    "10991": "urinary-tract-infection-in-children",
    "10992": "hernias",
    "10995": "breath-holding-attacks-and-reflex-anoxic-seizures",
    "10996": "wilms-tumour-nephroblastoma",
    "10998": "febrile-convulsions",
    "11": "phase-1-and-2-reactions",
    "110": "accessory-molecules",
    "11000": "impetigo",
    "11001": "nocturnal-enuresis",
    "11005": "breastfeeding",
    "11008": "hyperthyroidism-2",
    "1101": "hyperthyroidism-2",
    "11015": "pre-term-premature-rupture-of-membranes-pprom",
    "11016": "interpretation-of-bishop-score",
    "11020": "complications-of-labour",
    "11029": "perineal-tears",
    "1103": "hyperthyroidism-2",
    "11030": "postpartum-haemorrhage",
    "11032": "breech-presentation",
    "11033": "pre-labour-rupture-of-membranes-at-term",
    "11040": "rhesus-isoimmunisation",
    "11047": "fibroids",
    "11048": "types-of-urinary-incontinence",
    "1105": "thyroid-nodules",
    "11050": "endometriosis",
    "11054": "bartholins-gland",
    "11055": "ectopic-pregnancy",
    "11057": "hormone-replacement-therapy",
    "11058": "lichen-sclerosus",
    "11065": "dysmenorrhoea",
    "11068": "intrauterine-device",
    "11070": "ovarian-cysts",
    "11072": "pregnancy-of-unknown-origin",
    "11074": "cervical-cancer",
    "11075": "vaginal-prolapse",
    "11076": "infertility-subfertility",
    "11077": "menopause-perimenopause",
    "1108": "hypothyroidism",
    "11080": "polyendocrine-metabolic-ovarian-syndrome",
    "11086": "menopause-perimenopause",
    "11087": "acute-abdomen",
    "11090": "miscarriage-2",
    "11092": "fibroids",
    "11094": "coeliac-disease",
    "11096": "ulcerative-colitis",
    "11097": "hepatitis-viruses",
    "1110": "subclinical-hypothyroidism",
    "11102": "gastro-oesophageal-reflux-disease",
    "11104": "gastroenteritis",
    "11106": "anti-emetics",
    "11109": "cytochrome-p450-enzymes",
    "11113": "dysphagia",
    "11123": "melanosis-coli",
    "11124": "vitamin-b12-deficiency",
    "11128": "primary-sclerosing-cholangitis",
    "11131": "cirrhosis",
    "11134": "colorectal-cancer",
    "11135": "hepatocellular-carcinoma",
    "11143": "buffer-systems",
    "11145": "cardiac-performance",
    "11146": "functions-of-the-kidney",
    "11150": "coagulation-cascade-and-fibrinolytic-pathway",
    "11153": "lipid-transport",
    "11154": "glycogen-metabolism",
    "11155": "thiazide-diuretics",
    "11157": "biosynthesis-of-adrenal-steroids",
    "11159": "osmolality",
    "11161": "antidiuretic-hormone-and-the-kidney",
    "11162": "renin-angiotensin-system",
    "11163": "oxygen-dissociation-curve",
    "11164": "nsaids",
    "1117": "emergency-management-of-hypoglycaemia",
    "11170": "physiological-response-to-pregnancy",
    "11171": "pancreatic-secretion",
    "11172": "gastric-secretion",
    "11173": "digestion-and-absorption-in-the-small-intestine",
    "11174": "physiological-response-to-pregnancy",
    "11175": "adrenocorticotropic-hormone-acth",
    "11176": "hyperprolactinaemia",
    "11177": "thyroid-physiology",
    "11179": "digestion-and-absorption-in-the-small-intestine",
    "1118": "emergency-management-of-hyperosmolar-hyperglycaemic-state-hhs",
    "11180": "cardiac-performance",
    "11188": "functions-of-the-kidney",
    "1119": "myxoedema-coma",
    "11191": "physiological-response-to-pregnancy",
    "11194": "mitochondrial-gene-disorders",
    "11197": "autosomal-dominant-disorders",
    "11200": "deletions",
    "11201": "autosomal-dominant-disorders",
    "11202": "autosomal-dominant-disorders",
    "11203": "philadelphia-chromosome",
    "11204": "sex-linked-recessive-inheritance",
    "11205": "sex-linked-dominant-disorders",
    "11206": "human-immunodeficiency-virus",
    "11208": "autosomal-recessive-disorders",
    "11209": "autosomal-dominant-disorders",
    "1121": "emergency-management-of-addisonian-crisis",
    "11211": "sex-chromosome-disorders",
    "11212": "trisomies",
    "11214": "autosomal-recessive-disorders",
    "11218": "trisomies",
    "11219": "autosomal-recessive-disorders",
    "11220": "sex-linked-recessive-inheritance",
    "11221": "sex-linked-recessive-inheritance",
    "11222": "autosomal-dominant-disorders",
    "11223": "autosomal-dominant-disorders",
    "11224": "autosomal-dominant-disorders",
    "11225": "trisomies",
    "11227": "cell-cycle",
    "11228": "autosomal-recessive-disorders",
    "1123": "emergency-management-of-acute-kidney-injury-aki",
    "11230": "sex-chromosome-disorders",
    "11231": "tumour-suppressor-genes-and-inherited-family-cancer-syndromes",
    "11232": "sex-linked-recessive-inheritance",
    "11233": "purines-and-pyrimidines",
    "11234": "molecular-basis-of-single-gene-disorders",
    "11236": "sex-linked-dominant-disorders",
    "11237": "sex-linked-recessive-inheritance",
    "11239": "mitochondrial-gene-disorders",
    "1124": "emergency-management-of-acute-kidney-injury-aki",
    "11241": "recombinant-dna-technology",
    "11242": "autosomal-recessive-disorders",
    "11244": "head-and-neck-neoplasia",
    "11247": "tumour-lysis-syndrome",
    "1125": "clinical-features-following-toxin-ingestion-in-the-emergency-setting",
    "11253": "end-of-life-care-medications",
    "11254": "differentials-of-shortness-of-breath-in-oncology",
    "11255": "differentials-of-shortness-of-breath-in-oncology",
    "11256": "genetic-syndromes-and-cancer",
    "11259": "metastatic-cancer",
    "11260": "specific-side-effects-of-chemotherapy",
    "11262": "side-effects-of-radiotherapy",
    "11265": "metastatic-spinal-cord-compression",
    "11267": "who-pain-ladder",
    "11270": "assessment-and-management-of-c-spine-injury",
    "11273": "epidural-anaesthesia",
    "11275": "fluid-prescribing",
    "11276": "local-anaesthetic-toxicity",
    "11277": "local-anaesthetic-toxicity",
    "11278": "malignant-hyperthermia",
    "11279": "ng-tube-positioning",
    "1128": "emergency-management-of-digoxin-poisoning",
    "11280": "non-invasive-ventilation",
    "11282": "post-operative-nausea-and-vomiting",
    "11284": "rapid-sequence-induction",
    "11285": "complications-of-general-anaesthesia",
    "11286": "the-glasgow-coma-scale",
    "11287": "the-glasgow-coma-scale",
    "1129": "emergency-management-of-aspirin-overdose-2",
    "11297": "menopause-perimenopause",
    "113": "accessory-molecules",
    "11301": "endometriosis",
    "1131": "conductive-hearing-loss",
    "11313": "fibroids",
    "11315": "primary-amenorrhoea",
    "11319": "emergency-management-of-acute-exacerbation-of-copd",
    "11321": "emergency-management-of-acute-pulmonary-oedema",
    "11322": "emergency-management-of-addisonian-crisis",
    "11323": "emergency-management-of-anaphylaxis",
    "11324": "emergency-management-of-atrial-fibrillation",
    "11328": "emergency-management-of-digoxin-poisoning",
    "11329": "emergency-management-of-hypoglycaemia",
    "1133": "conductive-hearing-loss",
    "11332": "emergency-management-of-status-epilepticus",
    "11338": "epistaxis",
    "1134": "sensorineural-hearing-loss",
    "11340": "management-of-head-trauma",
    "11348": "urinary-retention-obstructive-uropathy",
    "11349": "urinary-retention-obstructive-uropathy",
    "11350": "polycystic-kidney-disease",
    "11352": "anti-glomerular-basement-membrane-disease",
    "11353": "anti-glomerular-basement-membrane-disease",
    "11354": "chronic-kidney-disease",
    "11357": "nephrotic-syndrome",
    "11358": "glomerulonephritis",
    "11359": "haemolytic-uraemic-syndrome",
    "11360": "haemolytic-uraemic-syndrome",
    "11363": "iga-nephropathy",
    "11367": "nephrotic-syndrome",
    "11370": "polycystic-kidney-disease",
    "11371": "polycystic-kidney-disease",
    "11372": "post-streptococcal-glomerulonephritis",
    "11373": "post-streptococcal-glomerulonephritis",
    "11377": "glomerulonephritis",
    "11378": "renal-replacement-therapy",
    "11379": "renal-replacement-therapy",
    "11380": "urinary-tract-calculi",
    "11385": "renal-transplant",
    "11391": "urinary-tract-infection",
    "11392": "urinary-tract-infection",
    "11398": "burns",
    "114": "accessory-molecules",
    "11400": "types-of-colonic-resection",
    "11402": "acute-cholangitis",
    "11403": "hepatocellular-carcinoma",
    "11406": "spinal-stenosis",
    "11407": "abscess",
    "11411": "cholecystitis",
    "11412": "types-of-colonic-resection",
    "11413": "colonic-polyps",
    "11414": "appendicitis",
    "11415": "acute-abdomen",
    "11427": "diverticular-disease-and-diverticulitis",
    "11428": "acute-abdomen",
    "11429": "anal-fissure",
    "11430": "thyroid-cancer",
    "11434": "peritonitis",
    "11436": "colorectal-cancer",
    "11437": "necrotising-fasciitis",
    "11439": "cholecystitis",
    "1144": "cholesteatoma",
    "11440": "parenteral-feeding",
    "11441": "spinal-stenosis",
    "11442": "anorectal-abscess",
    "11443": "rhabdomyolysis",
    "11444": "urinary-tract-calculi",
    "11447": "urinary-tract-infection",
    "11449": "haemolytic-uraemic-syndrome",
    "11458": "abnormal-urinalysis",
    "11461": "acute-interstitial-nephritis",
    "11464": "anti-glomerular-basement-membrane-disease",
    "11466": "glomerulonephritis",
    "11471": "myocarditis",
    "11476": "bradyarrhythmias",
    "11482": "mitral-valve-disease",
    "11484": "acute-coronary-syndrome",
    "11486": "bradyarrhythmias",
    "11487": "tachyarrhythmias",
    "1149": "chronic-sinusitis-and-nasal-polyps-2",
    "11498": "cerebellar-syndrome",
    "11499": "charcot-marie-tooth-syndrome",
    "115": "secondary-messenger-systems",
    "11500": "huntington-disease",
    "11504": "migraine",
    "11507": "horners-syndrome",
    "11515": "meningitis",
    "11516": "meningitis",
    "11518": "multiple-sclerosis",
    "11521": "peripheral-neuropathy",
    "11524": "parkinsonism-including-parkinson-disease",
    "11527": "parkinson-plus-syndromes",
    "1153": "salivary-tumours",
    "11531": "status-epilepticus",
    "11532": "subacute-combined-degeneration-of-the-cord",
    "11540": "haemorrhagic-stroke",
    "11544": "orthostatic-postural-hypotension",
    "11547": "alzheimers-disease",
    "11548": "constipation",
    "11550": "tricyclic-antidepressant-overdose",
    "11552": "end-of-life-care-medications",
    "11553": "delirium",
    "11555": "dementia-with-lewy-bodies",
    "11557": "advanced-statements-and-advanced-decisions",
    "11561": "parkinsonism-including-parkinson-disease",
    "11564": "key-principles-of-mca-mental-capacity-act",
    "11570": "acute-lymphoblastic-leukaemia-all",
    "11571": "blood-products-groups-and-transfusions",
    "11573": "methotrexate",
    "11575": "myelofibrosis",
    "11576": "multiple-myeloma",
    "11577": "neutropenia-including-neutropenic-sepsis",
    "1158": "hoarseness",
    "11584": "sickle-cell-disease",
    "11586": "sideroblastic-anaemia",
    "11587": "target-inr-levels-for-different-diseases",
    "11588": "hyposplenism-splenectomy",
    "11589": "haemoglobinopathies-sickle-cell-disease",
    "11590": "coagulation-disorders",
    "11594": "magnesium",
    "11606": "calcium-disorders",
    "1161": "acromegaly",
    "11615": "potassium-disorders",
    "11618": "neonatal-resuscitation",
    "11619": "red-flag-features-of-vomiting-in-children",
    "11626": "childhood-hip-and-leg-disorders",
    "11628": "development-in-children",
    "11634": "rubella",
    "11636": "polycystic-kidney-disease",
    "11637": "vitamin-k-deficiency",
    "11638": "vesicouretric-reflux",
    "11641": "pharyngitis-tonsillitis",
    "11643": "box-and-whisker-plots",
    "11644": "evaluation-of-a-diagnostic-test",
    "11645": "interventional-studies",
    "11646": "measurement-bias",
    "11648": "measures-of-association",
    "11649": "observational-studies",
    "11650": "observational-studies",
    "11652": "observational-studies",
    "11653": "cross-sectional-studies",
    "11655": "systematic-reviews-and-meta-analyses",
    "11656": "randomised-controlled-trials",
    "11657": "randomised-controlled-trials",
    "11658": "risk-and-number-needed-to-treat",
    "11660": "selection-bias",
    "11661": "selection-bias",
    "11662": "statistical-concepts",
    "11663": "statistical-significance",
    "11664": "statistical-significance",
    "11665": "type-i-and-type-ii-errors",
    "11666": "type-i-and-type-ii-errors",
    "11667": "reliability-validity-generalisability",
    "11668": "age-related-macular-degeneration",
    "11669": "age-related-macular-degeneration",
    "11672": "benign-eyelid-disorders",
    "11674": "cataracts",
    "11678": "endophthalmitis",
    "1168": "colorectal-cancer",
    "11683": "papilloedema",
    "11687": "central-retinal-artery-occlusion",
    "11696": "genital-candidiasis",
    "11699": "smoking-cessation",
    "1170": "stomas",
    "11707": "hormone-replacement-therapy",
    "1171": "types-of-colonic-resection",
    "11710": "combined-hormonal-contraception",
    "11714": "asthma",
    "11715": "hypercholesterolaemia",
    "11717": "atopic-dermatitis-eczema",
    "11719": "subdural-haemorrhage",
    "1172": "stomas",
    "11722": "delirium",
    "11723": "end-of-life-care-medications",
    "11726": "constipation",
    "11731": "pseudo-dementia",
    "11733": "alzheimers-disease",
    "11735": "key-principles-of-mca-mental-capacity-act",
    "11736": "parkinsonism-including-parkinson-disease",
    "11739": "advanced-statements-and-advanced-decisions",
    "11740": "advanced-statements-and-advanced-decisions",
    "11744": "occupational-lung-disease",
    "11745": "pneumonia",
    "11746": "asthma",
    "11752": "lung-abscess",
    "11755": "pleural-effusion",
    "11756": "pneumocystis-pneumonia",
    "11760": "interstitial-lung-disease",
    "11764": "sarcoidosis",
    "11767": "tuberculosis",
    "1177": "diverticular-disease-and-diverticulitis",
    "11773": "behcets-disease",
    "11774": "polymyositis-dermatomyositis",
    "11776": "giant-cell-arteritis",
    "11778": "crystal-arthropathy",
    "11783": "microscopic-polyangitis",
    "11785": "polymyalgia-rheumatica",
    "11786": "polymyositis-dermatomyositis",
    "11789": "side-effects-of-drugs-used-to-treat-rheumatoid-arthritis",
    "11791": "scleroderma-and-mixed-connective-tissue-disease",
    "11793": "alzheimers-disease",
    "11794": "alzheimers-disease",
    "118": "accessory-molecules",
    "1180": "intestinal-ischaemia",
    "11801": "encephalitis",
    "11803": "bipolar-affective-disorder",
    "11810": "alcohol-withdrawal-and-opioid-withdrawal",
    "11811": "alcohol-withdrawal-and-opioid-withdrawal",
    "11815": "depression",
    "11817": "descriptive-psychopathology-and-thought-disorder",
    "1182": "haemorrhoids",
    "11824": "medically-unexplained-symptoms",
    "11825": "substance-use-disorder",
    "11832": "risk-assessment-in-attempted-suicide",
    "11836": "antidepressants",
    "1184": "perianal-abscesses-and-fistulae",
    "11841": "vascular-dementia",
    "11846": "primary-essential-hypertension-2",
    "11848": "cardiac-myxoma",
    "11849": "primary-essential-hypertension-2",
    "11851": "chronic-heart-failure",
    "11855": "aortic-dissection",
    "11856": "broad-complex-tachycardias",
    "11858": "atrial-fibrillation",
    "11859": "ecg-set-up",
    "11863": "chronic-heart-failure",
    "11864": "atrial-fibrillation",
    "11868": "wolff-parkinson-white-syndrome",
    "11869": "atrial-fibrillation",
    "1187": "abscess",
    "11870": "pericardial-disease",
    "11871": "bradyarrhythmias",
    "11872": "primary-essential-hypertension-2",
    "11876": "chronic-heart-failure",
    "1188": "haemorrhoids",
    "11880": "broad-complex-tachycardias",
    "11883": "atrial-fibrillation",
    "11884": "right-heart-valve-disease",
    "11888": "primary-essential-hypertension-2",
    "11890": "chronic-heart-failure",
    "11891": "acute-coronary-syndrome",
    "11892": "diabetic-ketoacidosis",
    "11901": "hyperparathyroidism-2",
    "11911": "hypogonadism",
    "11913": "prediabetes",
    "11917": "multiple-endocrine-neoplasia",
    "11920": "carcinoid-tumours",
    "11923": "type-2-diabetes",
    "11924": "type-2-diabetes",
    "11929": "hyperaldosteronism-and-conns-syndrome-2",
    "11930": "thyroid-nodules",
    "11931": "thyroid-nodules",
    "11934": "diabetic-ketoacidosis",
    "11939": "anti-diabetic-drugs",
    "11940": "anti-diabetic-drugs",
    "11941": "anti-diabetic-drugs",
    "11944": "thyroglossal-cyst",
    "11949": "criteria-for-assessing-capacity-in-adults",
    "1195": "acute-abdomen",
    "11966": "booking-appointment-pregnancy-risk-assessment",
    "11968": "ovarian-cancer",
    "1197": "peritonitis",
    "11976": "fibroids",
    "1198": "abdominal-scars",
    "11985": "infertility-subfertility",
    "1199": "intestinal-ischaemia",
    "11990": "perineal-tears",
    "11993": "pre-labour-rupture-of-membranes-at-term",
    "11994": "prematurity",
    "12": "paracetamol",
    "1200": "hernias",
    "12007": "abnormal-blood-film",
    "12008": "blood-products-groups-and-transfusions",
    "1201": "hernias",
    "12011": "blood-products-groups-and-transfusions",
    "12015": "deep-vein-thrombosis-dvt-2",
    "12016": "essential-thrombocythaemia",
    "12017": "abnormal-blood-film",
    "12018": "haemolytic-anaemia",
    "12019": "coagulation-disorders",
    "1202": "groin-lumps",
    "12020": "coagulation-disorders",
    "12022": "non-hodgkin-lymphoma",
    "12027": "brucellosis",
    "1203": "hernias",
    "12031": "complications-of-streptococcus-pyogenes",
    "12033": "differential-for-cavitating-lung-lesions",
    "12034": "epstein-barr-virus-ebv-2",
    "12035": "esbl-producing-gram-negative-infections",
    "12037": "hepatitis-viruses",
    "1204": "arterial-thrombosis-embolism",
    "12041": "neisseria-gonorrhoea-infection-2",
    "12042": "pseudomonas",
    "12043": "schistosomiasis",
    "12047": "rheumatic-fever",
    "12048": "tinea",
    "1205": "arterial-thrombosis-embolism",
    "12050": "varicella-zoster-virus",
    "12051": "whooping-cough",
    "12054": "breast-cancer",
    "12058": "complications-of-breast-surgery",
    "1206": "spinal-stenosis",
    "12060": "fibroadenoma-of-the-breast-2",
    "12062": "fibroadenoma-of-the-breast-2",
    "12064": "pagets-disease-of-the-nipple",
    "12066": "puerperal-mastitis",
    "12067": "puerperal-mastitis",
    "12069": "breast-cysts",
    "1207": "peripheral-vascular-disease",
    "12073": "fat-necrosis-of-the-breast",
    "12074": "fat-necrosis-of-the-breast",
    "12075": "malignant-phyllodes-tumour",
    "1208": "peripheral-vascular-disease",
    "12086": "genital-candidiasis",
    "12089": "human-papilloma-virus-infection",
    "1209": "aortic-aneurysm",
    "12091": "hiv-related-tumours",
    "12093": "neisseria-gonorrhoea-infection-2",
    "12094": "neisseria-gonorrhoea-infection-2",
    "12098": "syphilis",
    "12099": "syphilis",
    "1210": "aortic-aneurysm",
    "12106": "anaphylaxis",
    "12107": "apgar-scores",
    "1211": "carotid-artery-stenosis",
    "12111": "bronchiolitis",
    "12114": "childrens-glasgow-coma-scale",
    "12115": "coarctation-of-aorta",
    "12116": "coeliac-disease",
    "12120": "croup",
    "12122": "childhood-hip-and-leg-disorders",
    "12123": "development-in-children",
    "12125": "development-in-children",
    "12128": "fluid-prescription-in-children",
    "12130": "gastroenteritis",
    "12133": "hydrocephalus-paediatrics",
    "12136": "ingested-foreign-body",
    "12137": "neonatal-surgical-emergencies",
    "12143": "measles",
    "12145": "meningococcal-infection",
    "12149": "nocturnal-enuresis",
    "12150": "non-accidental-injury",
    "12152": "acute-pancreatitis",
    "12159": "gastro-oesophageal-reflux-disease-2",
    "12160": "hepatitis-viruses",
    "12161": "haemochromatosis",
    "12163": "liver-failure",
    "12165": "paracetamol-overdose-2",
    "12169": "gastrointestinal-bleeding",
    "12170": "variceal-disease",
    "12173": "peptic-ulcer-disease-2",
    "12174": "vitamin-b12-and-folate-deficiency",
    "12178": "acute-porphyrias",
    "12180": "gastro-oesophageal-reflux-disease",
    "12181": "carcinoid-tumours",
    "12182": "cirrhosis",
    "12183": "malabsorption",
    "12185": "gastroenteritis",
    "1219": "asa-guidelines",
    "12197": "typhoid",
    "12198": "vitamin-deficiency-syndromes",
    "12202": "aids-defining-illnesses",
    "12204": "chancroid",
    "12209": "fitz-hugh-curtis-syndrome",
    "12210": "genital-candidiasis",
    "12215": "human-papilloma-virus-infection",
    "12216": "hiv-related-tumours",
    "1222": "deep-vein-thrombosis-dvt-2",
    "12223": "syphilis",
    "12227": "balanoposthitis",
    "12228": "prostatitis",
    "12229": "phimosis-paraphimosis",
    "12230": "priapism",
    "12231": "hydrocoele-varicocele-epididymal-cyst",
    "12233": "prostate-cancer",
    "12234": "bladder-cancer",
    "12239": "renal-cancer",
    "12246": "renal-stones-and-renal-colic",
    "12247": "renal-stones-and-renal-colic",
    "12248": "benign-prostatic-hyperplasia",
    "12252": "emergency-management-of-anaphylaxis",
    "12255": "emergency-management-of-acute-asthma-exacerbation",
    "12256": "emergency-management-of-pneumothorax",
    "12258": "ischaemic-stroke",
    "12259": "emergency-management-of-supraventricular-tachycardia-2",
    "1226": "ovarian-cancer",
    "12261": "epistaxis",
    "12265": "emergency-management-of-pneumothorax",
    "12268": "emergency-management-of-pulmonary-embolism",
    "1227": "urinary-retention-obstructive-uropathy",
    "12271": "emergency-management-of-addisonian-crisis",
    "12276": "haemorrhagic-stroke",
    "12277": "asthma",
    "1228": "splenomegaly",
    "12291": "hypercholesterolaemia",
    "1230": "urinary-tract-infection",
    "12302": "urinary-retention-obstructive-uropathy",
    "12303": "urinary-retention-obstructive-uropathy",
    "12309": "testicular-torsion",
    "1231": "urinary-tract-infection",
    "12310": "haematuria",
    "12311": "haematuria",
    "12312": "testicular-cancer",
    "12313": "testicular-cancer",
    "12315": "renal-cancer",
    "12320": "prostate-cancer",
    "12322": "hydrocoele-varicocele-epididymal-cyst",
    "12323": "hydrocoele-varicocele-epididymal-cyst",
    "12325": "priapism",
    "12326": "phimosis-paraphimosis",
    "12329": "aortic-aneurysm",
    "12330": "aortic-aneurysm",
    "12331": "arterial-thrombosis-embolism",
    "12334": "arterial-thrombosis-embolism",
    "12335": "aneurysms-in-vascular-surgery",
    "12336": "aneurysms-in-vascular-surgery",
    "12343": "carotid-artery-stenosis",
    "12344": "peripheral-vascular-disease",
    "12347": "hydrocoele-varicocele-epididymal-cyst",
    "12354": "acne-vulgaris",
    "12357": "atopic-dermatitis-eczema",
    "12359": "contact-dermatitis",
    "12362": "human-papilloma-virus-infection",
    "12365": "molluscum-contagiosum",
    "12366": "psoriasis",
    "12368": "scabies",
    "12369": "seborrhoeic-dermatitis-adults",
    "12372": "tinea",
    "12373": "benign-skin-lesions",
    "12374": "impetigo",
    "12375": "keratoacanthoma",
    "12376": "benign-skin-lesions",
    "12377": "haemangioma",
    "12378": "bakers-and-ganglion-cysts",
    "12380": "carpal-tunnel-syndrome",
    "12381": "colles-fractures",
    "12383": "peripheral-nerve-injuries-palsies",
    "12386": "slipped-upper-femoral-epiphyses-scfe",
    "12389": "weber-classification-of-ankle-fractures",
    "12390": "assessment-and-management-of-c-spine-injury",
    "12393": "bicep-tendon-injury",
    "12394": "boxers-fracture",
    "12395": "brachial-plexus-injuries",
    "12397": "peripheral-nerve-injuries-palsies",
    "12398": "complications-of-fractures",
    "12399": "complex-regional-pain-syndrome",
    "12402": "de-quervains-tenosynovitis",
    "12407": "frozen-shoulder",
    "12408": "ganglion",
    "12415": "bone-malignancies",
    "12417": "meniscal-tear",
    "12421": "osteoarthritis",
    "12423": "osteogenesis-imperfecta",
    "12426": "ottawa-ankle-rules",
    "12427": "fractures-including-pathological-fractures",
    "12428": "seronegative-spondyloarthropathies",
    "12432": "behcets-disease",
    "12433": "behcets-disease",
    "12435": "scleroderma-and-mixed-connective-tissue-disease",
    "12437": "side-effects-of-drugs-used-to-treat-rheumatoid-arthritis",
    "12439": "polymyositis-dermatomyositis",
    "12442": "giant-cell-arteritis",
    "12443": "giant-cell-arteritis",
    "12444": "crystal-arthropathy",
    "12445": "crystal-arthropathy",
    "12447": "microscopic-polyangitis",
    "12448": "polyarteritis-nodosa",
    "12450": "polymyositis-dermatomyositis",
    "12451": "calcium-pyrophosphate-deposition-disease",
    "12469": "best-interest-decisions-in-patients-who-lack-capacity",
    "12470": "duty-of-care-and-medical-negligence",
    "12492": "lasting-power-of-attorney-imca-and-court-of-protection",
    "12496": "confidentiality",
    "12499": "duty-of-care-and-medical-negligence",
    "12502": "combined-hormonal-contraception",
    "12503": "menorrhagia",
    "12509": "acute-coronary-syndrome",
    "1251": "renal-replacement-therapy",
    "12511": "breaching-confidentiality",
    "12513": "breaching-confidentiality",
    "12514": "death-confirmation",
    "12522": "constipation",
    "12524": "type-2-diabetes",
    "12526": "acute-tonsillitis",
    "12527": "osteoarthritis",
    "1253": "nephrotic-syndrome",
    "12541": "combined-hormonal-contraception",
    "12543": "combined-hormonal-contraception",
    "12545": "hormone-replacement-therapy",
    "1255": "acute-coronary-syndrome",
    "1259": "tachyarrhythmias",
    "1260": "wolff-parkinson-white-syndrome",
    "1261": "advanced-life-support",
    "1262": "advanced-life-support",
    "1264": "atrial-fibrillation",
    "1269": "atrial-fibrillation",
    "1270": "atrial-fibrillation",
    "1271": "atrial-fibrillation",
    "1273": "atrial-fibrillation",
    "1274": "cardiac-pacing",
    "1275": "cardiac-pacing",
    "1278": "chronic-heart-failure",
    "1280": "chronic-heart-failure",
    "1285": "jaundice",
    "1286": "neonatal-respiratory-distress-syndrome",
    "1290": "oesophagheal-atresia-and-trachaeo-oesophageal-fistulae",
    "1293": "hydrocoele-varicocele-epididymal-cyst",
    "1294": "undescended-testes",
    "1295": "potter-sequence",
    "1297": "vesicouretric-reflux",
    "1299": "acute-otitis-media-paediatrics-2",
    "13": "paracetamol",
    "1303": "asthma-in-children",
    "1304": "asthma-in-children",
    "1305": "asthma-in-children",
    "1309": "short-stature",
    "1310": "acromegaly",
    "1312": "development-in-children",
    "1313": "development-in-children",
    "1319": "psoriasis",
    "1320": "psoriasis",
    "1321": "psoriasis",
    "1323": "atopic-dermatitis-eczema",
    "1326": "drug-eruptions",
    "1327": "pityriasis-rosea",
    "133": "loop-diuretics",
    "1332": "scabies",
    "1336": "pemphigus-and-pemphigoid",
    "1337": "pemphigus-and-pemphigoid",
    "1341": "polymyositis-dermatomyositis",
    "1342": "cutaneous-considerations-of-venous-and-arterial-ulcers",
    "1348": "benign-skin-lesions",
    "1349": "malignant-melanoma",
    "1350": "malignant-melanoma",
    "1353": "stevens-johnson-syndrome-toxic-epidermal-necrolysis",
    "1355": "pulmonary-dynamics",
    "1357": "starling-equation",
    "1358": "starling-equation",
    "1361": "lung-volumes-and-capacities",
    "1362": "cardiac-performance",
    "1363": "lung-volumes-and-capacities",
    "1364": "pulmonary-circulation",
    "1365": "chronic-obstructive-pulmonary-disease-copd-2",
    "1366": "oxygen-dissociation-curve",
    "1369": "oxygen-dissociation-curve",
    "1370": "oxygen-dissociation-curve",
    "1374": "chronic-obstructive-pulmonary-disease-copd-2",
    "1377": "pulmonary-dynamics",
    "1380": "ischaemic-stroke",
    "1382": "ischaemic-stroke",
    "1383": "ischaemic-stroke",
    "1389": "extradural-haemorrhage",
    "139": "antidiuretic-hormone-and-the-kidney",
    "1390": "extradural-haemorrhage",
    "1392": "bulbar-palsy",
    "1394": "pseudobulbar-palsy",
    "1395": "pseudobulbar-palsy",
    "1396": "myotonic-dystrophy",
    "1402": "hereditary-spastic-paraparesis",
    "1403": "cerebral-palsy-and-hypoxic-ischaemic-encephalopathy",
    "1408": "cranial-nerve-palsies-and-the-eye",
    "1410": "neuromyelitis-optica-devics-disease",
    "1412": "huntington-disease",
    "1415": "post-operative-nausea-and-vomiting",
    "1418": "properties-of-sensory-mechanoreceptors",
    "1419": "properties-of-golgi-tendon-organs-and-muscle-spindles",
    "142": "the-autonomic-nervous-system",
    "1423": "hormonal-control-of-calcium",
    "1426": "bone-composition",
    "1427": "hormonal-control-of-calcium",
    "1430": "hormonal-control-of-calcium",
    "1434": "hormonal-control-of-calcium",
    "1435": "blood-products-groups-and-transfusions",
    "144": "the-autonomic-nervous-system",
    "1441": "blood-products-groups-and-transfusions",
    "1442": "chronic-myeloid-leukaemia-cml",
    "1445": "coagulation-cascade",
    "145": "antimuscarinic-agents",
    "1450": "aids-defining-illnesses",
    "1451": "bacterial-vaginosis",
    "1452": "genital-candidiasis",
    "1455": "urethral-discharge",
    "1459": "penile-skin-conditions",
    "146": "tricyclic-antidepressants",
    "14602": "breast-cancer",
    "14607": "fat-necrosis-of-the-breast",
    "14609": "complications-of-breast-surgery",
    "1462": "chancroid",
    "14621": "breast-cysts",
    "14622": "breast-cysts",
    "14624": "breast-cancer",
    "14631": "hyperaldosteronism-and-conns-syndrome-2",
    "1464": "herpes-simplex-virus",
    "1465": "herpes-simplex-virus",
    "14651": "rosacea",
    "14652": "acne-vulgaris",
    "14653": "actinic-keratosis",
    "14655": "atopic-dermatitis-eczema",
    "14664": "molluscum-contagiosum",
    "14667": "scabies",
    "14668": "seborrhoeic-dermatitis-adults",
    "14671": "tinea",
    "14676": "airway-management",
    "14679": "assessment-of-pain-in-a-surgical-patient",
    "14682": "fluid-prescribing",
    "14683": "intravenous-fluid-resuscitation",
    "14684": "local-anaesthetic-toxicity",
    "14685": "local-anaesthetic-toxicity",
    "1469": "ovarian-cysts",
    "14690": "post-operative-nausea-and-vomiting",
    "14691": "post-operative-poor-urine-output",
    "14694": "the-glasgow-coma-scale",
    "14695": "the-glasgow-coma-scale",
    "147": "short-acting-muscarinic-antagonist-sama",
    "14702": "wellens-syndrome",
    "14705": "management-of-pulseless-electrical-activity",
    "14709": "bradyarrhythmias",
    "1471": "neurological-differentials-in-hiv",
    "14715": "differentials-of-ejection-systolic-murmur",
    "14719": "pericardial-disease",
    "14723": "bradyarrhythmias",
    "14725": "ecg-set-up",
    "1473": "pneumocystis-pneumonia",
    "14730": "atrial-fibrillation",
    "14733": "atrial-fibrillation",
    "14734": "tachyarrhythmias",
    "14735": "cardiac-myxoma",
    "14737": "chronic-heart-failure",
    "14738": "chronic-heart-failure",
    "14739": "primary-essential-hypertension-2",
    "1474": "pneumocystis-pneumonia",
    "14748": "rheumatic-fever",
    "14749": "rheumatic-fever",
    "1475": "pneumocystis-pneumonia",
    "14753": "emergency-management-of-acute-pulmonary-oedema",
    "14766": "emergency-management-of-pneumothorax",
    "14767": "emergency-management-of-thyrotoxic-storm",
    "14768": "emergency-management-of-upper-gi-bleed",
    "1477": "contraception-injection",
    "14770": "epistaxis",
    "14771": "haemorrhagic-stroke",
    "14780": "cervical-lymphadenopathy",
    "14786": "nasal-trauma",
    "14789": "quinsy-peritonsillar-abscess",
    "14790": "nasopharyngeal-carcinoma",
    "14792": "salivary-tumours",
    "14798": "vestibular-schwannoma",
    "148": "antimuscarinic-agents",
    "14802": "gilberts-syndrome",
    "14804": "wilsons-disease",
    "14805": "acute-porphyrias",
    "14813": "gastroparesis",
    "14815": "liver-failure",
    "1482": "combined-oral-contraceptive-pill",
    "14822": "ulcerative-colitis",
    "1483": "combined-oral-contraceptive-pill",
    "14830": "boxers-fracture",
    "14835": "colles-fractures",
    "14839": "cruciate-ligament-injuries",
    "14848": "hamate-fractures",
    "1485": "missed-oral-contraceptive-pills",
    "1486": "ellaone",
    "14860": "osteogenesis-imperfecta",
    "14866": "peripheral-nerve-injuries-palsies",
    "14872": "weber-classification-of-ankle-fractures",
    "14876": "spinal-stenosis",
    "14877": "burns",
    "1489": "indications-for-combined-anti-retroviral-therapy-in-hiv",
    "14890": "spinal-stenosis",
    "14893": "gas-gangrene",
    "14897": "abdominal-masses",
    "14900": "urinary-tract-infection",
    "14902": "types-of-colonic-resection",
    "14903": "types-of-colonic-resection",
    "1491": "neurological-differentials-in-hiv",
    "14911": "parenteral-feeding",
    "14913": "colonic-polyps",
    "14914": "colorectal-cancer",
    "14921": "aortic-aneurysm",
    "14926": "aneurysms-in-vascular-surgery",
    "14938": "venous-insufficiency-varicose-veins",
    "14944": "antiphospholipid-syndrome",
    "14945": "antiphospholipid-syndrome",
    "14954": "crystal-arthropathy",
    "14955": "crystal-arthropathy",
    "14959": "polymyalgia-rheumatica",
    "14963": "rheumatoid-arthritis",
    "14965": "scleroderma-and-mixed-connective-tissue-disease",
    "14967": "polymyositis-dermatomyositis",
    "14969": "scleroderma-and-mixed-connective-tissue-disease",
    "14974": "adrenal-insufficiency-and-addisons-disease-2",
    "14977": "diabetic-retinopathy",
    "14981": "hyperparathyroidism-2",
    "14983": "hyperthyroidism-2",
    "14991": "prediabetes",
    "14993": "prediabetes",
    "14997": "multiple-endocrine-neoplasia",
    "14999": "carcinoid-tumours",
    "15007": "hyperaldosteronism-and-conns-syndrome-2",
    "15008": "hyperaldosteronism-and-conns-syndrome-2",
    "15014": "arginine-vasopressin-deficiency-resistance",
    "15017": "anti-diabetic-drugs",
    "15019": "anti-diabetic-drugs",
    "15024": "breaching-confidentiality",
    "15025": "advanced-decisions-and-advanced-statements",
    "15031": "lasting-power-of-attorney-imca-and-court-of-protection",
    "15033": "legal-requirements-for-valid-patient-consent",
    "15038": "providing-and-withholding-information",
    "1504": "pagets-disease",
    "15040": "survival-in-cardiac-arrest-rosc-of-cpr-2",
    "15043": "dnacpr-decisions",
    "15052": "hepatitis-viruses",
    "15053": "haemochromatosis",
    "1506": "acute-phase-reactants",
    "15060": "ulcerative-colitis",
    "15061": "gastrointestinal-bleeding",
    "15064": "dyspepsia",
    "15065": "peptic-ulcer-disease-2",
    "15068": "gastro-oesophageal-reflux-disease",
    "15069": "alzheimers-disease",
    "15070": "alzheimers-disease",
    "15071": "charles-bonnet-syndrome",
    "15074": "delirium",
    "15075": "delirium",
    "15085": "parkinsonism-including-parkinson-disease",
    "15086": "parkinsonism-including-parkinson-disease",
    "15087": "orthostatic-postural-hypotension",
    "1509": "kleihauer-test",
    "15093": "aids-defining-illnesses",
    "15094": "aids-defining-illnesses",
    "15098": "combined-oral-contraceptive-pill",
    "151": "antimuscarinic-agents",
    "15101": "genital-candidiasis",
    "15103": "herpes-simplex-virus",
    "15107": "hiv-related-tumours",
    "15109": "neisseria-gonorrhoea-infection-2",
    "1512": "polyhydramnios-oligohydramnios",
    "1513": "polyhydramnios-oligohydramnios",
    "15133": "menorrhagia",
    "15137": "fibroids",
    "1514": "diabetes-in-pregnancy",
    "15144": "clostridium-difficile-2",
    "15145": "coagulase-negative-staphylococcus",
    "15148": "differential-for-cavitating-lung-lesions",
    "15150": "esbl-producing-gram-negative-infections",
    "15151": "gastroenteritis",
    "15154": "zoonotic-infections-including-lyme-disease",
    "15167": "age-related-macular-degeneration",
    "15168": "age-related-macular-degeneration",
    "1517": "breech-presentation",
    "15171": "benign-eyelid-disorders",
    "15174": "cataracts",
    "15182": "papilloedema",
    "15185": "acute-glaucoma",
    "15195": "acute-otitis-media-paediatrics-2",
    "15201": "bronchiolitis",
    "15204": "childrens-glasgow-coma-scale",
    "15205": "coarctation-of-aorta",
    "15210": "croup",
    "15226": "ingested-foreign-body",
    "15243": "parvovirus-b19",
    "15248": "neonatal-surgical-emergencies",
    "15255": "development-in-children",
    "15258": "trisomy-disorders",
    "1526": "bacterial-vaginosis",
    "15261": "vesicouretric-reflux",
    "1527": "prematurity",
    "15270": "lower-urinary-tract-symptoms-luts",
    "15275": "haematuria",
    "15276": "haematuria",
    "15277": "testicular-cancer",
    "15279": "renal-cancer",
    "15280": "renal-cancer",
    "15289": "priapism",
    "15290": "phimosis-paraphimosis",
    "15308": "haemolytic-uraemic-syndrome",
    "1531": "tocolysis",
    "15320": "anti-glomerular-basement-membrane-disease",
    "15330": "urinary-tract-calculi",
    "15333": "renal-transplant",
    "1548": "types-of-foetal-presentation",
    "155": "suxamethonium",
    "1552": "placenta-praevia",
    "1561": "abnormal-blood-film",
    "1562": "abnormal-blood-film",
    "1564": "abnormal-blood-film",
    "1565": "abnormal-blood-film",
    "1567": "abnormal-blood-film",
    "15673": "differentials-of-ejection-systolic-murmur",
    "15674": "emergency-management-of-anaphylaxis",
    "15678": "infective-keratitis",
    "15681": "post-operative-pyrexia",
    "15682": "pneumonia",
    "15688": "infertility-subfertility",
    "15689": "sudden-painless-visual-loss",
    "15690": "pneumonia",
    "15691": "sepsis",
    "15692": "erectile-dysfunction",
    "15693": "glomerulonephritis",
    "15695": "subdural-haemorrhage",
    "15697": "migraine",
    "157": "antimuscarinic-agents",
    "1570": "abnormal-blood-film",
    "15701": "hepatitis-viruses",
    "15702": "pancreatic-cancer",
    "15704": "hiatus-hernia",
    "15705": "acute-coronary-syndrome",
    "15706": "haemochromatosis",
    "15707": "hypothyroidism",
    "15708": "neurological-differentials-in-hiv",
    "15710": "sudden-painless-visual-loss",
    "15715": "malignant-pre-malignant-skin-lesions",
    "15717": "pneumonia",
    "1572": "neutropenia-including-neutropenic-sepsis",
    "15720": "benign-paroxysmal-positional-vertigo-bppv",
    "15721": "asthma",
    "15725": "bells-palsy",
    "15726": "cellulitis",
    "15728": "coeliac-disease",
    "1573": "abnormal-blood-film",
    "15735": "emergency-contraception",
    "15739": "gastroenteritis",
    "1574": "eosinophilic-granulomatosis-with-polyangiitis-churg-strauss",
    "15741": "crystal-arthropathy",
    "15744": "meningitis",
    "15747": "non-hodgkin-lymphoma",
    "15751": "blood-products-groups-and-transfusions",
    "15754": "blood-products-groups-and-transfusions",
    "15755": "deep-vein-thrombosis-dvt-2",
    "15756": "deep-vein-thrombosis-dvt-2",
    "15758": "deep-vein-thrombosis-dvt-2",
    "15762": "coagulation-disorders",
    "15763": "coagulation-disorders",
    "15767": "coagulation-cascade",
    "15783": "parvovirus-b19",
    "15790": "target-inr-levels-for-different-diseases",
    "15791": "haemoglobinopathies-sickle-cell-disease",
    "15792": "coagulation-disorders",
    "15795": "box-and-whisker-plots",
    "15796": "evaluation-of-a-diagnostic-test",
    "15797": "interventional-studies",
    "158": "antimuscarinic-agents",
    "1580": "haemolytic-anaemia",
    "15801": "observational-studies",
    "15802": "observational-studies",
    "15805": "cross-sectional-studies",
    "15806": "systematic-reviews-and-meta-analyses",
    "15807": "systematic-reviews-and-meta-analyses",
    "15808": "randomised-controlled-trials",
    "15809": "randomised-controlled-trials",
    "15810": "risk-and-number-needed-to-treat",
    "15811": "risk-and-number-needed-to-treat",
    "15814": "statistical-concepts",
    "15817": "type-i-and-type-ii-errors",
    "15818": "type-i-and-type-ii-errors",
    "15819": "reliability-validity-generalisability",
    "15820": "primary-essential-hypertension-2",
    "15824": "primary-essential-hypertension-2",
    "1583": "haemolytic-anaemia",
    "15837": "diabetes-in-pregnancy",
    "15838": "molar-pregnancy",
    "15839": "perineal-tears",
    "1584": "haemolytic-anaemia",
    "15847": "complications-of-labour",
    "15858": "differentials-of-nausea-and-vomiting-in-oncology",
    "15864": "metastatic-cancer",
    "15867": "side-effects-of-radiotherapy",
    "15868": "side-effects-of-radiotherapy",
    "15870": "metastatic-spinal-cord-compression",
    "15882": "bulimia",
    "15889": "alcohol-withdrawal-and-opioid-withdrawal",
    "1589": "haemolytic-anaemia",
    "15891": "dementias",
    "15896": "acute-stress-reaction",
    "15899": "frontotemporal-dementia",
    "159": "antimuscarinic-agents",
    "15900": "substance-use-disorder",
    "15903": "antidepressants",
    "15907": "postpartum-depression",
    "1591": "sickle-cell-disease",
    "15910": "postpartum-psychosis",
    "15915": "schizophrenia",
    "15916": "antidepressants",
    "15917": "antipsychotics",
    "15924": "occupational-lung-disease",
    "15926": "asthma",
    "15927": "asthma",
    "15928": "asthma",
    "15932": "chronic-obstructive-pulmonary-disease-copd-2",
    "15933": "chronic-obstructive-pulmonary-disease-copd-2",
    "15934": "croup",
    "15938": "lung-abscess",
    "1594": "sickle-cell-disease",
    "15941": "lung-nodules",
    "15945": "pleural-effusion",
    "15947": "pneumonia",
    "15949": "pneumonia",
    "1595": "sickle-cell-disease",
    "15953": "pulmonary-embolism",
    "15956": "interstitial-lung-disease",
    "15958": "interstitial-lung-disease",
    "15966": "sarcoidosis",
    "15967": "sarcoidosis",
    "15983": "advanced-decisions-and-advanced-statements",
    "16009": "randomised-controlled-trials",
    "1605": "coagulation-disorders",
    "1608": "descriptive-psychopathology-and-thought-disorder",
    "1609": "eponymous-syndromes",
    "161": "the-autonomic-nervous-system",
    "1610": "descriptive-psychopathology-and-thought-disorder",
    "1613": "depression",
    "1615": "antidepressants",
    "1617": "bipolar-affective-disorder",
    "1618": "bipolar-affective-disorder",
    "162": "the-autonomic-nervous-system",
    "1620": "lithium",
    "1623": "schizophrenia",
    "1624": "schizophrenia",
    "1625": "schizophrenia",
    "1626": "alzheimers-disease",
    "1632": "normal-pressure-hydrocephalus",
    "1633": "dementias",
    "164": "beta-2-agonist",
    "1644": "refeeding-syndrome",
    "1650": "medically-unexplained-symptoms",
    "1653": "delirium",
    "1655": "risk-assessment-in-attempted-suicide",
    "1656": "differentials-of-red-eye",
    "1663": "conjunctivitis",
    "1665": "infective-keratitis",
    "1666": "herpes-zoster-ophthalmicus",
    "1667": "infective-keratitis",
    "1669": "cataracts",
    "1671": "cataracts",
    "1672": "anterior-uveitis",
    "1675": "anterior-uveitis",
    "1677": "chronic-glaucoma",
    "1678": "acute-glaucoma",
    "1679": "acute-glaucoma",
    "1680": "age-related-macular-degeneration",
    "1683": "retinitis-pigmentosa",
    "1689": "light-near-dissociation",
    "1696": "wilsons-disease",
    "1698": "macrophages",
    "1704": "major-histocompatibility-complex",
    "1705": "vaccines",
    "1707": "immunoglobulins",
    "1708": "immunoglobulins",
    "1709": "b-and-t-lymphocytes",
    "171": "the-autonomic-nervous-system",
    "1711": "transplantation-graft-rejection-immunosuppression",
    "1713": "autoantibodies",
    "1714": "autoantibodies",
    "1716": "b-and-t-lymphocytes",
    "1717": "b-and-t-lymphocytes",
    "1718": "blastulation",
    "1719": "blastulation",
    "1720": "formation-of-the-bilaminar-disk",
    "1722": "gastrulation",
    "1723": "formation-of-the-primitive-streak",
    "1724": "neurulation",
    "1725": "neurulation",
    "1726": "neurulation",
    "1727": "neurulation",
    "1728": "development-of-somites",
    "1729": "development-of-the-limb-buds",
    "173": "the-autonomic-nervous-system",
    "1730": "development-of-the-vertebral-column",
    "1731": "development-of-the-spinal-cord",
    "1732": "development-of-the-lungs",
    "1733": "development-of-the-lungs",
    "1734": "primitive-development-of-the-heart",
    "1735": "primitive-development-of-the-heart",
    "1737": "development-of-valves-and-outflow-tracts",
    "1741": "development-of-the-body-cavities-and-the-diaphragm",
    "1745": "development-of-the-hindgut",
    "1747": "development-of-the-urinary-tract",
    "1748": "development-of-the-urinary-tract",
    "1749": "development-of-male-reproductive-system",
    "175": "amphetamines",
    "1751": "development-of-male-reproductive-system",
    "1752": "development-of-pharyngeal-arches",
    "1754": "cell-cycle",
    "1755": "cell-cycle",
    "1757": "cell-cycle",
    "1758": "cell-cycle",
    "1759": "cell-cycle",
    "176": "cytokines",
    "1760": "collagen-structure-and-disorders",
    "1761": "collagen-structure-and-disorders",
    "1762": "cell-cycle",
    "1763": "cell-cycle",
    "1766": "cell-signalling",
    "1769": "glucose-metabolism",
    "1770": "lipid-metabolism",
    "1771": "electron-transport-and-oxidative-phosphorylation",
    "1772": "electron-transport-and-oxidative-phosphorylation",
    "1773": "cell-signalling",
    "1774": "cell-signalling",
    "1775": "cell-signalling",
    "1776": "cell-signalling",
    "1777": "cell-signalling",
    "1778": "cell-signalling",
    "1779": "cell-signalling",
    "178": "pain-sensation",
    "1784": "protein-structure",
    "1786": "protein-structure",
    "1787": "protein-structure",
    "1788": "protein-structure",
    "1789": "protein-structure",
    "1790": "protein-structure",
    "1791": "protein-structure",
    "1792": "purines-and-pyrimidines",
    "1793": "purines-and-pyrimidines",
    "1794": "nucleic-acids",
    "1795": "nucleic-acids",
    "1796": "nucleic-acids",
    "1797": "recombinant-dna-technology",
    "1798": "nucleic-acids",
    "1799": "nucleic-acids",
    "18": "general-anaesthetic-drugs",
    "1800": "nucleic-acids",
    "1801": "nucleic-acids",
    "1802": "nucleic-acids",
    "1803": "nucleic-acids",
    "1804": "nucleic-acids",
    "1805": "nucleic-acids",
    "1806": "nucleic-acids",
    "1808": "nucleic-acids",
    "181": "nsaids",
    "1810": "nucleic-acids",
    "18118": "statistical-significance",
    "18119": "statistical-significance",
    "18120": "statistical-significance",
    "18121": "statistical-significance",
    "18122": "statistical-significance",
    "18124": "statistical-significance",
    "18125": "evaluation-of-a-diagnostic-test",
    "18126": "evaluation-of-a-diagnostic-test",
    "18128": "evaluation-of-a-diagnostic-test",
    "18129": "evaluation-of-a-diagnostic-test",
    "18130": "evaluation-of-a-diagnostic-test",
    "18131": "evaluation-of-a-diagnostic-test",
    "18133": "evaluation-of-a-diagnostic-test",
    "18138": "measures-of-association",
    "18139": "measures-of-association",
    "18142": "type-i-and-type-ii-errors",
    "18143": "type-i-and-type-ii-errors",
    "18144": "observational-studies",
    "18145": "observational-studies",
    "18146": "observational-studies",
    "18147": "observational-studies",
    "18148": "interventional-studies",
    "18160": "cell-signalling",
    "18161": "carbohydrate-digestion",
    "18162": "carbohydrate-digestion",
    "18164": "lipid-metabolism",
    "18166": "disorders-of-lipoprotein-metabolism",
    "18167": "disorders-of-lipoprotein-metabolism",
    "18168": "inborn-errors-of-amino-acid-metabolism",
    "18169": "inborn-errors-of-amino-acid-metabolism",
    "1817": "autoantibodies",
    "18173": "disorders-of-haem-synthesis",
    "18176": "abnormal-derivatives-of-haemoglobin",
    "18182": "plasma-enzymes",
    "18185": "nucleic-acids",
    "18186": "protein-synthesis",
    "18187": "protein-synthesis",
    "18189": "protein-synthesis",
    "18190": "recombinant-dna-technology",
    "18191": "recombinant-dna-technology",
    "18192": "recombinant-dna-technology",
    "18194": "trisomies",
    "18196": "philadelphia-chromosome",
    "18198": "autosomal-dominant-disorders",
    "1820": "b-and-t-lymphocytes",
    "18200": "autosomal-dominant-disorders",
    "18201": "autosomal-dominant-disorders",
    "18202": "autosomal-dominant-disorders",
    "18203": "autosomal-dominant-disorders",
    "18205": "autosomal-dominant-disorders",
    "18206": "autosomal-dominant-disorders",
    "18209": "autosomal-recessive-disorders",
    "1821": "immunoglobulins",
    "18210": "autosomal-recessive-disorders",
    "18212": "mitochondrial-gene-disorders",
    "18213": "mitochondrial-gene-disorders",
    "18214": "trinucleotide-repeat-diseases",
    "18216": "tumour-suppressor-genes-and-inherited-family-cancer-syndromes",
    "18217": "tumour-suppressor-genes-and-inherited-family-cancer-syndromes",
    "18218": "major-histocompatibility-complex",
    "18222": "acid-base-abnormality",
    "18226": "acid-base-abnormality",
    "18227": "acid-base-abnormality",
    "18228": "acid-base-abnormality",
    "18229": "acid-base-abnormality",
    "1823": "immunoglobulins",
    "18232": "functions-of-the-kidney",
    "18233": "functions-of-the-kidney",
    "18234": "renin-angiotensin-system",
    "18235": "salt-and-water-balance-abnormalities",
    "18236": "antidiuretic-hormone-and-the-kidney",
    "18237": "antidiuretic-hormone-and-the-kidney",
    "18238": "antidiuretic-hormone-and-the-kidney",
    "18239": "lung-volumes-and-capacities",
    "1824": "gram-positive-rods",
    "18240": "pulmonary-dynamics",
    "18242": "control-of-breathing",
    "18243": "control-of-breathing",
    "18244": "cardiac-action-potential",
    "18245": "cardiac-action-potential",
    "18246": "cardiac-cycle",
    "18247": "cardiac-cycle",
    "18248": "cardiac-performance",
    "18249": "cardiac-performance",
    "1825": "b-and-t-lymphocytes",
    "18250": "cardiac-performance",
    "18251": "gastrointestinal-hormones",
    "18252": "gastrointestinal-hormones",
    "18253": "gastric-secretion",
    "18254": "digestion-and-absorption-in-the-small-intestine",
    "18256": "luteinising-hormone-lh-and-follicle-stimulating-hormone-fsh",
    "18258": "hyperprolactinaemia",
    "18262": "biosynthesis-of-adrenal-steroids",
    "18263": "adrenal-medulla",
    "18265": "antibiotic-resistance",
    "1828": "innate-and-adaptive-immunity",
    "1829": "b-and-t-lymphocytes",
    "183": "opioids",
    "1835": "functions-of-the-kidney",
    "1836": "functions-of-the-kidney",
    "1838": "functions-of-the-kidney",
    "1840": "salt-and-water-balance-abnormalities",
    "1844": "renin-angiotensin-system",
    "1845": "atrial-natriuretic-peptide",
    "18467": "bradyarrhythmias",
    "18468": "bradyarrhythmias",
    "1847": "functions-of-the-kidney",
    "18473": "narrow-complex-tachycardias",
    "18474": "narrow-complex-tachycardias",
    "18476": "aortic-valve-disease",
    "18477": "aortic-valve-disease",
    "18478": "aortic-valve-disease",
    "1848": "functions-of-the-kidney",
    "18480": "aortic-valve-disease",
    "18485": "atrial-fibrillation",
    "18486": "atrial-fibrillation",
    "18489": "atrial-fibrillation",
    "1849": "functions-of-the-kidney",
    "18490": "atrial-fibrillation",
    "18494": "torsades-des-pointes",
    "18499": "cardiac-myxoma",
    "18500": "cardiac-pacing",
    "18501": "cardiac-pacing",
    "18503": "pericardial-disease",
    "18511": "digoxin",
    "18513": "digoxin",
    "18518": "bradyarrhythmias",
    "1852": "functions-of-the-kidney",
    "18520": "bradyarrhythmias",
    "18523": "chronic-heart-failure",
    "18526": "chronic-heart-failure",
    "18528": "acute-coronary-syndrome",
    "1853": "functions-of-the-kidney",
    "18534": "primary-essential-hypertension-2",
    "18535": "primary-essential-hypertension-2",
    "18539": "primary-essential-hypertension-2",
    "18543": "cardiomyopathy",
    "18544": "infective-endocarditis",
    "18547": "infective-endocarditis",
    "18548": "infective-endocarditis",
    "1855": "functions-of-the-kidney",
    "18552": "long-qt-syndrome",
    "18556": "long-qt-syndrome",
    "18558": "acne-vulgaris",
    "18559": "atopic-dermatitis-eczema",
    "1856": "functions-of-the-kidney",
    "18561": "atopic-dermatitis-eczema",
    "18566": "psoriasis",
    "1857": "functions-of-the-kidney",
    "18570": "scabies",
    "18576": "acromegaly",
    "18577": "acromegaly",
    "18578": "acromegaly",
    "1858": "functions-of-the-kidney",
    "18581": "adrenal-insufficiency-and-addisons-disease-2",
    "18582": "adrenal-insufficiency-and-addisons-disease-2",
    "18583": "congenital-adrenal-hyperplasia",
    "18586": "hyperaldosteronism-and-conns-syndrome-2",
    "18587": "hyperaldosteronism-and-conns-syndrome-2",
    "1859": "renin-angiotensin-system",
    "18593": "cushings-syndrome",
    "18598": "cushings-syndrome",
    "186": "opioids",
    "1860": "functions-of-the-kidney",
    "18600": "pagets-disease",
    "18601": "pagets-disease",
    "18605": "arginine-vasopressin-deficiency-resistance",
    "18607": "arginine-vasopressin-deficiency-resistance",
    "18608": "arginine-vasopressin-deficiency-resistance",
    "1861": "renin-angiotensin-system",
    "18611": "hypothyroidism",
    "18614": "hypothyroidism",
    "18623": "hyperthyroidism-2",
    "18626": "emergency-management-of-pheochromocytoma-acute",
    "18627": "emergency-management-of-pheochromocytoma-acute",
    "18632": "pituitary-tumours",
    "18633": "pituitary-tumours",
    "18636": "achalasia",
    "18637": "achalasia",
    "1864": "functions-of-the-kidney",
    "18645": "acute-intermittent-porphyria",
    "18647": "liver-failure",
    "18648": "liver-failure",
    "1865": "acid-base-abnormality",
    "18655": "carcinoid-tumours",
    "18657": "carcinoid-tumours",
    "1866": "gastric-secretion",
    "18660": "chronic-pancreatitis",
    "18665": "clostridium-difficile-2",
    "18668": "coeliac-disease",
    "1867": "gastrointestinal-hormones",
    "18674": "coeliac-disease",
    "18677": "colorectal-cancer",
    "18679": "crohns-disease",
    "1868": "gastrointestinal-hormones",
    "18680": "crohns-disease",
    "18684": "crohns-disease",
    "18687": "gastroenteritis",
    "18688": "gastroenteritis",
    "1869": "digestion-and-absorption-in-the-small-intestine",
    "18691": "gallstones-and-biliary-colic",
    "18694": "oesophagitis",
    "18696": "hepatocellular-carcinoma",
    "18699": "haemochromatosis",
    "187": "tricyclic-antidepressants",
    "1870": "gastric-secretion",
    "18708": "paracetamol-overdose-2",
    "18709": "paracetamol-overdose-2",
    "1871": "carbohydrate-digestion",
    "18711": "paracetamol-overdose-2",
    "18716": "primary-biliary-cholangitis",
    "1872": "digestion-and-absorption-in-the-small-intestine",
    "18721": "wilsons-disease",
    "18735": "alzheimers-disease",
    "18737": "alzheimers-disease",
    "18739": "lasting-power-of-attorney-imca-and-court-of-protection",
    "1874": "gastric-secretion",
    "18741": "vitamin-b12-and-folate-deficiency",
    "18742": "vitamin-b12-and-folate-deficiency",
    "1875": "gastric-secretion",
    "18752": "haemoglobinopathies-sickle-cell-disease",
    "18753": "sickle-cell-disease",
    "18754": "sickle-cell-disease",
    "18760": "haemolytic-anaemia",
    "18764": "haemochromatosis",
    "18767": "polycythaemia",
    "18779": "amyloidosis",
    "1878": "gastric-secretion",
    "18786": "non-hodgkin-lymphoma",
    "18787": "non-hodgkin-lymphoma",
    "1879": "pancreatic-secretion",
    "18792": "non-hodgkin-lymphoma",
    "18793": "non-hodgkin-lymphoma",
    "188": "mao-inhibitors",
    "1880": "pancreatic-secretion",
    "18805": "coagulation-disorders",
    "18806": "coagulation-disorders",
    "18812": "coagulation-disorders",
    "18813": "coagulation-disorders",
    "1882": "biliary-system",
    "18822": "cellulitis",
    "18825": "influenza",
    "1883": "pancreatic-secretion",
    "18831": "leprosy",
    "18836": "zoonotic-infections-including-lyme-disease",
    "18838": "zoonotic-infections-including-lyme-disease",
    "18839": "zoonotic-infections-including-lyme-disease",
    "18846": "meningitis",
    "18848": "meningitis",
    "1885": "pancreatic-secretion",
    "18853": "meningitis",
    "18857": "meningitis",
    "18859": "meningitis",
    "18860": "meningitis",
    "18861": "mumps",
    "18863": "mumps",
    "18865": "neisseria-gonorrhoea-infection-2",
    "18866": "neisseria-gonorrhoea-infection-2",
    "18867": "neisseria-gonorrhoea-infection-2",
    "18868": "neisseria-gonorrhoea-infection-2",
    "18869": "neisseria-gonorrhoea-infection-2",
    "18875": "neisseria-gonorrhoea-infection-2",
    "18876": "osteomyelitis",
    "1888": "biliary-system",
    "18881": "pneumonia",
    "18883": "pneumonia",
    "18886": "pneumonia",
    "18888": "pneumonia",
    "1889": "biliary-system",
    "18890": "pneumonia",
    "18892": "primary-hiv-infection",
    "18893": "primary-hiv-infection",
    "18894": "primary-hiv-infection",
    "1890": "water-soluble-vitamins",
    "18900": "primary-hiv-infection",
    "18903": "primary-hiv-infection",
    "18904": "primary-hiv-infection",
    "18906": "primary-hiv-infection",
    "18907": "septic-arthritis",
    "18908": "septic-arthritis",
    "18909": "syphilis",
    "1891": "carbohydrate-digestion",
    "18913": "syphilis",
    "18914": "syphilis",
    "18916": "tinea",
    "18927": "tuberculosis",
    "18931": "typhoid",
    "18934": "varicella-zoster-virus",
    "18935": "varicella-zoster-virus",
    "18936": "necrotising-fasciitis",
    "18937": "epstein-barr-virus-ebv-2",
    "18939": "age-related-macular-degeneration",
    "18941": "age-related-macular-degeneration",
    "18944": "age-related-macular-degeneration",
    "18945": "age-related-macular-degeneration",
    "18946": "cataracts",
    "18949": "central-retinal-vein-occlusion",
    "18950": "central-retinal-vein-occlusion",
    "18953": "ischaemic-optic-neuropathy",
    "18956": "conjunctivitis",
    "18958": "diabetic-retinopathy",
    "18962": "acute-glaucoma",
    "18966": "endophthalmitis",
    "18968": "episcleritis-and-scleritis",
    "18971": "herpes-zoster-ophthalmicus",
    "18973": "horners-syndrome",
    "18974": "horners-syndrome",
    "18976": "hypertensive-retinopathy",
    "18979": "orbital-and-preseptal-cellulitis",
    "1898": "digestion-and-absorption-in-the-small-intestine",
    "1899": "digestion-and-absorption-in-the-small-intestine",
    "18991": "central-retinal-artery-occlusion",
    "18992": "central-retinal-artery-occlusion",
    "18993": "central-retinal-artery-occlusion",
    "18994": "graves-disease",
    "18996": "graves-disease",
    "19": "pulmonary-gas-exchange",
    "190": "tricyclic-antidepressants",
    "1900": "digestion-and-absorption-in-the-small-intestine",
    "19001": "optic-neuritis",
    "19005": "optic-neuritis",
    "19006": "optic-neuritis",
    "19007": "optic-neuritis",
    "19008": "acute-kidney-injury",
    "1901": "gastric-secretion",
    "19010": "acute-kidney-injury",
    "19011": "acute-kidney-injury",
    "19012": "acute-kidney-injury",
    "19014": "acute-kidney-injury",
    "19015": "acute-kidney-injury",
    "19016": "acute-kidney-injury",
    "19017": "acute-kidney-injury",
    "19018": "chronic-kidney-disease",
    "1902": "digestion-and-absorption-in-the-small-intestine",
    "19023": "chronic-kidney-disease",
    "19024": "chronic-kidney-disease",
    "19027": "renal-transplant",
    "19030": "renal-transplant",
    "19031": "renal-transplant",
    "19032": "renal-transplant",
    "19038": "iga-nephropathy",
    "1904": "pancreatic-secretion",
    "19042": "iga-nephropathy",
    "1905": "cardiac-cycle",
    "19052": "anti-glomerular-basement-membrane-disease",
    "19058": "eosinophilic-granulomatosis-with-polyangiitis-churg-strauss",
    "19059": "eosinophilic-granulomatosis-with-polyangiitis-churg-strauss",
    "1907": "cardiac-action-potential",
    "19097": "rhabdomyolysis",
    "19098": "renal-tubular-acidosis",
    "191": "tricyclic-antidepressants",
    "1910": "the-autonomic-nervous-system",
    "19104": "renal-stones-and-renal-colic",
    "19105": "urinary-tract-infection",
    "19108": "urinary-tract-infection",
    "19109": "urinary-tract-infection",
    "1911": "the-autonomic-nervous-system",
    "19112": "urinary-tract-infection",
    "19114": "renal-stones-and-renal-colic",
    "19116": "renal-stones-and-renal-colic",
    "1912": "the-autonomic-nervous-system",
    "19120": "polycystic-kidney-disease",
    "19122": "polycystic-kidney-disease",
    "19124": "polycystic-kidney-disease",
    "19125": "polycystic-kidney-disease",
    "19128": "polycystic-kidney-disease",
    "19129": "bells-palsy",
    "1913": "the-autonomic-nervous-system",
    "19130": "brown-sequard-syndrome",
    "19136": "cervical-spondylosis",
    "1914": "the-autonomic-nervous-system",
    "19143": "dystonia",
    "19144": "dystonia",
    "19145": "dystonia",
    "19146": "dystonia",
    "19149": "encephalitis",
    "1915": "cardiac-cycle",
    "19152": "encephalitis",
    "19153": "encephalitis",
    "19159": "epilepsy",
    "1916": "cardiac-cycle",
    "19163": "epilepsy",
    "19164": "epilepsy",
    "19169": "epilepsy",
    "19171": "status-epilepticus",
    "19173": "status-epilepticus",
    "19176": "status-epilepticus",
    "19178": "essential-tremor",
    "19179": "essential-tremor",
    "1918": "cardiac-cycle",
    "19182": "extradural-haemorrhage",
    "19183": "extradural-haemorrhage",
    "19186": "foot-drop",
    "19187": "foot-drop",
    "19190": "friedreichs-ataxia",
    "1920": "cardiac-cycle",
    "19203": "haemorrhagic-stroke",
    "1921": "determinants-of-blood-pressure",
    "19212": "cluster-headaches",
    "19213": "cluster-headaches",
    "19214": "cluster-headaches",
    "19219": "trigeminal-neuralgia",
    "19221": "idiopathic-intracranial-hypertension",
    "19223": "idiopathic-intracranial-hypertension",
    "19228": "idiopathic-intracranial-hypertension",
    "1923": "cardiac-performance",
    "19230": "ischaemic-stroke",
    "19235": "ischaemic-stroke",
    "19238": "ischaemic-stroke",
    "1924": "cardiac-action-potential",
    "19240": "multiple-sclerosis",
    "19243": "multiple-sclerosis",
    "19248": "parkinsonism-including-parkinson-disease",
    "1926": "cardiac-performance",
    "19261": "emergency-management-of-acute-asthma-exacerbation",
    "19267": "chronic-obstructive-pulmonary-disease-copd-2",
    "1927": "cardiac-performance",
    "19270": "pleural-effusion",
    "19276": "pneumothorax",
    "19278": "pneumothorax",
    "1928": "cardiac-performance",
    "19281": "interstitial-lung-disease",
    "19282": "interstitial-lung-disease",
    "19283": "sarcoidosis",
    "19284": "interstitial-lung-disease",
    "19286": "interstitial-lung-disease",
    "19290": "pulmonary-embolism",
    "19294": "crystal-arthropathy",
    "19295": "crystal-arthropathy",
    "19297": "crystal-arthropathy",
    "19299": "crystal-arthropathy",
    "19300": "crystal-arthropathy",
    "19302": "calcium-pyrophosphate-deposition-disease",
    "19304": "calcium-pyrophosphate-deposition-disease",
    "19305": "calcium-pyrophosphate-deposition-disease",
    "19306": "calcium-pyrophosphate-deposition-disease",
    "19307": "de-quervains-tenosynovitis",
    "19312": "rheumatoid-arthritis",
    "19313": "rheumatoid-arthritis",
    "19317": "sjogren-syndrome",
    "1932": "cardiac-performance",
    "19320": "seronegative-spondyloarthropathies",
    "19324": "seronegative-spondyloarthropathies",
    "19326": "seronegative-spondyloarthropathies",
    "19327": "seronegative-spondyloarthropathies",
    "1933": "cardiac-performance",
    "19331": "systemic-lupus-erythematosus",
    "19339": "sjogren-syndrome",
    "19341": "sjogren-syndrome",
    "19344": "giant-cell-arteritis",
    "19345": "giant-cell-arteritis",
    "19349": "takayasus-arteritis",
    "1935": "cardiac-performance",
    "19351": "takayasus-arteritis",
    "1936": "cardiac-performance",
    "19360": "marfan-syndrome",
    "19361": "marfan-syndrome",
    "19368": "topical-steroids",
    "1939": "development-of-the-fetal-circulation",
    "1941": "development-of-the-fetal-circulation",
    "19419": "genital-candidiasis",
    "1942": "development-of-the-fetal-circulation",
    "19423": "epilepsy",
    "19424": "aortic-aneurysm",
    "19425": "ovarian-cancer",
    "19430": "bacterial-vaginosis",
    "19431": "tuberculosis",
    "19432": "abnormal-blood-film",
    "19434": "parvovirus-b19",
    "19435": "scaphoid-fractures",
    "19436": "wolff-parkinson-white-syndrome",
    "19438": "rickets",
    "19439": "vitamin-deficiency-syndromes",
    "1944": "cardiac-cycle",
    "19441": "vitamin-deficiency-syndromes",
    "19442": "coagulation-disorders",
    "19443": "huntington-disease",
    "19444": "typhoid",
    "19446": "acute-otitis-media-paediatrics-2",
    "19448": "frontotemporal-dementia",
    "19449": "hypertension-without-proteinuria-in-pregnancy",
    "1945": "the-autonomic-nervous-system",
    "19451": "subclinical-hypothyroidism",
    "19458": "depression",
    "1946": "cardiac-cycle",
    "19460": "acute-otitis-media-paediatrics-2",
    "19462": "premature-ovarian-insufficiency",
    "19465": "antiphospholipid-syndrome",
    "19467": "ischaemic-stroke",
    "19468": "gastroenteritis",
    "1947": "cardiac-cycle",
    "19470": "nasal-blockage",
    "19471": "urinary-tract-infection",
    "19473": "urinary-tract-infection-in-children",
    "19475": "differentials-of-nausea-and-vomiting-in-oncology",
    "19476": "acute-pericarditis",
    "19477": "cirrhosis",
    "19478": "renal-stones-and-renal-colic",
    "1948": "cardiac-cycle",
    "195": "cytochrome-p450-enzymes",
    "1951": "determinants-of-blood-pressure",
    "1952": "autoantibodies",
    "1953": "b-and-t-lymphocytes",
    "19538": "acute-kidney-injury",
    "19541": "potassium-disorders",
    "19544": "calcium-pyrophosphate-deposition-disease",
    "19547": "migraine",
    "19548": "muscular-dystrophies",
    "19549": "charcot-marie-tooth-syndrome",
    "19550": "ingested-foreign-body",
    "19552": "varicella-zoster-virus",
    "19554": "sensorineural-hearing-loss",
    "19555": "urinary-incontinence",
    "19556": "osteoarthritis",
    "19559": "ulcerative-colitis",
    "19561": "intestinal-obstruction-and-ileus",
    "19562": "abnormal-urinalysis",
    "1958": "autoantibodies",
    "1961": "immunoglobulins",
    "19616": "rubella",
    "19618": "antidepressants",
    "19619": "huntington-disease",
    "19621": "acute-tonsillitis",
    "19623": "fractured-neck-of-femur",
    "19624": "miscarriage-2",
    "19625": "dyspepsia",
    "19627": "primary-essential-hypertension-2",
    "19628": "adrenal-insufficiency-and-addisons-disease-2",
    "19630": "pneumonia",
    "19631": "emergency-management-of-atrial-fibrillation",
    "19632": "primary-essential-hypertension-2",
    "19633": "neutropenia-including-neutropenic-sepsis",
    "19638": "malignant-pre-malignant-skin-lesions",
    "19644": "psoriasis",
    "1966": "b-and-t-lymphocytes",
    "1976": "b-and-t-lymphocytes",
    "1978": "cytokines",
    "1980": "cytokines",
    "19845": "primary-essential-hypertension-2",
    "19846": "cardiomyopathy",
    "19847": "myasthenia-gravis",
    "19848": "migraine",
    "19850": "iron-deficiency-anaemia",
    "19852": "hypoglycaemia",
    "19856": "ischaemic-stroke",
    "19857": "perioperative-management-of-patients-on-steroids",
    "19858": "the-mental-health-act",
    "19859": "impetigo",
    "1986": "broad-complex-tachycardias",
    "19862": "rashes-in-children",
    "1988": "emergency-management-of-supraventricular-tachycardia-2",
    "199": "typical-antipsychotics",
    "1992": "emergency-management-of-acute-exacerbation-of-copd",
    "1997": "pneumonia",
    "1999": "emergency-management-of-pneumothorax",
    "2": "amphetamines",
    "20": "general-anaesthetic-drugs",
    "2001": "emergency-management-of-pneumothorax",
    "20018": "chronic-glaucoma",
    "20019": "conjunctivitis",
    "20020": "gastroenteritis",
    "20021": "pneumonia",
    "20023": "urinary-tract-infection",
    "20024": "urinary-retention-obstructive-uropathy",
    "20025": "breast-cancer",
    "20026": "colorectal-tumours",
    "20027": "acute-coronary-syndrome",
    "20028": "obsessive-compulsive-disorder",
    "2003": "emergency-management-of-pulmonary-embolism",
    "20031": "specific-side-effects-of-chemotherapy",
    "20032": "breast-cancer",
    "20033": "ischaemic-stroke",
    "20038": "pressure-sores",
    "20040": "chronic-alcoholism",
    "20041": "influenza",
    "20043": "hypothyroidism",
    "20045": "myocarditis",
    "20047": "peptic-ulcer-disease-2",
    "20048": "pericardial-disease",
    "2005": "encephalitis",
    "20052": "influenza",
    "20053": "syndrome-of-inappropriate-antidiuretic-hormone-secretion",
    "2006": "emergency-management-of-extradural-haemorrhage",
    "2008": "paracetamol-overdose-2",
    "2009": "systemic-lupus-erythematosus",
    "2012": "giant-cell-arteritis",
    "2013": "giant-cell-arteritis",
    "20155": "types-of-urinary-incontinence",
    "20157": "contact-dermatitis",
    "20159": "aortic-aneurysm",
    "2016": "polymyalgia-rheumatica",
    "20162": "coeliac-disease",
    "20170": "selection-bias",
    "20171": "wolff-parkinson-white-syndrome",
    "20173": "epistaxis",
    "20174": "diabetic-retinopathy",
    "20175": "head-lice",
    "20178": "chronic-urinary-retention",
    "20179": "hypertensive-retinopathy",
    "20183": "vitreous-haemorrhage",
    "20185": "metabolic-dysfunction-associated-steatotic-liver-disease",
    "20186": "crystal-arthropathy",
    "20195": "acute-tonsillitis",
    "20198": "ulcerative-colitis",
    "202": "typical-antipsychotics",
    "20202": "end-of-life-care-medications",
    "20203": "chronic-obstructive-pulmonary-disease-copd-2",
    "20204": "osteoarthritis",
    "20206": "head-lice",
    "2021": "granulomatosis-with-polyangiitis-wegeners-granulomatosis",
    "20210": "diabetic-retinopathy",
    "20213": "influenza",
    "20217": "chronic-urinary-retention",
    "20218": "metabolic-dysfunction-associated-steatotic-liver-disease",
    "20220": "perianal-abscesses-and-fistulae",
    "20222": "diabetic-retinopathy",
    "20225": "hypertensive-retinopathy",
    "20227": "pericardial-disease",
    "20231": "obesity",
    "20232": "metabolic-dysfunction-associated-steatotic-liver-disease",
    "20236": "newborn-resuscitation",
    "20238": "ingested-foreign-body",
    "20239": "myocarditis",
    "2024": "granulomatosis-with-polyangiitis-wegeners-granulomatosis",
    "20240": "pulmonary-stenosis",
    "20244": "acute-lymphoblastic-leukaemia-in-children",
    "20245": "refeeding-syndrome",
    "20246": "perianal-abscesses-and-fistulae",
    "20247": "seborrhoeic-dermatitis-infants",
    "20249": "metabolic-dysfunction-associated-steatotic-liver-disease",
    "2025": "behcets-disease",
    "20250": "alcohol-related-liver-disease",
    "20251": "newborn-resuscitation",
    "20252": "obesity",
    "20253": "perianal-abscesses-and-fistulae",
    "20256": "hypertensive-retinopathy",
    "20257": "vitreous-haemorrhage",
    "2026": "raynauds-phenomenon",
    "20260": "chronic-alcoholism",
    "20261": "acute-lymphoblastic-leukaemia-in-children",
    "20262": "anal-fissure",
    "20264": "ingested-foreign-body",
    "20265": "hypertensive-retinopathy",
    "20266": "metabolic-dysfunction-associated-steatotic-liver-disease",
    "20267": "pressure-sores",
    "2027": "sjogren-syndrome",
    "20272": "benign-tumours-of-the-eyelid",
    "20281": "allergic-disorder-including-food-allergy",
    "20282": "malnutrition",
    "20283": "fractures-including-pathological-fractures",
    "20286": "seborrhoeic-dermatitis-infants",
    "203": "atypical-antipsychotics",
    "2031": "crystal-arthropathy",
    "2037": "postpartum-haemorrhage",
    "20387": "pressure-sores",
    "20388": "pressure-sores",
    "20389": "styes-and-chalazions",
    "20390": "emergency-management-of-acute-exacerbation-of-copd",
    "20392": "asa-guidelines",
    "20396": "rheumatoid-arthritis",
    "2041": "first-stage-of-labour",
    "2042": "second-stage-of-labour",
    "2044": "perineal-tears",
    "2049": "kleihauer-test",
    "2053": "meconium",
    "2055": "caesarean-section",
    "2056": "downs-syndrome-screening",
    "2058": "primary-amenorrhoea",
    "206": "typical-antipsychotics",
    "2060": "breast-cancer",
    "2062": "breast-cancer",
    "20647": "urinary-incontinence",
    "20649": "malaria",
    "2065": "breast-cancer",
    "20650": "contraception-summary",
    "20656": "ovarian-torsion",
    "20658": "alcohol-related-liver-disease",
    "2066": "cyclical-mastalgia",
    "20665": "chronic-alcoholism",
    "20666": "malnutrition",
    "20668": "hypotestosteronism",
    "2067": "benign-breast-disease",
    "20670": "acute-lymphoblastic-leukaemia-in-children",
    "20671": "acute-lymphoblastic-leukaemia-in-children",
    "20673": "newborn-resuscitation",
    "20676": "malaria",
    "20677": "subarachnoid-haemorrhage",
    "20678": "styes-and-chalazions",
    "2068": "puerperal-mastitis",
    "20680": "meningitis",
    "20684": "pulmonary-embolism",
    "20687": "non-accidental-injury",
    "20689": "pityriasis-rosea",
    "20690": "phaeochromocytoma",
    "20694": "multiple-myeloma",
    "20699": "seronegative-spondyloarthropathies",
    "207": "typical-antipsychotics",
    "20700": "spinal-stenosis",
    "20704": "galactorrhoea",
    "20707": "syncope-and-cardiac-syncope",
    "20708": "aortic-valve-disease",
    "20709": "osteomyelitis",
    "20711": "gastrointestinal-bleeding",
    "20712": "renal-stones-and-renal-colic",
    "20713": "emergency-management-of-supraventricular-tachycardia-2",
    "20715": "cardiac-myxoma",
    "20717": "emergency-management-of-aspirin-overdose-2",
    "2072": "malignant-phyllodes-tumour",
    "20724": "neonatal-surgical-emergencies",
    "20725": "wilsons-disease",
    "2074": "stridor-paediatrics",
    "20754": "pneumonia",
    "20756": "systemic-lupus-erythematosus",
    "20757": "urinary-tract-infection",
    "2076": "anaphylaxis",
    "20760": "molluscum-contagiosum",
    "20762": "ischaemic-stroke",
    "20763": "ischaemic-stroke",
    "20764": "epilepsy",
    "20766": "autonomic-neuropathy",
    "20768": "dysphagia",
    "20769": "cholesteatoma",
    "20772": "conductive-hearing-loss",
    "20775": "acute-stress-reaction",
    "20781": "primary-biliary-cholangitis",
    "20782": "post-streptococcal-glomerulonephritis",
    "20784": "paraproteinaemias",
    "20785": "pericardial-disease",
    "20786": "achalasia",
    "20787": "multiple-endocrine-neoplasia",
    "20788": "pemphigus-and-pemphigoid",
    "2079": "patent-ductus-arteriosus",
    "20791": "urinary-tract-infection",
    "20792": "pemphigus-and-pemphigoid",
    "20798": "urinary-tract-infection",
    "208": "typical-antipsychotics",
    "2080": "tetralogy-of-fallot",
    "20800": "alcohol-withdrawal",
    "20802": "acute-coronary-syndrome",
    "20803": "encephalitis",
    "20807": "optic-neuritis",
    "20808": "cataracts",
    "20809": "urinary-tract-infection",
    "2081": "transposition-of-great-arteries",
    "20811": "ulcerative-colitis",
    "20812": "helicobacter-pylori",
    "20815": "nephrotic-syndrome",
    "20816": "occupational-lung-disease",
    "20817": "pemphigus-and-pemphigoid",
    "20819": "hiv-related-tumours",
    "20821": "nephrotic-syndrome",
    "20823": "emergency-management-of-acute-coronary-syndrome",
    "20825": "hepatitis-viruses",
    "20826": "scleroderma-and-mixed-connective-tissue-disease",
    "20830": "turner-syndrome",
    "20831": "ischaemic-stroke",
    "20833": "acute-coronary-syndrome",
    "20836": "gastro-oesophageal-reflux-disease",
    "20838": "right-heart-valve-disease",
    "2084": "congenital-heart-block",
    "20840": "asymptomatic-bacteriuria-in-pregnancy",
    "20841": "down-syndrome",
    "20842": "breast-cancer",
    "2085": "rheumatic-fever",
    "20850": "primary-hiv-infection",
    "20851": "cutaneous-fungal-infections",
    "20853": "adrenal-insufficiency-and-addisons-disease-2",
    "20858": "prediabetes",
    "2086": "neonatal-respiratory-distress-syndrome",
    "20860": "ischaemic-stroke",
    "20863": "essential-thrombocythaemia",
    "20864": "cutaneous-fungal-infections",
    "20865": "gastroenteritis",
    "20866": "emergency-management-of-suspected-acute-spinal-cord-compression",
    "20867": "gastroenteritis",
    "20868": "spinal-stenosis",
    "20869": "central-retinal-vein-occlusion",
    "20873": "asymptomatic-bacteriuria-in-pregnancy",
    "20875": "psoriasis",
    "20879": "coagulation-disorders",
    "20883": "primary-biliary-cholangitis",
    "20884": "post-streptococcal-glomerulonephritis",
    "20886": "paraproteinaemias",
    "20887": "pericardial-disease",
    "20890": "pemphigus-and-pemphigoid",
    "20894": "pemphigus-and-pemphigoid",
    "20898": "alpha-1-antitrypsin-deficiency",
    "209": "typical-antipsychotics",
    "20902": "alcohol-withdrawal",
    "20903": "meningitis",
    "20904": "acute-coronary-syndrome",
    "20905": "encephalitis",
    "20915": "narrow-complex-tachycardias",
    "20917": "nephrotic-syndrome",
    "20923": "nephrotic-syndrome",
    "20924": "graves-disease",
    "2093": "attention-deficit-hyperactivity-disorder",
    "2096": "nocturnal-enuresis",
    "20978": "pemphigus-and-pemphigoid",
    "20980": "aortic-valve-disease",
    "20981": "cutaneous-features-of-porphyria-cutanea-tarda",
    "20982": "ischaemic-stroke",
    "20984": "herpes-simplex-virus",
    "20986": "molluscum-contagiosum",
    "20988": "occupational-lung-disease",
    "20993": "fever-in-the-returning-traveller",
    "20996": "hyperthyroidism-2",
    "20999": "acromegaly",
    "21": "general-anaesthetic-drugs",
    "2100": "phenylketonuria",
    "21002": "epilepsy",
    "21004": "hepatitis",
    "21006": "hepatitis-viruses",
    "21007": "gastroparesis",
    "21012": "bradyarrhythmias",
    "21014": "peripheral-nerve-injuries-palsies",
    "21019": "cervical-spondylosis",
    "21022": "acute-coronary-syndrome",
    "2106": "apgar-scores",
    "2107": "hydrocoele-varicocele-epididymal-cyst",
    "2108": "breath-holding-attacks-and-reflex-anoxic-seizures",
    "2110": "stridor-paediatrics",
    "2112": "diabetic-ketoacidosis",
    "2113": "diabetic-ketoacidosis",
    "21130": "herpes-zoster-ophthalmicus",
    "21132": "atrial-fibrillation",
    "21134": "enzyme-and-membrane-defects-in-red-blood-cell-disease",
    "21135": "acid-base-abnormality",
    "21137": "stable-angina",
    "21138": "chronic-myeloid-leukaemia-cml",
    "21139": "primary-essential-hypertension-2",
    "2114": "diabetic-ketoacidosis",
    "21140": "meningitis",
    "21142": "coagulation-disorders",
    "21146": "peripheral-neuropathy",
    "21148": "atrial-fibrillation",
    "21149": "primary-biliary-cholangitis",
    "21153": "optic-neuritis",
    "21158": "seronegative-spondyloarthropathies",
    "21159": "paracetamol-overdose-2",
    "2116": "febrile-convulsions",
    "21160": "infective-keratitis",
    "21165": "metabolic-dysfunction-associated-steatotic-liver-disease",
    "21169": "epididymitis-and-orchitis",
    "2117": "features-of-innocent-murmurs-in-children",
    "21171": "impetigo",
    "21178": "burns",
    "21179": "acute-coronary-syndrome",
    "21181": "mitral-valve-disease",
    "21182": "actinic-keratosis",
    "21186": "pemphigus-and-pemphigoid",
    "21187": "emergency-management-of-anaphylaxis",
    "2119": "rashes-in-children",
    "21191": "renovascular-disease-and-renal-artery-stenosis",
    "21194": "pneumonia",
    "21195": "substance-use-disorder",
    "21197": "pulmonary-hypertension",
    "21198": "pneumonia",
    "21199": "coeliac-disease",
    "212": "endothelins-and-nitric-oxide",
    "21200": "vitamin-b12-and-folate-deficiency",
    "21201": "granulomatosis-with-polyangiitis-wegeners-granulomatosis",
    "21208": "diabetic-retinopathy",
    "21209": "chronic-alcoholism",
    "21212": "whooping-cough",
    "21215": "dermatomes",
    "21216": "ecg-set-up",
    "21217": "trochanteric-bursitis",
    "21219": "peripheral-nerve-injuries-palsies",
    "2129": "diabetes-mellitus-type-1",
    "213": "endothelins-and-nitric-oxide",
    "2130": "malrotation",
    "2133": "seizures-in-paediatrics",
    "2134": "constipation-in-children",
    "2136": "cellulitis",
    "2140": "turner-syndrome",
    "2141": "muscular-dystrophies",
    "2142": "visual-impairment-in-children",
    "2143": "cerebral-palsy-and-hypoxic-ischaemic-encephalopathy",
    "21435": "ischaemic-stroke",
    "21436": "acute-myeloid-leukaemia-aml",
    "21439": "stable-angina",
    "2144": "cerebral-palsy-and-hypoxic-ischaemic-encephalopathy",
    "21443": "primary-essential-hypertension-2",
    "21444": "stevens-johnson-syndrome-toxic-epidermal-necrolysis",
    "21446": "periorbital-and-orbital-cellulitis",
    "21447": "hypertensive-retinopathy",
    "21448": "acute-coronary-syndrome",
    "21449": "dementia-with-lewy-bodies",
    "2145": "necrotising-enterocolitis",
    "21455": "syndrome-of-inappropriate-antidiuretic-hormone-secretion",
    "21458": "cirrhosis",
    "21460": "perioperative-management-of-patients-with-diabetes",
    "21463": "phaeochromocytoma",
    "21468": "hepatitis-viruses",
    "21469": "seronegative-spondyloarthropathies",
    "2147": "transient-synovitis",
    "21470": "atrial-fibrillation",
    "21473": "granulomatosis-with-polyangiitis-wegeners-granulomatosis",
    "21474": "potassium-disorders",
    "21475": "hyperthyroidism-2",
    "21477": "haemochromatosis",
    "21478": "meningitis",
    "21480": "myelofibrosis",
    "21481": "alzheimers-disease",
    "21482": "aortic-valve-disease",
    "21484": "menieres-disease-2",
    "21485": "ischaemic-stroke",
    "21486": "malignant-pre-malignant-skin-lesions",
    "21487": "g6pd-deficiency",
    "21488": "hiv-related-tumours",
    "21489": "who-pain-ladder",
    "2149": "gastroenteritis",
    "21491": "ischaemic-stroke",
    "21493": "epilepsy",
    "21494": "alpha-1-antitrypsin-deficiency",
    "21497": "benign-prostatic-hyperplasia",
    "215": "chronotropes-and-inotropes",
    "21501": "giardiasis",
    "21503": "paraproteinaemias",
    "21505": "acne-vulgaris",
    "21507": "cirrhosis",
    "2152": "meningococcal-infection",
    "2153": "biliary-atresia",
    "21559": "candidiasis",
    "2156": "rubella",
    "21560": "urinary-incontinence-summary",
    "21564": "sepsis",
    "21566": "human-papilloma-virus-infection",
    "21567": "hypercalcaemia-of-malignancy",
    "21569": "urinary-incontinence",
    "2157": "measles",
    "21571": "acute-bronchitis",
    "21573": "osteomyelitis",
    "21574": "branchial-cyst",
    "21575": "brain-abscess",
    "21578": "childhood-cancer",
    "21579": "malnutrition",
    "21581": "hypertension",
    "21583": "seborrhoeic-dermatitis-infants",
    "21584": "macrocephaly",
    "21585": "chronic-urinary-retention",
    "21587": "perianal-abscesses-and-fistulae",
    "21588": "dacryocystitis",
    "2159": "roseola-infantum",
    "216": "class-iv-anti-arrhythmics-calcium-channel-blockers",
    "2160": "enteroviruses",
    "2161": "parvovirus-b19",
    "21611": "non-hodgkin-lymphoma",
    "21612": "helicobacter-pylori",
    "21616": "infective-endocarditis",
    "21617": "acute-glaucoma",
    "21619": "frozen-shoulder",
    "21620": "medically-unexplained-symptoms",
    "21621": "interstitial-lung-disease",
    "21623": "osteomalacia",
    "21626": "bradyarrhythmias",
    "21629": "pericardial-disease",
    "21630": "subacute-combined-degeneration-of-the-cord",
    "21631": "gastroenteritis",
    "21633": "urinary-tract-infection",
    "21634": "polymyositis-dermatomyositis",
    "21635": "hyperaldosteronism-and-conns-syndrome-2",
    "21637": "enzyme-and-membrane-defects-in-red-blood-cell-disease",
    "21639": "atrial-fibrillation",
    "21640": "aortic-valve-disease",
    "21642": "acute-coronary-syndrome",
    "21643": "herpes-simplex-virus",
    "21644": "asthma",
    "21645": "dementias",
    "21646": "genital-ulcers",
    "21647": "osteogenesis-imperfecta",
    "21648": "urinary-tract-infection",
    "21650": "gastrointestinal-bleeding",
    "21651": "iron-deficiency-anaemia",
    "21653": "intestinal-ischaemia",
    "21655": "lung-cancer",
    "21658": "crohns-disease",
    "21659": "menopause-perimenopause",
    "2166": "cystic-fibrosis",
    "21660": "cubital-tunnel-syndrome",
    "21662": "stable-angina",
    "21665": "substance-use-disorder",
    "21666": "osteomalacia",
    "21667": "arginine-vasopressin-deficiency-resistance",
    "21668": "diabetic-retinopathy",
    "2167": "hydrocephalus-paediatrics",
    "21670": "high-inr",
    "21671": "type-2-diabetes",
    "21672": "delirium",
    "21673": "narrow-complex-tachycardias",
    "21674": "ulcerative-colitis",
    "21675": "infective-endocarditis",
    "21676": "gastro-oesophageal-reflux-disease",
    "21678": "ascites-including-spontaneous-bacterial-peritonitis",
    "21679": "descriptive-psychopathology-and-thought-disorder",
    "2168": "brain-tumours",
    "21681": "multiple-sclerosis",
    "21682": "age-related-macular-degeneration",
    "21683": "metastatic-spinal-cord-compression",
    "21684": "renal-transplant",
    "21685": "gastroenteritis",
    "21686": "alcohol-related-liver-disease",
    "21688": "zoonotic-infections-including-lyme-disease",
    "21689": "tachyarrhythmias",
    "2169": "jaundice",
    "21690": "parkinsonism-including-parkinson-disease",
    "21692": "alcohol-withdrawal",
    "21695": "ischaemic-stroke",
    "21696": "renal-replacement-therapy",
    "21697": "anti-glomerular-basement-membrane-disease",
    "21698": "ischaemic-stroke",
    "21699": "alopecia",
    "2170": "anaemia-in-infants-and-children",
    "21701": "stroke-and-tia",
    "21707": "methotrexate",
    "21709": "syphilis",
    "2171": "ventricular-septal-defect",
    "2173": "determinants-of-blood-pressure",
    "2176": "cardiac-cycle",
    "21768": "squint",
    "21771": "meningitis",
    "21773": "meconium-aspiration-syndrome",
    "21775": "gas-gangrene",
    "21778": "acute-bronchitis",
    "21779": "peri-orbital-and-orbital-cellulitis",
    "21780": "encephalitis",
    "21783": "obesity",
    "21784": "obesity",
    "21785": "head-lice",
    "21787": "ingested-foreign-body",
    "21788": "ascites-including-spontaneous-bacterial-peritonitis",
    "21789": "ovarian-torsion",
    "21790": "hypercalcaemia-of-malignancy",
    "21791": "type-2-diabetes",
    "21798": "scabies",
    "21799": "impetigo",
    "2180": "crystal-arthropathy",
    "21803": "eating-disorders",
    "21805": "typhoid",
    "21806": "bacterial-vaginosis",
    "21808": "malnutrition",
    "21809": "malaria",
    "2181": "crystal-arthropathy",
    "21810": "impetigo",
    "21812": "acid-base-abnormality",
    "21816": "infertility-subfertility",
    "21818": "cauda-equina",
    "2182": "seronegative-spondyloarthropathies",
    "21823": "acute-complications-of-sickle-cell-disease",
    "21824": "raised-intracranial-pressure",
    "21826": "necrotising-fasciitis",
    "2183": "calcium-pyrophosphate-deposition-disease",
    "21830": "surgical-site-infection",
    "21831": "candidiasis",
    "21832": "candidiasis",
    "21833": "coronavirus",
    "21835": "endometriosis",
    "21836": "malnutrition",
    "21839": "obesity",
    "21840": "squint",
    "21841": "bursitis",
    "21846": "brain-metastases",
    "21847": "cellulitis",
    "2185": "enteric-arthropathy",
    "21850": "asthma",
    "21851": "asthma",
    "21852": "asthma",
    "21853": "asthma",
    "21854": "asthma-in-children",
    "21855": "asthma",
    "21856": "asthma-in-children",
    "21857": "emergency-management-of-suspected-acute-spinal-cord-compression",
    "21859": "cellulitis",
    "2186": "seronegative-spondyloarthropathies",
    "21860": "meningitis",
    "21864": "obesity",
    "21866": "ischaemic-stroke",
    "21867": "colonic-polyps",
    "21869": "polymyositis-dermatomyositis",
    "21871": "genital-ulcers",
    "21872": "stable-angina",
    "21874": "chronic-heart-failure",
    "21875": "primary-essential-hypertension-2",
    "21876": "primary-essential-hypertension-2",
    "21877": "wellens-syndrome",
    "21878": "aortic-valve-disease",
    "21880": "pneumonia",
    "21881": "gastroenteritis",
    "21944": "mammary-duct-ectasia",
    "21948": "obesity",
    "21949": "squint",
    "2195": "polymyositis-dermatomyositis",
    "21952": "intraductal-papilloma",
    "21953": "cervical-screening-human-papillomavirus",
    "21955": "asthma-in-children",
    "21959": "asthma",
    "2196": "scleroderma-and-mixed-connective-tissue-disease",
    "21960": "asthma",
    "21962": "diabetic-nephropathy",
    "21963": "pyelonephritis",
    "21964": "pyelonephritis",
    "21965": "diabetic-nephropathy",
    "21966": "diabetic-nephropathy",
    "21967": "pressure-sores",
    "21968": "asthma",
    "2197": "rheumatoid-arthritis",
    "2198": "antibodies-in-gastrointestinal-disease",
    "2199": "antibodies-in-renal-disease",
    "22": "general-anaesthetic-drugs",
    "2200": "cross-sectional-studies",
    "2204": "box-and-whisker-plots",
    "22043": "pressure-sores",
    "22044": "urticaria",
    "22045": "perianal-abscesses-and-fistulae",
    "22047": "ingested-foreign-body",
    "22048": "influenza",
    "22049": "cellulitis",
    "2205": "systematic-reviews-and-meta-analyses",
    "22050": "chronic-heart-failure",
    "22051": "alcohol-withdrawal-and-opioid-withdrawal",
    "2207": "measures-of-association",
    "22093": "glomerulonephritis",
    "22095": "hypothyroidism",
    "22097": "refeeding-syndrome",
    "22099": "gilberts-syndrome",
    "22100": "syndrome-of-inappropriate-antidiuretic-hormone-secretion",
    "22101": "risk-and-number-needed-to-treat",
    "22106": "acute-coronary-syndrome",
    "22107": "fragile-x-syndrome",
    "22109": "hepatitis-viruses",
    "22115": "vitamin-deficiency-syndromes",
    "22117": "lithium",
    "22118": "ischaemic-stroke",
    "2212": "liver-failure",
    "22120": "acute-pancreatitis",
    "22121": "acute-complications-of-sickle-cell-disease",
    "22125": "cluster-headaches",
    "22126": "seborrhoeic-dermatitis-adults",
    "2213": "liver-failure",
    "22133": "cirrhosis",
    "22134": "primary-sclerosing-cholangitis",
    "22138": "hyperthyroidism-2",
    "2214": "cirrhosis",
    "22141": "deep-vein-thrombosis-dvt-2",
    "22142": "stevens-johnson-syndrome-toxic-epidermal-necrolysis",
    "22143": "tricyclic-antidepressant-overdose",
    "22145": "adrenal-insufficiency-and-addisons-disease-2",
    "22146": "dementia-with-lewy-bodies",
    "22147": "pneumonia",
    "2215": "raised-intracranial-pressure",
    "22152": "crohns-disease",
    "22158": "pneumonia",
    "2216": "liver-failure",
    "22161": "diabetic-nephropathy",
    "22162": "foot-drop",
    "22163": "chronic-kidney-disease",
    "22168": "mumps",
    "22169": "acute-lymphoblastic-leukaemia-all",
    "2217": "liver-failure",
    "22171": "dermatomes",
    "22172": "pneumonia",
    "22176": "menieres-disease-2",
    "22177": "bursitis",
    "22178": "acute-bronchitis",
    "2218": "cirrhosis",
    "22180": "malaria",
    "2219": "cirrhosis",
    "222": "ace-inhibitors",
    "2220": "liver-failure",
    "22202": "peripheral-nerve-injuries-palsies",
    "22204": "smoking-cessation",
    "22206": "subdural-haemorrhage",
    "22207": "crystal-arthropathy",
    "2221": "gallstones-and-biliary-colic",
    "22220": "internuclear-ophthalmoplegia",
    "22221": "pneumocystis-pneumonia",
    "22222": "leprosy",
    "22223": "rheumatic-fever",
    "22226": "meningitis",
    "22227": "meningitis",
    "22228": "mumps",
    "22229": "whooping-cough",
    "22237": "bacterial-vaginosis",
    "22238": "psoriasis",
    "22239": "benign-prostatic-hyperplasia",
    "2224": "gastric-cancer",
    "22240": "benign-prostatic-hyperplasia",
    "22241": "head-lice",
    "22244": "helicobacter-pylori",
    "22245": "metabolic-dysfunction-associated-steatotic-liver-disease",
    "22247": "molluscum-contagiosum",
    "22248": "menorrhagia",
    "22249": "serotonin-syndrome",
    "22250": "subdural-haemorrhage",
    "22251": "bells-palsy",
    "22257": "malabsorption",
    "22258": "meningitis",
    "22259": "atrial-fibrillation",
    "22261": "hepatitis-viruses",
    "22264": "hyperlipidaemia",
    "22265": "type-2-diabetes",
    "22266": "systemic-lupus-erythematosus",
    "22267": "systemic-lupus-erythematosus",
    "22270": "crohns-disease",
    "22271": "chancroid",
    "22274": "cluster-headaches",
    "22277": "hyperemesis-gravidarum",
    "22278": "emergency-management-of-hypoglycaemia",
    "22279": "seronegative-spondyloarthropathies",
    "2228": "acute-pancreatitis",
    "22284": "chronic-lymphocytic-leukaemia-cll",
    "22286": "haemochromatosis",
    "22287": "liver-failure",
    "22288": "coeliac-disease",
    "2229": "acute-pancreatitis",
    "22294": "giardiasis",
    "22295": "coeliac-disease",
    "22296": "cholera",
    "22297": "giardiasis",
    "22298": "ulcerative-colitis",
    "22300": "hepatitis-viruses",
    "22303": "neisseria-gonorrhoea-infection-2",
    "22304": "randomised-controlled-trials",
    "22306": "pneumothorax",
    "2231": "acute-cholangitis",
    "22311": "encephalitis",
    "22315": "acute-coronary-syndrome",
    "22316": "normal-pressure-hydrocephalus",
    "2232": "pancreatic-cancer",
    "2233": "pancreatic-cancer",
    "2234": "pancreatic-cancer",
    "2238": "zollinger-ellison-syndrome",
    "2239": "meckels-diverticulum",
    "2243": "oesophageal-cancer",
    "2245": "intestinal-obstruction-and-ileus",
    "2246": "intestinal-obstruction-and-ileus",
    "2247": "intestinal-obstruction-and-ileus",
    "22517": "subarachnoid-haemorrhage",
    "2252": "colorectal-cancer",
    "22520": "self-harm",
    "22523": "urinary-incontinence-summary",
    "22524": "contraception-summary",
    "22525": "cervical-screening-human-papillomavirus",
    "22526": "cervical-screening-human-papillomavirus",
    "2253": "neonatal-surgical-emergencies",
    "2256": "abdominal-scars",
    "2261": "encephalitis",
    "2263": "epilepsy",
    "2264": "epilepsy",
    "2266": "stevens-johnson-syndrome-toxic-epidermal-necrolysis",
    "2267": "status-epilepticus",
    "2271": "space-occupying-lesions",
    "22754": "pityriasis-rosea",
    "22755": "prader-willi-syndrome",
    "22756": "hypercalcaemia-of-malignancy",
    "22758": "toxic-shock-syndrome",
    "22761": "emergency-contraception",
    "22762": "subdural-haemorrhage",
    "22763": "malaria",
    "22765": "benign-tumours-of-the-eyelid",
    "22769": "ovarian-torsion",
    "22774": "major-trauma",
    "22776": "obesity",
    "22777": "cutaneous-warts",
    "2278": "parkinson-plus-syndromes",
    "22781": "brain-tumours",
    "22785": "meningitis",
    "22787": "obesity",
    "22789": "malnutrition",
    "22790": "venous-sinus-thrombosis",
    "22791": "assessment-and-management-of-c-spine-injury",
    "22792": "obesity",
    "22793": "dacryocystitis",
    "22794": "urinary-tract-infection",
    "22796": "acute-glaucoma",
    "22798": "orbital-and-preseptal-cellulitis",
    "22800": "charles-bonnet-syndrome",
    "22802": "ischaemic-optic-neuropathy",
    "22803": "systemic-lupus-erythematosus",
    "22805": "aortic-aneurysm",
    "22808": "assessment-and-management-of-c-spine-injury",
    "22811": "subarachnoid-haemorrhage",
    "22812": "enteroviruses",
    "22813": "pressure-sores",
    "22814": "meningitis",
    "22815": "cauda-equina",
    "22816": "raised-intracranial-pressure",
    "22817": "obesity",
    "22818": "perianal-abscesses-and-fistulae",
    "22819": "influenza",
    "2282": "multiple-sclerosis",
    "22821": "candidiasis",
    "22822": "ovarian-torsion",
    "22827": "acute-intermittent-porphyria",
    "2283": "multiple-sclerosis",
    "22831": "acid-base-abnormality",
    "22837": "pressure-sores",
    "2284": "multiple-sclerosis",
    "22842": "meningitis",
    "22844": "squint",
    "22845": "bacterial-tracheitis",
    "22846": "pressure-sores",
    "22847": "pressure-sores",
    "22850": "booking-appointment-pregnancy-risk-assessment",
    "22852": "obesity-in-pregnancy",
    "22854": "meningitis",
    "22855": "meningitis",
    "22857": "toxic-shock-syndrome",
    "22858": "infective-endocarditis",
    "22861": "human-papilloma-virus-infection",
    "22863": "meconium-aspiration-syndrome",
    "22865": "subdural-haemorrhage",
    "2287": "metastatic-spinal-cord-compression",
    "229": "morphine",
    "2297": "brachial-plexus-injuries",
    "2301": "motor-neurone-disease",
    "23066": "pressure-sores",
    "23067": "otitis-media-2",
    "23071": "raised-intracranial-pressure",
    "23072": "influenza",
    "23073": "perianal-abscesses-and-fistulae",
    "23075": "emergency-contraception",
    "23076": "obesity-in-pregnancy",
    "23077": "obesity-in-pregnancy",
    "23078": "pre-term-premature-rupture-of-membranes-pprom",
    "23079": "pre-term-premature-rupture-of-membranes-pprom",
    "23081": "cervical-screening-human-papillomavirus",
    "23083": "human-papilloma-virus-infection",
    "23085": "urinary-incontinence-summary",
    "23087": "pinna-haematoma",
    "2309": "charcot-marie-tooth-syndrome",
    "23092": "raised-intracranial-pressure",
    "23093": "childhood-cancer",
    "23095": "cutaneous-warts",
    "23097": "acid-base-abnormality",
    "23098": "acid-base-abnormality",
    "23099": "emergency-management-of-diabetic-ketoacidosis",
    "2310": "gram-positive-and-gram-negative-bacteria-classification",
    "23100": "acid-base-abnormality",
    "23103": "acid-base-abnormality",
    "23106": "branchial-cyst",
    "23107": "tinea",
    "23108": "cutaneous-fungal-infections",
    "23109": "benign-tumours-of-the-eyelid",
    "2311": "gram-positive-rods",
    "2315": "gram-positive-and-gram-negative-bacteria-classification",
    "2316": "gram-positive-and-gram-negative-bacteria-classification",
    "23169": "epistaxis",
    "2317": "gram-positive-cocci",
    "23174": "emergency-management-of-ethylene-glycol-poisoning",
    "23175": "squint",
    "23177": "dementias",
    "23178": "intertrigo",
    "23179": "intertrigo",
    "2318": "gram-positive-cocci",
    "23180": "intertrigo",
    "23181": "cutaneous-warts",
    "23182": "cutaneous-warts",
    "23183": "cutaneous-warts",
    "23184": "cutaneous-warts",
    "23185": "cutaneous-fungal-infections",
    "23186": "cutaneous-fungal-infections",
    "23187": "cutaneous-fungal-infections",
    "23190": "metabolic-conditions-newborn-screen",
    "23191": "childhood-cancer",
    "23192": "necrotising-fasciitis",
    "23193": "squint",
    "23197": "infective-endocarditis",
    "232": "general-anaesthetic-drugs",
    "23202": "burns",
    "23203": "major-trauma",
    "23204": "hospital-acquired-infections",
    "23208": "urinary-incontinence-summary",
    "23209": "assessment-and-management-of-c-spine-injury",
    "2321": "gram-positive-cocci",
    "23211": "cervical-screening-human-papillomavirus",
    "23212": "pityriasis-rosea",
    "23214": "personality-disorder",
    "23217": "osteoarthritis",
    "2322": "gram-positive-cocci",
    "23221": "breast-cancer",
    "2324": "gram-positive-cocci",
    "2326": "gram-positive-cocci",
    "2328": "gram-positive-rods",
    "2329": "gram-positive-rods",
    "233": "electron-transport-and-oxidative-phosphorylation",
    "2331": "gram-positive-and-gram-negative-bacteria-classification",
    "23315": "group-b-streptococcus-infection",
    "2333": "gram-positive-rods",
    "2334": "gram-negative-bacilli-parvobacteria",
    "2336": "treatment-of-tuberculosis",
    "2338": "treatment-of-tuberculosis",
    "234": "secondary-messenger-systems",
    "2341": "fungal-infections",
    "23423": "self-harm",
    "23424": "burns",
    "23426": "malnutrition",
    "23428": "obesity",
    "23429": "obesity",
    "23430": "lactic-acidosis",
    "23431": "eating-disorders",
    "23433": "pneumothorax",
    "23435": "end-of-life-care-medications",
    "23436": "potassium-disorders",
    "23437": "aplastic-anaemia",
    "23439": "obstetric-analgesia",
    "2344": "structure-of-the-virion",
    "23440": "best-interest-decisions-in-patients-who-lack-capacity",
    "23444": "ingested-foreign-body",
    "23445": "obstructive-sleep-apnoea",
    "23446": "allergic-disorder-including-food-allergy",
    "23449": "normal-pressure-hydrocephalus",
    "23451": "sarcoidosis",
    "23455": "perianal-abscesses-and-fistulae",
    "23456": "impetigo",
    "23457": "burns",
    "23459": "burns",
    "23460": "stroke-and-tia",
    "23464": "complex-regional-pain-syndrome",
    "23465": "obsessive-compulsive-disorder",
    "23466": "testicular-cancer",
    "23467": "miscarriage-2",
    "23468": "depression",
    "23473": "endometrial-cancer",
    "23477": "chronic-myeloid-leukaemia-cml",
    "23479": "haemochromatosis",
    "2348": "hepatitis-viruses",
    "23481": "rashes-in-children",
    "23484": "parkinsonism-including-parkinson-disease",
    "23486": "osteoporosis-and-fragility-fractures",
    "23487": "cow-milk-protein-allergy",
    "23488": "ovarian-cancer",
    "23489": "malnutrition",
    "23490": "vitamin-deficiency-syndromes",
    "23491": "malaria",
    "23493": "hypercalcaemia-of-malignancy",
    "23495": "influenza",
    "23497": "burns",
    "23498": "pre-term-premature-rupture-of-membranes-pprom",
    "23499": "osteoarthritis",
    "235": "secondary-messenger-systems",
    "2350": "hepatitis-viruses",
    "23500": "rheumatoid-arthritis",
    "23501": "calcium-pyrophosphate-deposition-disease",
    "23502": "polymyalgia-rheumatica",
    "23503": "scaphoid-fractures",
    "23504": "osteomyelitis",
    "23508": "mpox-monkeypox",
    "2351": "hepatitis-viruses",
    "23510": "substance-use-disorder",
    "23511": "type-2-diabetes",
    "23514": "hydrocoele-varicocele-epididymal-cyst",
    "23517": "major-trauma",
    "23518": "cow-milk-protein-allergy",
    "23519": "cow-milk-protein-allergy",
    "23520": "obstructive-sleep-apnoea",
    "23523": "allergic-disorder-including-food-allergy",
    "23525": "enteroviruses",
    "23526": "enteroviruses",
    "23527": "the-mental-capacity-act",
    "23529": "venous-insufficiency-varicose-veins",
    "2353": "hepatitis-viruses",
    "23530": "aortic-valve-disease",
    "23532": "adrenal-insufficiency-and-addisons-disease-2",
    "23533": "interstitial-lung-disease",
    "23535": "syphilis",
    "23537": "emergency-management-of-methanol-poisoning",
    "23538": "paracetamol-overdose-2",
    "23539": "alopecia",
    "2354": "hepatitis-viruses",
    "23542": "perioperative-management-of-patients-with-diabetes",
    "23543": "patent-ductus-arteriosus",
    "23544": "anastomotic-leak",
    "23545": "subdural-haemorrhage",
    "23546": "prostatitis-epididymitis-orchitis",
    "23549": "childhood-cancer",
    "2355": "hepatitis-viruses",
    "23557": "asthma",
    "2356": "hepatitis-viruses",
    "23564": "lactational-breast-abscess",
    "23565": "indications-for-ct-in-head-injury",
    "23567": "cirrhosis",
    "23569": "breast-cancer",
    "2357": "dna-viruses",
    "23570": "diabetes-in-pregnancy",
    "23571": "head-and-neck-neoplasia",
    "23572": "malaria",
    "23573": "transfusion-reactions",
    "23579": "acute-tonsillitis",
    "2358": "antibiotic-resistance",
    "23580": "ingested-foreign-body",
    "23581": "temporo-mandibular-joint-dysfunction",
    "23582": "temporo-mandibular-joint-dysfunction",
    "23583": "major-trauma",
    "23584": "major-trauma",
    "23585": "gastrointestinal-perforation",
    "23586": "epstein-barr-virus-ebv-2",
    "23588": "rapid-sequence-induction",
    "23593": "type-2-diabetes",
    "23594": "stroke-and-tia",
    "23597": "multiple-myeloma",
    "23599": "bone-malignancies",
    "236": "cell-signalling",
    "23600": "ascites-including-spontaneous-bacterial-peritonitis",
    "23601": "benign-breast-disease",
    "23602": "endophthalmitis",
    "23604": "childhood-cancer",
    "23605": "malaria",
    "23611": "antepartum-haemorrhage",
    "23612": "childhood-cancer",
    "23613": "self-harm",
    "2362": "post-streptococcal-glomerulonephritis",
    "23621": "dnacpr-decisions",
    "23624": "benign-breast-disease",
    "23625": "hepatitis-viruses",
    "23627": "delirium",
    "23629": "chronic-kidney-disease",
    "2363": "iga-nephropathy",
    "23630": "measles",
    "23632": "urinary-tract-infection",
    "23633": "motor-neurone-disease",
    "23635": "hypothermia-2",
    "23636": "atelectasis",
    "23638": "conjunctivitis",
    "23639": "renovascular-disease-and-renal-artery-stenosis",
    "23640": "eating-disorders",
    "23641": "bradyarrhythmias",
    "23642": "lung-cancer",
    "23646": "haemolytic-anaemia",
    "23647": "multiple-sclerosis",
    "23653": "systemic-lupus-erythematosus",
    "23657": "substance-use-disorder",
    "23659": "ischaemic-stroke",
    "23662": "metabolic-dysfunction-associated-steatotic-liver-disease",
    "23663": "thyroid-cancer",
    "23664": "acute-coronary-syndrome",
    "23665": "bone-malignancies",
    "23667": "seizures-in-paediatrics",
    "23669": "tinnitus",
    "2367": "nephrotic-syndrome",
    "23671": "stroke-and-tia",
    "23672": "phimosis-paraphimosis",
    "23674": "superior-vena-cava-obstruction",
    "23675": "hepatitis",
    "23678": "dysmenorrhoea",
    "23679": "nasal-blockage",
    "23681": "pelvic-inflammatory-disease",
    "23685": "enteroviruses",
    "23687": "aortic-aneurysm",
    "23690": "temporo-mandibular-joint-dysfunction",
    "23691": "lower-gi-bleeding",
    "23692": "hospital-acquired-infections",
    "23693": "metabolic-dysfunction-associated-steatotic-liver-disease",
    "23694": "metabolic-dysfunction-associated-steatotic-liver-disease",
    "23696": "assessment-and-management-of-c-spine-injury",
    "23699": "allergic-disorder-including-food-allergy",
    "237": "cell-signalling",
    "23702": "cow-milk-protein-allergy",
    "23703": "cow-milk-protein-allergy",
    "23705": "multi-organ-dysfunction-syndrome",
    "23707": "atrial-fibrillation",
    "23708": "multiple-endocrine-neoplasia",
    "23715": "benign-skin-lesions",
    "23719": "complications-of-central-line-insertion",
    "23722": "cellulitis",
    "23724": "occupational-lung-disease",
    "23726": "acute-interstitial-nephritis",
    "23728": "coeliac-disease",
    "23729": "osteoporosis-and-fragility-fractures",
    "2373": "emergency-management-of-acute-pulmonary-oedema",
    "23731": "neutropenia-including-neutropenic-sepsis",
    "23734": "hyperthermia-2",
    "23735": "dacryocystitis",
    "23737": "candidiasis",
    "23739": "meconium-aspiration-syndrome",
    "23741": "obstructive-sleep-apnoea",
    "2375": "emergency-management-of-acute-coronary-syndrome",
    "2376": "emergency-management-of-acute-coronary-syndrome",
    "2377": "emergency-management-of-acute-coronary-syndrome",
    "2378": "emergency-management-of-acute-pulmonary-oedema",
    "2379": "emergency-management-of-acute-pulmonary-oedema",
    "238": "the-autonomic-nervous-system",
    "2380": "emergency-management-of-acute-pulmonary-oedema",
    "23802": "hyperthermia-2",
    "23804": "gastrointestinal-perforation",
    "23808": "upper-respiratory-tract-infection",
    "2381": "emergency-management-of-acute-pulmonary-oedema",
    "23811": "hyperthermia-2",
    "23813": "cow-milk-protein-allergy",
    "23815": "obesity",
    "23818": "obstructive-sleep-apnoea",
    "23819": "ingested-foreign-body",
    "2382": "emergency-management-of-upper-gi-bleed",
    "23821": "substance-use-disorder",
    "23822": "allergic-disorder-including-food-allergy",
    "23823": "dnacpr-decisions",
    "23824": "valid-consent",
    "23825": "self-harm",
    "23827": "polymyalgia-rheumatica",
    "23828": "multiple-endocrine-neoplasia",
    "23829": "type-2-diabetes",
    "23830": "acute-interstitial-nephritis",
    "23831": "acute-pancreatitis",
    "23833": "post-coital-bleeding",
    "23834": "hepatitis-viruses",
    "23836": "pituitary-tumours",
    "23837": "anti-diabetic-drugs",
    "23839": "ulcerative-colitis",
    "2384": "variceal-disease",
    "23843": "dystonia",
    "23844": "post-operative-pyrexia",
    "23845": "end-of-life-care-medications",
    "23847": "schizophrenia",
    "23849": "metastatic-cancer",
    "2385": "emergency-management-of-upper-gi-bleed",
    "23851": "fit-notes-med3-notes",
    "23852": "pityriasis-rosea",
    "23855": "polymyalgia-rheumatica",
    "23856": "sarcoidosis",
    "23859": "case-control-studies",
    "2386": "emergency-management-of-upper-gi-bleed",
    "23861": "acute-coronary-syndrome",
    "2387": "variceal-disease",
    "23871": "calcium-disorders",
    "23872": "croup",
    "23873": "chronic-sinusitis-and-nasal-polyps-2",
    "23877": "neutropenia-including-neutropenic-sepsis",
    "23879": "tuberculosis",
    "2388": "emergency-management-of-upper-gi-bleed",
    "23880": "sudden-painless-visual-loss",
    "23881": "cohort-studies",
    "23882": "fibromyalgia",
    "23884": "osteoarthritis",
    "23885": "influenza",
    "23886": "migraine",
    "23887": "primary-essential-hypertension-2",
    "23888": "psoriasis",
    "23889": "viral-gastroenteritis",
    "23898": "constipation",
    "23899": "benign-breast-disease",
    "239": "the-autonomic-nervous-system",
    "23901": "fractured-neck-of-femur",
    "23902": "fractured-neck-of-femur",
    "23903": "valid-consent",
    "23904": "dnacpr-decisions",
    "23905": "dnacpr-decisions",
    "23906": "aortic-valve-disease",
    "23907": "legal-requirements-for-valid-patient-consent",
    "23909": "cow-milk-protein-allergy",
    "2391": "emergency-management-of-upper-gi-bleed",
    "23914": "metabolic-dysfunction-associated-steatotic-liver-disease",
    "23917": "chronic-obstructive-pulmonary-disease-copd-2",
    "23918": "fractured-neck-of-femur",
    "23921": "enzyme-and-membrane-defects-in-red-blood-cell-disease",
    "23924": "pityriasis-rosea",
    "23929": "bicep-tendon-injury",
    "2393": "phase-1-and-2-reactions",
    "23933": "adrenal-insufficiency-and-addisons-disease-2",
    "23935": "cutaneous-features-of-neurofibromatosis",
    "2394": "upper-motor-neuron-lesions",
    "23941": "irritable-bowel-syndrome-ibs-2",
    "23942": "typhoid",
    "23944": "ejection-systolic-murmurs",
    "23945": "obstructive-sleep-apnoea",
    "23947": "obesity",
    "23949": "primary-essential-hypertension-2",
    "2395": "classical-conditioning-experiments",
    "23950": "acne-vulgaris",
    "23952": "stis-in-pregnancy",
    "23957": "statistical-power",
    "23958": "viral-exanthema",
    "2397": "pupillary-light-reflex",
    "23970": "migraines-in-pregnancy",
    "23973": "case-reports-and-case-series",
    "23974": "splenomegaly",
    "23975": "influenza",
    "23976": "meningitis",
    "23978": "osteoporosis-and-fragility-fractures",
    "23979": "mallet-finger",
    "23987": "typhoid",
    "23991": "cohort-studies",
    "23993": "case-reports-and-case-series",
    "23994": "fibromyalgia",
    "23996": "cow-milk-protein-allergy",
    "23998": "cow-milk-protein-allergy",
    "24": "general-anaesthetic-drugs",
    "240": "the-autonomic-nervous-system",
    "2400": "coagulation-abnormalities",
    "24001": "female-genital-mutilation-fgm",
    "2401": "development-of-the-lungs",
    "24013": "allergic-disorder-including-food-allergy",
    "24014": "infective-endocarditis",
    "24016": "septic-arthritis",
    "24022": "post-operative-poor-urine-output",
    "24023": "development-in-children",
    "24024": "wellens-syndrome",
    "24027": "cauda-equina",
    "24028": "esbl-producing-gram-negative-infections",
    "24029": "breathlessness-in-pregnancy",
    "24030": "moral-vs-legal-rights",
    "24033": "speculum-examination-in-pregnancy",
    "24035": "self-harm",
    "2404": "assessment-of-pain-in-a-surgical-patient",
    "24049": "acid-base-abnormality",
    "2405": "clinical-features-following-toxin-ingestion-in-the-emergency-setting",
    "24051": "complications-of-intensive-care-admission",
    "24053": "nephrotic-syndrome",
    "24054": "depression",
    "24056": "sudden-painless-visual-loss",
    "24057": "hiatus-hernia",
    "2406": "head-trauma",
    "24063": "osteoporosis-and-fragility-fractures",
    "24064": "self-harm",
    "24065": "sutures",
    "24068": "pterygium",
    "2407": "systemic-inflammatory-response-syndrome-sirs-and-sepsis",
    "24072": "duty-of-care-and-medical-negligence",
    "24073": "emergency-management-of-extradural-haemorrhage",
    "24077": "jaundice-in-pregnancy",
    "24078": "foot-fractures",
    "2408": "emergency-management-of-anaphylaxis",
    "24083": "venous-sinus-thrombosis",
    "24084": "chest-pain-in-pregnancy",
    "24085": "club-foot",
    "24086": "mallet-finger",
    "24088": "myalgic-encephalomyelitis-chronic-fatigue-syndrome",
    "2409": "tachyarrhythmias",
    "241": "types-of-agonists",
    "24100": "crohns-disease",
    "24101": "specific-side-effects-of-chemotherapy",
    "24107": "scleroderma-and-mixed-connective-tissue-disease",
    "24108": "meningitis",
    "24109": "syphilis",
    "2411": "emergency-management-of-aspirin-overdose-2",
    "24111": "rheumatoid-arthritis",
    "24117": "hyperthyroidism-2",
    "24119": "emergency-management-of-pulmonary-embolism",
    "24120": "acute-pericarditis",
    "24121": "advanced-life-support",
    "24122": "chronic-obstructive-pulmonary-disease-copd-2",
    "24124": "renal-cancer",
    "24127": "lung-cancer",
    "24128": "advanced-life-support",
    "24130": "cross-sectional-studies",
    "24132": "irritable-bowel-syndrome-ibs-2",
    "24133": "hiatus-hernia",
    "24135": "substance-use-disorder",
    "24139": "consent-and-capacity-in-children",
    "24140": "obstructive-sleep-apnoea",
    "24141": "influenza",
    "24142": "osteoarthritis",
    "24143": "female-genital-mutilation-fgm",
    "24144": "coeliac-disease",
    "24147": "acne-vulgaris",
    "24148": "clinical-audit-and-qi",
    "24149": "vaccines",
    "2415": "emergency-management-of-status-epilepticus",
    "24151": "systemic-lupus-erythematosus",
    "24156": "constipation-in-children",
    "24165": "pneumonia",
    "24168": "depression",
    "2417": "subarachnoid-haemorrhage",
    "24170": "keloid-scar",
    "24171": "acne-vulgaris",
    "24177": "case-reports-and-case-series",
    "24180": "hiatus-hernia",
    "24181": "necrotising-fasciitis",
    "24183": "sialadenitis",
    "24184": "mallet-finger",
    "24185": "pneumonia",
    "24188": "gastrointestinal-bleeding",
    "2419": "paediatric-basic-life-support",
    "24190": "raised-intracranial-pressure",
    "24191": "rubella",
    "24193": "rubella",
    "24195": "chronic-kidney-disease",
    "24196": "myocarditis",
    "242": "types-of-antagonists",
    "2420": "pericardial-disease",
    "24201": "gastrointestinal-perforation",
    "24202": "turner-syndrome",
    "24203": "ventricular-septal-defects",
    "24205": "patellar-tendinitis",
    "24206": "schizophrenia",
    "24209": "gastrointestinal-bleeding",
    "24210": "constipation",
    "24211": "malignant-pre-malignant-skin-lesions",
    "24212": "folliculitis-and-related-conditions",
    "24214": "zoonotic-infections-including-lyme-disease",
    "24216": "interstitial-lung-disease",
    "24219": "chronic-glaucoma",
    "24222": "endometriosis",
    "24225": "cellulitis",
    "24226": "venous-ulcers-2",
    "24228": "urinary-tract-calculi",
    "2423": "tricyclic-antidepressant-overdose",
    "24230": "acute-pancreatitis",
    "24238": "ischaemic-stroke",
    "2424": "non-invasive-ventilation",
    "24244": "fibromuscular-dysplasia",
    "2425": "vital-signs-in-paediatric-patients",
    "24251": "hyposplenism-splenectomy",
    "24252": "vertigo-and-dizziness",
    "24253": "pneumonia",
    "24259": "gastro-oesophageal-reflux-disease",
    "2426": "pneumothorax",
    "24260": "open-fractures",
    "24262": "chronic-glaucoma",
    "24263": "obstructive-sleep-apnoea",
    "24264": "non-hodgkin-lymphoma",
    "24266": "myalgic-encephalomyelitis-chronic-fatigue-syndrome",
    "24269": "urticaria",
    "24270": "rheumatoid-arthritis",
    "24271": "bias-in-research",
    "24272": "statistical-power",
    "24274": "cutaneous-fungal-infection",
    "24275": "statistical-concepts",
    "24278": "abscess",
    "24281": "sodium-disorders",
    "24282": "arginine-vasopressin-deficiency-resistance",
    "24290": "prostate-cancer",
    "24291": "aortic-valve-disease",
    "24293": "lichen-sclerosus",
    "24294": "complications-of-thyroid-surgery",
    "24297": "ulcerative-colitis",
    "24299": "peripheral-vascular-disease",
    "243": "types-of-antagonists",
    "24301": "allergic-disorder-including-food-allergy",
    "24302": "gallstones-and-biliary-colic",
    "24305": "hypothermia-2",
    "24306": "wernickes-encephalopathy",
    "24307": "iron-deficiency-anaemia",
    "24309": "ulcerative-colitis",
    "24310": "hepatitis",
    "24311": "cholangiocarcinoma",
    "24312": "cholangiocarcinoma",
    "24313": "gastro-oesophageal-reflux-disease",
    "24315": "lung-cancer",
    "24320": "meningococcal-infection",
    "24322": "cutaneous-warts",
    "24324": "calcium-disorders",
    "24325": "diabetic-neuropathy",
    "24328": "influenza",
    "24329": "emergency-management-of-pneumothorax",
    "24330": "hip-dislocation",
    "24331": "ischaemic-stroke",
    "24335": "stable-angina",
    "24336": "shock",
    "24338": "aids-defining-illnesses",
    "24339": "osteoarthritis",
    "24340": "neonatal-abstinence-syndrome",
    "24344": "irritable-bowel-syndrome-ibs-2",
    "24346": "breathlessness-in-pregnancy",
    "24348": "acne-vulgaris",
    "24349": "malignant-hyperthermia",
    "2435": "pain-management",
    "24351": "viral-gastroenteritis",
    "24352": "viral-gastroenteritis",
    "24353": "cutaneous-warts",
    "24354": "cutaneous-warts",
    "24356": "folliculitis",
    "24358": "postpartum-haemorrhage",
    "24360": "emergency-management-of-diabetic-ketoacidosis",
    "24361": "sepsis-in-pregnancy",
    "24363": "prematurity",
    "24364": "obstructive-sleep-apnoea",
    "24365": "ischaemic-stroke",
    "24367": "cutaneous-warts",
    "24368": "fibromuscular-dysplasia",
    "24369": "haemolytic-anaemia",
    "2437": "cluster-headaches",
    "24371": "urinary-tract-infection",
    "24373": "polyendocrine-metabolic-ovarian-syndrome",
    "24376": "muscular-dystrophies",
    "24377": "menopause-perimenopause",
    "24379": "hypomagnasaemia",
    "2438": "asthma",
    "24380": "hypomagnasaemia",
    "24381": "sodium-disorders",
    "24382": "hip-dislocation",
    "24383": "hip-dislocation",
    "24384": "emergency-management-of-tension-pneumothorax",
    "24385": "statistical-concepts",
    "24389": "type-2-diabetes",
    "24393": "raynauds-phenomenon",
    "24397": "multiple-sclerosis",
    "24399": "antipsychotics",
    "244": "types-of-antagonists",
    "24400": "wilsons-disease",
    "24401": "haemochromatosis",
    "24405": "diabetic-neuropathy",
    "24406": "adrenal-insufficiency-and-addisons-disease-2",
    "24409": "pituitary-tumours",
    "2441": "end-of-life-care-medications",
    "24412": "cranial-nerve-palsies-and-the-eye",
    "24417": "urinary-tract-calculi",
    "24419": "postpartum-haemorrhage",
    "2442": "low-back-pain-sciatica",
    "24421": "pneumonia",
    "24422": "respiratory-failure",
    "24423": "smoking-cessation",
    "24424": "endometriosis",
    "24427": "endometriosis",
    "24428": "adrenal-insufficiency-and-addisons-disease-2",
    "24429": "obesity",
    "24430": "induction-of-labour",
    "24433": "atopic-dermatitis-eczema",
    "24434": "chronic-heart-failure",
    "24435": "bipolar-affective-disorder",
    "24436": "pneumonia",
    "24437": "cirrhosis",
    "24438": "pneumonia",
    "2444": "epiglottitis",
    "24440": "congenital-adrenal-hyperplasia",
    "24441": "crohns-disease",
    "24442": "vitamin-b12-and-folate-deficiency",
    "24445": "scabies",
    "24446": "testicular-torsion",
    "24447": "haemorrhoids",
    "24448": "salivary-tumours",
    "24449": "ovarian-cancer",
    "2445": "medication-overuse-headaches",
    "24450": "urinary-incontinence",
    "24451": "multiple-sclerosis",
    "24452": "sensorineural-hearing-loss",
    "24453": "otitis-media-2",
    "24454": "ectopic-pregnancy",
    "24455": "ectopic-pregnancy",
    "24456": "oesophageal-cancer",
    "24457": "oesophageal-cancer",
    "24459": "ovarian-cancer",
    "24460": "vitamin-deficiency-syndromes",
    "24461": "tuberculosis",
    "24462": "tuberculosis",
    "24463": "tuberculosis",
    "2447": "management-of-head-trauma",
    "2449": "acute-kidney-injury",
    "245": "types-of-antagonists",
    "2450": "management-of-head-trauma",
    "2455": "perineal-tears",
    "2456": "postpartum-depression",
    "2459": "neonatal-herpes-simplex-virus-infection",
    "246": "statins",
    "2465": "bacterial-vaginosis",
    "2466": "breech-presentation",
    "2468": "epidural-anaesthesia",
    "2469": "epilepsy-in-pregnancy",
    "247": "statins",
    "2471": "group-b-streptococcus-infection",
    "2474": "downs-syndrome-screening",
    "2476": "hepatitis-b-in-pregnancy",
    "2479": "amniotic-fluid-embolism",
    "2480": "pre-labour-rupture-of-membranes-at-term",
    "2485": "postpartum-haemorrhage",
    "2486": "valid-consent",
    "2487": "inversion-of-the-uterus",
    "24874": "cervical-lymphadenopathy",
    "24875": "hypertension",
    "24876": "fractured-neck-of-femur",
    "24877": "thyroid-cancer",
    "24878": "thyroid-cancer",
    "24879": "subarachnoid-haemorrhage",
    "2488": "lithium-and-pregnancy",
    "24881": "malignant-melanoma",
    "24882": "anaemia",
    "24883": "diverticular-disease-and-diverticulitis",
    "24884": "urinary-tract-infection",
    "24885": "crystal-arthropathy",
    "24886": "otitis-media-2",
    "24887": "chronic-glaucoma",
    "24889": "adrenal-insufficiency-and-addisons-disease-2",
    "24890": "adrenal-insufficiency-and-addisons-disease-2",
    "24891": "head-and-neck-neoplasia",
    "24893": "smoking-cessation",
    "24894": "prediabetes",
    "24895": "vestibular-schwannoma",
    "249": "statins",
    "2490": "diabetes-in-pregnancy",
    "24905": "renal-replacement-therapy",
    "24906": "seronegative-spondyloarthropathies",
    "2491": "pre-eclampsia",
    "24911": "fibroadenoma-of-the-breast-2",
    "24913": "bipolar-affective-disorder",
    "24914": "epilepsy",
    "24918": "hoarseness",
    "24928": "chronic-obstructive-pulmonary-disease-copd-2",
    "24929": "croup",
    "2493": "genital-candidiasis",
    "24930": "ectopic-pregnancy",
    "24932": "tuberculosis",
    "2494": "cystic-fibrosis",
    "24947": "acute-stress-reaction",
    "24952": "myocarditis",
    "24956": "hyperthyroidism-2",
    "2496": "puerperal-mastitis",
    "24965": "attention-deficit-hyperactivity-disorder",
    "24966": "bradyarrhythmias",
    "24967": "congenital-varicella-zoster-virus",
    "24971": "acute-otitis-media-paediatrics-2",
    "24978": "postpartum-psychosis",
    "24995": "vestibular-schwannoma",
    "24996": "lithium",
    "24999": "chronic-pancreatitis",
    "250": "statins",
    "2500": "twin-to-twin-transfusion-syndrome",
    "25005": "acute-stress-reaction",
    "2501": "variceal-disease",
    "25012": "fibroadenoma-of-the-breast-2",
    "25025": "fibroids",
    "25027": "quinsy-peritonsillar-abscess",
    "25028": "acute-bronchitis",
    "25031": "miscarriage-2",
    "25037": "acute-coronary-syndrome",
    "25046": "postpartum-psychosis",
    "25049": "cirrhosis",
    "2505": "hepatitis",
    "25050": "ovarian-cysts",
    "2507": "primary-biliary-cholangitis",
    "25073": "cholesteatoma",
    "25075": "substance-use-disorder",
    "25079": "substance-use-disorder",
    "2508": "gastrointestinal-bleeding",
    "25086": "attention-deficit-hyperactivity-disorder",
    "25088": "benign-paroxysmal-positional-vertigo-bppv",
    "2509": "gastrointestinal-bleeding",
    "25097": "ectopic-pregnancy",
    "251": "statins",
    "2511": "achalasia",
    "25110": "cervical-screening-human-papillomavirus",
    "2512": "achalasia",
    "25122": "henoch-schonlein-purpura",
    "25124": "chronic-obstructive-pulmonary-disease-copd-2",
    "25129": "seronegative-spondyloarthropathies",
    "2513": "liver-failure",
    "25142": "antipsychotics",
    "25145": "quinsy-peritonsillar-abscess",
    "25157": "bronchiolitis",
    "25158": "infective-endocarditis",
    "25159": "vestibular-schwannoma",
    "2516": "haemochromatosis",
    "25162": "atrial-fibrillation",
    "25171": "acute-lymphoblastic-leukaemia-in-children",
    "25173": "necrotising-enterocolitis",
    "2518": "alcohol-withdrawal",
    "25180": "pleural-effusion",
    "25181": "schizophrenia",
    "25184": "antipsychotics",
    "2519": "ascites-including-spontaneous-bacterial-peritonitis",
    "25194": "obstructive-sleep-apnoea",
    "252": "phases-of-clinical-trials",
    "2520": "ascites-including-spontaneous-bacterial-peritonitis",
    "25207": "diabetic-neuropathy",
    "2522": "ulcerative-colitis",
    "25223": "acute-kidney-injury",
    "25227": "benign-paroxysmal-positional-vertigo-bppv",
    "2523": "ulcerative-colitis",
    "25246": "cardiac-catheterisation-and-pci",
    "25248": "schizophrenia",
    "25249": "syncope-and-cardiac-syncope",
    "25250": "rhesus-isoimmunisation",
    "25251": "antipsychotics",
    "25259": "wernicke-encephalopathy-wernicke-korsakoff-syndrome",
    "2526": "oesophageal-cancer",
    "25262": "atrial-fibrillation",
    "25263": "right-heart-valve-disease",
    "2527": "gastro-oesophageal-reflux-disease",
    "25271": "febrile-convulsions",
    "25272": "menopause-perimenopause",
    "25274": "breast-cysts",
    "2528": "pharyngeal-pouch",
    "25281": "antipsychotics",
    "25283": "acute-kidney-injury",
    "25284": "medically-unexplained-symptoms",
    "25288": "necrotising-enterocolitis",
    "2529": "liver-failure",
    "25292": "aortic-aneurysm",
    "25297": "schizophrenia",
    "253": "phases-of-clinical-trials",
    "2530": "vitamin-deficiency-syndromes",
    "2531": "crohns-disease",
    "25313": "tuberculosis",
    "25320": "chronic-obstructive-pulmonary-disease-copd-2",
    "25326": "medically-unexplained-symptoms",
    "2534": "liver-failure",
    "25349": "primary-essential-hypertension-2",
    "25351": "personality-disorder",
    "25359": "wernicke-encephalopathy-wernicke-korsakoff-syndrome",
    "25374": "lactational-breast-abscess",
    "25378": "alcohol-related-liver-disease",
    "2538": "variceal-disease",
    "25380": "pneumonia",
    "25381": "medically-unexplained-symptoms",
    "25383": "chronic-kidney-disease",
    "2539": "ulcerative-colitis",
    "25390": "obsessive-compulsive-disorder",
    "25392": "aortic-valve-disease",
    "254": "confidence-intervals",
    "25405": "aortic-aneurysm",
    "2541": "irritable-bowel-syndrome-ibs-2",
    "25413": "bladder-cancer",
    "2542": "ulcerative-colitis",
    "25440": "chronic-obstructive-pulmonary-disease-copd-2",
    "25443": "substance-use-disorder",
    "25445": "cushings-syndrome",
    "25448": "schizophrenia",
    "2545": "liver-failure",
    "25453": "pneumonia",
    "25454": "hyperthyroidism-2",
    "25459": "wernicke-encephalopathy-wernicke-korsakoff-syndrome",
    "25465": "acute-kidney-injury",
    "25481": "substance-use-disorder",
    "25484": "medically-unexplained-symptoms",
    "25497": "obsessive-compulsive-disorder",
    "25503": "respiratory-failure",
    "2551": "gastroenteritis",
    "2552": "schizophrenia",
    "25523": "chronic-kidney-disease",
    "25526": "risk-assessment-in-attempted-suicide",
    "25532": "sialadenitis",
    "25541": "antidepressants",
    "25546": "lung-cancer",
    "25548": "eating-disorders",
    "25549": "primary-essential-hypertension-2",
    "25558": "pulmonary-embolism",
    "25569": "antipsychotics",
    "25573": "necrotising-enterocolitis",
    "25580": "pneumonia",
    "256": "confidence-intervals",
    "25604": "risk-assessment-in-attempted-suicide",
    "2561": "attention-deficit-hyperactivity-disorder",
    "25620": "lung-cancer",
    "25624": "pneumonia",
    "2563": "antipsychotics",
    "2564": "schizophrenia",
    "25649": "pulmonary-embolism",
    "2565": "alcohol-withdrawal",
    "25651": "antidepressants",
    "25652": "oesophageal-cancer",
    "25679": "cruciate-ligament-injuries",
    "25681": "acute-kidney-injury",
    "2569": "eating-disorders",
    "25691": "acute-stress-reaction",
    "25699": "chronic-heart-failure",
    "25702": "breast-cancer",
    "25703": "acute-stress-reaction",
    "25716": "attention-deficit-hyperactivity-disorder",
    "25719": "aortic-dissection",
    "25727": "cystic-fibrosis",
    "2573": "eating-disorders",
    "2574": "postpartum-depression",
    "2575": "psychotic-disorder",
    "25751": "depression",
    "25753": "lung-cancer",
    "2576": "bipolar-affective-disorder",
    "25767": "diabetic-neuropathy",
    "2577": "bipolar-affective-disorder",
    "25770": "chronic-obstructive-pulmonary-disease-copd-2",
    "25790": "psychotic-disorder",
    "258": "risk-and-number-needed-to-treat",
    "2581": "down-syndrome",
    "25812": "descriptive-psychopathology-and-thought-disorder",
    "25824": "pneumothorax",
    "2583": "postpartum-psychosis",
    "25841": "depression",
    "2585": "substance-use-disorder",
    "25851": "psychotic-disorder",
    "25859": "breast-cancer",
    "2586": "substance-use-disorder",
    "2587": "substance-use-disorder",
    "25883": "alcohol-related-liver-disease",
    "25890": "antipsychotics",
    "25891": "acute-stress-reaction",
    "259": "risk-and-number-needed-to-treat",
    "2592": "encephalitis",
    "26": "carbamazepine",
    "260": "statistical-concepts",
    "2600": "dementias",
    "2602": "osteoarthritis",
    "2609": "scleroderma-and-mixed-connective-tissue-disease",
    "261": "confidence-intervals",
    "2614": "low-back-pain-sciatica",
    "2617": "low-back-pain-sciatica",
    "2618": "low-back-pain-sciatica",
    "2621": "crystal-arthropathy",
    "2623": "raynauds-phenomenon",
    "2624": "polymyositis-dermatomyositis",
    "2625": "systemic-lupus-erythematosus",
    "2626": "giant-cell-arteritis",
    "2628": "crystal-arthropathy",
    "2632": "rheumatoid-arthritis",
    "2634": "crystal-arthropathy",
    "2636": "behcets-disease",
    "2639": "polymyositis-dermatomyositis",
    "2643": "low-back-pain-sciatica",
    "2644": "side-effects-of-drugs-used-to-treat-rheumatoid-arthritis",
    "2647": "crystal-arthropathy",
    "2648": "crystal-arthropathy",
    "2649": "crystal-arthropathy",
    "2650": "systemic-lupus-erythematosus",
    "2652": "hypermobility-syndrome",
    "2653": "trimethoprim-and-renal-function",
    "2655": "chronic-heart-failure",
    "2656": "orthostatic-postural-hypotension",
    "2657": "benign-prostatic-hyperplasia",
    "2658": "delirium",
    "2661": "dementias",
    "2662": "iatrogenic-diarrhoea-and-constipation",
    "2663": "orthostatic-postural-hypotension",
    "2666": "sodium-disorders",
    "2669": "myelofibrosis",
    "2671": "atrial-fibrillation",
    "2675": "pneumonia",
    "2677": "opioid-toxicity",
    "2678": "seizure-threshold-lowering-drugs",
    "2680": "aortic-valve-disease",
    "2682": "osteoporosis-and-fragility-fractures",
    "2683": "osteoporosis-and-fragility-fractures",
    "2688": "parkinsonism-including-parkinson-disease",
    "2692": "acid-base-abnormality",
    "2694": "sodium-disorders",
    "270": "anti-emetics",
    "2704": "potassium-disorders",
    "2705": "potassium-disorders",
    "271": "prostate-cancer",
    "2711": "calcium",
    "2714": "hypomagnasaemia",
    "2717": "hypophosphataemia",
    "2719": "troponin",
    "272": "coagulation-abnormalities",
    "2721": "calcium-disorders",
    "2729": "glomerular-filtration-rate",
    "2731": "potassium-disorders",
    "2732": "intravenous-fluid-resuscitation",
    "2736": "acute-intermittent-porphyria",
    "2737": "acute-intermittent-porphyria",
    "2739": "osteoporosis-and-fragility-fractures",
    "2740": "adrenal-insufficiency-and-addisons-disease-2",
    "2742": "adrenal-insufficiency-and-addisons-disease-2",
    "2747": "patterns-of-thyroid-disease",
    "2748": "amiodarone-and-side-effects",
    "2750": "type-2-diabetes",
    "2751": "type-2-diabetes",
    "2760": "phaeochromocytoma",
    "2762": "diabetes-in-pregnancy",
    "2765": "acromegaly",
    "2766": "acromegaly",
    "2767": "premature-ovarian-insufficiency",
    "2769": "galactorrhoea",
    "2772": "arginine-vasopressin-deficiency-resistance",
    "2777": "osteoarthritis",
    "2780": "low-back-pain-sciatica",
    "2781": "crystal-arthropathy",
    "279": "warfarin",
    "2791": "crystal-arthropathy",
    "2795": "rheumatoid-arthritis",
    "2797": "rheumatoid-arthritis",
    "2798": "rheumatoid-arthritis",
    "2799": "rheumatoid-arthritis",
    "280": "aspirin",
    "2802": "calcium-pyrophosphate-deposition-disease",
    "2803": "systemic-lupus-erythematosus",
    "2806": "antiphospholipid-syndrome",
    "2808": "giant-cell-arteritis",
    "2809": "giant-cell-arteritis",
    "281": "coagulation-cascade-and-fibrinolytic-pathway",
    "2811": "scleroderma-and-mixed-connective-tissue-disease",
    "2812": "scleroderma-and-mixed-connective-tissue-disease",
    "2814": "sjogren-syndrome",
    "2815": "polymyositis-dermatomyositis",
    "2817": "polymyositis-dermatomyositis",
    "2819": "systemic-lupus-erythematosus",
    "2826": "brown-sequard-syndrome",
    "2827": "anterior-spinal-artery-infarct",
    "2828": "multiple-sclerosis",
    "2833": "syncope-and-cardiac-syncope",
    "2835": "ischaemic-stroke",
    "2837": "encephalitis",
    "2838": "ischaemic-stroke",
    "284": "insulin",
    "2841": "the-glasgow-coma-scale",
    "2842": "space-occupying-lesions",
    "2843": "motor-neurone-disease",
    "2845": "peripheral-neuropathy",
    "2846": "lung-cancer",
    "2848": "dystonia",
    "2853": "epilepsy",
    "2856": "giant-cell-arteritis",
    "2857": "jugular-foramen-syndrome",
    "286": "biguanides",
    "2864": "dementias",
    "2866": "parkinsonism-including-parkinson-disease",
    "2867": "polymyositis-dermatomyositis",
    "2868": "hypothyroidism",
    "287": "sulfonylureas",
    "2870": "ischaemic-stroke",
    "2871": "dermatomes",
    "2876": "giardiasis",
    "2877": "coeliac-disease",
    "288": "sulfonylureas",
    "2881": "peptic-ulcer-disease-2",
    "2882": "helicobacter-pylori",
    "2884": "jaundice",
    "2885": "gallstones-and-biliary-colic",
    "2886": "jaundice",
    "2888": "cirrhosis",
    "2891": "gastrointestinal-bleeding",
    "2899": "helicobacter-pylori",
    "290": "glp-1-agonists",
    "2900": "helicobacter-pylori",
    "2903": "mucosa-associated-lymphoid-tissue-malt-lymphoma",
    "2907": "peptic-ulcer-disease-2",
    "2908": "peptic-ulcer-disease-2",
    "2909": "peptic-ulcer-disease-2",
    "2910": "dysphagia",
    "2911": "hiatus-hernia",
    "2912": "hiatus-hernia",
    "2913": "hiatus-hernia",
    "2915": "gastroenteritis",
    "2916": "gastroenteritis",
    "2917": "oesophageal-cancer",
    "2918": "dysphagia",
    "2924": "leprosy",
    "2925": "streptococcal-sore-throat",
    "2927": "pseudomonas",
    "2929": "gastroenteritis",
    "2930": "vancomycin-resistant-enterococcus",
    "2932": "coagulase-negative-staphylococcus",
    "2934": "meningitis",
    "294": "oncogenesis-oncogenes-and-mismatch-repair-genes",
    "2942": "mumps",
    "2944": "staphylococcal-scalded-skin-syndrome",
    "2946": "pneumonia",
    "2947": "pneumonia",
    "2948": "pneumonia",
    "2949": "pneumocystis-pneumonia",
    "295": "oncogenesis-oncogenes-and-mismatch-repair-genes",
    "2952": "whooping-cough",
    "2955": "osteomyelitis",
    "2956": "osteomyelitis",
    "2957": "septic-arthritis",
    "2960": "sepsis",
    "2961": "esbl-producing-gram-negative-infections",
    "2962": "tuberculosis",
    "2963": "abnormal-urinalysis",
    "2966": "hepatitis-viruses",
    "2967": "hepatitis-viruses",
    "297": "molecular-basis-of-single-gene-disorders",
    "2973": "bradyarrhythmias",
    "2974": "bradyarrhythmias",
    "2975": "aortic-dissection",
    "2978": "cardiomyopathy",
    "2980": "acute-coronary-syndrome",
    "2981": "brugada-syndrome",
    "2982": "brugada-syndrome",
    "2983": "bradyarrhythmias",
    "2984": "bradyarrhythmias",
    "2985": "bradyarrhythmias",
    "2988": "turner-syndrome",
    "299": "tumour-suppressor-genes-and-inherited-family-cancer-syndromes",
    "2990": "pulmonary-hypertension",
    "2996": "aortic-valve-disease",
    "2997": "chronic-heart-failure",
    "2998": "chronic-heart-failure",
    "2999": "chronic-heart-failure",
    "3000": "chronic-heart-failure",
    "3002": "stable-angina",
    "3003": "stable-angina",
    "3005": "stable-angina",
    "3006": "stable-angina",
    "3007": "stable-angina",
    "3008": "stable-angina",
    "3010": "acute-coronary-syndrome",
    "3011": "acute-coronary-syndrome",
    "3012": "acute-coronary-syndrome",
    "3014": "chronic-obstructive-pulmonary-disease-copd-2",
    "3019": "oral-lesions",
    "302": "tumour-suppressor-genes-and-inherited-family-cancer-syndromes",
    "3020": "oral-lesions",
    "3021": "dysphagia",
    "3022": "anti-emetics",
    "3023": "gastrointestinal-bleeding",
    "3025": "whipples-disease",
    "3026": "carcinoid-tumours",
    "3027": "jaundice",
    "3028": "jaundice",
    "3029": "gastric-cancer",
    "3030": "haemochromatosis",
    "3036": "paracetamol-overdose-2",
    "3037": "cytochrome-p450-enzymes",
    "3038": "oesophagitis",
    "3040": "gastroparesis",
    "3041": "ulcerative-colitis",
    "3042": "ulcerative-colitis",
    "3044": "gastroenteritis",
    "3045": "cystic-fibrosis",
    "3052": "crohns-disease",
    "3053": "diverticular-disease-and-diverticulitis",
    "3054": "achalasia",
    "3055": "acute-pancreatitis",
    "3062": "iatrogenic-diarrhoea-and-constipation",
    "3064": "gastroenteritis",
    "3065": "oesophageal-cancer",
    "3070": "epilepsy",
    "3074": "meralgia-paresthetica",
    "3079": "space-occupying-lesions",
    "3081": "brown-sequard-syndrome",
    "3083": "temporal-lobe-epilepsy",
    "3084": "wernickes-encephalopathy",
    "3087": "essential-tremor",
    "3091": "multiple-sclerosis",
    "3094": "pancreatic-cancer",
    "3097": "clostridium-difficile-2",
    "310": "immunoglobulins",
    "3100": "cirrhosis",
    "3102": "liver-failure",
    "311": "monoclonal-antibodies",
    "3110": "gilberts-syndrome",
    "3111": "crohns-disease",
    "3112": "ulcerative-colitis",
    "3113": "cirrhosis",
    "3118": "crohns-disease",
    "312": "monoclonal-antibodies",
    "3120": "ischaemic-stroke",
    "3121": "pneumothorax",
    "3123": "subarachnoid-haemorrhage",
    "3130": "joint-dislocation-subluxation",
    "3132": "boxers-fracture",
    "3135": "gallstones-and-biliary-colic",
    "3136": "hiatus-hernia",
    "3138": "pleural-effusion",
    "3144": "emergency-management-of-pneumothorax",
    "3145": "brain-abscess",
    "315": "molecular-basis-of-single-gene-disorders",
    "3155": "sickle-cell-disease",
    "3166": "narrow-complex-tachycardias",
    "3167": "narrow-complex-tachycardias",
    "3168": "atrial-fibrillation",
    "3169": "narrow-complex-tachycardias",
    "3170": "narrow-complex-tachycardias",
    "3171": "narrow-complex-tachycardias",
    "3172": "broad-complex-tachycardias",
    "3173": "tachyarrhythmias",
    "3175": "broad-complex-tachycardias",
    "3177": "bradyarrhythmias",
    "3178": "bradyarrhythmias",
    "3179": "bradyarrhythmias",
    "318": "b-and-t-lymphocytes",
    "3180": "treatment-of-bradycardia-with-adverse-features",
    "3182": "bradyarrhythmias",
    "3183": "bradyarrhythmias",
    "3184": "bradyarrhythmias",
    "3185": "bradyarrhythmias",
    "3187": "acute-coronary-syndrome",
    "3189": "acute-coronary-syndrome",
    "3194": "infective-endocarditis",
    "3195": "wolff-parkinson-white-syndrome",
    "3196": "advanced-life-support",
    "3197": "management-of-pulseless-electrical-activity",
    "3198": "aortic-valve-disease",
    "3199": "bundle-branch-block",
    "3200": "acute-pericarditis",
    "3201": "ecg-changes-in-hyperkalaemia",
    "3202": "cardiac-pacing",
    "3203": "chronic-obstructive-pulmonary-disease-copd-2",
    "3205": "acute-coronary-syndrome",
    "3207": "acute-coronary-syndrome",
    "3208": "acute-coronary-syndrome",
    "3210": "acute-coronary-syndrome",
    "3212": "atrial-fibrillation",
    "3220": "cervical-cancer",
    "3223": "atrial-fibrillation",
    "3224": "atrial-fibrillation",
    "3225": "hypercholesterolaemia",
    "3230": "emergency-management-of-anaphylaxis",
    "3233": "pneumonia",
    "3238": "childhood-cancer",
    "3239": "death-confirmation",
    "3240": "sickle-cell-disease",
    "3251": "cellulitis-and-erysipelas",
    "3252": "acute-lymphoblastic-leukaemia-all",
    "3254": "development-in-children",
    "3256": "development-in-children",
    "3257": "development-in-children",
    "3258": "factors-affecting-foetal-growth",
    "3259": "breastfeeding",
    "326": "protein-structure",
    "3264": "acute-lymphoblastic-leukaemia-in-children",
    "3268": "pharyngitis-tonsillitis",
    "3269": "acute-otitis-media-paediatrics-2",
    "327": "protein-structure",
    "3270": "epiglottitis",
    "3271": "whooping-cough",
    "3272": "neonatal-surgical-emergencies",
    "3274": "trisomy-disorders",
    "3277": "precocious-puberty",
    "328": "protein-structure",
    "3280": "sickle-cell-disease",
    "3286": "gastro-oesophageal-reflux-in-children",
    "3287": "duodenal-atresia",
    "3288": "fluid-prescription-in-children",
    "329": "protein-structure",
    "3290": "minimal-change-disease",
    "3296": "bone-tumours",
    "3300": "wolff-parkinson-white-syndrome",
    "3304": "ischaemic-stroke",
    "3305": "ischaemic-stroke",
    "3307": "stroke-and-tia",
    "3309": "parkinson-plus-syndromes",
    "331": "protein-structure",
    "3310": "parkinson-plus-syndromes",
    "3311": "parkinson-plus-syndromes",
    "3317": "vertigo-and-dizziness",
    "332": "protein-structure",
    "3324": "subarachnoid-haemorrhage",
    "3325": "subdural-haemorrhage",
    "3326": "extradural-haemorrhage",
    "333": "protein-structure",
    "3332": "meningitis",
    "3339": "meningitis",
    "334": "bone-extracellular-matrix",
    "335": "bone-extracellular-matrix",
    "3354": "sepsis-in-children",
    "3355": "sepsis-in-children",
    "336": "bone-extracellular-matrix",
    "3360": "asthma-in-children",
    "3362": "asthma-in-children",
    "3363": "asthma-in-children",
    "3365": "acute-asthma-in-children",
    "3368": "acute-asthma-in-children",
    "3369": "acute-asthma-in-children",
    "3372": "meningococcal-infection",
    "3374": "meningococcal-infection",
    "3376": "meningococcal-infection",
    "3377": "paediatric-basic-life-support",
    "3378": "paediatric-basic-life-support",
    "3379": "paediatric-basic-life-support",
    "3381": "paediatric-basic-life-support",
    "3382": "rashes-in-children",
    "3387": "rashes-in-children",
    "3388": "rashes-in-children",
    "3389": "rashes-in-children",
    "339": "bone-composition",
    "3390": "rashes-in-children",
    "3395": "rashes-in-children",
    "3396": "rashes-in-children",
    "3397": "rashes-in-children",
    "3401": "rashes-in-children",
    "3402": "rashes-in-children",
    "3403": "side-effects-of-drugs-used-to-treat-rheumatoid-arthritis",
    "3406": "crystal-arthropathy",
    "3409": "polyarteritis-nodosa",
    "341": "pagets-disease-of-the-bone",
    "3410": "low-back-pain-sciatica",
    "342": "pagets-disease-of-the-bone",
    "3420": "polymyositis-dermatomyositis",
    "3424": "mental-capacity-act-mca-2005",
    "3429": "giant-cell-arteritis",
    "3431": "systemic-lupus-erythematosus",
    "3435": "rheumatoid-arthritis",
    "3440": "side-effects-of-drugs-used-to-treat-rheumatoid-arthritis",
    "3442": "giant-cell-arteritis",
    "3446": "intra-ocular-foreign-body",
    "3450": "conjunctivitis",
    "3451": "conjunctivitis",
    "3453": "central-retinal-artery-occlusion",
    "3454": "chronic-glaucoma",
    "3459": "ocular-tumours",
    "3460": "graves-disease",
    "3461": "graves-disease",
    "3465": "giant-cell-arteritis",
    "3466": "giant-cell-arteritis",
    "3468": "endophthalmitis",
    "3469": "acute-glaucoma",
    "3470": "acute-glaucoma",
    "3471": "acute-glaucoma",
    "3472": "chronic-glaucoma",
    "3475": "multiple-sclerosis",
    "3476": "multiple-sclerosis",
    "348": "pagets-disease-of-the-bone",
    "3487": "molluscum-contagiosum",
    "3488": "topical-steroids-in-ophthalmology",
    "349": "pagets-disease-of-the-bone",
    "3492": "basal-cell-carcinoma-of-the-eyelid",
    "3497": "complications-post-urinary-retention",
    "350": "pagets-disease-of-the-bone",
    "3501": "aortic-dissection",
    "3502": "breast-cancer",
    "3505": "breast-cancer",
    "3506": "breast-cancer",
    "351": "monosynaptic-and-polysynaptic-reflex-arcs",
    "3516": "infective-endocarditis",
    "3518": "treatment-of-bradycardia-with-adverse-features",
    "3519": "emergency-management-of-diabetic-ketoacidosis",
    "352": "monosynaptic-and-polysynaptic-reflex-arcs",
    "3522": "emergency-management-of-addisonian-crisis",
    "3523": "emergency-management-of-acute-pulmonary-oedema",
    "3524": "pneumonia",
    "3525": "emergency-management-of-status-epilepticus",
    "3526": "emergency-management-of-anaphylaxis",
    "3528": "variceal-disease",
    "3532": "emergency-management-of-status-epilepticus",
    "3533": "emergency-management-of-pulmonary-embolism",
    "3534": "management-of-head-trauma",
    "3535": "emergency-management-of-hyperosmolar-hyperglycaemic-state-hhs",
    "3539": "advanced-life-support",
    "354": "pagets-disease-of-the-bone",
    "3541": "emergency-management-of-pneumothorax",
    "3543": "ischaemic-stroke",
    "3546": "emergency-management-of-atrial-fibrillation",
    "3548": "calcium-disorders",
    "3552": "ectopic-pregnancy",
    "3553": "acute-pancreatitis",
    "3555": "anastomotic-leak",
    "3558": "hepatitis-viruses",
    "3559": "encephalitis",
    "356": "pagets-disease-of-the-bone",
    "3563": "refeeding-syndrome",
    "3566": "achalasia",
    "3567": "intestinal-obstruction-and-ileus",
    "3574": "ulcerative-colitis",
    "3575": "acute-cholangitis",
    "3577": "renal-stones-and-renal-colic",
    "3578": "renal-stones-and-renal-colic",
    "3580": "testicular-torsion",
    "3582": "testicular-cancer",
    "3583": "renal-stones-and-renal-colic",
    "3584": "renal-stones-and-renal-colic",
    "3587": "hydrocoele-varicocele-epididymal-cyst",
    "3590": "acute-pancreatitis",
    "3591": "acute-coronary-syndrome",
    "3593": "diverticular-disease-and-diverticulitis",
    "3609": "ischaemic-stroke",
    "3610": "infectious-colitis-clostridioides-difficile",
    "3615": "asthma",
    "3616": "acute-respiratory-distress-syndrome",
    "3618": "acute-tubular-necrosis",
    "3623": "extradural-haemorrhage",
    "3628": "childhood-cancer",
    "363": "pagets-disease-of-the-bone",
    "3630": "brain-tumours",
    "3634": "colorectal-cancer",
    "3638": "crystal-arthropathy",
    "3639": "rheumatoid-arthritis",
    "364": "pagets-disease-of-the-bone",
    "3656": "osteoarthritis",
    "3657": "osteoarthritis",
    "3662": "chronic-heart-failure",
    "3665": "chronic-heart-failure",
    "3666": "ischaemic-stroke",
    "3668": "phaeochromocytoma",
    "3669": "primary-essential-hypertension-2",
    "3670": "primary-essential-hypertension-2",
    "3672": "rheumatic-fever",
    "3677": "chronic-heart-failure",
    "3678": "acute-coronary-syndrome",
    "3680": "mitral-valve-disease",
    "3684": "aortic-valve-disease",
    "3685": "aortic-valve-disease",
    "3689": "aortic-valve-disease",
    "3690": "pulmonary-stenosis",
    "3695": "infective-endocarditis",
    "3696": "infective-endocarditis",
    "37": "zero-order-kinetics",
    "3706": "acute-pericarditis",
    "3707": "acute-coronary-syndrome",
    "3708": "acute-pericarditis",
    "371": "muscle-physiology",
    "3710": "cardiac-catheterisation-and-pci",
    "3716": "prostate-cancer",
    "3718": "prostate-cancer",
    "372": "suxamethonium",
    "3721": "bladder-cancer",
    "3727": "renal-cancer",
    "3728": "renal-cancer",
    "3729": "lower-urinary-tract-symptoms-luts",
    "3733": "urinary-retention-obstructive-uropathy",
    "3738": "renal-stones-and-renal-colic",
    "374": "suxamethonium",
    "3741": "renal-stones-and-renal-colic",
    "3743": "renal-stones-and-renal-colic",
    "3744": "haematuria",
    "3747": "types-of-urinary-incontinence",
    "3748": "types-of-urinary-incontinence",
    "3749": "types-of-urinary-incontinence",
    "3754": "management-of-head-trauma",
    "3756": "nasal-trauma",
    "3757": "epistaxis",
    "3758": "foreign-body-in-the-nose",
    "3759": "down-syndrome",
    "3760": "nasopharyngeal-carcinoma",
    "3761": "benign-paroxysmal-positional-vertigo-bppv",
    "3762": "anatomy-of-the-ear",
    "3764": "conductive-hearing-loss",
    "3766": "otitis-media-2",
    "377": "molecular-basis-of-single-gene-disorders",
    "3772": "otitis-media-2",
    "3774": "management-of-head-trauma",
    "3776": "cholesteatoma",
    "3778": "acute-otitis-media-paediatrics-2",
    "378": "properties-of-golgi-tendon-organs-and-muscle-spindles",
    "3782": "ingested-foreign-body",
    "3783": "acute-tonsillitis",
    "3784": "acute-tonsillitis",
    "3787": "cervical-lymphadenopathy",
    "3789": "head-and-neck-neoplasia",
    "379": "properties-of-golgi-tendon-organs-and-muscle-spindles",
    "3790": "head-and-neck-neoplasia",
    "3792": "hoarseness",
    "3795": "chronic-sinusitis-and-nasal-polyps-2",
    "3798": "adenoidectomy",
    "3799": "malignant-pre-malignant-skin-lesions",
    "38": "distribution-and-measurement-of-body-fluids",
    "380": "properties-of-golgi-tendon-organs-and-muscle-spindles",
    "3803": "atopic-dermatitis-eczema",
    "3804": "psoriasis",
    "3805": "psoriasis",
    "3807": "cutaneous-considerations-of-venous-and-arterial-ulcers",
    "381": "monosynaptic-and-polysynaptic-reflex-arcs",
    "3810": "haemangioma",
    "3814": "zoonotic-infections-including-lyme-disease",
    "3815": "molluscum-contagiosum",
    "3816": "acne-vulgaris",
    "382": "alpha-gamma-motor-neuron-co-activation",
    "3820": "cellulitis",
    "3821": "intertrigo",
    "3826": "pemphigus-and-pemphigoid",
    "383": "monosynaptic-and-polysynaptic-reflex-arcs",
    "3830": "psoriasis",
    "3834": "stevens-johnson-syndrome-toxic-epidermal-necrolysis",
    "3837": "rashes-in-children",
    "384": "renshaw-cells",
    "3843": "polymyositis-dermatomyositis",
    "385": "descending-motor-tracts",
    "3855": "infective-endocarditis",
    "3856": "pneumonia",
    "3859": "pneumocystis-pneumonia",
    "386": "descending-motor-tracts",
    "3862": "abnormal-urinalysis",
    "3863": "coagulase-negative-staphylococcus",
    "3864": "rheumatic-fever",
    "3866": "tuberculosis",
    "3868": "giardiasis",
    "3869": "clostridium-difficile-2",
    "3871": "infective-endocarditis",
    "3874": "coagulase-negative-staphylococcus",
    "3875": "gastroenteritis",
    "3878": "hepatitis-viruses",
    "388": "motor-regions-of-the-brain",
    "3880": "tuberculosis",
    "3881": "potassium-disorders",
    "3882": "bacterial-vaginosis",
    "3884": "tuberculosis",
    "3885": "coagulation-cascade-and-fibrinolytic-pathway",
    "3886": "jaundice",
    "3887": "post-streptococcal-glomerulonephritis",
    "3889": "mumps",
    "389": "the-cerebellum",
    "3890": "achilles-tendonitis-and-rupture",
    "3894": "leprosy",
    "3898": "ophthalmia-neonatorum",
    "3899": "supracondylar-fractures-of-the-humerus",
    "390": "the-cerebellum",
    "3903": "scaphoid-fractures",
    "3906": "meniscal-tear",
    "3907": "ottawa-ankle-rules",
    "391": "the-cerebellum",
    "392": "the-cerebellum",
    "3925": "fractured-neck-of-femur",
    "3926": "long-thoracic-nerve-damage",
    "3927": "achilles-tendonitis-and-rupture",
    "3929": "fractured-neck-of-femur",
    "393": "the-cerebellum",
    "3930": "septic-arthritis",
    "3933": "distal-forearm-fractures",
    "3934": "osteomyelitis",
    "3936": "fat-embolism",
    "3937": "metastatic-spinal-cord-compression",
    "3938": "brachial-plexus-injuries",
    "394": "the-cerebellum",
    "3943": "tibial-shaft-fractures",
    "3947": "fractured-neck-of-femur",
    "3949": "acute-glaucoma",
    "395": "the-cerebellum",
    "3956": "diplopia-and-cn-palsies",
    "3957": "ischaemic-stroke",
    "396": "the-cerebellum",
    "3960": "orbital-blow-out-fracture",
    "3961": "styes-and-chalazions",
    "3969": "ischaemic-optic-neuropathy",
    "397": "the-cerebellum",
    "3970": "herpes-zoster-ophthalmicus",
    "3971": "infective-keratitis",
    "3973": "conjunctivitis",
    "3975": "acute-glaucoma",
    "3976": "differentials-of-red-eye",
    "3979": "molluscum-contagiosum",
    "398": "basal-ganglia-circuits",
    "3980": "herpes-zoster-ophthalmicus",
    "3981": "orbital-and-preseptal-cellulitis",
    "3983": "graves-disease",
    "3985": "sudden-painless-visual-loss",
    "3986": "chronic-glaucoma",
    "3990": "bells-palsy",
    "3994": "optic-neuritis",
    "3996": "papilloedema",
    "4001": "the-autonomic-nervous-system",
    "4003": "type-2-diabetes",
    "4006": "type-2-diabetes",
    "4008": "diabetic-neuropathy",
    "4017": "patterns-of-thyroid-disease",
    "4018": "patterns-of-thyroid-disease",
    "4019": "hyperthyroidism-2",
    "402": "basal-ganglia-circuits",
    "4021": "patterns-of-thyroid-disease",
    "4027": "hyperparathyroidism-2",
    "4030": "phaeochromocytoma",
    "4033": "hyperaldosteronism-and-conns-syndrome-2",
    "4034": "adrenal-insufficiency-and-addisons-disease-2",
    "4042": "carcinoid-tumours",
    "4045": "hypoglycaemia",
    "405": "basal-ganglia-circuits",
    "4054": "alpha-1-antitrypsin-deficiency",
    "4055": "asthma",
    "4056": "chronic-obstructive-pulmonary-disease-copd-2",
    "4057": "pulmonary-embolism",
    "4058": "pneumothorax",
    "406": "lower-motor-neuron-lesions",
    "4060": "lung-cancer",
    "4062": "chronic-obstructive-pulmonary-disease-copd-2",
    "4064": "interstitial-lung-disease",
    "4066": "pneumocystis-pneumonia",
    "4069": "lung-cancer",
    "407": "upper-motor-neuron-lesions",
    "4070": "pneumonia",
    "4071": "pneumonia",
    "4073": "pneumonia",
    "4076": "interstitial-lung-disease",
    "4077": "pneumothorax",
    "4080": "tuberculosis",
    "4081": "bronchiectasis",
    "4082": "chronic-obstructive-pulmonary-disease-copd-2",
    "4086": "granulomatosis-with-polyangiitis-wegeners-granulomatosis",
    "4087": "pulmonary-hypertension",
    "4088": "pleural-effusion",
    "4089": "pulmonary-embolism",
    "409": "properties-of-sensory-mechanoreceptors",
    "4096": "aortic-aneurysm",
    "4098": "carotid-artery-stenosis",
    "4099": "peripheral-vascular-disease",
    "410": "properties-of-sensory-mechanoreceptors",
    "4100": "carotid-artery-stenosis",
    "4101": "arterial-thrombosis-embolism",
    "4102": "venous-insufficiency-varicose-veins",
    "4103": "peripheral-vascular-disease",
    "4105": "venous-insufficiency-varicose-veins",
    "4108": "cholecystitis",
    "4109": "intestinal-obstruction-and-ileus",
    "411": "properties-of-sensory-mechanoreceptors",
    "4113": "colorectal-cancer",
    "4115": "diverticular-disease-and-diverticulitis",
    "4119": "abscess",
    "412": "properties-of-sensory-mechanoreceptors",
    "4120": "colorectal-cancer",
    "4121": "perioperative-management-of-patients-with-diabetes",
    "4122": "perioperative-medications-management",
    "4124": "epidural-anaesthesia",
    "4128": "malignant-hyperthermia",
    "4129": "post-operative-nausea-and-vomiting",
    "413": "properties-of-sensory-mechanoreceptors",
    "4130": "post-operative-poor-urine-output",
    "4131": "rapid-sequence-induction",
    "4135": "fluid-prescribing",
    "4138": "intravenous-fluid-resuscitation",
    "4139": "alcohol-withdrawal-and-opioid-withdrawal",
    "4140": "perioperative-management-of-patients-on-steroids",
    "4141": "rapid-sequence-induction",
    "4147": "colorectal-cancer",
    "4148": "renal-stones-and-renal-colic",
    "415": "classification-of-sensory-afferent-fibres",
    "4154": "types-of-urinary-incontinence",
    "4155": "phimosis-paraphimosis",
    "4156": "acute-pancreatitis",
    "4159": "hernias",
    "416": "dorsal-columns",
    "4168": "bicep-tendon-injury",
    "4169": "thyroid-cancer",
    "417": "spinothalamic-tracts",
    "4175": "necrotising-fasciitis",
    "418": "spinal-cord-grey-matter",
    "4180": "the-glasgow-coma-scale",
    "4181": "the-glasgow-coma-scale",
    "4185": "atrial-fibrillation",
    "4189": "acute-coronary-syndrome",
    "419": "dorsal-columns",
    "4191": "atrial-fibrillation",
    "4193": "cardiac-pacing",
    "4194": "cardiac-pacing",
    "4198": "primary-essential-hypertension-2",
    "4199": "primary-essential-hypertension-2",
    "42": "distribution-and-measurement-of-body-fluids",
    "420": "spinothalamic-tracts",
    "4200": "primary-essential-hypertension-2",
    "4201": "primary-essential-hypertension-2",
    "4204": "atrial-fibrillation",
    "4206": "atrial-fibrillation",
    "4207": "emergency-management-of-acute-coronary-syndrome",
    "4209": "stable-angina",
    "421": "spinocerebellar-tract",
    "4211": "differentials-of-ejection-systolic-murmur",
    "4212": "chronic-heart-failure",
    "4215": "bradyarrhythmias",
    "4218": "cardiac-pacing",
    "422": "spinal-cord-grey-matter",
    "4220": "infective-endocarditis",
    "4223": "infective-endocarditis",
    "4224": "infective-endocarditis",
    "4225": "infective-endocarditis",
    "4227": "target-inr-levels-for-cardiac-conditions",
    "4229": "bradyarrhythmias",
    "423": "ectopic-pregnancy",
    "4233": "stable-angina",
    "4235": "renal-stones-and-renal-colic",
    "4240": "renal-cancer",
    "4242": "prostatitis",
    "4243": "bladder-cancer",
    "4248": "undescended-testes",
    "4249": "priapism",
    "425": "visual-pathway-anatomy",
    "4250": "renal-stones-and-renal-colic",
    "4251": "haematuria",
    "4253": "hydrocoele-varicocele-epididymal-cyst",
    "4255": "lower-urinary-tract-symptoms-luts",
    "4257": "hydrocoele-varicocele-epididymal-cyst",
    "426": "visual-pathway-anatomy",
    "4261": "urethral-discharge",
    "4262": "urinary-retention-obstructive-uropathy",
    "4263": "urinary-tract-infection",
    "4264": "pulmonary-embolism",
    "4265": "lower-urinary-tract-symptoms-luts",
    "4268": "lower-urinary-tract-symptoms-luts",
    "4270": "balanoposthitis",
    "4272": "renal-cancer",
    "4273": "prostate-cancer",
    "4274": "testicular-cancer",
    "4275": "prostatitis-epididymitis-orchitis",
    "4276": "prostatitis",
    "4279": "priapism",
    "428": "visual-pathway-anatomy",
    "4280": "urinary-tract-infection",
    "4281": "prostatitis-epididymitis-orchitis",
    "4282": "types-of-urinary-incontinence",
    "4284": "anterior-spinal-artery-infarct",
    "4285": "dementias",
    "4288": "migraine",
    "429": "visual-pathway-anatomy",
    "4290": "management-of-head-trauma",
    "4292": "management-of-head-trauma",
    "4294": "multiple-sclerosis",
    "4297": "peripheral-neuropathy",
    "43": "general-anaesthetic-drugs",
    "430": "visual-pathway-anatomy",
    "4304": "ischaemic-stroke",
    "4307": "charcot-marie-tooth-syndrome",
    "4309": "urinary-tract-infection",
    "431": "visual-pathway-anatomy",
    "4310": "sensorineural-hearing-loss",
    "4311": "ingested-foreign-body",
    "4315": "psoriasis",
    "4318": "fractured-neck-of-femur",
    "432": "visual-pathway-anatomy",
    "4321": "head-and-neck-neoplasia",
    "4322": "chronic-kidney-disease",
    "4326": "haemoglobinopathies-sickle-cell-disease",
    "4328": "frozen-shoulder",
    "433": "the-autonomic-nervous-system",
    "4331": "pelvic-inflammatory-disease",
    "4332": "secondary-amenorrhoea",
    "4333": "pneumonia",
    "4335": "asthma",
    "4336": "asthma",
    "4338": "pneumothorax",
    "4339": "pleural-effusion",
    "4340": "chronic-obstructive-pulmonary-disease-copd-2",
    "4341": "chronic-obstructive-pulmonary-disease-copd-2",
    "4346": "pleural-effusion",
    "4347": "horners-syndrome",
    "4349": "asthma",
    "4352": "interstitial-lung-disease",
    "4354": "interstitial-lung-disease",
    "4356": "acute-coronary-syndrome",
    "4358": "lung-cancer",
    "4361": "pleural-effusion",
    "4365": "pneumocystis-pneumonia",
    "4369": "pneumothorax",
    "437": "the-autonomic-nervous-system",
    "4370": "pneumothorax",
    "4374": "pulmonary-embolism",
    "4376": "croup",
    "4377": "tuberculosis",
    "438": "the-autonomic-nervous-system",
    "4380": "cystic-fibrosis",
    "4382": "emergency-management-of-acute-pulmonary-oedema",
    "4384": "gastrointestinal-bleeding",
    "4385": "chronic-kidney-disease",
    "4387": "acute-kidney-injury",
    "4388": "chronic-kidney-disease",
    "439": "the-autonomic-nervous-system",
    "4393": "chronic-kidney-disease",
    "44": "aminoglycosides",
    "440": "memory",
    "4400": "sodium-disorders",
    "4401": "sodium-disorders",
    "4403": "syndrome-of-inappropriate-antidiuretic-hormone-secretion",
    "4406": "sodium-disorders",
    "4407": "hyperaldosteronism-and-conns-syndrome-2",
    "441": "memory",
    "4412": "adrenal-insufficiency-and-addisons-disease-2",
    "4420": "calcium-disorders",
    "4428": "intravenous-fluid-resuscitation",
    "4431": "hyperlipidaemia",
    "4436": "emergency-management-of-acute-coronary-syndrome",
    "444": "pathological-hallmarks-of-neurodegenerative-disorders",
    "4440": "emergency-management-of-supraventricular-tachycardia-2",
    "4447": "emergency-management-of-status-epilepticus",
    "4453": "emergency-management-of-pneumothorax",
    "4458": "emergency-management-of-extradural-haemorrhage",
    "4459": "subdural-haemorrhage",
    "446": "mechanism-of-long-term-potentiation-and-depression",
    "4462": "paracetamol-overdose-2",
    "4464": "patterns-of-thyroid-disease",
    "4465": "hyperthyroidism-2",
    "4466": "adrenal-insufficiency-and-addisons-disease-2",
    "4467": "amiodarone-and-side-effects",
    "4468": "renin-angiotensin-system",
    "447": "mechanism-of-long-term-potentiation-and-depression",
    "4473": "anti-diabetic-drugs",
    "4477": "phaeochromocytoma",
    "4479": "erectile-dysfunction",
    "448": "phases-of-sleep",
    "4480": "adrenal-insufficiency-and-addisons-disease-2",
    "4481": "adrenal-insufficiency-and-addisons-disease-2",
    "4482": "hyperaldosteronism-and-conns-syndrome-2",
    "4487": "anti-diabetic-drugs",
    "449": "anatomy-of-the-arousal-system",
    "4490": "thyroid-cancer",
    "4492": "acromegaly",
    "4493": "acromegaly",
    "4494": "delayed-puberty",
    "4496": "adrenal-insufficiency-and-addisons-disease-2",
    "4498": "hyperthyroidism-2",
    "45": "distribution-and-measurement-of-body-fluids",
    "450": "the-glasgow-coma-scale-gcs",
    "4500": "galactorrhoea",
    "4506": "anti-diabetic-drugs",
    "4509": "phaeochromocytoma",
    "451": "the-glasgow-coma-scale-gcs",
    "4515": "roseola-infantum",
    "4516": "epiglottitis",
    "4517": "henoch-schonlein-purpura",
    "452": "the-glasgow-coma-scale-gcs",
    "4520": "attention-deficit-hyperactivity-disorder",
    "4522": "transposition-of-great-arteries",
    "4523": "fluid-prescription-in-children",
    "4524": "anaphylaxis",
    "4526": "status-epilepticus",
    "4537": "bone-tumours",
    "4540": "wilms-tumour-nephroblastoma",
    "4542": "rashes-in-children",
    "4544": "acute-otitis-media-paediatrics-2",
    "4545": "vesicouretric-reflux",
    "4547": "minimal-change-disease",
    "4549": "constipation-in-children",
    "455": "central-and-peripheral-nervous-system",
    "4551": "features-of-innocent-murmurs-in-children",
    "4553": "sickle-cell-disease",
    "4556": "croup",
    "456": "hydrocephalus",
    "4563": "ascites-including-spontaneous-bacterial-peritonitis",
    "4565": "haemochromatosis",
    "4567": "wilsons-disease",
    "4568": "gastrointestinal-bleeding",
    "4569": "cirrhosis",
    "4570": "paracetamol-overdose-2",
    "4573": "hepatitis-viruses",
    "4576": "clostridium-difficile-2",
    "4577": "helicobacter-pylori",
    "458": "vaccines",
    "4580": "gastro-oesophageal-reflux-disease",
    "4583": "coeliac-disease",
    "4588": "ascites-including-spontaneous-bacterial-peritonitis",
    "4590": "gastroenteritis",
    "4593": "vitamin-deficiency-syndromes",
    "4595": "liver-failure",
    "4596": "crohns-disease",
    "4599": "typhoid",
    "46": "benzodiazepines",
    "460": "autoantibodies",
    "4601": "liver-failure",
    "4602": "primary-biliary-cholangitis",
    "4606": "whipples-disease",
    "461": "immunoglobulins",
    "4610": "iatrogenic-diarrhoea-and-constipation",
    "4611": "colorectal-cancer",
    "4621": "post-term-pregnancy",
    "4624": "ocular-pain",
    "4625": "ocular-pain",
    "4626": "wilsons-disease",
    "4627": "differentials-of-red-eye",
    "4629": "conjunctivitis",
    "4630": "differentials-of-gradual-visual-loss",
    "4633": "light-near-dissociation",
    "4634": "optic-neuritis",
    "4636": "age-related-macular-degeneration",
    "4638": "age-related-macular-degeneration",
    "4640": "diabetic-retinopathy",
    "4643": "topical-steroids-in-ophthalmology",
    "4649": "conjunctivitis",
    "4652": "infective-keratitis",
    "4653": "papilloedema",
    "4657": "infective-keratitis",
    "466": "hydrocephalus",
    "4662": "ocular-pain",
    "4666": "diabetic-retinopathy",
    "4667": "infective-keratitis",
    "4668": "intra-ocular-foreign-body",
    "467": "upper-motor-neuron-lesions",
    "4671": "diplopia-and-cn-palsies",
    "4674": "transposition-of-great-arteries",
    "4680": "roseola-infantum",
    "4686": "biliary-atresia",
    "469": "central-and-peripheral-nervous-system",
    "4691": "neonatal-surgical-emergencies",
    "4692": "maternal-risk-factors-for-congenital-heart-disease",
    "47": "benzodiazepines",
    "470": "central-and-peripheral-nervous-system",
    "471": "upper-motor-neuron-lesions",
    "4713": "nocturnal-enuresis",
    "4715": "rickets",
    "4718": "rashes-in-children",
    "4719": "bronchiolitis",
    "472": "upper-motor-neuron-lesions",
    "4721": "impetigo",
    "4729": "lung-nodules",
    "4731": "pneumothorax",
    "4732": "pneumonia",
    "4734": "tuberculosis",
    "4739": "chronic-obstructive-pulmonary-disease-copd-2",
    "474": "upper-motor-neuron-lesions",
    "4740": "interstitial-lung-disease",
    "4744": "asthma",
    "4748": "pneumothorax",
    "4749": "asthma",
    "475": "the-middle-ear",
    "4750": "chronic-obstructive-pulmonary-disease-copd-2",
    "4754": "pneumothorax",
    "4755": "chronic-obstructive-pulmonary-disease-copd-2",
    "476": "the-inner-ear",
    "4760": "tuberculosis",
    "4761": "lung-nodules",
    "4763": "pneumothorax",
    "4764": "tuberculosis",
    "4766": "interstitial-lung-disease",
    "4767": "lung-nodules",
    "4769": "asthma",
    "477": "the-inner-ear",
    "4770": "pulmonary-embolism",
    "4772": "sarcoidosis",
    "4773": "pneumonia",
    "4779": "atopic-dermatitis-eczema",
    "478": "the-inner-ear",
    "4782": "psoriasis",
    "4787": "acne-vulgaris",
    "4788": "acne-vulgaris",
    "479": "the-inner-ear",
    "4791": "rosacea",
    "4793": "seborrhoeic-dermatitis-infants",
    "4794": "seborrhoeic-dermatitis-adults",
    "4796": "pemphigus-and-pemphigoid",
    "4797": "pemphigus-and-pemphigoid",
    "4798": "pemphigus-and-pemphigoid",
    "4799": "pemphigus-and-pemphigoid",
    "48": "benzodiazepines",
    "480": "the-inner-ear",
    "4803": "malignant-pre-malignant-skin-lesions",
    "4806": "actinic-keratosis",
    "481": "the-inner-ear",
    "4812": "generalised-pruritis",
    "4813": "urticaria",
    "4815": "cellulitis",
    "4816": "erythema-multiforme",
    "4817": "staphylococcal-scalded-skin-syndrome",
    "4818": "stevens-johnson-syndrome-toxic-epidermal-necrolysis",
    "482": "the-inner-ear",
    "4820": "necrotising-fasciitis",
    "4821": "pyoderma-gangrenosum",
    "4824": "primary-essential-hypertension-2",
    "4828": "infective-endocarditis",
    "4830": "acute-pericarditis",
    "4831": "aortic-valve-disease",
    "4833": "acute-coronary-syndrome",
    "4834": "broad-complex-tachycardias",
    "4835": "broad-complex-tachycardias",
    "4836": "atrial-fibrillation",
    "4837": "atrial-fibrillation",
    "4838": "wolff-parkinson-white-syndrome",
    "4840": "acute-pulmonary-oedema",
    "4841": "acute-pulmonary-oedema",
    "4844": "narrow-complex-tachycardias",
    "4845": "treatment-of-bradycardia-with-adverse-features",
    "485": "cortical-regions-for-hearing",
    "4850": "turner-syndrome",
    "4851": "cardiac-pacing",
    "4852": "bradyarrhythmias",
    "4853": "acute-coronary-syndrome",
    "4855": "bradyarrhythmias",
    "4857": "cardiomyopathy",
    "4858": "primary-essential-hypertension-2",
    "4859": "primary-essential-hypertension-2",
    "486": "the-middle-ear",
    "4860": "atrial-fibrillation",
    "4866": "atrial-fibrillation",
    "4868": "bradyarrhythmias",
    "4869": "atrial-fibrillation",
    "4870": "syncope-and-cardiac-syncope",
    "4872": "acute-coronary-syndrome",
    "4874": "depression",
    "4879": "postpartum-depression",
    "488": "the-middle-ear",
    "4880": "depression",
    "4881": "descriptive-psychopathology-and-thought-disorder",
    "4889": "depression",
    "489": "auditory-nerve-fibres",
    "4890": "hypothyroidism",
    "4892": "delirium",
    "4894": "attention-deficit-hyperactivity-disorder",
    "49": "opioids",
    "490": "cell-signalling",
    "4900": "intrauterine-system",
    "4904": "combined-hormonal-contraception",
    "4905": "combined-hormonal-contraception",
    "4906": "progesterone-only-contraception",
    "491": "cell-signalling",
    "4917": "combined-oral-contraceptive-pill",
    "492": "cell-signalling",
    "4927": "tuberculosis",
    "4928": "tuberculosis",
    "4929": "primary-hiv-infection",
    "493": "cell-signalling",
    "4930": "tuberculosis",
    "4932": "gastroenteritis",
    "4933": "primary-hiv-infection",
    "4934": "pneumonia",
    "4935": "meningitis",
    "4936": "tinea",
    "494": "cell-signalling",
    "4940": "osteomyelitis",
    "4941": "influenza",
    "4942": "herpes-simplex-virus",
    "4943": "varicella-zoster-virus",
    "4945": "coagulase-negative-staphylococcus",
    "4947": "infective-endocarditis",
    "4948": "whooping-cough",
    "4949": "measles",
    "495": "cell-signalling",
    "4951": "neisseria-gonorrhoea-infection-2",
    "4952": "bacterial-vaginosis",
    "4953": "cholera",
    "4956": "splenomegaly",
    "4958": "schistosomiasis",
    "4959": "schistosomiasis",
    "496": "cell-signalling",
    "4960": "abnormal-blood-film",
    "4963": "interventional-studies",
    "4964": "statistical-significance",
    "4965": "statistical-significance",
    "4966": "evaluation-of-a-diagnostic-test",
    "4967": "measures-of-association",
    "4970": "evaluation-of-a-diagnostic-test",
    "4973": "randomised-controlled-trials",
    "4974": "systematic-reviews-and-meta-analyses",
    "4975": "observational-studies",
    "4976": "measures-of-association",
    "4978": "measures-of-association",
    "498": "cell-signalling",
    "4980": "evaluation-of-a-diagnostic-test",
    "4981": "measures-of-association",
    "4984": "observational-studies",
    "4985": "observational-studies",
    "4986": "evaluation-of-a-diagnostic-test",
    "4987": "measures-of-association",
    "4988": "interventional-studies",
    "4990": "measures-of-association",
    "4991": "measures-of-association",
    "4992": "evaluation-of-a-diagnostic-test",
    "4993": "measures-of-association",
    "4995": "measures-of-association",
    "4996": "systematic-reviews-and-meta-analyses",
    "4997": "evaluation-of-a-diagnostic-test",
    "4999": "measures-of-association",
    "5": "amphetamines",
    "500": "central-and-peripheral-nervous-system",
    "5000": "systematic-reviews-and-meta-analyses",
    "5001": "cross-sectional-studies",
    "5002": "evaluation-of-a-diagnostic-test",
    "5003": "measures-of-association",
    "5004": "evaluation-of-a-diagnostic-test",
    "5005": "measures-of-association",
    "5007": "measures-of-association",
    "5008": "evaluation-of-a-diagnostic-test",
    "501": "central-and-peripheral-nervous-system",
    "5010": "evaluation-of-a-diagnostic-test",
    "5011": "reliability-validity-generalisability",
    "5012": "evaluation-of-a-diagnostic-test",
    "5015": "genital-candidiasis",
    "5016": "hyperemesis-gravidarum",
    "5019": "pregnancy-of-unknown-origin",
    "502": "the-autonomic-nervous-system",
    "5021": "secondary-amenorrhoea",
    "5024": "perineal-tears",
    "5026": "rhesus-isoimmunisation",
    "5030": "diabetes-in-pregnancy",
    "5032": "obstetric-analgesia",
    "5033": "group-b-streptococcus-infection",
    "5036": "induction-of-labour",
    "5038": "pulmonary-embolism",
    "5039": "supplements-and-vitamins-in-pregnancy",
    "5041": "diabetes-in-pregnancy",
    "5044": "prematurity",
    "5045": "obstetric-analgesia",
    "5046": "naegeles-rule",
    "5049": "speculum-examination-in-pregnancy",
    "505": "control-of-breathing",
    "5051": "rash-in-pregnancy",
    "5052": "second-stage-of-labour",
    "506": "control-of-breathing",
    "5062": "induction-of-labour",
    "507": "control-of-breathing",
    "5070": "end-of-life-care-medications",
    "5072": "colorectal-tumours",
    "5073": "superior-vena-cava-obstruction",
    "5074": "anti-diabetic-drugs",
    "5075": "cauda-equina-syndrome",
    "5078": "who-performance-status",
    "508": "control-of-breathing",
    "5080": "end-of-life-care-medications",
    "5085": "specific-side-effects-of-chemotherapy",
    "5089": "acute-kidney-injury",
    "5093": "primary-essential-hypertension-2",
    "5094": "acute-kidney-injury",
    "5095": "chronic-kidney-disease",
    "5096": "renal-transplant",
    "5099": "urinary-tract-infection",
    "510": "lung-volumes-and-capacities",
    "5101": "renal-replacement-therapy",
    "5103": "glomerulonephritis",
    "5104": "renal-stones-and-renal-colic",
    "5117": "fractures-including-pathological-fractures",
    "5121": "osteomyelitis",
    "5122": "frozen-shoulder",
    "5125": "plantar-fasciitis",
    "5126": "trochanteric-bursitis",
    "5127": "bursitis",
    "5129": "assessment-and-management-of-c-spine-injury",
    "513": "lung-volumes-and-capacities",
    "5140": "epicondylitis",
    "5149": "axillary-nerve-injury",
    "515": "lung-volumes-and-capacities",
    "516": "lung-volumes-and-capacities",
    "5160": "peripheral-nerve-injuries-palsies",
    "5162": "fractured-neck-of-femur",
    "5169": "temporo-mandibular-joint-dysfunction",
    "5171": "basal-skull-fracture",
    "5177": "acute-tonsillitis",
    "518": "lung-volumes-and-capacities",
    "5180": "hyperparathyroidism-2",
    "5187": "vitamin-deficiency-syndromes",
    "5188": "chronic-sinusitis-and-nasal-polyps-2",
    "519": "lung-volumes-and-capacities",
    "5190": "sensorineural-hearing-loss",
    "5191": "sensorineural-hearing-loss",
    "5192": "sensorineural-hearing-loss",
    "5194": "vertigo-and-dizziness",
    "5198": "head-and-neck-neoplasia",
    "52": "benzodiazepines",
    "5203": "ischaemic-stroke",
    "5204": "epistaxis",
    "5205": "otitis-media-2",
    "5206": "sepsis",
    "5209": "stridor-paediatrics",
    "521": "pulmonary-dynamics",
    "5215": "gastrointestinal-bleeding",
    "5216": "colorectal-cancer",
    "5217": "diverticular-disease-and-diverticulitis",
    "522": "pulmonary-gas-exchange",
    "5226": "acute-abdomen",
    "5228": "achalasia",
    "523": "pulmonary-gas-exchange",
    "5233": "colorectal-cancer",
    "5235": "hernias",
    "5238": "intestinal-ischaemia",
    "5239": "types-of-colonic-resection",
    "524": "pulmonary-gas-exchange",
    "5241": "gallstones-and-biliary-colic",
    "5245": "acute-pancreatitis",
    "5246": "gallstones-and-biliary-colic",
    "5247": "types-of-colonic-resection",
    "525": "pulmonary-gas-exchange",
    "5256": "colorectal-cancer",
    "526": "pulmonary-gas-exchange",
    "5261": "gastric-cancer",
    "5262": "lower-gi-bleeding",
    "5264": "pneumothorax",
    "5266": "pneumonia",
    "5267": "pneumonia",
    "5268": "ng-tube-positioning",
    "5269": "occupational-lung-disease",
    "5270": "pneumothorax",
    "5272": "acute-pulmonary-oedema",
    "5278": "fractured-neck-of-femur",
    "5279": "fractured-neck-of-femur",
    "5281": "lipohaemarthrosis",
    "5283": "emergency-management-of-hypoglycaemia",
    "5285": "emergency-management-of-diabetic-ketoacidosis",
    "5287": "emergency-management-of-anaphylaxis",
    "5288": "advanced-life-support",
    "5289": "treatment-of-bradycardia-with-adverse-features",
    "529": "haemoglobin-structure-and-synthesis",
    "5290": "emergency-management-of-supraventricular-tachycardia-2",
    "5291": "sodium-disorders",
    "5293": "emergency-management-of-acute-asthma-exacerbation",
    "5296": "primary-essential-hypertension-2",
    "5297": "sepsis",
    "5298": "paracetamol-overdose-2",
    "5299": "paracetamol-overdose-2",
    "530": "haemoglobin-structure-and-synthesis",
    "5300": "atrial-fibrillation",
    "5301": "emergency-management-of-upper-gi-bleed",
    "5306": "scleroderma-and-mixed-connective-tissue-disease",
    "5307": "sensorineural-hearing-loss",
    "5309": "menorrhagia",
    "531": "haemoglobin-structure-and-synthesis",
    "5312": "fibroids",
    "532": "haemoglobin-structure-and-synthesis",
    "5321": "ovarian-cancer",
    "5322": "ovarian-cancer",
    "5326": "cervical-cancer",
    "5329": "right-iliac-fossa-pain",
    "5330": "ectopic-pregnancy",
    "5331": "pregnancy-of-unknown-origin",
    "5337": "hyperemesis-gravidarum",
    "5342": "postpartum-depression",
    "5344": "cord-prolapse",
    "5346": "acute-fatty-liver-of-pregnancy",
    "5347": "jaundice-in-pregnancy",
    "5348": "urinary-tract-infection",
    "5354": "complications-of-labour",
    "5355": "complications-of-labour",
    "5357": "molar-pregnancy",
    "5359": "postpartum-haemorrhage",
    "536": "haemoglobin-structure-and-synthesis",
    "5360": "hypothyroidism-in-pregnancy",
    "5362": "diabetes-in-pregnancy",
    "5364": "group-b-streptococcus-infection",
    "5367": "induction-of-labour",
    "5368": "booking-appointment-pregnancy-risk-assessment",
    "5369": "rhesus-isoimmunisation",
    "537": "haemoglobin-structure-and-synthesis",
    "5371": "breastfeeding",
    "5372": "downs-syndrome-screening",
    "5379": "placenta-accreta-spectrum",
    "538": "haemoglobin-structure-and-synthesis",
    "5380": "molar-pregnancy",
    "5382": "acute-kidney-injury",
    "5386": "urinary-tract-calculi",
    "5387": "urinary-tract-calculi",
    "539": "haemoglobin-structure-and-synthesis",
    "5390": "urinary-tract-infection",
    "5393": "chronic-kidney-disease",
    "5396": "emergency-management-of-acute-pulmonary-oedema",
    "5397": "glomerulonephritis",
    "5399": "minimal-change-disease",
    "540": "haemoglobin-structure-and-synthesis",
    "5403": "polycystic-kidney-disease",
    "5404": "polycystic-kidney-disease",
    "5412": "peripheral-vascular-disease",
    "5413": "peripheral-vascular-disease",
    "5415": "peripheral-vascular-disease",
    "5416": "venous-insufficiency-varicose-veins",
    "5417": "venous-insufficiency-varicose-veins",
    "542": "control-of-breathing",
    "5420": "peripheral-vascular-disease",
    "5421": "peripheral-vascular-disease",
    "5422": "aortic-dissection",
    "5424": "aortic-aneurysm",
    "5426": "aortic-aneurysm",
    "5428": "aortic-aneurysm",
    "5429": "aortic-aneurysm",
    "543": "control-of-breathing",
    "5430": "aortic-aneurysm",
    "5431": "ecg-set-up",
    "5432": "long-qt-syndrome",
    "5433": "wolff-parkinson-white-syndrome",
    "5435": "acute-coronary-syndrome",
    "5440": "acute-coronary-syndrome",
    "5442": "hypothermia-2",
    "5445": "bradyarrhythmias",
    "5446": "bradyarrhythmias",
    "5448": "wolff-parkinson-white-syndrome",
    "5450": "bradyarrhythmias",
    "5451": "bradyarrhythmias",
    "5452": "atrial-fibrillation",
    "5453": "narrow-complex-tachycardias",
    "5454": "wolff-parkinson-white-syndrome",
    "5455": "wolff-parkinson-white-syndrome",
    "5456": "narrow-complex-tachycardias",
    "5460": "atrial-fibrillation",
    "5461": "atrial-fibrillation",
    "5462": "atrial-fibrillation",
    "5463": "acute-coronary-syndrome",
    "5468": "acute-coronary-syndrome",
    "5469": "stable-angina",
    "5475": "atrial-fibrillation",
    "5476": "chronic-heart-failure",
    "5477": "right-heart-valve-disease",
    "5478": "bradyarrhythmias",
    "5483": "acromegaly",
    "5484": "type-2-diabetes",
    "549": "lung-volumes-and-capacities",
    "5492": "osteoporosis-and-fragility-fractures",
    "5494": "primary-essential-hypertension-2",
    "550": "lung-volumes-and-capacities",
    "5500": "hypoglycaemia",
    "5508": "calcium-disorders",
    "5509": "calcium-disorders",
    "551": "lung-volumes-and-capacities",
    "5511": "chronic-kidney-disease",
    "5512": "adrenal-insufficiency-and-addisons-disease-2",
    "5517": "rhabdomyolysis",
    "5519": "hypothyroidism",
    "5520": "hypoglycaemia",
    "5524": "secondary-causes-of-diabetes",
    "5525": "hyperthyroidism-2",
    "5527": "cushings-syndrome",
    "553": "development-of-the-lungs",
    "5532": "iron-deficiency-anaemia",
    "5537": "g6pd-deficiency",
    "5540": "haemolytic-anaemia",
    "5543": "sickle-cell-disease",
    "5546": "haemoglobinopathies-sickle-cell-disease",
    "5548": "disseminated-intravascular-coagulation",
    "555": "acid-base-abnormality",
    "5552": "blood-products-groups-and-transfusions",
    "5554": "blood-products-groups-and-transfusions",
    "5556": "target-inr-levels-for-different-diseases",
    "5566": "abnormal-blood-film",
    "557": "buffer-systems",
    "5570": "aplastic-anaemia",
    "5571": "polycythaemia",
    "5572": "polycythaemia",
    "5574": "multiple-myeloma",
    "5575": "essential-thrombocythaemia",
    "5580": "brachial-plexus-injuries",
    "5582": "cluster-headaches",
    "5583": "meningitis",
    "5591": "dementias",
    "5593": "parkinsonism-including-parkinson-disease",
    "5594": "ischaemic-stroke",
    "5595": "cerebellar-syndrome",
    "560": "chronic-obstructive-pulmonary-disease-copd-2",
    "5600": "horners-syndrome",
    "5601": "cervical-spondylosis",
    "5602": "cranial-nerve-palsies-and-the-eye",
    "5603": "status-epilepticus",
    "5604": "cervical-spondylosis",
    "5605": "idiopathic-intracranial-hypertension",
    "5609": "ischaemic-stroke",
    "5611": "migraine",
    "5612": "peripheral-neuropathy",
    "5613": "foot-drop",
    "5615": "vitamin-deficiency-syndromes",
    "5617": "ischaemic-stroke",
    "5618": "ischaemic-stroke",
    "5620": "dementias",
    "5621": "horners-syndrome",
    "5622": "muscular-dystrophies",
    "5626": "multiple-sclerosis",
    "5635": "chronic-obstructive-pulmonary-disease-copd-2",
    "564": "immunoglobulins",
    "5640": "pneumothorax",
    "5646": "chronic-obstructive-pulmonary-disease-copd-2",
    "5647": "chronic-obstructive-pulmonary-disease-copd-2",
    "565": "immunoglobulins",
    "5650": "interstitial-lung-disease",
    "5651": "interstitial-lung-disease",
    "5652": "interstitial-lung-disease",
    "5655": "bronchiectasis",
    "5656": "pulmonary-embolism",
    "5657": "tuberculosis",
    "5659": "tuberculosis",
    "5660": "pulmonary-embolism",
    "5662": "pleural-effusion",
    "5664": "emergency-management-of-acute-pulmonary-oedema",
    "5666": "lung-cancer",
    "5667": "lung-cancer",
    "567": "macrolides",
    "5673": "lung-cancer",
    "5674": "interstitial-lung-disease",
    "5677": "pneumothorax",
    "5679": "salivary-tumours",
    "5680": "complications-of-thyroid-surgery",
    "5687": "otitis-media-2",
    "5691": "prostate-cancer",
    "5693": "prostate-cancer",
    "5698": "bladder-cancer",
    "5699": "bladder-cancer",
    "57": "penicillins",
    "5704": "renal-cancer",
    "5708": "urinary-retention-obstructive-uropathy",
    "5709": "urinary-retention-obstructive-uropathy",
    "5710": "urinary-retention-obstructive-uropathy",
    "5716": "renal-stones-and-renal-colic",
    "5718": "phimosis-paraphimosis",
    "572": "cardiac-cycle",
    "5720": "renal-stones-and-renal-colic",
    "573": "plasmodial-infection",
    "5732": "atrial-fibrillation",
    "5733": "atrial-fibrillation",
    "5735": "atrial-fibrillation",
    "5736": "aortic-valve-disease",
    "5742": "aortic-valve-disease",
    "5743": "chronic-heart-failure",
    "5744": "cardiac-performance",
    "5745": "chronic-heart-failure",
    "5746": "chronic-heart-failure",
    "5748": "infective-endocarditis",
    "5751": "bradyarrhythmias",
    "5754": "cardiac-pacing",
    "576": "functions-of-the-kidney",
    "5763": "acute-pericarditis",
    "5767": "atrial-fibrillation",
    "5768": "tachyarrhythmias",
    "5769": "broad-complex-tachycardias",
    "577": "distribution-and-measurement-of-body-fluids",
    "5774": "acute-coronary-syndrome",
    "5775": "acute-coronary-syndrome",
    "5776": "acute-coronary-syndrome",
    "5778": "acute-coronary-syndrome",
    "578": "distribution-and-measurement-of-body-fluids",
    "5784": "emergency-management-of-acute-exacerbation-of-copd",
    "5785": "emergency-management-of-pneumothorax",
    "5788": "management-of-head-trauma",
    "579": "pulmonary-gas-exchange",
    "5796": "emergency-management-of-addisonian-crisis",
    "5797": "advanced-life-support",
    "58": "penicillins",
    "580": "pulmonary-gas-exchange",
    "5802": "tachyarrhythmias",
    "5806": "idiopathic-intracranial-hypertension",
    "5808": "pneumonia",
    "5812": "advanced-life-support",
    "5813": "emergency-management-of-pericarditis",
    "5814": "serotonin-syndrome",
    "5816": "approach-to-central-abdominal-pain",
    "5817": "advanced-life-support",
    "5819": "complications-of-fractures",
    "5823": "emergency-management-of-pulmonary-embolism",
    "5826": "ischaemic-stroke",
    "5827": "acute-coronary-syndrome",
    "583": "ace-inhibitors",
    "5836": "diverticular-disease-and-diverticulitis",
    "5838": "types-of-colonic-resection",
    "5843": "hernias",
    "5844": "hernias",
    "5845": "intestinal-obstruction-and-ileus",
    "5849": "intestinal-obstruction-and-ileus",
    "585": "biosynthesis-of-adrenal-steroids",
    "5853": "abdominal-scars",
    "5855": "peri-operative-medication-optimisation",
    "5858": "oesophageal-cancer",
    "586": "trisomies",
    "5862": "boerhaave-syndrome",
    "5863": "gastric-cancer",
    "5872": "management-of-head-trauma",
    "5874": "acute-pancreatitis",
    "5875": "acute-pancreatitis",
    "588": "pagets-disease-of-the-bone",
    "5880": "constipation",
    "5881": "primary-essential-hypertension-2",
    "5884": "subdural-haemorrhage",
    "5886": "parkinsonism-including-parkinson-disease",
    "5889": "alzheimers-disease",
    "589": "pagets-disease-of-the-bone",
    "5890": "dementias",
    "5893": "parkinsonism-including-parkinson-disease",
    "5895": "advanced-statements-and-advanced-decisions",
    "5897": "fractured-neck-of-femur",
    "5909": "acute-kidney-injury",
    "5915": "renal-transplant",
    "5921": "urinary-tract-calculi",
    "5923": "renal-replacement-therapy",
    "5931": "subarachnoid-haemorrhage",
    "5933": "meningitis",
    "594": "pagets-disease-of-the-bone",
    "5944": "ischaemic-stroke",
    "5945": "stroke-and-tia",
    "595": "pagets-disease-of-the-bone",
    "5959": "status-epilepticus",
    "5970": "peripheral-neuropathy",
    "5971": "myasthenia-gravis",
    "5975": "motor-neurone-disease",
    "5979": "ischaemic-stroke",
    "598": "glucose-metabolism",
    "5980": "giant-cell-arteritis",
    "5982": "giant-cell-arteritis",
    "5983": "giant-cell-arteritis",
    "5987": "crystal-arthropathy",
    "5988": "septic-arthritis",
    "5990": "septic-arthritis",
    "5996": "scleroderma-and-mixed-connective-tissue-disease",
    "5997": "scleroderma-and-mixed-connective-tissue-disease",
    "5999": "systemic-lupus-erythematosus",
    "6": "amphetamines",
    "60": "polymyxins",
    "600": "bone-matrix-mineralisation",
    "6003": "polymyositis-dermatomyositis",
    "6004": "polymyositis-dermatomyositis",
    "6006": "osteoarthritis",
    "601": "bone-matrix-mineralisation",
    "6015": "sjogren-syndrome",
    "6017": "antiphospholipid-syndrome",
    "6022": "calcium-pyrophosphate-deposition-disease",
    "6023": "low-back-pain-sciatica",
    "6025": "osteoporosis-and-fragility-fractures",
    "6031": "fluid-prescription-in-children",
    "6033": "non-accidental-injury",
    "6039": "sickle-cell-disease",
    "6041": "childhood-hip-and-leg-disorders",
    "6042": "patent-ductus-arteriosus",
    "6048": "precocious-puberty",
    "6049": "development-in-children",
    "6050": "congenital-adrenal-hyperplasia",
    "6051": "gastro-oesophageal-reflux-in-children",
    "6058": "right-iliac-fossa-pain",
    "6059": "malrotation",
    "6061": "neonatal-surgical-emergencies",
    "6063": "constipation-in-children",
    "6067": "vesicouretric-reflux",
    "6068": "hernias",
    "6070": "testicular-torsion",
    "6071": "acute-lymphoblastic-leukaemia-in-children",
    "6076": "slipped-upper-femoral-epiphysis-sufe",
    "6079": "emergency-management-of-anaphylaxis",
    "6080": "emergency-management-of-hypoglycaemia",
    "6083": "sepsis",
    "6084": "airway-management",
    "6085": "choking-adults",
    "6088": "emergency-management-of-pneumothorax",
    "6089": "major-trauma",
    "6091": "treatment-of-bradycardia-with-adverse-features",
    "6095": "survival-in-cardiac-arrest-rosc-of-cpr-2",
    "6096": "tricyclic-antidepressant-overdose",
    "6097": "management-of-head-trauma",
    "6098": "emergency-management-of-supraventricular-tachycardia-2",
    "6100": "emergency-management-of-atrial-fibrillation",
    "6102": "primary-essential-hypertension-2",
    "6103": "emergency-management-of-upper-gi-bleed",
    "6104": "emergency-management-of-acute-kidney-injury-aki",
    "6105": "renal-stones-and-renal-colic",
    "6107": "pneumonia",
    "6108": "interstitial-lung-disease",
    "6113": "necrotising-fasciitis",
    "6114": "calcium-disorders",
    "6115": "blood-products-groups-and-transfusions",
    "6117": "giant-cell-arteritis",
    "6118": "epistaxis",
    "6119": "high-inr",
    "6120": "alcohol-withdrawal",
    "6121": "paracetamol-overdose-2",
    "6124": "open-fractures",
    "6125": "ischaemic-stroke",
    "6126": "emergency-management-of-blackouts",
    "6134": "breast-abscess-mastitis",
    "6136": "breast-cancer",
    "6137": "puerperal-mastitis",
    "6142": "abnormal-blood-film",
    "6144": "tumour-lysis-syndrome",
    "6145": "chronic-myeloid-leukaemia-cml",
    "6147": "polycythaemia",
    "6151": "superior-vena-cava-obstruction",
    "6152": "haemoglobinopathies-sickle-cell-disease",
    "6153": "deep-vein-thrombosis-dvt-2",
    "6154": "coagulation-disorders",
    "6155": "haemoglobinopathies-sickle-cell-disease",
    "6158": "essential-thrombocythaemia",
    "6159": "non-hodgkin-lymphoma",
    "616": "hormonal-control-of-calcium",
    "6161": "coagulation-disorders",
    "6162": "coagulation-disorders",
    "6166": "diabetic-ketoacidosis",
    "6173": "asthma-in-children",
    "6175": "acute-asthma-in-children",
    "6176": "acute-asthma-in-children",
    "6178": "asthma-in-children",
    "6181": "neonatal-mortality-and-stillbirth",
    "6182": "apgar-scores",
    "6183": "apgar-scores",
    "6184": "neonatal-resuscitation",
    "6194": "jaundice",
    "6195": "jaundice",
    "6196": "jaundice",
    "6198": "jaundice",
    "620": "bone-matrix-mineralisation",
    "6203": "acute-coronary-syndrome",
    "6205": "acute-coronary-syndrome",
    "6208": "emergency-management-of-atrial-fibrillation",
    "6211": "treatment-of-bradycardia-with-adverse-features",
    "6213": "emergency-management-of-supraventricular-tachycardia-2",
    "6214": "advanced-life-support",
    "6215": "bradyarrhythmias",
    "6218": "emergency-management-of-pulmonary-embolism",
    "6224": "deep-vein-thrombosis-dvt-2",
    "6225": "deep-vein-thrombosis-dvt-2",
    "6228": "tricyclic-antidepressant-overdose",
    "6232": "lithium",
    "6234": "emergency-management-of-ethylene-glycol-poisoning",
    "6238": "gallstones-and-biliary-colic",
    "6240": "gallstones-and-biliary-colic",
    "6241": "cholecystitis",
    "6246": "intestinal-ischaemia",
    "6247": "eponymous-signs-in-the-surgical-abdomen",
    "6249": "medical-causes-of-the-acute-abdomen",
    "6251": "intestinal-obstruction-and-ileus",
    "6255": "intestinal-obstruction-and-ileus",
    "6259": "volvulus",
    "626": "osteogenesis-imperfecta",
    "6262": "colorectal-cancer",
    "6265": "colorectal-cancer",
    "6267": "colorectal-cancer",
    "6268": "colorectal-cancer",
    "6269": "colorectal-cancer",
    "6270": "stomas",
    "6272": "haemolytic-anaemia",
    "6273": "haemolytic-anaemia",
    "6275": "haemolytic-anaemia",
    "6278": "haemolytic-uraemic-syndrome",
    "6279": "haemolytic-anaemia",
    "628": "osteoporosis-and-fragility-fractures",
    "6280": "lung-cancer",
    "6282": "lung-cancer",
    "6283": "lung-cancer",
    "6284": "lung-cancer",
    "6285": "lung-cancer",
    "6290": "type-2-diabetes",
    "6293": "hypoglycaemia",
    "6297": "diabetic-neuropathy",
    "63": "treatment-of-tuberculosis",
    "630": "osteoporosis-and-fragility-fractures",
    "6301": "ulcerative-colitis",
    "6302": "ulcerative-colitis",
    "6303": "primary-sclerosing-cholangitis",
    "6305": "crohns-disease",
    "6308": "paediatric-syndromes-with-cardiac-involvement",
    "6311": "congenital-heart-disease",
    "6312": "congenital-heart-disease",
    "6314": "tetralogy-of-fallot",
    "6315": "ventricular-septal-defect",
    "6317": "neonatal-resuscitation",
    "6318": "paediatric-basic-life-support",
    "632": "gram-positive-cocci",
    "6320": "paediatric-basic-life-support",
    "6321": "narrow-complex-tachycardias",
    "6322": "long-qt-syndrome",
    "6323": "anaphylaxis",
    "6324": "seizures-in-paediatrics",
    "6325": "glomerular-filtration-rate",
    "6327": "urinary-tract-infection-in-children",
    "6329": "haemolytic-uraemic-syndrome",
    "6331": "proteinuria-in-children",
    "6332": "proteinuria-in-children",
    "6334": "impetigo",
    "6335": "varicella-zoster-virus",
    "6337": "neonatal-sepsis",
    "6339": "rashes-in-children",
    "634": "methotrexate",
    "6340": "kawasaki-disease",
    "6341": "immune-thrombocytopenia",
    "6342": "roseola-infantum",
    "635": "the-cerebellum",
    "637": "type-i-and-type-ii-errors",
    "6380": "confidentiality",
    "6382": "legal-requirements-for-valid-patient-consent",
    "640": "autosomal-recessive-disorders",
    "6410": "risk-and-number-needed-to-treat",
    "6411": "interventional-studies",
    "643": "pathological-hallmarks-of-neurodegenerative-disorders",
    "644": "sex-linked-recessive-inheritance",
    "645": "mitochondrial-gene-disorders",
    "646": "autosomal-dominant-disorders",
    "647": "blood-group-incompatibility-pregnancy",
    "6479": "criteria-for-assessing-capacity-in-adults",
    "648": "autosomal-recessive-disorders",
    "6481": "dnacpr-decisions",
    "6482": "medical-workplace-errors",
    "649": "sex-chromosome-disorders",
    "6509": "evaluation-of-a-diagnostic-test",
    "651": "sex-chromosome-disorders",
    "6511": "interventional-studies",
    "654": "autosomal-dominant-disorders",
    "6579": "legal-requirements-for-valid-patient-consent",
    "6580": "best-interest-decisions-in-patients-who-lack-capacity",
    "6581": "dnacpr-decisions",
    "659": "recombinant-dna-technology",
    "66": "aminoglycosides",
    "660": "trisomies",
    "6609": "evaluation-of-a-diagnostic-test",
    "661": "molecular-basis-of-single-gene-disorders",
    "6610": "risk-and-number-needed-to-treat",
    "6611": "systematic-reviews-and-meta-analyses",
    "6612": "evaluation-of-a-diagnostic-test",
    "662": "deletions",
    "664": "trisomies",
    "665": "autosomal-dominant-disorders",
    "6666": "acute-abdomen",
    "6667": "liver-failure",
    "670": "autosomal-recessive-disorders",
    "6705": "bradyarrhythmias",
    "671": "molecular-basis-of-single-gene-disorders",
    "6715": "chronic-obstructive-pulmonary-disease-copd-2",
    "672": "autosomal-recessive-disorders",
    "6725": "osteoporosis-and-fragility-fractures",
    "6727": "chronic-kidney-disease",
    "673": "autosomal-dominant-disorders",
    "6734": "deep-vein-thrombosis-dvt-2",
    "674": "autosomal-recessive-disorders",
    "6746": "ischaemic-stroke",
    "676": "autosomal-dominant-disorders",
    "678": "vaccines",
    "680": "sex-chromosome-disorders",
    "681": "molecular-basis-of-single-gene-disorders",
    "682": "sex-linked-recessive-inheritance",
    "687": "endocrine-pancreas-physiology",
    "69": "penicillins",
    "690": "antidiuretic-hormone-and-the-kidney",
    "695": "antidiuretic-hormone-and-the-kidney",
    "6990": "hypothalamic-hormones",
    "6993": "antidiuretic-hormone-and-the-kidney",
    "6998": "growth-hormone-gh",
    "70": "glycopeptides",
    "700": "hyperprolactinaemia",
    "7001": "growth-hormone-gh",
    "7002": "thyroid-physiology",
    "7003": "thyroid-physiology",
    "7004": "thyroid-physiology",
    "7005": "thyroid-physiology",
    "7006": "thyroid-physiology",
    "7008": "thyroid-physiology",
    "7009": "thyroid-physiology",
    "701": "growth-hormone-gh",
    "7010": "thyroid-physiology",
    "7011": "thyroid-physiology",
    "7012": "thyroid-physiology",
    "7013": "thyroid-physiology",
    "7014": "thyroid-physiology",
    "7015": "biosynthesis-of-adrenal-steroids",
    "7016": "biosynthesis-of-adrenal-steroids",
    "7017": "renin-angiotensin-system",
    "7018": "renin-angiotensin-system",
    "7019": "biosynthesis-of-adrenal-steroids",
    "7020": "biosynthesis-of-adrenal-steroids",
    "7023": "adrenal-medulla",
    "7024": "calcium",
    "7029": "hormonal-control-of-calcium",
    "703": "antipsychotics",
    "7036": "b-and-t-lymphocytes",
    "7037": "b-and-t-lymphocytes",
    "7038": "immunoglobulins",
    "7039": "immunoglobulins",
    "7041": "immunoglobulins",
    "7049": "immunoglobulins",
    "705": "autoantibodies",
    "7050": "autoantibodies",
    "7057": "cytokines",
    "7058": "cytokines",
    "7060": "cytokines",
    "7061": "immunoglobulins",
    "7064": "immunoglobulins",
    "7065": "immunoglobulins",
    "7066": "complement-pathways",
    "7067": "complement-pathways",
    "7068": "b-and-t-lymphocytes",
    "7069": "accessory-molecules",
    "7071": "macrophages",
    "7072": "cytokines",
    "7074": "macrophages",
    "7075": "b-and-t-lymphocytes",
    "7076": "b-and-t-lymphocytes",
    "7077": "b-and-t-lymphocytes",
    "7078": "cytokines",
    "7079": "cytokines",
    "7082": "major-histocompatibility-complex",
    "7083": "major-histocompatibility-complex",
    "7084": "innate-and-adaptive-immunity",
    "7085": "major-histocompatibility-complex",
    "7086": "short-acting-muscarinic-antagonist-sama",
    "7087": "theophylline",
    "7089": "short-acting-muscarinic-antagonist-sama",
    "7090": "corticosteroids",
    "7091": "corticosteroids",
    "7092": "corticosteroids",
    "7097": "monoclonal-antibodies",
    "7111": "heparin",
    "7113": "warfarin",
    "7116": "proton-pump-inhibitors",
    "7117": "proton-pump-inhibitors",
    "7118": "h2-receptor-antagonists",
    "7119": "h2-receptor-antagonists",
    "712": "thyroid-physiology",
    "7122": "laxatives",
    "7129": "anti-emetics",
    "7131": "physiological-response-to-pregnancy",
    "7136": "properties-of-golgi-tendon-organs-and-muscle-spindles",
    "7137": "properties-of-golgi-tendon-organs-and-muscle-spindles",
    "7138": "properties-of-golgi-tendon-organs-and-muscle-spindles",
    "7139": "monosynaptic-and-polysynaptic-reflex-arcs",
    "7140": "alpha-gamma-motor-neuron-co-activation",
    "7141": "monosynaptic-and-polysynaptic-reflex-arcs",
    "7143": "basal-ganglia-circuits",
    "7144": "basal-ganglia-circuits",
    "7145": "basal-ganglia-circuits",
    "7148": "lower-motor-neuron-lesions",
    "7149": "upper-motor-neuron-lesions",
    "7150": "basal-ganglia-circuits",
    "7151": "central-and-peripheral-nervous-system",
    "7152": "properties-of-sensory-mechanoreceptors",
    "7154": "the-autonomic-nervous-system",
    "7155": "the-autonomic-nervous-system",
    "7156": "the-autonomic-nervous-system",
    "716": "growth-hormone-gh",
    "7160": "pathological-hallmarks-of-neurodegenerative-disorders",
    "7162": "central-and-peripheral-nervous-system",
    "7163": "visual-pathway-anatomy",
    "7167": "cortical-regions-for-hearing",
    "7168": "the-middle-ear",
    "7176": "spinothalamic-tracts",
    "7177": "dorsal-columns",
    "7178": "spinal-cord-grey-matter",
    "719": "biosynthesis-of-adrenal-steroids",
    "72": "tetracyclines",
    "7231": "functions-of-the-kidney",
    "7232": "functions-of-the-kidney",
    "7233": "functions-of-the-kidney",
    "7234": "functions-of-the-kidney",
    "7235": "functions-of-the-kidney",
    "7236": "functions-of-the-kidney",
    "7237": "functions-of-the-kidney",
    "7238": "functions-of-the-kidney",
    "7239": "functions-of-the-kidney",
    "724": "biosynthesis-of-adrenal-steroids",
    "7241": "functions-of-the-kidney",
    "7242": "functions-of-the-kidney",
    "7245": "renin-angiotensin-system",
    "7247": "antidiuretic-hormone-and-the-kidney",
    "7248": "salt-and-water-balance-abnormalities",
    "7250": "functions-of-the-kidney",
    "7251": "distribution-and-measurement-of-body-fluids",
    "7252": "distribution-and-measurement-of-body-fluids",
    "7253": "functions-of-the-kidney",
    "7254": "functions-of-the-kidney",
    "7255": "distribution-and-measurement-of-body-fluids",
    "7256": "distribution-and-measurement-of-body-fluids",
    "7257": "antidiuretic-hormone-and-the-kidney",
    "7258": "antidiuretic-hormone-and-the-kidney",
    "7259": "antidiuretic-hormone-and-the-kidney",
    "726": "calcium",
    "7260": "distribution-and-measurement-of-body-fluids",
    "7261": "distribution-and-measurement-of-body-fluids",
    "7262": "distribution-and-measurement-of-body-fluids",
    "7263": "functions-of-the-kidney",
    "7265": "functions-of-the-kidney",
    "7266": "functions-of-the-kidney",
    "7267": "functions-of-the-kidney",
    "7272": "functions-of-the-kidney",
    "7273": "functions-of-the-kidney",
    "7274": "functions-of-the-kidney",
    "7276": "functions-of-the-kidney",
    "7278": "renin-angiotensin-system",
    "728": "hormonal-control-of-calcium",
    "7283": "innate-and-adaptive-immunity",
    "7284": "innate-and-adaptive-immunity",
    "7286": "types-of-bone-marrow",
    "7287": "natural-killer-cells",
    "7288": "innate-and-adaptive-immunity",
    "7289": "coagulation-cascade-and-fibrinolytic-pathway",
    "7290": "coagulation-cascade-and-fibrinolytic-pathway",
    "7291": "coagulation-cascade-and-fibrinolytic-pathway",
    "7292": "coagulation-cascade-and-fibrinolytic-pathway",
    "7293": "coagulation-cascade-and-fibrinolytic-pathway",
    "7294": "coagulation-cascade-and-fibrinolytic-pathway",
    "7295": "coagulation-cascade-and-fibrinolytic-pathway",
    "7296": "coagulation-abnormalities",
    "7297": "warfarin",
    "7298": "coagulation-cascade-and-fibrinolytic-pathway",
    "7299": "coagulation-cascade-and-fibrinolytic-pathway",
    "73": "treatment-of-tuberculosis",
    "7301": "coagulation-abnormalities",
    "7303": "direct-oral-anticoagulants",
    "7304": "warfarin",
    "7306": "abnormal-derivatives-of-haemoglobin",
    "7307": "abnormal-derivatives-of-haemoglobin",
    "7308": "abnormal-derivatives-of-haemoglobin",
    "7309": "abnormal-derivatives-of-haemoglobin",
    "7311": "abnormal-derivatives-of-haemoglobin",
    "7312": "haemoglobin-structure-and-synthesis",
    "7313": "oxygen-dissociation-curve",
    "7314": "oxygen-dissociation-curve",
    "7315": "oxygen-dissociation-curve",
    "7316": "oxygen-dissociation-curve",
    "7317": "oxygen-dissociation-curve",
    "7318": "oxygen-dissociation-curve",
    "7319": "oxygen-dissociation-curve",
    "732": "hormonal-control-of-calcium",
    "7320": "oxygen-dissociation-curve",
    "7321": "oxygen-dissociation-curve",
    "7322": "coagulation-abnormalities",
    "7324": "coagulation-abnormalities",
    "7325": "coagulation-abnormalities",
    "7326": "coagulation-abnormalities",
    "7328": "cardiac-cycle",
    "7333": "cardiac-cycle",
    "7334": "cardiac-cycle",
    "7335": "cardiac-cycle",
    "7336": "cardiac-cycle",
    "7338": "cardiac-cycle",
    "7339": "cardiac-cycle",
    "734": "hypothalamic-hormones",
    "7342": "cardiac-cycle",
    "7343": "cardiac-cycle",
    "7344": "cardiac-cycle",
    "7347": "cardiac-cycle",
    "7348": "cardiac-cycle",
    "735": "luteinising-hormone-lh-and-follicle-stimulating-hormone-fsh",
    "7353": "cardiac-performance",
    "7354": "cardiac-performance",
    "736": "luteinising-hormone-lh-and-follicle-stimulating-hormone-fsh",
    "7360": "starling-equation",
    "7362": "cardiac-cycle",
    "7363": "determinants-of-blood-pressure",
    "7364": "determinants-of-blood-pressure",
    "7365": "cardiac-performance",
    "7366": "cardiac-action-potential",
    "7367": "cardiac-action-potential",
    "7368": "cardiac-performance",
    "7369": "determinants-of-blood-pressure",
    "737": "luteinising-hormone-lh-and-follicle-stimulating-hormone-fsh",
    "7370": "the-autonomic-nervous-system",
    "7371": "the-autonomic-nervous-system",
    "7372": "determinants-of-blood-pressure",
    "7373": "the-autonomic-nervous-system",
    "7374": "the-autonomic-nervous-system",
    "7375": "cardiac-cycle",
    "7376": "cardiac-cycle",
    "738": "luteinising-hormone-lh-and-follicle-stimulating-hormone-fsh",
    "7380": "class-iv-anti-arrhythmics-calcium-channel-blockers",
    "7382": "ace-inhibitors",
    "7386": "angiotensin-receptor-blockers",
    "7387": "mineralocorticoid-antagonists",
    "739": "luteinising-hormone-lh-and-follicle-stimulating-hormone-fsh",
    "7391": "class-iii-anti-arrhythmics-potassium-channel-blockers",
    "7394": "aspirin",
    "7399": "nsaids",
    "74": "alcohol-units",
    "740": "luteinising-hormone-lh-and-follicle-stimulating-hormone-fsh",
    "7401": "general-anaesthetic-drugs",
    "7407": "selective-serotonin-re-uptake-inhibitors",
    "7408": "tricyclic-antidepressants",
    "7409": "typical-antipsychotics",
    "741": "growth-hormone-gh",
    "7410": "atypical-antipsychotics",
    "7411": "benzodiazepines",
    "7413": "amphetamines",
    "7417": "mao-inhibitors",
    "7418": "types-of-agonists",
    "7419": "types-of-agonists",
    "742": "physiological-response-to-pregnancy",
    "7420": "types-of-antagonists",
    "7424": "cytochrome-p450-enzymes",
    "7425": "cytochrome-p450-enzymes",
    "7426": "cytochrome-p450-enzymes",
    "7428": "cell-cycle",
    "7429": "cell-cycle",
    "743": "physiological-response-to-pregnancy",
    "7430": "trisomies",
    "7431": "sex-chromosome-disorders",
    "7433": "trisomies",
    "7437": "autosomal-dominant-disorders",
    "7439": "autosomal-recessive-disorders",
    "7440": "trisomies",
    "7441": "tumour-suppressor-genes-and-inherited-family-cancer-syndromes",
    "7442": "sex-linked-recessive-inheritance",
    "7443": "autosomal-dominant-disorders",
    "7444": "mitochondrial-gene-disorders",
    "7445": "sex-linked-recessive-inheritance",
    "7446": "autosomal-recessive-disorders",
    "7448": "sex-linked-recessive-inheritance",
    "7449": "autosomal-recessive-disorders",
    "745": "physiological-response-to-pregnancy",
    "7450": "autosomal-dominant-disorders",
    "7451": "autosomal-dominant-disorders",
    "7452": "mitochondrial-gene-disorders",
    "7453": "autosomal-recessive-disorders",
    "7454": "sex-linked-recessive-inheritance",
    "7456": "autosomal-dominant-disorders",
    "7458": "autosomal-dominant-disorders",
    "7460": "cell-cycle",
    "7461": "tumour-suppressor-genes-and-inherited-family-cancer-syndromes",
    "7462": "sex-linked-recessive-inheritance",
    "7464": "trisomies",
    "7465": "autosomal-dominant-disorders",
    "7466": "cell-cycle",
    "7468": "trisomies",
    "7472": "sex-linked-recessive-inheritance",
    "7473": "cell-cycle",
    "7474": "autosomal-dominant-disorders",
    "7475": "trisomies",
    "7477": "cell-cycle",
    "748": "physiological-response-to-pregnancy",
    "749": "physiological-response-to-pregnancy",
    "7494": "gram-positive-and-gram-negative-bacteria-classification",
    "7495": "gram-positive-and-gram-negative-bacteria-classification",
    "7496": "gram-positive-and-gram-negative-bacteria-classification",
    "7498": "gram-positive-and-gram-negative-bacteria-classification",
    "7499": "structure-of-the-virion",
    "75": "alcohol-units",
    "750": "hypothalamic-hormones",
    "7500": "structure-of-the-virion",
    "7503": "structure-of-the-virion",
    "7508": "treatment-of-tuberculosis",
    "7509": "gram-positive-and-gram-negative-bacteria-classification",
    "7511": "gram-positive-cocci",
    "7512": "gram-positive-cocci",
    "7513": "gram-positive-cocci",
    "7514": "gram-positive-cocci",
    "7515": "gram-positive-and-gram-negative-bacteria-classification",
    "7516": "antibiotic-spectra-of-activity",
    "7517": "antibiotic-spectra-of-activity",
    "752": "biosynthesis-of-adrenal-steroids",
    "7520": "antibiotic-spectra-of-activity",
    "7521": "antibiotic-spectra-of-activity",
    "7522": "antibiotic-spectra-of-activity",
    "7523": "antibiotic-spectra-of-activity",
    "7524": "gram-positive-and-gram-negative-bacteria-classification",
    "7525": "gram-positive-and-gram-negative-bacteria-classification",
    "7529": "antibiotic-spectra-of-activity",
    "7530": "antibiotic-spectra-of-activity",
    "7531": "antibiotic-spectra-of-activity",
    "7532": "antibiotic-spectra-of-activity",
    "7533": "gram-positive-rods",
    "7535": "antibiotic-spectra-of-activity",
    "7537": "bactericidal-and-bacteriostatic-drugs",
    "7538": "antibiotic-spectra-of-activity",
    "754": "physiological-response-to-pregnancy",
    "7541": "bactericidal-and-bacteriostatic-drugs",
    "7543": "gram-positive-and-gram-negative-bacteria-classification",
    "7544": "digestion-and-absorption-in-the-small-intestine",
    "7545": "digestion-and-absorption-in-the-small-intestine",
    "7546": "gastric-secretion",
    "7547": "gastrointestinal-hormones",
    "7548": "pancreatic-secretion",
    "7549": "gastrointestinal-hormones",
    "755": "hypothalamic-hormones",
    "7550": "gastrointestinal-hormones",
    "7551": "gastrointestinal-hormones",
    "7552": "gastrointestinal-hormones",
    "7553": "gastrointestinal-hormones",
    "7554": "gastrointestinal-hormones",
    "7555": "gastric-secretion",
    "7556": "gastric-secretion",
    "7557": "gastric-secretion",
    "7558": "digestion-and-absorption-in-the-small-intestine",
    "756": "physiological-response-to-pregnancy",
    "7560": "gastric-secretion",
    "7561": "gastric-secretion",
    "7562": "gastric-secretion",
    "7563": "gastric-secretion",
    "7564": "digestion-and-absorption-in-the-small-intestine",
    "7565": "digestion-and-absorption-in-the-small-intestine",
    "7566": "digestion-and-absorption-in-the-small-intestine",
    "7567": "digestion-and-absorption-in-the-small-intestine",
    "7568": "pancreatic-secretion",
    "7569": "pancreatic-secretion",
    "757": "physiological-response-to-pregnancy",
    "7571": "pancreatic-secretion",
    "7576": "pancreatic-secretion",
    "7578": "biliary-system",
    "7579": "biliary-system",
    "7583": "carbohydrate-digestion",
    "7584": "carbohydrate-digestion",
    "7585": "protein-digestion-and-metabolism",
    "7586": "protein-digestion-and-metabolism",
    "7587": "digestion-and-absorption-in-the-small-intestine",
    "759": "physiological-response-to-pregnancy",
    "7590": "water-soluble-vitamins",
    "7593": "protein-structure",
    "7594": "protein-structure",
    "7595": "protein-structure",
    "7599": "glucose-metabolism",
    "760": "physiological-response-to-pregnancy",
    "7600": "glucose-metabolism",
    "7601": "haemoglobin-structure-and-synthesis",
    "7602": "disorders-of-haem-synthesis",
    "7604": "citric-acid-cycle",
    "7605": "citric-acid-cycle",
    "7606": "citric-acid-cycle",
    "7608": "citric-acid-cycle",
    "7609": "electron-transport-and-oxidative-phosphorylation",
    "761": "physiological-response-to-pregnancy",
    "7610": "lipid-metabolism",
    "7611": "distribution-and-measurement-of-body-fluids",
    "7613": "carbohydrate-digestion",
    "7614": "fat-digestion",
    "7615": "lipid-transport",
    "7616": "lipid-transport",
    "7617": "lipid-transport",
    "7618": "lipid-transport",
    "7619": "lipid-transport",
    "762": "physiological-response-to-pregnancy",
    "7620": "lipid-transport",
    "7621": "fat-digestion",
    "7622": "citric-acid-cycle",
    "7623": "amino-acids",
    "7624": "amino-acids",
    "7625": "starvation-and-ketogenesis",
    "7626": "amino-acids",
    "7627": "amino-acids",
    "7628": "amino-acids",
    "7629": "amino-acids",
    "7630": "amino-acids",
    "7632": "glucose-metabolism",
    "7633": "glucose-metabolism",
    "7634": "glucose-metabolism",
    "7635": "glucose-metabolism",
    "7636": "glucose-metabolism",
    "7637": "glucose-metabolism",
    "7638": "glucose-metabolism",
    "7639": "glucose-metabolism",
    "764": "the-autonomic-nervous-system",
    "7640": "glycogen-metabolism",
    "7642": "glycogen-metabolism",
    "765": "the-autonomic-nervous-system",
    "7655": "types-of-bone-marrow",
    "7656": "types-of-bone-marrow",
    "7657": "types-of-bone-marrow",
    "7658": "bone-composition",
    "766": "hyperprolactinaemia",
    "7660": "bone-composition",
    "7661": "bone-composition",
    "7662": "bone-composition",
    "767": "luteinising-hormone-lh-and-follicle-stimulating-hormone-fsh",
    "7679": "bone-matrix-mineralisation",
    "768": "physiological-response-to-pregnancy",
    "7680": "bone-matrix-mineralisation",
    "769": "biosynthesis-of-adrenal-steroids",
    "7693": "blastulation",
    "7694": "blastulation",
    "7695": "formation-of-the-bilaminar-disk",
    "7697": "gastrulation",
    "7701": "neurulation",
    "7702": "development-of-the-hindgut",
    "7703": "development-of-somites",
    "7704": "development-of-the-limb-buds",
    "7706": "development-of-the-spinal-cord",
    "7707": "development-of-the-lungs",
    "7708": "primitive-development-of-the-heart",
    "771": "luteinising-hormone-lh-and-follicle-stimulating-hormone-fsh",
    "7710": "primitive-development-of-the-heart",
    "7711": "primitive-development-of-the-heart",
    "7712": "primitive-development-of-the-heart",
    "7715": "primitive-development-of-the-heart",
    "772": "hyperprolactinaemia",
    "7720": "development-of-the-fetal-circulation",
    "7721": "development-of-the-body-cavities-and-the-diaphragm",
    "7722": "development-of-the-hindgut",
    "7723": "development-of-the-urinary-tract",
    "7724": "development-of-the-midgut",
    "7725": "development-of-the-urinary-tract",
    "7726": "development-of-male-reproductive-system",
    "7729": "development-of-the-female-reproductive-system",
    "773": "physiological-response-to-pregnancy",
    "7730": "development-of-the-female-reproductive-system",
    "7731": "development-of-pharyngeal-arches",
    "7732": "development-of-the-foregut",
    "7733": "development-of-the-hindgut",
    "7734": "development-of-the-urinary-tract",
    "7735": "development-of-the-urinary-tract",
    "7737": "development-of-the-lungs",
    "7738": "formation-of-the-primitive-streak",
    "7739": "neurulation",
    "7741": "development-of-the-limb-buds",
    "7742": "neurulation",
    "7743": "physiological-response-to-pregnancy",
    "7744": "physiological-response-to-pregnancy",
    "7745": "physiological-response-to-pregnancy",
    "7746": "physiological-response-to-pregnancy",
    "7747": "physiological-response-to-pregnancy",
    "7748": "physiological-response-to-pregnancy",
    "775": "the-autonomic-nervous-system",
    "7750": "physiological-response-to-pregnancy",
    "7751": "physiological-response-to-pregnancy",
    "7752": "physiological-response-to-pregnancy",
    "7753": "physiological-response-to-pregnancy",
    "7754": "physiological-response-to-pregnancy",
    "7755": "physiological-response-to-pregnancy",
    "7756": "physiological-response-to-pregnancy",
    "7757": "luteinising-hormone-lh-and-follicle-stimulating-hormone-fsh",
    "7758": "luteinising-hormone-lh-and-follicle-stimulating-hormone-fsh",
    "7759": "luteinising-hormone-lh-and-follicle-stimulating-hormone-fsh",
    "7760": "physiological-response-to-pregnancy",
    "7761": "physiological-response-to-pregnancy",
    "7762": "physiological-response-to-pregnancy",
    "7763": "luteinising-hormone-lh-and-follicle-stimulating-hormone-fsh",
    "7764": "physiological-response-to-pregnancy",
    "7768": "luteinising-hormone-lh-and-follicle-stimulating-hormone-fsh",
    "7771": "physiological-response-to-pregnancy",
    "7772": "spermatogenesis",
    "7773": "luteinising-hormone-lh-and-follicle-stimulating-hormone-fsh",
    "7774": "luteinising-hormone-lh-and-follicle-stimulating-hormone-fsh",
    "7777": "physiological-response-to-pregnancy",
    "7778": "physiological-response-to-pregnancy",
    "7779": "physiological-response-to-pregnancy",
    "778": "physiological-response-to-pregnancy",
    "7781": "physiological-response-to-pregnancy",
    "7785": "physiological-response-to-pregnancy",
    "7788": "physiological-response-to-pregnancy",
    "7789": "physiological-response-to-pregnancy",
    "779": "physiological-response-to-pregnancy",
    "7790": "physiological-response-to-pregnancy",
    "7791": "physiological-response-to-pregnancy",
    "7792": "luteinising-hormone-lh-and-follicle-stimulating-hormone-fsh",
    "7793": "physiological-response-to-pregnancy",
    "7794": "physiological-response-to-pregnancy",
    "784": "endometriosis",
    "788": "menorrhagia",
    "791": "miscarriage-2",
    "794": "ectopic-pregnancy",
    "795": "ectopic-pregnancy",
    "796": "pregnancy-of-unknown-origin",
    "7978": "control-of-breathing",
    "7979": "lung-volumes-and-capacities",
    "798": "cervical-cancer",
    "7981": "lung-volumes-and-capacities",
    "7983": "lung-volumes-and-capacities",
    "7984": "lung-volumes-and-capacities",
    "7985": "lung-volumes-and-capacities",
    "7986": "lung-volumes-and-capacities",
    "7987": "lung-volumes-and-capacities",
    "7988": "lung-volumes-and-capacities",
    "7989": "control-of-breathing",
    "799": "post-coital-bleeding",
    "7992": "pulmonary-dynamics",
    "7994": "lung-volumes-and-capacities",
    "7995": "lung-volumes-and-capacities",
    "7997": "lung-volumes-and-capacities",
    "7998": "pulmonary-circulation",
    "7999": "pulmonary-circulation",
    "8": "zero-order-kinetics",
    "80": "ace-inhibitors",
    "8000": "pulmonary-circulation",
    "8001": "pulmonary-circulation",
    "8003": "control-of-breathing",
    "8004": "control-of-breathing",
    "8005": "control-of-breathing",
    "8006": "control-of-breathing",
    "8007": "control-of-breathing",
    "801": "infertility-subfertility",
    "802": "ovarian-hyperstimulation-syndrome",
    "803": "postmenopausal-bleeding",
    "8031": "koebner-phenomenon",
    "8032": "seborrhoeic-keratosis",
    "8034": "malignant-melanoma",
    "8036": "malignant-pre-malignant-skin-lesions",
    "8039": "impetigo",
    "8041": "cellulitis",
    "8042": "cellulitis",
    "8045": "herpes-simplex-virus",
    "8051": "papulosquamous-eruptions",
    "8057": "systemic-lupus-erythematosus",
    "8058": "cutaneous-considerations-of-venous-and-arterial-ulcers",
    "8059": "cutaneous-considerations-of-venous-and-arterial-ulcers",
    "8061": "generalised-pruritis",
    "8062": "generalised-pruritis",
    "8063": "stevens-johnson-syndrome-toxic-epidermal-necrolysis",
    "8064": "stevens-johnson-syndrome-toxic-epidermal-necrolysis",
    "807": "atrophic-vaginitis",
    "8070": "acne-vulgaris",
    "8072": "rosacea",
    "8081": "breast-cancer",
    "8082": "complications-of-breast-surgery",
    "8087": "puerperal-mastitis",
    "8091": "malignant-phyllodes-tumour",
    "8093": "breast-cancer",
    "8095": "breast-abscess-mastitis",
    "8096": "benign-breast-disease",
    "8097": "complications-of-breast-surgery",
    "8098": "breast-cancer",
    "8099": "breast-cancer",
    "81": "ace-inhibitors",
    "810": "ovarian-cancer",
    "8100": "breast-cancer",
    "8101": "fat-necrosis-of-the-breast",
    "8103": "cross-sectional-studies",
    "8105": "selection-bias",
    "8106": "box-and-whisker-plots",
    "8108": "randomised-controlled-trials",
    "8109": "observational-studies",
    "8110": "fibroadenoma-of-the-breast-2",
    "8113": "complications-of-breast-surgery",
    "8114": "lactational-breast-abscess",
    "8115": "statistical-significance",
    "8116": "reliability-validity-generalisability",
    "8117": "measures-of-association",
    "8118": "type-i-and-type-ii-errors",
    "8119": "interventional-studies",
    "8120": "systematic-reviews-and-meta-analyses",
    "8121": "risk-and-number-needed-to-treat",
    "8122": "statistical-concepts",
    "8124": "box-and-whisker-plots",
    "8125": "systematic-reviews-and-meta-analyses",
    "8127": "benign-breast-disease",
    "8128": "acne-vulgaris",
    "813": "ovarian-cancer",
    "8134": "genital-candidiasis",
    "8136": "gastroenteritis",
    "8137": "otitis-media-2",
    "8138": "alcohol-units",
    "8139": "depression",
    "814": "ovarian-cysts",
    "8140": "stable-angina",
    "8141": "chronic-heart-failure",
    "8149": "coeliac-disease",
    "8156": "infertility-subfertility",
    "816": "polyendocrine-metabolic-ovarian-syndrome",
    "8169": "death-confirmation",
    "817": "polyendocrine-metabolic-ovarian-syndrome",
    "8171": "combined-hormonal-contraception",
    "8174": "differentials-of-red-eye",
    "8178": "endometrial-cancer",
    "8180": "ovarian-cancer",
    "8181": "ovarian-cancer",
    "8183": "cervical-cancer",
    "8184": "cervical-cancer",
    "8186": "cervical-cancer",
    "819": "polyendocrine-metabolic-ovarian-syndrome",
    "8193": "endometriosis",
    "8196": "premature-ovarian-insufficiency",
    "8198": "dysmenorrhoea",
    "82": "mineralocorticoid-antagonists",
    "8200": "overactive-bladder-syndrome",
    "8202": "overactive-bladder-syndrome",
    "8204": "bartholins-gland",
    "8208": "lichen-sclerosus",
    "8210": "infertility-subfertility",
    "8212": "infertility-subfertility",
    "8213": "pregnancy-of-unknown-origin",
    "8215": "ectopic-pregnancy",
    "8218": "vasa-praevia",
    "8219": "premenstrual-syndrome",
    "8220": "ovarian-cysts",
    "8224": "hyperthyroidism-2",
    "8225": "emergency-management-of-aspirin-overdose-2",
    "8226": "seizure-threshold-lowering-drugs",
    "8229": "side-effects-of-drugs-used-to-treat-rheumatoid-arthritis",
    "8230": "anti-diabetic-drugs",
    "8234": "amiodarone-and-side-effects",
    "8236": "iatrogenic-diarrhoea-and-constipation",
    "8237": "osteoporosis-and-fragility-fractures",
    "824": "chronic-obstructive-pulmonary-disease-copd-2",
    "8240": "digoxin",
    "8242": "cytochrome-p450-enzymes",
    "8243": "cytochrome-p450-enzymes",
    "8244": "cytochrome-p450-enzymes",
    "8247": "iatrogenic-diarrhoea-and-constipation",
    "8249": "anti-diabetic-drugs",
    "825": "acute-respiratory-distress-syndrome",
    "8251": "interstitial-lung-disease",
    "8252": "stable-angina",
    "8253": "antidepressants",
    "8254": "lithium",
    "8257": "seizure-threshold-lowering-drugs",
    "8258": "anti-diabetic-drugs",
    "8259": "anti-diabetic-drugs",
    "826": "acute-respiratory-distress-syndrome",
    "8263": "gastroparesis",
    "8266": "tricyclic-antidepressant-overdose",
    "8271": "primary-essential-hypertension-2",
    "8273": "fibroids",
    "8274": "ectopic-pregnancy",
    "8276": "post-coital-bleeding",
    "8277": "infertility-subfertility",
    "828": "chronic-obstructive-pulmonary-disease-copd-2",
    "8280": "ovarian-cancer",
    "8281": "polyendocrine-metabolic-ovarian-syndrome",
    "8285": "endometriosis",
    "8286": "menorrhagia",
    "8289": "ovarian-cysts",
    "8290": "primary-amenorrhoea",
    "8291": "vaginal-prolapse",
    "8292": "irregular-menstrual-bleeding",
    "8296": "bartholins-gland",
    "8301": "pelvic-inflammatory-disease",
    "8305": "miscarriage-2",
    "8307": "cervical-cancer",
    "8308": "cervical-cancer",
    "8309": "fibroids",
    "8310": "miscarriage-2",
    "8311": "menorrhagia",
    "8313": "infertility-subfertility",
    "8314": "pelvic-inflammatory-disease",
    "8316": "cervical-cancer",
    "8317": "ovarian-cysts",
    "8318": "polyendocrine-metabolic-ovarian-syndrome",
    "8321": "menopause-perimenopause",
    "8327": "esbl-producing-gram-negative-infections",
    "8328": "cholera",
    "8331": "streptococcal-sore-throat",
    "8333": "conjunctivitis",
    "8334": "tinea",
    "8338": "clostridium-difficile-2",
    "8343": "mumps",
    "8352": "varicella-zoster-virus",
    "8353": "septic-arthritis",
    "8358": "tuberculosis",
    "836": "pneumothorax",
    "8362": "urinary-tract-infection",
    "8364": "rheumatic-fever",
    "837": "emergency-management-of-pneumothorax",
    "8372": "paracetamol-overdose-2",
    "8373": "management-of-head-trauma",
    "8376": "emergency-management-of-diabetic-ketoacidosis",
    "8377": "emergency-management-of-hypoglycaemia",
    "8378": "alcohol-withdrawal",
    "8381": "emergency-management-of-pulmonary-embolism",
    "8383": "emergency-management-of-pulmonary-embolism",
    "8384": "epistaxis",
    "8387": "epstein-barr-virus-ebv-2",
    "8399": "emergency-management-of-pericarditis",
    "84": "mineralocorticoid-antagonists",
    "8401": "emergency-management-of-acute-coronary-syndrome",
    "8404": "emergency-management-of-anaphylaxis",
    "8405": "emergency-management-of-ethylene-glycol-poisoning",
    "8409": "sepsis",
    "841": "pleural-effusion",
    "8416": "treatment-of-bradycardia-with-adverse-features",
    "8418": "emergency-management-of-acute-pulmonary-oedema",
    "842": "pleural-effusion",
    "8421": "management-of-head-trauma",
    "8427": "esbl-producing-gram-negative-infections",
    "8428": "cholera",
    "843": "pleural-effusion",
    "8430": "tuberculosis",
    "8434": "tinea",
    "8435": "hepatitis-viruses",
    "8436": "hepatitis-viruses",
    "8438": "clostridium-difficile-2",
    "8442": "typhoid",
    "8443": "mumps",
    "8458": "tuberculosis",
    "8460": "gastroenteritis",
    "8464": "rheumatic-fever",
    "8469": "bacterial-vaginosis",
    "847": "pleural-effusion",
    "8471": "vancomycin-resistant-enterococcus",
    "8473": "atrial-fibrillation",
    "8474": "advanced-life-support",
    "8476": "wolff-parkinson-white-syndrome",
    "8479": "cardiac-pacing",
    "848": "sarcoidosis",
    "8480": "bradyarrhythmias",
    "8481": "bradyarrhythmias",
    "8482": "bradyarrhythmias",
    "8483": "bradyarrhythmias",
    "85": "chronotropes-and-inotropes",
    "850": "sarcoidosis",
    "8501": "atrial-fibrillation",
    "8502": "advanced-life-support",
    "8506": "long-qt-syndrome",
    "851": "sarcoidosis",
    "8513": "advanced-life-support",
    "8514": "bradyarrhythmias",
    "8515": "bradyarrhythmias",
    "8516": "bradyarrhythmias",
    "8517": "bradyarrhythmias",
    "8518": "bradyarrhythmias",
    "8524": "genetic-syndromes-and-cancer",
    "8525": "specific-side-effects-of-chemotherapy",
    "8529": "end-of-life-care-medications",
    "8530": "end-of-life-care-medications",
    "8538": "colorectal-tumours",
    "8539": "ovarian-cancer",
    "8541": "who-pain-ladder",
    "8544": "metastatic-spinal-cord-compression",
    "8546": "anti-diabetic-drugs",
    "8547": "anti-diabetic-drugs",
    "8548": "who-pain-ladder",
    "855": "complications-of-fractures",
    "8554": "ovarian-cancer",
    "8555": "serotonin-syndrome",
    "8557": "metastatic-cancer",
    "8561": "metastatic-cancer",
    "8564": "lung-cancer",
    "8565": "differentials-of-nausea-and-vomiting-in-oncology",
    "8566": "metastatic-cancer",
    "8568": "differentials-of-shortness-of-breath-in-oncology",
    "857": "colles-fractures",
    "8572": "iron-deficiency-anaemia",
    "8579": "sickle-cell-disease",
    "8583": "haemolytic-anaemia",
    "8584": "paroxysmal-nocturnal-haemoglobinuria",
    "8588": "tumour-lysis-syndrome",
    "8589": "disseminated-intravascular-coagulation",
    "8591": "abnormal-blood-film",
    "8594": "immune-thrombocytopenia",
    "8595": "abnormal-blood-film",
    "8598": "acute-myeloid-leukaemia-aml",
    "8600": "chronic-myeloid-leukaemia-cml",
    "8602": "non-hodgkin-lymphoma",
    "8605": "multiple-myeloma",
    "8606": "paraproteinaemias",
    "8607": "paraproteinaemias",
    "8609": "coagulation-disorders",
    "8612": "coagulation-disorders",
    "8618": "hyposplenism-splenectomy",
    "8621": "myelofibrosis",
    "8622": "atopic-dermatitis-eczema",
    "863": "scaphoid-fractures",
    "8635": "ng-tube-positioning",
    "8638": "occupational-lung-disease",
    "864": "supracondylar-fractures-of-the-humerus",
    "865": "joint-dislocation-subluxation",
    "867": "peripheral-nerve-injuries-palsies",
    "8674": "whooping-cough",
    "8677": "bronchiolitis",
    "8678": "childhood-hip-and-leg-disorders",
    "868": "peripheral-nerve-injuries-palsies",
    "8680": "rashes-in-children",
    "8682": "patent-ductus-arteriosus",
    "8683": "rickets",
    "8687": "breath-holding-attacks-and-reflex-anoxic-seizures",
    "8689": "minimal-change-disease",
    "8690": "acute-lymphoblastic-leukaemia-in-children",
    "8691": "features-of-innocent-murmurs-in-children",
    "8692": "jaundice",
    "8693": "coarctation-of-aorta",
    "8695": "paediatric-basic-life-support",
    "87": "loop-diuretics",
    "8700": "apgar-scores",
    "8701": "childhood-hip-and-leg-disorders",
    "8702": "anaphylaxis",
    "8705": "cerebral-palsy-and-hypoxic-ischaemic-encephalopathy",
    "8706": "pharyngitis-tonsillitis",
    "8708": "juvenile-idiopathic-arthritis",
    "8712": "constipation-in-children",
    "8713": "neonatal-sepsis",
    "8715": "epstein-barr-virus-ebv-2",
    "8718": "cellulitis",
    "8719": "development-in-children",
    "8720": "constipation-in-children",
    "8721": "muscular-dystrophies",
    "8723": "acute-otitis-media-paediatrics-2",
    "8724": "asa-guidelines",
    "8726": "asa-guidelines",
    "8727": "asa-guidelines",
    "8728": "asa-guidelines",
    "8729": "airway-management",
    "8730": "local-anaesthetic-toxicity",
    "8731": "post-operative-nausea-and-vomiting",
    "8732": "malignant-hyperthermia",
    "8734": "airway-management",
    "8735": "malignant-hyperthermia",
    "8736": "management-of-head-trauma",
    "8738": "local-anaesthetic-toxicity",
    "874": "bone-malignancies",
    "8740": "parenteral-feeding",
    "8742": "sepsis",
    "8744": "epidural-anaesthesia",
    "8746": "substance-use-disorder",
    "8747": "pre-operative-fasting",
    "8748": "substance-use-disorder",
    "8749": "emergency-management-of-status-epilepticus",
    "875": "haemoptysis-differentials",
    "8757": "rapid-sequence-induction",
    "8761": "intravenous-fluid-resuscitation",
    "8762": "intravenous-fluid-resuscitation",
    "8764": "emergency-management-of-anaphylaxis",
    "8765": "post-operative-nausea-and-vomiting",
    "8766": "post-operative-nausea-and-vomiting",
    "8767": "post-operative-nausea-and-vomiting",
    "8768": "post-operative-nausea-and-vomiting",
    "8771": "bradyarrhythmias",
    "8772": "pain-management",
    "8774": "ecg-set-up",
    "8775": "achalasia",
    "8776": "gastro-oesophageal-reflux-disease",
    "8778": "achalasia",
    "8780": "dysphagia",
    "8781": "dyspepsia",
    "8783": "helicobacter-pylori",
    "8784": "vitamin-b12-and-folate-deficiency",
    "8785": "peptic-ulcer-disease-2",
    "8787": "cholera",
    "8788": "coeliac-disease",
    "8789": "coeliac-disease",
    "8790": "gastroenteritis",
    "8791": "giardiasis",
    "8792": "whipples-disease",
    "8793": "malabsorption",
    "8795": "crohns-disease",
    "8796": "crohns-disease",
    "8798": "ulcerative-colitis",
    "8799": "ulcerative-colitis",
    "880": "pneumonia",
    "8800": "clostridium-difficile-2",
    "8801": "clostridium-difficile-2",
    "8802": "colorectal-cancer",
    "8803": "colorectal-cancer",
    "8804": "iatrogenic-diarrhoea-and-constipation",
    "8805": "melanosis-coli",
    "8806": "anti-emetics",
    "8810": "vitamin-deficiency-syndromes",
    "8811": "liver-failure",
    "8814": "cirrhosis",
    "8815": "cirrhosis",
    "8816": "gilberts-syndrome",
    "8817": "hepatitis-viruses",
    "8818": "hepatitis-viruses",
    "8819": "haemochromatosis",
    "8820": "jaundice",
    "8821": "liver-failure",
    "8824": "wilsons-disease",
    "8827": "arterial-thrombosis-embolism",
    "883": "pneumonia",
    "8836": "intestinal-ischaemia",
    "8837": "peripheral-vascular-disease",
    "8839": "peripheral-vascular-disease",
    "884": "pneumonia",
    "8840": "peripheral-vascular-disease",
    "8841": "carotid-artery-stenosis",
    "8842": "carotid-artery-stenosis",
    "8843": "buergers-disease-thromboangiitis-obliterans",
    "8844": "venous-ulcers-2",
    "8846": "aortic-aneurysm",
    "8851": "venous-insufficiency-varicose-veins",
    "8855": "gynaecomastia",
    "886": "pneumonia",
    "8862": "chronic-urinary-retention",
    "8864": "renal-stones-and-renal-colic",
    "8868": "types-of-urinary-incontinence",
    "8869": "urinary-incontinence",
    "887": "pneumonia",
    "8872": "priapism",
    "8875": "urethral-discharge",
    "8877": "gastrointestinal-bleeding",
    "8878": "acute-cholangitis",
    "888": "at-risk-groups-for-pneumococcal-vaccine",
    "8880": "management-of-head-trauma",
    "8884": "anal-fissure",
    "8885": "management-of-wound-dehiscence",
    "8886": "peptic-ulcer-disease-2",
    "8893": "peri-operative-medication-optimisation",
    "8894": "colorectal-cancer",
    "8897": "gastric-cancer",
    "8899": "venous-insufficiency-varicose-veins",
    "890": "pneumonia",
    "8900": "pancreatic-cancer",
    "8901": "abdominal-scars",
    "8903": "burns",
    "8905": "asa-guidelines",
    "8906": "peri-operative-medication-optimisation",
    "8907": "ingested-foreign-body",
    "891": "pneumonia",
    "8912": "aortic-aneurysm",
    "8917": "haemorrhoids",
    "8918": "peri-operative-medication-optimisation",
    "8920": "intestinal-obstruction-and-ileus",
    "8924": "colonic-polyps",
    "8925": "angiodysplasia",
    "8929": "constipation-in-children",
    "8930": "constipation-in-children",
    "8931": "liver-failure",
    "894": "pneumocystis-pneumonia",
    "8941": "acute-cholangitis",
    "8944": "hepatitis-viruses",
    "8945": "haemochromatosis",
    "8946": "primary-biliary-cholangitis",
    "8947": "hepatocellular-carcinoma",
    "8949": "interstitial-lung-disease",
    "8952": "interstitial-lung-disease",
    "8953": "interstitial-lung-disease",
    "8955": "interstitial-lung-disease",
    "8956": "interstitial-lung-disease",
    "8957": "interstitial-lung-disease",
    "896": "bronchiectasis",
    "8961": "cushings-syndrome",
    "8962": "cushings-syndrome",
    "8964": "hyperaldosteronism-and-conns-syndrome-2",
    "8965": "hyperaldosteronism-and-conns-syndrome-2",
    "8966": "hyperaldosteronism-and-conns-syndrome-2",
    "8967": "patterns-of-thyroid-disease",
    "8969": "hyperthyroidism-2",
    "897": "bronchiectasis",
    "8970": "hyperthyroidism-2",
    "8971": "hypothyroidism",
    "8972": "amiodarone-and-side-effects",
    "8973": "subclinical-hypothyroidism",
    "8974": "thyroid-nodules",
    "8976": "development-in-children",
    "8977": "development-in-children",
    "8978": "development-in-children",
    "8979": "development-in-children",
    "898": "bronchiectasis",
    "8981": "development-in-children",
    "8983": "development-in-children",
    "8987": "ovarian-cancer",
    "8992": "cervical-cancer",
    "8993": "cervical-cancer",
    "8998": "vaginal-birth-after-caesarean-section",
    "9000": "complications-of-labour",
    "9003": "asthma-in-children",
    "9004": "cystic-fibrosis",
    "9005": "croup",
    "9006": "pneumonia",
    "901": "lung-cancer",
    "9011": "gastro-oesophageal-reflux-in-children",
    "9013": "giant-cell-arteritis",
    "9015": "meningitis",
    "9020": "subarachnoid-haemorrhage",
    "9021": "ischaemic-stroke",
    "9022": "ischaemic-stroke",
    "9023": "ischaemic-stroke",
    "9024": "ischaemic-stroke",
    "9025": "ischaemic-stroke",
    "9029": "ischaemic-stroke",
    "903": "lung-cancer",
    "9034": "alcohol-withdrawal",
    "9035": "chronic-pancreatitis",
    "9036": "chronic-pancreatitis",
    "9038": "acute-pancreatitis",
    "904": "carcinoid-tumours",
    "9042": "oesophageal-cancer",
    "9044": "gastric-cancer",
    "9045": "gastric-cancer",
    "9047": "gastric-cancer",
    "9049": "testicular-torsion",
    "905": "asthma",
    "9055": "prostate-cancer",
    "9057": "peri-operative-medication-optimisation",
    "9059": "asa-guidelines",
    "906": "eosinophilic-granulomatosis-with-polyangiitis-churg-strauss",
    "9060": "asa-guidelines",
    "9061": "asa-guidelines",
    "9063": "peri-operative-medication-optimisation",
    "9064": "complications-of-central-line-insertion",
    "9066": "post-operative-pyrexia",
    "9068": "peri-operative-medication-optimisation",
    "9072": "vaginal-prolapse",
    "9076": "irregular-menstrual-bleeding",
    "9077": "polyendocrine-metabolic-ovarian-syndrome",
    "908": "asthma",
    "9080": "ovarian-cysts",
    "9084": "common-genito-urinary-infections",
    "9086": "overactive-bladder-syndrome",
    "9087": "menorrhagia",
    "9089": "dysmenorrhoea",
    "909": "chronic-obstructive-pulmonary-disease-copd-2",
    "9094": "genetic-syndromes-and-cancer",
    "9095": "specific-side-effects-of-chemotherapy",
    "9096": "lung-cancer",
    "9099": "pneumocystis-pneumonia",
    "91": "loop-diuretics",
    "9102": "primary-essential-hypertension-2",
    "9106": "malignant-melanoma",
    "9109": "salivary-tumours",
    "911": "chronic-obstructive-pulmonary-disease-copd-2",
    "9115": "cytochrome-p450-enzymes",
    "9117": "chronic-pancreatitis",
    "912": "chronic-obstructive-pulmonary-disease-copd-2",
    "9123": "hepatitis-viruses",
    "9124": "hepatitis-viruses",
    "9125": "hepatitis-viruses",
    "9128": "hepatitis-viruses",
    "9131": "hiatus-hernia",
    "9132": "iatrogenic-diarrhoea-and-constipation",
    "914": "asthma",
    "9141": "genetic-syndromes-and-cancer",
    "9144": "coeliac-disease",
    "9145": "gastroenteritis",
    "9147": "eating-disorders",
    "9149": "antipsychotics",
    "915": "pneumonia",
    "9150": "depression",
    "9151": "alcohol-withdrawal-and-opioid-withdrawal",
    "9152": "descriptive-psychopathology-and-thought-disorder",
    "9154": "bulimia",
    "9155": "obsessive-compulsive-disorder",
    "9158": "lithium",
    "9160": "postpartum-depression",
    "9161": "postpartum-psychosis",
    "9162": "substance-use-disorder",
    "9164": "substance-use-disorder",
    "9165": "substance-use-disorder",
    "9166": "antidepressants",
    "9167": "antipsychotics",
    "9169": "delirium",
    "917": "lung-abscess",
    "9171": "substance-use-disorder",
    "9174": "antidepressants",
    "9175": "medically-unexplained-symptoms",
    "9177": "descriptive-psychopathology-and-thought-disorder",
    "9178": "lithium",
    "9179": "normal-pressure-hydrocephalus",
    "918": "lung-cancer",
    "9185": "alzheimers-disease",
    "9187": "antipsychotics",
    "9188": "antipsychotics",
    "9189": "alcohol-withdrawal-and-opioid-withdrawal",
    "919": "lung-cancer",
    "9190": "lithium",
    "9191": "eating-disorders",
    "9193": "antidepressants",
    "9195": "medically-unexplained-symptoms",
    "9199": "schizophrenia",
    "92": "ace-inhibitors",
    "920": "lung-cancer",
    "9200": "schizophrenia",
    "9201": "schizophrenia",
    "9205": "medically-unexplained-symptoms",
    "9206": "medically-unexplained-symptoms",
    "9207": "medically-unexplained-symptoms",
    "921": "cystic-fibrosis",
    "9210": "bipolar-affective-disorder",
    "9214": "creutzfeldt-jakob-disease-cjd",
    "9215": "creutzfeldt-jakob-disease-cjd",
    "9220": "psychotic-disorder",
    "9226": "wernicke-encephalopathy-wernicke-korsakoff-syndrome",
    "9228": "descriptive-psychopathology-and-thought-disorder",
    "923": "pneumonia",
    "9231": "eponymous-syndromes",
    "9232": "eponymous-syndromes",
    "9233": "eponymous-syndromes",
    "9234": "eponymous-syndromes",
    "9238": "antidepressants",
    "9239": "antidepressants",
    "9241": "substance-use-disorder",
    "9249": "antidepressants",
    "9250": "the-mental-health-act",
    "9251": "bulimia",
    "9255": "alcohol-withdrawal",
    "9262": "bipolar-affective-disorder",
    "9263": "bipolar-affective-disorder",
    "9270": "substance-use-disorder",
    "9272": "eponymous-syndromes",
    "9273": "eponymous-syndromes",
    "9275": "acute-stress-reaction",
    "9279": "normal-pressure-hydrocephalus",
    "9284": "postpartum-psychosis",
    "9285": "wernicke-encephalopathy-wernicke-korsakoff-syndrome",
    "9296": "creutzfeldt-jakob-disease-cjd",
    "9299": "vitamin-deficiency-syndromes",
    "930": "coeliac-disease",
    "9306": "acid-base-abnormality",
    "932": "colorectal-cancer",
    "9352": "spinal-cord-grey-matter",
    "9353": "upper-motor-neuron-lesions",
    "9354": "visual-pathway-anatomy",
    "9355": "pupillary-light-reflex",
    "9356": "dorsal-columns",
    "9357": "pagets-disease-of-the-bone",
    "9358": "axillary-nerve-injury",
    "9359": "the-autonomic-nervous-system",
    "9360": "fat-digestion",
    "9361": "coagulation-abnormalities",
    "9362": "coagulation-cascade-and-fibrinolytic-pathway",
    "9363": "lipid-metabolism",
    "9364": "lipid-transport",
    "9365": "fat-digestion",
    "9366": "fat-digestion",
    "9371": "protein-structure",
    "9372": "oxygen-dissociation-curve",
    "9373": "purines-and-pyrimidines",
    "9374": "purines-and-pyrimidines",
    "9376": "haemoglobin-structure-and-synthesis",
    "9377": "disorders-of-haem-synthesis",
    "9378": "cell-cycle",
    "9379": "citric-acid-cycle",
    "938": "crohns-disease",
    "9380": "citric-acid-cycle",
    "9381": "electron-transport-and-oxidative-phosphorylation",
    "9383": "cell-signalling",
    "9388": "glucose-metabolism",
    "9389": "amino-acids",
    "9391": "glucose-metabolism",
    "9392": "glucose-metabolism",
    "9393": "glucose-metabolism",
    "9394": "glucose-metabolism",
    "9398": "osteogenesis-imperfecta",
    "940": "ulcerative-colitis",
    "9400": "abnormal-derivatives-of-haemoglobin",
    "9401": "pulmonary-dynamics",
    "9402": "pulmonary-dynamics",
    "9403": "lung-volumes-and-capacities",
    "9404": "lung-volumes-and-capacities",
    "9406": "pulmonary-circulation",
    "9409": "control-of-breathing",
    "941": "malabsorption",
    "9412": "acid-base-abnormality",
    "9413": "cardiac-performance",
    "9414": "distribution-and-measurement-of-body-fluids",
    "9415": "cardiac-action-potential",
    "9418": "cardiac-cycle",
    "9419": "cardiac-performance",
    "942": "ulcerative-colitis",
    "9420": "cardiac-performance",
    "9421": "determinants-of-blood-pressure",
    "9422": "determinants-of-blood-pressure",
    "9424": "functions-of-the-kidney",
    "9425": "antidiuretic-hormone-and-the-kidney",
    "9426": "renin-angiotensin-system",
    "9427": "renin-angiotensin-system",
    "9429": "thiazide-diuretics",
    "9430": "glucose-metabolism",
    "9432": "cardiac-action-potential",
    "9433": "cardiac-action-potential",
    "9434": "osteoporosis-and-fragility-fractures",
    "9435": "nsaids",
    "9436": "statins",
    "9438": "biosynthesis-of-adrenal-steroids",
    "9443": "luteinising-hormone-lh-and-follicle-stimulating-hormone-fsh",
    "9445": "hyperprolactinaemia",
    "9446": "thyroid-physiology",
    "9449": "treatment-of-bradycardia-with-adverse-features",
    "9451": "stable-angina",
    "946": "vitamin-deficiency-syndromes",
    "9460": "tinea",
    "9461": "pain-management",
    "9462": "opioid-toxicity",
    "9465": "ischaemic-stroke",
    "9466": "iatrogenic-diarrhoea-and-constipation",
    "9468": "clinical-features-following-toxin-ingestion-in-the-emergency-setting",
    "9469": "hyperlipidaemia",
    "947": "substance-use-disorder",
    "9471": "primary-essential-hypertension-2",
    "9473": "amiodarone-and-side-effects",
    "9475": "anti-emetics",
    "948": "blood-products-groups-and-transfusions",
    "9483": "cytochrome-p450-enzymes",
    "9485": "drug-eruptions",
    "9486": "jaundice",
    "9487": "long-qt-syndrome",
    "9489": "potassium-disorders",
    "9491": "abnormal-blood-film",
    "9498": "scaphoid-fractures",
    "9500": "pneumocystis-pneumonia",
    "9501": "pneumocystis-pneumonia",
    "9502": "chronic-heart-failure",
    "9503": "emergency-management-of-pneumothorax",
    "9504": "emergency-management-of-pneumothorax",
    "9506": "emergency-management-of-pneumothorax",
    "9508": "peptic-ulcer-disease-2",
    "951": "pulmonary-embolism",
    "9512": "ischaemic-stroke",
    "9513": "haemorrhagic-stroke",
    "9514": "emergency-management-of-extradural-haemorrhage",
    "9516": "metastatic-spinal-cord-compression",
    "9518": "gallstones-and-biliary-colic",
    "9519": "renal-stones-and-renal-colic",
    "952": "sepsis",
    "9522": "management-of-head-trauma",
    "9523": "management-of-head-trauma",
    "9524": "management-of-head-trauma",
    "9527": "acute-kidney-injury",
    "9529": "haematuria",
    "9531": "pulmonary-embolism",
    "9532": "deep-vein-thrombosis-dvt-2",
    "9533": "delirium",
    "9534": "valid-consent",
    "9535": "toxic-shock-syndrome",
    "9543": "testicular-torsion",
    "9544": "streptococcal-sore-throat",
    "9546": "croup",
    "9548": "asthma-in-children",
    "9550": "asthma-in-children",
    "9551": "croup",
    "9553": "investigating-head-injury-in-children",
    "9560": "stridor-paediatrics",
    "9561": "stridor-paediatrics",
    "9562": "paediatric-basic-life-support",
    "9563": "acute-respiratory-distress-syndrome",
    "9565": "epiglottitis",
    "9567": "bronchiolitis",
    "9568": "stable-angina",
    "9569": "chronic-heart-failure",
    "957": "chronic-myeloid-leukaemia-cml",
    "9570": "primary-essential-hypertension-2",
    "9571": "infective-endocarditis",
    "9575": "pneumocystis-pneumonia",
    "9576": "chronic-obstructive-pulmonary-disease-copd-2",
    "9577": "pneumothorax",
    "958": "chronic-lymphocytic-leukaemia-cll",
    "9583": "chronic-obstructive-pulmonary-disease-copd-2",
    "9585": "type-2-diabetes",
    "9586": "peri-operative-medication-optimisation",
    "9587": "emergency-management-of-hypoglycaemia",
    "9588": "type-2-diabetes",
    "9590": "emergency-management-of-addisonian-crisis",
    "9592": "advanced-life-support",
    "9593": "advanced-life-support",
    "9594": "advanced-life-support",
    "9595": "advanced-life-support",
    "9597": "advanced-life-support",
    "960": "non-hodgkin-lymphoma",
    "9600": "advanced-life-support",
    "9602": "emergency-management-of-pneumothorax",
    "9605": "airway-management",
    "9606": "advanced-life-support",
    "9608": "advanced-life-support",
    "961": "non-hodgkin-lymphoma",
    "9610": "tachyarrhythmias",
    "9612": "treatment-of-bradycardia-with-adverse-features",
    "9615": "advanced-life-support",
    "9616": "sepsis",
    "9619": "peri-operative-medication-optimisation",
    "962": "non-hodgkin-lymphoma",
    "9625": "post-operative-poor-urine-output",
    "9626": "post-operative-wound-infections",
    "9627": "post-operative-pyrexia",
    "9629": "colorectal-cancer",
    "9631": "lower-urinary-tract-symptoms-luts",
    "9633": "atelectasis",
    "9635": "post-operative-nausea-and-vomiting",
    "964": "aplastic-anaemia",
    "9640": "assessment-and-management-of-c-spine-injury",
    "9643": "burns",
    "9644": "hypothermia-2",
    "9645": "gastro-oesophageal-reflux-disease-2",
    "9646": "gastrointestinal-bleeding",
    "9648": "cholecystitis",
    "9649": "cholecystitis",
    "9651": "acute-pancreatitis",
    "9652": "appendicitis",
    "9654": "ulcerative-colitis",
    "9655": "diverticular-disease-and-diverticulitis",
    "9658": "volvulus",
    "9660": "haemorrhoids",
    "9665": "complications-of-labour",
    "9667": "diabetes-in-pregnancy",
    "9670": "induction-of-labour",
    "9672": "antepartum-haemorrhage",
    "9674": "postpartum-haemorrhage",
    "9675": "induction-of-labour",
    "9679": "iron-deficiency-anaemia",
    "968": "essential-thrombocythaemia",
    "9681": "epistaxis",
    "9682": "sepsis",
    "9684": "neutropenia-including-neutropenic-sepsis",
    "9688": "high-inr",
    "9689": "sodium-disorders",
    "9698": "depression",
    "9699": "antidepressants",
    "97": "accessory-molecules",
    "9700": "serotonin-syndrome",
    "9701": "antidepressants",
    "9703": "bipolar-affective-disorder",
    "9705": "tricyclic-antidepressant-overdose",
    "9708": "iatrogenic-diarrhoea-and-constipation",
    "9709": "irritable-bowel-syndrome-ibs-2",
    "9712": "haematuria",
    "9714": "acute-kidney-injury",
    "9720": "sepsis",
    "9723": "alzheimers-disease",
    "9726": "ischaemic-stroke",
    "9729": "parkinsonism-including-parkinson-disease",
    "9731": "subarachnoid-haemorrhage",
    "9733": "low-back-pain-sciatica",
    "9734": "septic-arthritis",
    "9739": "generalised-pruritis",
    "974": "multiple-myeloma",
    "9740": "dyspepsia",
    "9741": "dyspepsia",
    "9742": "generalised-pruritis",
    "9743": "paracetamol-overdose-2",
    "9744": "liver-failure",
    "9745": "alcohol-withdrawal",
    "9747": "ulcerative-colitis",
    "9748": "crohns-disease",
    "9749": "crohns-disease",
    "9752": "sodium-disorders",
    "9757": "breast-cancer",
    "976": "amyloidosis",
    "9760": "haematuria",
    "9761": "lower-urinary-tract-symptoms-luts",
    "9762": "prostate-cancer",
    "9764": "types-of-urinary-incontinence",
    "9766": "testicular-cancer",
    "9771": "end-of-life-care-medications",
    "9775": "end-of-life-care-medications",
    "9777": "end-of-life-care-medications",
    "9781": "antipsychotics",
    "9782": "antipsychotics",
    "9784": "antipsychotics",
    "9790": "end-of-life-care-medications",
    "9793": "end-of-life-care-medications",
    "98": "accessory-molecules",
    "980": "coagulation-disorders",
    "9800": "end-of-life-care-medications",
    "9804": "urinary-tract-calculi",
    "9807": "prostate-cancer",
    "9812": "generalised-pruritis",
    "9813": "otitis-media-2",
    "9818": "infective-keratitis",
    "9820": "subdural-haemorrhage",
    "9824": "pulmonary-embolism",
    "9826": "emergency-management-of-status-epilepticus",
    "9829": "emergency-management-of-acute-exacerbation-of-copd",
    "9831": "emergency-management-of-acute-asthma-exacerbation",
    "9834": "emergency-management-of-atrial-fibrillation",
    "9836": "emergency-management-of-acute-pulmonary-oedema",
    "9837": "acute-coronary-syndrome",
    "984": "acute-pancreatitis",
    "9842": "emergency-management-of-hypoglycaemia",
    "9843": "emergency-management-of-diabetic-ketoacidosis",
    "9844": "the-glasgow-coma-scale",
    "9845": "deep-vein-thrombosis-dvt-2",
    "9846": "arterial-thrombosis-embolism",
    "9847": "necrotising-fasciitis",
    "9849": "aortic-aneurysm",
    "9851": "acute-pancreatitis",
    "9853": "emergency-management-of-upper-gi-bleed",
    "9855": "burns",
    "9856": "management-of-head-trauma",
    "9858": "post-operative-poor-urine-output",
    "9859": "post-operative-pyrexia",
    "986": "peri-operative-medication-optimisation",
    "9860": "management-of-wound-dehiscence",
    "9863": "cirrhosis",
    "9866": "cauda-equina-syndrome",
    "9868": "emergency-management-of-pneumothorax",
    "987": "peri-operative-medication-optimisation",
    "9875": "acute-pancreatitis",
    "9878": "aortic-aneurysm",
    "9880": "fractures-including-pathological-fractures",
    "9881": "fractured-neck-of-femur",
    "9882": "fractured-neck-of-femur",
    "9885": "montgomery-ruling",
    "9887": "duty-of-care-and-medical-negligence",
    "9889": "advanced-decisions-and-advanced-statements",
    "9894": "attention-deficit-hyperactivity-disorder",
    "9898": "malrotation",
    "99": "accessory-molecules",
    "9900": "cellulitis",
    "9902": "parvovirus-b19",
    "9903": "sickle-cell-disease",
    "9904": "henoch-schonlein-purpura",
    "9909": "non-accidental-injury",
    "991": "management-of-wound-dehiscence",
    "9913": "supracondylar-fractures-of-the-humerus",
    "9915": "osteomyelitis",
    "9916": "carpal-tunnel-syndrome",
    "9917": "primary-essential-hypertension-2",
    "9919": "vertigo-and-dizziness",
    "992": "post-operative-pyrexia",
    "9920": "acute-tonsillitis",
    "9921": "combined-hormonal-contraception",
    "9924": "calcium-disorders",
    "9927": "hypomagnasaemia",
    "9928": "hypomagnasaemia",
    "993": "post-operative-poor-urine-output",
    "9930": "acute-coronary-syndrome",
    "9935": "types-of-respiratory-failure",
    "9936": "types-of-respiratory-failure",
    "9937": "emergency-management-of-acute-asthma-exacerbation",
    "9938": "intestinal-ischaemia",
    "9940": "emergency-management-of-hypoglycaemia",
    "9944": "neutropenia-including-neutropenic-sepsis",
    "9945": "acute-phase-reactants",
    "9946": "liver-failure",
    "9947": "adrenal-insufficiency-and-addisons-disease-2",
    "9949": "acid-base-abnormality",
    "9950": "septic-arthritis",
    "9951": "subarachnoid-haemorrhage",
    "9953": "pleural-effusion",
    "9954": "pleural-effusion",
    "9959": "refeeding-syndrome",
    "9960": "alcohol-withdrawal-and-opioid-withdrawal",
    "9963": "methotrexate",
    "9968": "cholecystitis",
    "9971": "intestinal-obstruction-and-ileus",
    "9972": "ectopic-pregnancy",
    "9977": "menorrhagia",
    "9979": "endometriosis",
    "9980": "menorrhagia",
    "9982": "endometriosis",
    "9984": "cervical-cancer",
    "9985": "ovarian-cancer",
    "9996": "bartholins-gland",
    "9997": "infertility-subfertility"
  };
  function fillerOnly(s) {
    var toks = String(s || "").split(" ").filter(Boolean);
    for (var i = 0; i < toks.length; i++) { if (!DIAG_FILL[toks[i]]) return false; }
    return true;
  }
  function vignette(text) {
    var q = String(text || ""), ql = questionLine(q), i = q.lastIndexOf(ql);
    return i > 0 ? q.slice(0, i) : "";
  }
  function subjectKeys(text, checkNegated) {
    var list = keysIn(text), out = [];
    for (var i = 0; i < list.length; i++) {
      var f = list[i], p = text.indexOf(f.padded);
      if (p < 0) continue;
      var before = text.slice(Math.max(0, p - 45), p) + " ", skip = false, j;
      for (j = 0; j < COMORB_CUES.length; j++) { if (before.indexOf(COMORB_CUES[j]) >= 0) { skip = true; break; } }
      if (skip) continue;
      if (checkNegated) {
        var b2 = text.slice(Math.max(0, p - 10), p) + " ";
        for (j = 0; j < NEGATION_CUES.length; j++) { if (b2.indexOf(NEGATION_CUES[j]) >= 0) { skip = true; break; } }
        if (skip) continue;
      }
      out.push(f);
    }
    return out;
  }
  function diagnosisNote(card) {
    var ox = (card.ox && card.ox.length ? card.ox[0] : card.x) || "";
    if (!ox) return null;
    var t = " " + normText(ox) + " ";
    var cues = DIAG_CUES_A.concat(DIAG_CUES_B), vigSlugs = null;
    for (var ci = 0; ci < cues.length; ci++) {
      var cue = cues[ci], from = 0;
      while (true) {
        var p = t.indexOf(cue, from);
        if (p < 0) break;
        var ws = p + cue.length, w = t.slice(ws, Math.min(t.length, ws + 110));
        var hits = keysIn(w).filter(function (f) { return f.words >= 2 || f.len >= 12; });
        hits.sort(function (a, b) { return b.len - a.len; });
        for (var h = 0; h < hits.length; h++) {
          var f = hits[h], kp = w.indexOf(f.padded);
          if (kp < 0) continue;
          var gap = w.slice(0, kp), bad = false, i;
          if (!fillerOnly(gap)) continue;
          for (i = 0; i < DIAG_BLOCK.length; i++) { if (gap.indexOf(DIAG_BLOCK[i]) >= 0) { bad = true; break; } }
          if (bad) continue;
          if (!vigSlugs) {
            vigSlugs = {};
            keysIn(" " + normText(vignette(card.q)) + " ").forEach(function (x) { vigSlugs[x.slug] = 1; });
          }
          if (vigSlugs[f.slug]) continue;
          return { slug: f.slug, tier: 2, len: f.len };
        }
        from = p + cue.length;
      }
    }
    return null;
  }
  function noteFor(card) {
    if (!NOTES.length || !card || !card.q) return null;
    if (!noteKeys) buildNoteIndex();
    var ql = " " + normText(questionLine(card.q)) + " ";
    var ans = " " + normText(card.o && card.o[0] ? card.o[0] : "") + " ";
    var best = null;
    function consider(list, tier) {
      for (var i = 0; i < list.length; i++) {
        var f = list[i], c = { slug: f.slug, tier: tier, len: f.len };
        if (!best || c.tier < best.tier || (c.tier === best.tier && c.len > best.len)) best = c;
      }
    }
    /* Phase 1: link only when the condition is what the card is about. The
       question line and the correct answer carry the subject. A condition named
       as a comorbidity in the vignette, or inside a negated answer ("no CKD"),
       is not the subject, so it is dropped instead of linked. */
    consider(subjectKeys(ans, true), 1);
    consider(subjectKeys(ql, false), 1);
    if (!best) best = diagnosisNote(card);
    if (!best && card.id != null && VERIFIED_LINKS[card.id]) return noteBySlug(VERIFIED_LINKS[card.id]);
    return best ? noteBySlug(best.slug) : null;
  }
  function noteCount() { return NOTES.length; }
  /* Import: reads a notes file the reader picks, and never fails quietly. Each
     stage says what it is doing, gives the browser a frame to paint it, and the
     write is read back before the page reloads, so a half-saved library is
     reported instead of looking like nothing happened. */
  function importNotes() {
    var inp = document.createElement("input");
    inp.type = "file";
    inp.accept = ".txt,.zip,.json,text/plain,application/zip,application/json";
    inp.addEventListener("change", function () {
      var f = inp.files && inp.files[0];
      if (!f) return;
      var box = el("div", "koi-import-state");
      box.setAttribute("role", "status");
      box.setAttribute("aria-live", "polite");
      document.body.appendChild(box);
      function say(msg) { box.classList.remove("is-bad"); box.textContent = msg; }
      function fail(msg) { box.classList.add("is-bad"); box.textContent = msg; }
      function rest() { return new Promise(function (r) { setTimeout(r, 40); }); }
      say("Reading " + f.name + " (" + (Math.round(f.size / 104857.6) / 10) + " MB)…");
      var fr = new FileReader();
      fr.onerror = function () { fail("Could not open that file. Try picking it again."); };
      fr.onload = function () {
        var buf = fr.result;
        fr = null;
        say("Unpacking…");
        rest().then(function () {
          if (window.KoiStore && window.KoiStore.readBankFile) return window.KoiStore.readBankFile(buf, { name: f.name, size: f.size });
          return new TextDecoder().decode(buf);
        }).then(function (text) {
          say("Reading " + Math.round(text.length / 1048576) + " MB of notes…");
          return rest().then(function () {
            var raw = text, d = null, err = null;
            try { d = JSON.parse(text); } catch (e) { err = e; }
            text = null;
            if (!d) throw new Error("The file opened, but its text is not readable as notes" + (err && err.message ? " (" + err.message + ")" : "") + ". Try downloading it again.");
            var list = Array.isArray(d.notes) ? d.notes : Array.isArray(d) ? d : null;
            if (!list || !list.length) throw new Error("That file has no notes in it.");
            return { list: list, version: d.version || "", text: raw };
          });
        }).then(function (got) {
          say("Saving " + got.list.length.toLocaleString("en-GB") + " notes on this device…");
          return rest().then(function () {
            if (!window.KoiStore || !window.KoiStore.put) throw new Error("This browser cannot store the notes here.");
            /* one string, not a graph of objects: cheaper to write on a phone, and
               the page parses it back at boot in milliseconds */
            var rec = { text: got.text, version: got.version, count: got.list.length };
            return window.KoiStore.put("notesText", rec).then(function () {
              return window.KoiStore.get("notesText");
            }).then(function (back) {
              if (!back || typeof back.text !== "string" || back.text.length !== rec.text.length) {
                throw new Error("The notes did not save completely. Try again with this tab in the foreground.");
              }
            }).then(function () {
              say("Saved " + got.list.length.toLocaleString("en-GB") + " notes. Opening the library…");
              setTimeout(function () { location.reload(); }, 450);
            });
          });
        }).catch(function (e) {
          fail(e && e.message ? e.message : String(e));
        });
      };
      fr.readAsArrayBuffer(f);
    });
    inp.click();
  }
  /* ── knowledge library ───────────────────────────────────────────────────
     The notes are a Quesmed base with our corrections in a private file the reader imports; this
     is the reading side of them. A searchable index, a note that folds away
     by section, and the join to the questions in the bank that ask about it. */
  var LIB = store("koi.off.lib.v1", { q: "", spec: "", open: {}, size: 2, openAll: false });
  var REDUCE = !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  var cardNoteCache = null, libHay = null, libSpecs = null;
  function libSave() { save("koi.off.lib.v1", LIB); }

  /* Which note a card belongs to, worked out once for the whole bank: the same
     rule the reader already uses after an answer, narrowed to the candidates
     whose first word appears in the stem so 1,700 cards stay quick. */
  function buildCardNoteCache() {
    if (cardNoteCache) return cardNoteCache;
    var map = {};
    /* one matcher, so the count under a question can never disagree with the note
       that question actually opens; a card that throws on its own must not take the
       whole cache down with it */
    for (var i = 0; i < BANK.length; i++) {
      try { map[BANK[i].id] = noteFor(BANK[i]); } catch (e) { map[BANK[i].id] = null; }
    }
    cardNoteCache = map;
    return cardNoteCache;
  }
  function noteForCard(card) {
    if (!card) return null;
    if (cardNoteCache && cardNoteCache[card.id] !== undefined) return cardNoteCache[card.id];
    try { return noteFor(card); } catch (e) { return null; }
  }
  function cardsForNote(slug) {
    var map = buildCardNoteCache(), out = [];
    BANK.forEach(function (c) { var n = map[c.id]; if (n && n.slug === slug) out.push(c); });
    return out;
  }
  function cardState(id, sets) {
    var s = sets || histSets(), sid = shortId(id);
    return s.w[sid] ? "wrong" : s.r[sid] ? "right" : "new";
  }
  function libNotes() {
    return NOTES.slice().sort(function (a, b) {
      var sa = a.specialty || "Other", sb = b.specialty || "Other";
      return sa === sb ? a.condition.localeCompare(b.condition) : sa.localeCompare(sb);
    });
  }
  var libBody = null, libHit = {};
  function libSearchIndex() {
    if (libHay) return libHay;
    libHay = {};
    NOTES.forEach(function (n) {
      var bits = [n.condition, n.specialty || ""].concat(n.aliases || []);
      (n.sections || []).forEach(function (s) { bits.push(s.heading || ""); });
      libHay[n.slug] = " " + normText(bits.join(" ")) + " ";
    });
    return libHay;
  }
  function libBodyIndex() {
    if (libBody) return libBody;
    libBody = {};
    NOTES.forEach(function (n) {
      libBody[n.slug] = (n.sections || []).map(function (s) { return " " + normText(s.body_markdown || "") + " "; });
    });
    return libBody;
  }
  /* a word start in the name, alias, specialty or a heading first, then the text */
  function libFind(n, nq) {
    libSearchIndex();
    if (libHay[n.slug].indexOf(" " + nq) >= 0) { libHit[n.slug] = null; return true; }
    var bodies = libBodyIndex()[n.slug] || [], secs = n.sections || [];
    for (var i = 0; i < bodies.length; i++) {
      if (bodies[i].indexOf(" " + nq) >= 0) {
        libHit[n.slug] = (secs[i] && secs[i].heading) || "";
        return true;
      }
    }
    return false;
  }
  function libPreview(text) {
    var t = String(text || "")
      .replace(/```[\s\S]*?```/g, " ")
      .replace(/^#{1,6}\s*/gm, "")
      .replace(/^\s*[-*+]\s+/gm, "")
      .replace(/^\s*\d+[.)]\s+/gm, "")
      .replace(/[|>*_`~]/g, " ")
      .replace(/==|\+\+/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (t.length <= 110) return t;
    var cut = t.slice(0, 110);
    return cut.slice(0, Math.max(40, cut.lastIndexOf(" "))) + "…";
  }
  /* the folded row shows the line that carries a highlight, markers kept, so a
     note's colour is on screen before any section is opened */
  function balanceMarks(str) {
    var out = String(str || "");
    ["==", "++", "~~", "**", "__"].forEach(function (m) {
      var parts = out.split(m);
      if (parts.length % 2 === 0) out = parts.slice(0, parts.length - 1).join(m);
    });
    return out;
  }
  function libPreviewMarked(text) {
    var raw = String(text || "").replace(/```[\s\S]*?```/g, " ").replace(/\r/g, "");
    var hit = raw.match(/==[^=]+==|\+\+[^+]+\+\+/);
    var t = "";
    if (hit) {
      var at = raw.indexOf(hit[0]), from = 0, to = raw.length, i, j;
      for (i = at; i > 0; i--) {
        if (raw.charAt(i - 1) === "\n" && raw.charAt(i - 2) === "\n") { from = i; break; }
        if (raw.charAt(i - 1) === "." && /\s/.test(raw.charAt(i))) { from = i; break; }
      }
      for (j = at + hit[0].length; j < raw.length; j++) {
        if (raw.charAt(j) === "." && (j + 1 >= raw.length || /\s/.test(raw.charAt(j + 1)))) { to = j + 1; break; }
        if (raw.charAt(j) === "\n" && raw.charAt(j + 1) === "\n") { to = j; break; }
      }
      t = raw.slice(from, to);
    } else {
      var lines = raw.split("\n");
      for (var k = 0; k < lines.length; k++) { if (lines[k].trim()) { t = lines[k]; break; } }
      if (!t) t = raw;
    }
    t = t
      .replace(/^#{1,6}\s*/gm, "")
      .replace(/^\s*[-*+]\s+/gm, "")
      .replace(/^\s*\d+[.)]\s+/gm, "")
      .replace(/[|`]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (t.length > 120) {
      var inner = t.match(/==[^=]+==|\+\+[^+]+\+\+/);
      if (inner && inner.index > 40) {
        var back = t.lastIndexOf(" ", Math.max(0, inner.index - 34));
        if (back > 0) t = "…" + t.slice(back + 1);
        inner = t.match(/==[^=]+==|\+\+[^+]+\+\+/);
      }
      if (t.length > 120) {
        if (inner && inner.index + inner[0].length <= 170) t = t.slice(0, inner.index + inner[0].length) + "…";
        else {
          var cut = t.slice(0, 120);
          t = cut.slice(0, Math.max(50, cut.lastIndexOf(" "))) + "…";
        }
      }
    }
    return balanceMarks(t);
  }
  function libMatch(text, q) {
    var frag = document.createDocumentFragment();
    var needle = String(q || "").toLowerCase(), hay = String(text || "").toLowerCase();
    var at = needle ? hay.indexOf(needle) : -1;
    if (at < 0) { frag.appendChild(document.createTextNode(text)); return frag; }
    frag.appendChild(document.createTextNode(text.slice(0, at)));
    frag.appendChild(el("mark", "koi-lib-mark", text.slice(at, at + needle.length)));
    frag.appendChild(document.createTextNode(text.slice(at + needle.length)));
    return frag;
  }
  function libSizeClass() { return "koi-lib-size-" + (LIB.size || 2); }
  function setLibSize(n, panel) {
    LIB.size = Math.max(1, Math.min(3, n)); libSave();
    var hosts = panel ? [panel] : Array.prototype.slice.call(document.querySelectorAll(".koi-lib-host"));
    hosts.forEach(function (h) {
      h.classList.remove("koi-lib-size-1", "koi-lib-size-2", "koi-lib-size-3");
      h.classList.add(libSizeClass());
    });
    document.querySelectorAll(".koi-lib-sizebtn").forEach(function (b) {
      b.setAttribute("aria-pressed", String(Number(b.getAttribute("data-size")) === LIB.size));
    });
  }
  function libSizeButtons(host) {
    var row = el("div", "koi-lib-sizer");
    row.setAttribute("role", "group");
    row.setAttribute("aria-label", "Text size");
    [["1", "A", "Smaller text"], ["2", "A", "Standard text"], ["3", "A", "Larger text"]].forEach(function (o, i) {
      var b = el("button", "koi-lib-sizebtn koi-lib-sizebtn-" + (i + 1), o[1]);
      b.type = "button";
      b.setAttribute("data-size", o[0]);
      b.setAttribute("aria-pressed", String(Number(o[0]) === LIB.size));
      b.setAttribute("aria-label", o[2]);
      b.title = o[2];
      b.addEventListener("click", function () { setLibSize(Number(o[0]), host); });
      row.appendChild(b);
    });
    return row;
  }
  function trapFocus(panel, onClose) {
    function onKey(e) {
      if (e.key === "Escape") { e.preventDefault(); onClose(); return; }
      if (e.key !== "Tab") return;
      var f = panel.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), summary, textarea, [tabindex]:not([tabindex="-1"])');
      var list = Array.prototype.filter.call(f, function (n) { return n.offsetParent !== null || n === document.activeElement; });
      if (!list.length) return;
      var first = list[0], last = list[list.length - 1];
      if (e.shiftKey && (document.activeElement === first || document.activeElement === panel)) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
    document.addEventListener("keydown", onKey);
    return function () { document.removeEventListener("keydown", onKey); };
  }
  function announce(msg) {
    var live = document.getElementById("koi-live");
    if (live) live.textContent = msg;
  }
  function focusKey(key) {
    var n = document.querySelector('[data-fk="' + key + '"]');
    if (n && n.focus) n.focus();
    else { var m = document.getElementById("koi-main"); if (m) m.focus(); }
  }

  /* a swipe down on a sheet's header closes it, the way a phone sheet should */
  window.__koiDragClose = function (handle, close) {
    var y0 = null;
    handle.addEventListener("touchstart", function (e) {
      if (e.touches.length !== 1) return;
      y0 = e.touches[0].clientY;
    }, { passive: true });
    handle.addEventListener("touchmove", function (e) {
      if (y0 === null) return;
      var dy = e.touches[0].clientY - y0;
      if (dy > 0) handle.style.transform = "translateY(" + Math.min(dy * 0.7, 120) + "px)";
    }, { passive: true });
    handle.addEventListener("touchend", function (e) {
      if (y0 === null) return;
      var end = e.changedTouches[0] ? e.changedTouches[0].clientY : y0;
      var dy = end - y0;
      handle.style.transform = "";
      y0 = null;
      if (dy > 70) close();
    }, { passive: true });
  };

  /* ── the library: search, then collapsible specialty groups ───────────── */
  var libQCount = {}, libQDone = {};
  function buildLibCounts() {
    var map = buildCardNoteCache(), sets = histSets();
    libQCount = {}; libQDone = {};
    BANK.forEach(function (c) {
      var n = map[c.id];
      if (!n) return;
      libQCount[n.slug] = (libQCount[n.slug] || 0) + 1;
      if (cardState(c.id, sets) !== "new") libQDone[n.slug] = (libQDone[n.slug] || 0) + 1;
    });
  }
  /* ── every specialty, as a sheet you can scroll and filter ──────────────
     The pill row could only ever show four of forty-odd, so this is the way
     through to all of them: counts at once, progress filled in behind. */
  function openSpecSheet(o) {
    var stats = o.stats, current = o.current || "";
    var ov = el("div", "koi-ssov");
    var panel = el("section", "koi-sspanel");
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-modal", "true");
    panel.setAttribute("aria-labelledby", "koi-ss-title");
    panel.tabIndex = -1;

    var head = el("header", "koi-sshead");
    var titles = el("div", "koi-sstitles");
    titles.appendChild(el("p", "koi-sskick", "Koi · library"));
    var h = el("h2", "koi-ss-title", "Specialties");
    h.id = "koi-ss-title";
    titles.appendChild(h);
    titles.appendChild(el("p", "koi-ssmeta", stats.length + " specialties · " + o.total.toLocaleString("en-GB") + " conditions"));
    var x = el("button", "koi-ssx", "Close");
    x.type = "button";
    x.setAttribute("aria-label", "Close the specialty list");
    head.append(titles, x);

    var sw = el("div", "koi-sssearchwrap");
    var si = document.createElement("input");
    si.type = "search"; si.className = "koi-ssq";
    si.placeholder = "Filter specialties";
    si.setAttribute("aria-label", "Filter specialties");
    sw.appendChild(si);

    var listBox = el("div", "koi-sslist");
    panel.append(head, sw, listBox);
    ov.appendChild(panel);
    document.body.appendChild(ov);

    var rows = [];
    function makeRow(name, count, notesFor, isAll) {
      var b = el("button", "koi-ssrow" + (name === current ? " is-on" : ""));
      b.type = "button";
      b.setAttribute("aria-pressed", String(name === current));
      var main = el("span", "koi-ssmain");
      main.appendChild(el("span", "koi-ssname", isAll ? "All conditions" : name));
      var sub = el("span", "koi-sssub", count.toLocaleString("en-GB") + (count === 1 ? " condition" : " conditions"));
      main.appendChild(sub);
      b.appendChild(main);
      var bar = el("span", "koi-ssbar");
      var fill = el("i");
      bar.appendChild(fill);
      b.appendChild(bar);
      b.appendChild(el("span", "koi-ssgo", "→"));
      b.addEventListener("click", function () { o.onPick(name); close(); });
      rows.push({ row: b, fill: fill, sub: sub, notes: notesFor, count: count });
      return b;
    }
    listBox.appendChild(makeRow("", o.total, o.allNotes, true));
    stats.forEach(function (s) { listBox.appendChild(makeRow(s.name, s.count, s.notes, false)); });

    function paint() {
      var f = si.value.trim().toLowerCase();
      [].forEach.call(listBox.children, function (r, i) {
        var nm = i === 0 ? "all conditions" : stats[i - 1].name.toLowerCase();
        r.hidden = !!(f && nm.indexOf(f) < 0);
      });
    }
    si.addEventListener("input", paint);

    var pending = rows.slice();
    var idle = window.requestIdleCallback || function (fn) { return setTimeout(fn, 16); };
    function step() {
      if (!pending.length) return;
      var r = pending.shift(), sets = histSets(), q = 0, done = 0;
      r.notes.forEach(function (n) {
        var cards = cardsForNote(n.slug);
        q += cards.length;
        cards.forEach(function (c) { if (cardState(c.id, sets) !== "new") done++; });
      });
      var pct = q ? Math.round((done / q) * 100) : 0;
      r.fill.style.width = pct + "%";
      if (!q) r.row.classList.add("is-noq");
      else r.sub.textContent = r.count.toLocaleString("en-GB") + (r.count === 1 ? " condition" : " conditions") + " · " + q.toLocaleString("en-GB") + (q === 1 ? " question" : " questions");
      idle(step);
    }
    for (var first = 0; first < 8 && pending.length; first++) step();
    idle(step);

    function onKey(e) { if (e.key === "Escape") { e.preventDefault(); close(); } }
    document.addEventListener("keydown", onKey);
    function close() {
      document.removeEventListener("keydown", onKey);
      ov.remove();
      if (o.returnTo && o.returnTo.focus) o.returnTo.focus();
    }
    ov.addEventListener("click", function (e) { if (e.target === ov) close(); });
    x.addEventListener("click", close);
    if (window.__koiDragClose) window.__koiDragClose(head, close);
    panel.focus();
  }

  function renderLibrary(root) {
    document.body.classList.add("koi-wide");
    buildLibCounts();
    var wrap = el("section", "koi-lib koi-lib-host " + libSizeClass());

    var top = el("div", "koi-lib-top");
    var back = el("button", "koi-lib-back", "← Back");
    back.type = "button";
    back.addEventListener("click", function () {
      view = LIB.back || "settings"; save("koi.off.view.v1", view); render();
    });
    var titles = el("div", "koi-lib-titles");
    titles.appendChild(el("p", "koi-lib-kicker", "Koi · Library"));
    var h = el("h1", "koi-lib-title", "Every condition, with its questions.");
    titles.appendChild(h);
    var lmeta = el("p", "koi-lib-meta");
    lmeta.appendChild(document.createTextNode(NOTES.length + " conditions"));
    lmeta.appendChild(el("span", "koi-lib-meta-extra", " · " + libSectionCount().toLocaleString("en-GB") + " sections"));
    lmeta.appendChild(el("span", "koi-lib-meta-extra", " · " + libHighlightCount().toLocaleString("en-GB") + " highlights"));
    lmeta.appendChild(document.createTextNode(" · Quesmed base with our corrections, not clinician-reviewed"));
    if (KOI_BUILD) lmeta.appendChild(el("span", "koi-lib-meta-extra", " · build " + KOI_BUILD));
    titles.appendChild(lmeta);
    top.appendChild(back);
    top.appendChild(titles);
    top.appendChild(libSizeButtons(wrap));
    wrap.appendChild(top);

    var body = el("div", "koi-lib-body");
    var side = el("aside", "koi-lib-side");

    var searchWrap = el("div", "koi-lib-searchwrap");
    var lab = el("label", "koi-sr", "Search the library");
    lab.setAttribute("for", "koi-lib-q");
    var input = document.createElement("input");
    input.id = "koi-lib-q"; input.type = "search"; input.className = "koi-lib-search";
    input.placeholder = "Search conditions, aliases, words";
    input.setAttribute("autocomplete", "off");
    input.value = LIB.q;
    searchWrap.appendChild(lab);
    searchWrap.appendChild(input);
    var clear = el("button", "koi-lib-clear", "Clear");
    clear.type = "button";
    searchWrap.appendChild(clear);
    top.appendChild(searchWrap);

    var specs = {}, order = [];
    NOTES.forEach(function (n) {
      var g = n.specialty || "Other";
      if (!specs[g]) { specs[g] = 0; order.push(g); }
      specs[g]++;
    });
    order.sort();
    var nav = el("nav", "koi-lib-specs");
    nav.setAttribute("aria-label", "Specialties");
    var specBtns = [];
    function markSpec() {
      specBtns.forEach(function (b) {
        var on = (b.getAttribute("data-spec") || "") === (LIB.spec || "");
        b.classList.toggle("is-on", on);
        b.setAttribute("aria-pressed", String(on));
      });
      if (filterName) filterName.textContent = LIB.spec || "All conditions";
    }
    var allBtn = el("button", "koi-spec" + (!LIB.spec ? " is-on" : ""));
    allBtn.setAttribute("data-spec", "");
    allBtn.type = "button";
    allBtn.appendChild(el("span", null, "All conditions"));
    allBtn.appendChild(el("em", null, String(NOTES.length)));
    allBtn.setAttribute("aria-pressed", String(!LIB.spec));
    allBtn.addEventListener("click", function () { LIB.spec = ""; libSave(); markSpec(); paint(); });
    specBtns.push(allBtn);
    nav.appendChild(allBtn);
    order.forEach(function (g) {
      var b = el("button", "koi-spec" + (LIB.spec === g ? " is-on" : ""));
      b.type = "button";
      b.appendChild(el("span", null, g));
      b.appendChild(el("em", null, String(specs[g])));
      b.setAttribute("aria-pressed", String(LIB.spec === g));
      b.setAttribute("data-spec", g);
      b.addEventListener("click", function () { LIB.spec = g; libSave(); markSpec(); paint(); });
      specBtns.push(b);
      nav.appendChild(b);
    });
    side.appendChild(nav);
    side.appendChild(el("p", "koi-lib-sidefoot", "Notes stay on this device. A separate private file, never in the public app."));
    body.appendChild(side);

    var main = el("div", "koi-lib-main");
    var filterBar = el("div", "koi-lib-filterbar");
    var filterBtn = el("button", "koi-filterbtn");
    filterBtn.type = "button";
    var filterName = el("span", "koi-filtername", "All conditions");
    var filterCount = el("em", "koi-filtercount", String(NOTES.length));
    filterBtn.append(filterName, filterCount);
    filterBar.appendChild(filterBtn);
    main.appendChild(filterBar);
    filterBtn.addEventListener("click", function () {
      var stat = order.map(function (g) {
        return { name: g, count: specs[g], notes: libNotes().filter(function (n) { return (n.specialty || "Other") === g; }) };
      });
      openSpecSheet({ stats: stat, total: NOTES.length, allNotes: libNotes(), current: LIB.spec, onPick: function (name) { LIB.spec = name; libSave(); markSpec(); paint(); }, returnTo: filterBtn });
    });
    var head = el("div", "koi-lib-mainhead");
    var headTitle = el("h2", "koi-lib-mainh", "");
    var headMeta = el("p", "koi-lib-mainm", "");
    headMeta.setAttribute("role", "status");
    headMeta.setAttribute("aria-live", "polite");
    head.appendChild(headTitle);
    head.appendChild(headMeta);
    main.appendChild(head);
    var listBox = el("div", "koi-lib-list");
    main.appendChild(listBox);
    body.appendChild(main);
    wrap.appendChild(body);
    root.appendChild(wrap);

    function matches(n, q) {
      if (!q) return true;
      var nq = normText(q);
      if (!nq) return true;
      return libFind(n, nq);
    }
    function row(n, q, sets) {
      var b = el("button", "koi-lrow");
      b.type = "button";
      b.setAttribute("data-fk", "lib-row-" + n.slug);
      var inner = el("span", "koi-lrow-main");
      var name = el("span", "koi-lrow-name");
      name.appendChild(libMatch(n.condition, q));
      inner.appendChild(name);
      var bits = [];
      if (q && libHit[n.slug] && normText(n.condition).indexOf(normText(q)) < 0) bits.push("in " + libHit[n.slug]);
      bits.push((n.sections || []).length + " sections");
      var qn = libQCount[n.slug] || 0, done = libQDone[n.slug] || 0;
      if (qn) bits.push(qn + (qn === 1 ? " question" : " questions") + (done ? " · " + done + " done" : ""));
      inner.appendChild(el("span", "koi-lrow-meta", bits.join(" · ")));
      b.appendChild(inner);
      var pct = qn ? Math.round((done / qn) * 100) : 0;
      var prog = el("span", "koi-lrow-prog");
      prog.setAttribute("aria-hidden", "true");
      prog.style.setProperty("--p", pct + "%");
      prog.appendChild(el("span", null, pct + "%"));
      b.appendChild(prog);
      var go = el("span", "koi-lrow-go", "→");
      go.setAttribute("aria-hidden", "true");
      b.appendChild(go);
      b.addEventListener("click", function () { openNote(n.slug, "lib-row-" + n.slug); });
      return b;
    }
    /* the list draws in chunks, so a thousand rows never block the first tap */
    var queue = [], io = null, sentinel = null;
    function stopFeed() {
      if (io) { io.disconnect(); io = null; }
      if (sentinel) { sentinel.remove(); sentinel = null; }
    }
    function groupHead(g) {
      var h = el("h3", "koi-lgroup");
      h.appendChild(el("span", null, g.name));
      h.appendChild(el("em", null, g.count.toLocaleString("en-GB") + (g.count === 1 ? " condition" : " conditions")));
      return h;
    }
    function feed(n) {
      var added = 0;
      while (queue.length && added < n) {
        var item = queue.shift();
        if (item.group) {
          listBox.appendChild(groupHead(item.group));
          item.group.notes.forEach(function (x) { listBox.appendChild(row(x, "", sets)); });
        } else {
          listBox.appendChild(row(item.note, LIB.q.trim(), sets));
        }
        added++;
      }
      if (!queue.length) stopFeed();
    }
    function armFeed() {
      if (!queue.length) return;
      sentinel = el("div", "koi-lib-more");
      var b = el("button", "koi-lib-morebtn", "Show more conditions");
      b.type = "button";
      b.addEventListener("click", function () { feed(4); });
      sentinel.appendChild(b);
      listBox.appendChild(sentinel);
      if ("IntersectionObserver" in window) {
        io = new IntersectionObserver(function (rows2) {
          if (rows2.some(function (r) { return r.isIntersecting; })) feed(2);
        }, { rootMargin: "700px 0px" });
        io.observe(sentinel);
      }
    }
    var sets = null;
    function paint() {
      stopFeed();
      listBox.replaceChildren();
      queue = [];
      var q = LIB.q.trim(), shown = 0, qTotal = 0;
      sets = histSets();
      var notes = libNotes();
      listBox.classList.toggle("is-grouped", !q);
      headTitle.textContent = LIB.spec || (q ? "Search results" : "All conditions");
      markSpec();
      filterCount.textContent = String(LIB.spec ? (specs[LIB.spec] || 0) : NOTES.length);
      if (q || LIB.spec) {
        listBox.classList.remove("is-grouped");
        var hits = [];
        notes.forEach(function (n) {
          if (LIB.spec && (n.specialty || "Other") !== LIB.spec) return;
          if (!matches(n, q)) return;
          hits.push({ n: n, inText: !!(q && libHit[n.slug]) });
        });
        hits.sort(function (a, b) { return (a.inText === b.inText) ? 0 : a.inText ? 1 : -1; });
        hits.forEach(function (x) { shown++; qTotal += libQCount[x.n.slug] || 0; });
        queue = hits.map(function (x) { return { note: x.n }; });
        feed(24);
        if (!shown) {
          listBox.appendChild(el("p", "koi-lib-empty", q
            ? "Nothing matches “" + q + "”. Try a shorter word, or an alias such as STEMI."
            : "Nothing here yet."));
        }
        headMeta.textContent = shown + (shown === 1 ? " condition" : " conditions") +
          (qTotal ? " · " + qTotal + " questions" : "") + (q ? " matching “" + q + "”" : "");
        armFeed();
        return;
      }
      /* all conditions, a specialty at a time, with a header that stays put */
      var groups = [];
      order.forEach(function (g) {
        var rows2 = notes.filter(function (n) { return (n.specialty || "Other") === g; });
        rows2.forEach(function (n) { qTotal += libQCount[n.slug] || 0; });
        groups.push({ name: g, count: specs[g], notes: rows2 });
      });
      shown = NOTES.length;
      queue = groups.map(function (g) { return { group: g }; });
      headMeta.textContent = shown + " conditions across " + groups.length + " specialties" + (qTotal ? " · " + qTotal + " questions" : "");
      feed(3);
      armFeed();
    }

    function markClear() { searchWrap.classList.toggle("is-empty", !input.value); }
    markClear();
    /* typing used to rebuild every row on each keystroke: 1,573 rows of DOM per
       letter. The field stays instant and the list catches up once typing pauses */
    var paintTimer = 0;
    function paintSoon() { clearTimeout(paintTimer); paintTimer = setTimeout(function () { libSave(); paint(); }, 110); }
    input.addEventListener("input", function () { LIB.q = input.value; markClear(); paintSoon(); });
    clear.addEventListener("click", function () { LIB.q = ""; input.value = ""; markClear(); paint(); input.focus(); });
    input.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && input.value) { e.stopPropagation(); LIB.q = ""; input.value = ""; markClear(); paint(); }
    });
    if (state.unkey) { state.unkey(); state.unkey = null; }
    var onKey = function (e) {
      if (e.key !== "/" || e.target === input) return;
      if (/input|textarea|select/i.test(document.activeElement.tagName)) return;
      if (!document.body.contains(input)) { state.unkey(); state.unkey = null; return; }
      e.preventDefault(); input.focus();
    };
    document.addEventListener("keydown", onKey);
    state.unkey = function () { document.removeEventListener("keydown", onKey); };
    paint();
    if (LIB.focusSearch) { LIB.focusSearch = false; input.focus(); }
    announce("Library, " + NOTES.length + " conditions");
  }

  function libSectionCount() {
    var n = 0;
    NOTES.forEach(function (x) { n += (x.sections || []).length; });
    return n;
  }
  var hlCount = null;
  function libHighlightCount() {
    if (hlCount !== null) return hlCount;
    var n = 0;
    NOTES.forEach(function (x) {
      (x.sections || []).forEach(function (sec) {
        var t = sec.body_markdown || "";
        n += (t.match(/==[^=]+==/g) || []).length + (t.match(/\+\+[^+]+\+\+/g) || []).length;
      });
    });
    hlCount = n;
    return n;
  }
  var KOI_BUILD = (function () {
    var sc = document.querySelector('script[src*="app.js"]');
    var m = sc && sc.getAttribute("src").match(/[?&]v=([^&]+)/);
    return m ? m[1] : "";
  })();

  function openNote(slug, fromKey) {
    state.note = slug;
    state.noteFocus = fromKey || null;
    render();
  }

  /* ── one note: an editorial page, folding sections, and its questions ─── */
  function renderNote(root, slug) {
    var n = noteBySlug(slug);
    if (!n) return;
    document.body.classList.add("koi-wide");
    var ov = el("div", "koi-note-ov");
    var panel = el("section", "koi-note-panel koi-lib-host " + libSizeClass());
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-modal", "true");
    panel.setAttribute("aria-labelledby", "koi-note-title");
    panel.tabIndex = -1;

    var order = libNotes(), at = -1;
    order.forEach(function (o, i) { if (o.slug === slug) at = i; });

    var head = el("header", "koi-note-head");
    var bar = el("div", "koi-note-bar");
    var back = el("button", "koi-lib-back", "← Library");
    back.type = "button";
    back.addEventListener("click", function () { state.note = null; view = "library"; save("koi.off.view.v1", view); render(); });
    var closeBtn = el("button", "koi-note-x", "Close");
    closeBtn.type = "button";
    closeBtn.setAttribute("aria-label", "Close this note");
    bar.appendChild(back);
    bar.appendChild(el("span", "koi-note-count", (at + 1) + " of " + order.length));
    bar.appendChild(closeBtn);
    head.appendChild(bar);

    var kicker = el("p", "koi-note-kicker", n.specialty || "Condition");
    head.appendChild(kicker);
    var title = el("h2", "koi-note-title", n.condition);
    title.id = "koi-note-title";
    head.appendChild(title);
    var nmeta = el("p", "koi-note-meta");
    nmeta.appendChild(document.createTextNode((n.sections || []).length + " sections"));
    if (n.checked_date) nmeta.appendChild(el("span", "koi-note-date", " · sources checked " + n.checked_date));
    nmeta.appendChild(el("span", "koi-note-badge", "Quesmed base with our corrections; corrections not clinician-reviewed"));
    head.appendChild(nmeta);

    var cards = cardsForNote(slug), sets = histSets();
    var right = 0, wrong = 0;
    cards.forEach(function (c) { var s = cardState(c.id, sets); if (s === "right") right++; else if (s === "wrong") wrong++; });

    var acts = el("div", "koi-note-acts");
    if (cards.length) {
      var go = el("button", "koi-note-practise", "Practise " + (cards.length === 1 ? "the question" : cards.length + " questions"));
      go.type = "button";
      go.addEventListener("click", function () { practiseNote(slug); });
      acts.appendChild(go);
      acts.appendChild(el("p", "koi-note-actsmeta", right + " right · " + wrong + " wrong" + (right + wrong === 0 ? " so far" : "")));
    } else {
      acts.appendChild(el("p", "koi-note-actsmeta", "No question in the bank maps to this condition yet."));
    }
    var spacer = el("span", "koi-note-actsgap");
    acts.appendChild(spacer);
    var expand = el("button", "koi-lib-tool", "Expand all");
    expand.type = "button";
    expand.setAttribute("aria-pressed", "false");
    acts.appendChild(expand);
    acts.appendChild(libSizeButtons(panel));
    head.appendChild(acts);

    var prog = el("div", "koi-note-progress");
    prog.setAttribute("aria-hidden", "true");
    var progFill = el("i");
    prog.appendChild(progFill);
    head.appendChild(prog);
    panel.appendChild(head);

    var cols = el("div", "koi-note-cols");
    var body = el("div", "koi-note-scroll");
    cols.appendChild(body);

    var hkey = el("p", "koi-note-key");
    hkey.appendChild(document.createTextNode("Highlights: "));
    [["key", "key fact"], ["inv", "investigation"], ["mgmt", "management"], ["warn", "warning"]].forEach(function (k, i) {
      if (i) hkey.appendChild(document.createTextNode(" · "));
      hkey.appendChild(el("mark", "koi-md-hl is-" + k[0], k[1]));
    });
    body.appendChild(hkey);

    if (n.summary) {
      var sumBox = el("div", "koi-note-sum");
      renderMarkdown(sumBox, n.summary, null, true, true);
      body.appendChild(sumBox);
    }

    var secs = n.sections || [];
    var toc = el("nav", "koi-lib-toc");
    toc.setAttribute("aria-label", "Sections in this note");
    secs.forEach(function (s, i) {
      var b = el("button", "koi-lib-tocbtn", s.heading);
      b.type = "button";
      b.addEventListener("click", function () { jumpTo(i, true); });
      toc.appendChild(b);
    });
    if (secs.length > 1) body.appendChild(toc);

    var det = null;
    if (cards.length) {
      det = document.createElement("details");
      det.className = "koi-note-qlist";
      det.open = true;
      var dsum = document.createElement("summary");
      dsum.appendChild(el("span", null, "Questions on this condition"));
      dsum.appendChild(el("em", null, String(cards.length)));
      det.appendChild(dsum);
      var dl = el("div", "koi-note-qrows");
      cards.forEach(function (c) {
        var row = el("button", "koi-lib-qrow");
        row.type = "button";
        var first = String(c.q || "").split("\n").filter(function (l) { return l.trim(); })[0] || "";
        row.appendChild(el("span", "koi-lib-qtext", first.length > 100 ? first.slice(0, 100) + "…" : first));
        var st = cardState(c.id, sets);
        row.appendChild(el("span", "koi-lib-qst is-" + st, st === "right" ? "right" : st === "wrong" ? "wrong" : "new"));
        row.addEventListener("click", function () { openCard(c); });
        dl.appendChild(row);
      });
      det.appendChild(dl);
    }

    var secEls = [];
    var ol = el("div", "koi-secs");
    secs.forEach(function (sec, i) {
      var d = document.createElement("details");
      d.className = "koi-lib-sec";
      d.id = "koi-sec-" + i;
      var sum = document.createElement("summary");
      sum.className = "koi-lib-secsum";
      sum.appendChild(el("span", "koi-lib-secn", String(i + 1)));
      var tt = el("span", "koi-lib-sect", sec.heading);
      sum.appendChild(tt);
      var pv = el("span", "koi-lib-secp");
      emitRun(pv, libPreviewMarked(sec.body_markdown), 0, null, true, true);
      sum.appendChild(pv);
      d.appendChild(sum);
      var inner = el("div", "koi-lib-secbody");
      if (/^flowchart\b/i.test(String(sec.heading || "").trim())) renderOutlineFlow(inner, sec.body_markdown || "");
      else renderMarkdown(inner, sec.body_markdown || "", null, true, true);
      if (sec.sources && sec.sources.length) {
        var sd = document.createElement("details");
        sd.className = "koi-lib-srcs";
        var ss = document.createElement("summary");
        ss.textContent = sec.sources.length === 1 ? "Source" : "Sources (" + sec.sources.length + ")";
        sd.appendChild(ss);
        var sl = el("ul", "koi-lib-srclist");
        sec.sources.forEach(function (s) {
          var li = document.createElement("li");
          var a = el("a", null, s.title);
          a.href = s.url; a.target = "_blank"; a.rel = "noopener noreferrer";
          li.appendChild(a);
          sl.appendChild(li);
        });
        sd.appendChild(sl);
        inner.appendChild(sd);
      }
      d.appendChild(inner);
      ol.appendChild(d);
      secEls.push(d);
    });
    body.appendChild(ol);
    if (det) body.appendChild(det);

    var foot = el("div", "koi-lib-foot");
    if (at > 0) {
      var prev = el("button", "koi-lib-footbtn", "← " + order[at - 1].condition);
      prev.type = "button";
      prev.addEventListener("click", function () { openNote(order[at - 1].slug, "lib-row-" + order[at - 1].slug); });
      foot.appendChild(prev);
    }
    if (at >= 0 && at < order.length - 1) {
      var next = el("button", "koi-lib-footbtn is-next", order[at + 1].condition + " →");
      next.type = "button";
      next.addEventListener("click", function () { openNote(order[at + 1].slug, "lib-row-" + order[at + 1].slug); });
      foot.appendChild(next);
    }
    body.appendChild(foot);
    cols.appendChild(body);

    /* the rail: where you are, and the questions, on a wide screen */
    var rail = el("aside", "koi-note-rail");
    rail.appendChild(el("p", "koi-rail-k", "On this page"));
    var railNav = el("nav", "koi-rail-nav");
    railNav.setAttribute("aria-label", "Sections in this note");
    var railBtns = [];
    secs.forEach(function (s, i) {
      var b = el("button", "koi-rail-link");
      b.type = "button";
      b.appendChild(el("span", "koi-rail-n", String(i + 1)));
      b.appendChild(el("span", null, s.heading));
      b.addEventListener("click", function () { jumpTo(i, true); });
      railNav.appendChild(b);
      railBtns.push(b);
    });
    rail.appendChild(railNav);
    if (cards.length) {
      rail.appendChild(el("p", "koi-rail-k", "Questions"));
      var rq = el("div", "koi-rail-q");
      rq.appendChild(el("p", "koi-rail-qn", cards.length + (cards.length === 1 ? " question" : " questions")));
      rq.appendChild(el("p", "koi-rail-qs", right + " right · " + wrong + " wrong · " + (cards.length - right - wrong) + " not tried"));
      var rp = el("button", "koi-rail-practise", "Practise");
      rp.type = "button";
      rp.addEventListener("click", function () { practiseNote(slug); });
      rq.appendChild(rp);
      rail.appendChild(rq);
    }
    cols.appendChild(rail);
    panel.appendChild(cols);
    /* the way to practise rides under the scrolling body, so it is always in
       reach on a phone and can never cover a row */
    if (cards.length) {
      var cta = el("div", "koi-note-cta");
      var ctaBtn = el("button", "koi-note-practise", "Practise " + (cards.length === 1 ? "the question" : cards.length + " questions"));
      ctaBtn.type = "button";
      ctaBtn.addEventListener("click", function () { practiseNote(slug); });
      cta.appendChild(ctaBtn);
      cta.appendChild(el("p", "koi-note-ctameta", right + " right · " + wrong + " wrong"));
      panel.appendChild(cta);
    }

    function jumpTo(i, focus) {
      var d = document.getElementById("koi-sec-" + i);
      if (!d) return;
      d.open = true;
      body.scrollTo({ top: d.offsetTop - 8, behavior: REDUCE ? "auto" : "smooth" });
      if (focus) { var s = d.querySelector("summary"); if (s) s.focus({ preventScroll: true }); }
    }
    expand.addEventListener("click", function () {
      var open = expand.getAttribute("aria-pressed") !== "true";
      secEls.forEach(function (d) { d.open = open; });
      expand.setAttribute("aria-pressed", String(open));
      expand.textContent = open ? "Collapse all" : "Expand all";
    });

    /* a hairline that fills as the note is read, and the rail following along */
    var ticking = false;
    function onScroll() {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(function () {
        ticking = false;
        var max = body.scrollHeight - body.clientHeight;
        progFill.style.width = (max > 0 ? Math.min(100, Math.round((body.scrollTop / max) * 100)) : 0) + "%";
        var current = 0;
        secEls.forEach(function (d, i) { if (d.offsetTop - body.scrollTop < 90) current = i; });
        railBtns.forEach(function (b, i) { b.classList.toggle("is-now", i === current); });
      });
    }
    body.addEventListener("scroll", onScroll);
    onScroll();

    ov.appendChild(panel);
    ov.addEventListener("click", function (e) { if (e.target === ov) dismiss(); });
    closeBtn.addEventListener("click", function () { dismiss(); });
    function dismiss() {
      var back2 = state.noteFocus;
      state.note = null;
      render();
      announce("Note closed");
      if (back2) focusKey(back2);
    }
    state.untrap = trapFocus(panel, dismiss);
    root.appendChild(ov);
    panel.focus();
    announce(n.condition + " note opened, " + secs.length + " sections");
  }

  function practiseNote(slug) {
    var cards = cardsForNote(slug);
    if (!cards.length) return;
    filters.cond = slug;
    save("koi.off.filters.v1", filters);
    state.note = null; state.notesList = false;
    view = "study"; save("koi.off.view.v1", view);
    render();
    announce("Practising " + cards.length + " questions on " + (noteBySlug(slug) || {}).condition);
  }
  function openCard(card) {
    state.note = null;
    view = "study"; save("koi.off.view.v1", view);
    buildSession();
    var i = -1;
    state.cards.forEach(function (c, k) { if (c.id === card.id) i = k; });
    if (i < 0) { state.cards = [card].concat(state.cards); i = 0; }
    state.at = i;
    render();
  }
  function libraryPanel() {
    var wrap = el("section", "koi-panel");
    wrap.appendChild(el("h2", "koi-h", "Knowledge library"));
    if (noteCount()) {
      wrap.appendChild(el("p", "koi-pool", noteCount() + " conditions · searchable, folding sections, and the questions that go with each"));
      var browse = el("button", "koi-primary", "Open the library");
      browse.type = "button";
      browse.setAttribute("data-fk", "library-open");
      browse.addEventListener("click", function () { LIB.back = "settings"; view = "library"; save("koi.off.view.v1", view); render(); });
      wrap.appendChild(browse);
    } else {
      wrap.appendChild(el("p", "koi-pool", "No notes loaded yet. Import koi-notes.txt to read a note after a question."));
    }
    var imp = el("button", "koi-step", noteCount() ? "Replace the notes file" : "Import notes file");
    imp.type = "button";
    imp.addEventListener("click", importNotes);
    wrap.appendChild(imp);
    wrap.appendChild(el("p", "koi-hint", "A separate private file, Quesmed base with our corrections. It stays on this device and never goes into the public app."));
    return wrap;
  }

  function renderSettings(root) {
    var wrap = el("section", "koi-panel");
    wrap.appendChild(el("h2", "koi-h", "Study settings"));

    function seg(label, options, value, onPick) {
      var row = el("div", "koi-row");
      row.appendChild(el("span", "koi-label", label));
      var group = el("div", "koi-seg");
      group.setAttribute("role", "group");
      group.setAttribute("aria-label", label);
      var btns = [];
      options.forEach(function (o) {
        var b = el("button", "koi-segbtn" + (o[0] === value ? " is-on" : ""), o[1]);
        b.type = "button";
        b.setAttribute("aria-pressed", String(o[0] === value));
        b.addEventListener("click", function () {
          /* the tap shows at once: the whole group moves before the screen is
             rebuilt, so a slow redraw can never leave the old tab dark */
          btns.forEach(function (x) { x.classList.toggle("is-on", x === b); x.setAttribute("aria-pressed", String(x === b)); });
          onPick(o[0]);
        });
        btns.push(b);
        group.appendChild(b);
      });
      row.appendChild(group);
      return row;
    }

    wrap.appendChild(seg("Sub-bank", [["any", "All " + BANK.length.toLocaleString("en-GB")], ["clinical", "Clinical " + subCount("clinical").toLocaleString("en-GB")], ["preclinical", "Preclinical " + subCount("preclinical").toLocaleString("en-GB")], ["datainterpretation", "Data " + subCount("datainterpretation").toLocaleString("en-GB")]], filters.sec, function (v) {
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
    var all = el("button", "koi-chip" + (!filters.topics.length ? " is-on" : ""), "All topics " + subCount(filters.sec).toLocaleString("en-GB"));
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

    if (filters.cond && noteBySlug(filters.cond)) {
      var condRow = el("div", "koi-condbar");
      condRow.appendChild(document.createTextNode("Only questions on "));
      condRow.appendChild(el("strong", null, noteBySlug(filters.cond).condition));
      var clearCond2 = el("button", null, "All conditions");
      clearCond2.type = "button";
      clearCond2.addEventListener("click", function () {
        filters.cond = null; save("koi.off.filters.v1", filters); render();
      });
      condRow.appendChild(clearCond2);
      wrap.appendChild(condRow);
    }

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
    root.appendChild(libraryPanel());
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
    var headBtns = el("div", "koi-head-btns");
    /* out of a running session and back to the settings, to pick a different set.
       Answers already given are saved as they are chosen, so nothing is lost. */
    var endBtn = el("button", "koi-sheet-open", "End session");
    endBtn.type = "button";
    endBtn.setAttribute("data-fk", "end-session");
    endBtn.addEventListener("click", function () {
      view = "settings"; save("koi.off.view.v1", view);
      render();
      window.scrollTo(0, 0);
    });
    headBtns.appendChild(endBtn);
    if (noteCount()) {
      var notesBtn = el("button", "koi-sheet-open", "Library");
      notesBtn.type = "button";
      notesBtn.setAttribute("data-fk", "library-open");
      notesBtn.addEventListener("click", function () { LIB.back = "study"; view = "library"; save("koi.off.view.v1", view); render(); });
      headBtns.appendChild(notesBtn);
    }
    var sheetBtn = el("button", "koi-sheet-open", state.sheet ? "Hide sheet" : "Sheet");
    sheetBtn.type = "button";
    sheetBtn.addEventListener("click", function () { state.sheet = !state.sheet; render(); });
    headBtns.appendChild(sheetBtn);
    top.appendChild(headBtns);
    root.appendChild(top);

    if (state.sheet) root.appendChild(renderSheet());

    if (filters.cond && noteBySlug(filters.cond)) {
      var cb = el("div", "koi-condbar");
      cb.appendChild(document.createTextNode("Practising questions on "));
      cb.appendChild(el("strong", null, noteBySlug(filters.cond).condition));
      var clearCond = el("button", null, "All questions");
      clearCond.type = "button";
      clearCond.addEventListener("click", function () {
        filters.cond = null; save("koi.off.filters.v1", filters);
        buildSession(); render();
      });
      cb.appendChild(clearCond);
      root.appendChild(cb);
    }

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

    var q = el("div", "koi-q");
    q.setAttribute("role", "heading");
    q.setAttribute("aria-level", "2");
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
    var crossed = answered ? [] : crossedFor(card.id);
    /* The per-option explanations live inside the option cards themselves, the way
       Quesmed does it: after answering, the same five cards stay where they are and
       each one opens to its own explanation, the correct one already open. There is
       no second list of options underneath. */
    var ox = (card.ox && card.ox.length) ? card.ox : (card.x ? [String(card.x)] : []);
    card.o.forEach(function (text, i) {
      var st = !answered ? "idle" : i === 0 ? "right" : i === picked ? "wrong" : "off";
      var note = ox[i] || "";
      if (!answered) {
        var b = el("button", "koi-opt is-" + st + (crossed.indexOf(i) >= 0 ? " is-crossed" : ""));
        b.type = "button";
        b.setAttribute("data-fk", "opt-" + LETTERS[i].toLowerCase());
        b.appendChild(el("span", "koi-key", LETTERS[i]));
        b.appendChild(el("span", "koi-opt-text", text));
        b.appendChild(el("span", "koi-cross", crossed.indexOf(i) >= 0 ? "un-cross" : "cross out"));
        b.addEventListener("click", function () { choose(card, i); });
        /* cross an option out while deciding: right-click, or hold on a touch screen.
           The click still answers, so the two never fight over the same gesture. */
        b.addEventListener("contextmenu", function (e) { e.preventDefault(); toggleCross(card.id, i); });
        var hold = null;
        b.addEventListener("pointerdown", function (e) {
          if (e.pointerType === "mouse") return;
          hold = setTimeout(function () { hold = null; toggleCross(card.id, i); }, 450);
        });
        ["pointerup", "pointercancel", "pointerleave"].forEach(function (evt) {
          b.addEventListener(evt, function () { if (hold) { clearTimeout(hold); hold = null; } });
        });
        b.addEventListener("click", function (e) { if (e.detail === 0) toggleCross(card.id, i); });   /* keyboard: Enter/Space with the mark focused */
        opts.appendChild(b);
        return;
      }
      var d = el("details", "koi-opt is-" + st + " is-review" + (note ? "" : " is-bare"));
      d.setAttribute("data-fk", "opt-" + LETTERS[i].toLowerCase());
      if (i === 0 && note) d.open = true;
      var sum = el("summary", "koi-opt-row");
      sum.appendChild(el("span", "koi-key", LETTERS[i]));
      sum.appendChild(el("span", "koi-opt-text", text));
      sum.appendChild(el("span", "koi-mark", i === 0 ? "\u2713" : i === picked ? "\u2715" : ""));
      if (note) sum.appendChild(el("span", "koi-plus", ""));
      d.appendChild(sum);
      if (note) {
        var body = el("div", "koi-opt-note");
        renderMarkdown(body, note, null, true);
        d.appendChild(body);
      }
      opts.appendChild(d);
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
      var rel = noteForCard(card);
      if (rel) {
        /* the knowledge library, in place, under the explanations: the condition this
           question is about, its sections, and a way into the full note */
        var libSec = el("section", "koi-lib-inline");
        libSec.setAttribute("data-fk", "lib-inline-" + rel.slug);
        var lh = el("div", "koi-lib-inline-head");
        lh.appendChild(el("span", "koi-lib-inline-k", "Library"));
        lh.appendChild(el("span", "koi-lib-inline-t", rel.condition));
        var relN = cardsForNote(rel.slug).length;
        lh.appendChild(el("span", "koi-lib-inline-m", relN + (relN === 1 ? " question" : " questions") + " on this condition"));
        libSec.appendChild(lh);
        var secs = rel.sections || [];
        secs.forEach(function (sec2, si) {
          var d = el("details", "koi-lib-inline-sec");
          if (si === 0) d.open = true;
          var sm = el("summary");
          sm.appendChild(el("span", "koi-lib-inline-h", sec2.heading || "Section " + (si + 1)));
          d.appendChild(sm);
          var body = el("div", "koi-lib-inline-body");
          renderMarkdown(body, sec2.body_markdown || "", null, true);
          d.appendChild(body);
          libSec.appendChild(d);
        });
        if (!secs.length) libSec.appendChild(el("p", "koi-lib-inline-empty", "This condition has no sections yet."));
        var more = el("button", "koi-readmore");
        more.type = "button";
        more.setAttribute("data-fk", "readmore-" + rel.slug);
        more.appendChild(el("span", "koi-readmore-k", "Open the full note"));
        more.appendChild(el("span", "koi-readmore-t", rel.condition));
        more.addEventListener("click", function () { openNote(rel.slug, "readmore-" + rel.slug); });
        libSec.appendChild(more);
        ans.appendChild(libSec);
      }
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
    var holder = range.startContainer.nodeType === 3 ? range.startContainer.parentElement : range.startContainer;
    while (holder && holder !== node && !holder.hasAttribute("data-s0")) holder = holder.parentElement;
    if (!holder || !holder.hasAttribute("data-s0")) return null;
    var pre = document.createRange();
    pre.selectNodeContents(holder);
    pre.setEnd(range.startContainer, range.startOffset);
    return Number(holder.getAttribute("data-s0")) + pre.toString().length;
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
    var text = card.q || "";
    while (start > 0 && !/\s/.test(text.charAt(start - 1))) start--;
    while (end < text.length && !/\s/.test(text.charAt(end))) end++;
    if (end - start < 2) return;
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
    if (state.untrap) { state.untrap(); state.untrap = null; }
    if (state.unkey) { state.unkey(); state.unkey = null; }
    document.body.classList.toggle("koi-wide", view === "library" || !!state.note);
    root.replaceChildren();
    var skip = el("a", "koi-skip", "Skip to content");
    skip.href = "#koi-main";
    root.appendChild(skip);
    var live = el("p", "koi-sr", "");
    live.id = "koi-live";
    live.setAttribute("aria-live", "polite");
    root.appendChild(live);
    var sc = score();
    var bar = el("div", "koi-bar koi-topbar");
    var left = el("div", "koi-bar-left");
    left.appendChild(el("p", "koi-brand", "Quesmed"));
    left.appendChild(el("p", "koi-bar-sub", sc.pct === null ? "no score yet" : sc.pct + "% correct · " + sc.r + " of " + sc.n));
    bar.appendChild(left);
    if (view !== "library") {
      var libBtn = el("button", "koi-gear koi-gear-lib", "Library");
      libBtn.type = "button";
      libBtn.setAttribute("data-fk", "library-open");
      libBtn.addEventListener("click", function () {
        LIB.back = view; view = "library";
        save("koi.off.view.v1", view); render();
      });
      bar.appendChild(libBtn);
    }
    var gear = el("button", "koi-gear", view === "study" ? "Settings" : "Questions");
    gear.type = "button";
    gear.addEventListener("click", function () { view = view === "study" ? "settings" : "study"; save("koi.off.view.v1", view); if (view === "study") buildSession(); render(); });
    bar.appendChild(gear);
    root.appendChild(bar);
    var main = el("main");
    main.id = "koi-main";
    main.tabIndex = -1;
    root.appendChild(main);
    if (view === "library" && noteCount()) renderLibrary(main);
    else if (view === "settings" || (view === "library" && !noteCount())) renderSettings(main);
    else { buildSession(); renderStudy(main); }
    if (state.note) renderNote(root, state.note);
  }

  /* Quesmed's export has no sub-bank field: every card carries only a specialty.
     The AKT paper splits into basic science, clinical and data interpretation, so
     that split is derived here from the specialty the export does carry. The lists
     are exhaustive over the 51 specialties in the bank; anything unlisted is clinical. */
  var SUB_PRE = ["Biochemistry","CVS Physiology","Embryology","Endocrine Physiology","GI Physiology","Genetics","Immunology","MSK Physiology","Microbiology","Neuroscience","Pathology: Cardio","Pathology: Gastro","Pathology: Neuro","Pathology: Renal","Pathology: Resp","Pharmacology","Renal Physiology","Repro Physiology","Resp Physiology"];
  var SUB_DATA = ["Clinical Chemistry","ECG Interpretation","Medical Statistics","Radiology"];
  function subBankOf(c) {
    if (c && c.sec) return c.sec;
    var sp = String((c && c.sp) || "");
    if (SUB_PRE.indexOf(sp) >= 0) return "preclinical";
    if (SUB_DATA.indexOf(sp) >= 0) return "datainterpretation";
    return "clinical";
  }
  function tagBank(list) {
    for (var i = 0; i < list.length; i++) { var c = list[i]; if (c && !c.sec) c.sec = subBankOf(c); }
    return list;
  }
  function subCount(sec) {
    var n = 0;
    for (var i = 0; i < BANK.length; i++) if (sec === "any" || BANK[i].sec === sec) n++;
    return n;
  }
  function bankReady(text) {
    BANK = tagBank(JSON.parse(text));
    /* the library join for the whole bank costs about a second: do it once, in the
       background, so the first review never pays for it on a click */
    setTimeout(function () { try { if (NOTES.length) buildCardNoteCache(); } catch (e) {} }, 1500);
    if (filters.cond && !noteBySlug(filters.cond)) { filters.cond = null; save("koi.off.filters.v1", filters); }
    var ld = document.getElementById("loading");
    if (ld) ld.remove();
    render();
  }
  function start() {
    seedListener();
    refreshNotes();
    window.__koiLibDebug = function (id) {
      var out = { notes: NOTES.length, keys: noteKeys ? noteKeys.length : -1,
                  cache: cardNoteCache ? Object.keys(cardNoteCache).length : -1, cards: BANK.length };
      var c = null;
      if (id) { for (var i = 0; i < BANK.length; i++) if (BANK[i].id === id) { c = BANK[i]; break; } }
      else c = BANK[0];
      try {
        out.card = c ? c.id : null;
        out.sp = c ? c.sp : null;
        out.stem = c ? String(c.q).replace(/\s+/g, " ").slice(0, 70) : null;
        out.direct = c ? ((noteFor(c) || {}).condition || "null") : null;
        out.cached = (c && cardNoteCache) ? ((cardNoteCache[c.id] || {}).condition || "null") : null;
        out.perCard = c ? ((noteForCard(c) || {}).condition || "null") : null;
      } catch (e) { out.err = e.message; }
      return out;
    };
    var held = document.getElementById("koi-bank").textContent.trim();
    /* the shell hands over either the gzip-in-base64 the bank ships as, or the
       text it already decoded once (kept so a launch stops paying for the gzip) */
    if (held.charAt(0) === "{" || held.charAt(0) === "[") { bankReady(held); return; }
    var bin, bytes;
    try { bin = atob(held); } catch (e) {
      document.getElementById("root").textContent = "The bank did not load: " + e.message;
      return;
    }
    bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    if (typeof DecompressionStream !== "function") {
      document.getElementById("root").textContent = "This browser cannot unpack the bank (no DecompressionStream). iOS 16.4 or later is needed.";
      return;
    }
    new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))).text().then(function (text) {
      bankReady(text);
    }).catch(function (e) {
      document.getElementById("root").textContent = "The bank did not load: " + e.message;
    });
  }

  document.addEventListener("DOMContentLoaded", start);
})();


