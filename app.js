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
  var DIAG_CUES_A = ["most likely diagnosis is", "most likely diagnosis", "the diagnosis is", "diagnosis is", "a diagnosis of", "diagnosis of", "is diagnosed with", "diagnosed with", "suffering from"];
  var DIAG_CUES_B = ["consistent with", "in keeping with", "suggestive of", "suggests", "features of"];
  var DIAG_FILL = { a: 1, an: 1, the: 1, acute: 1, chronic: 1, severe: 1, mild: 1, likely: 1, most: 1, probable: 1, probably: 1, typical: 1, classical: 1, classic: 1, underlying: 1, of: 1, this: 1, that: 1, is: 1, are: 1, was: 1, were: 1, his: 1, her: 1, their: 1, patient: 1, s: 1, diagnosis: 1, new: 1, onset: 1, primary: 1, secondary: 1 };
  var DIAG_BLOCK = ["not ", "no ", "never", "without", "nil ", "exclud", "differential", "unlike", "rather than", "instead", "risk", "complicat", "progress", "associated", "lead to", "causes", "may cause", "as in", "e g ", "eg ", "would be", "similar", "mimic", "possib", "unlikely", "cannot be", "consider"];
  /* Verified links: card id -> note slug, hand-judged one card at a time from
     the card's own text. Applied only when the matcher above finds nothing, so
     it can never override a matched link. Empty means the tier is off. */
  var VERIFIED_LINKS = {
    "10548": "acute-coronary-syndrome",
    "10561": "chronic-heart-failure",
    "10617": "pericardial-disease",
    "11273": "epidural-anaesthesia",
    "11284": "rapid-sequence-induction",
    "11471": "myocarditis",
    "11484": "acute-coronary-syndrome",
    "11487": "tachyarrhythmias",
    "11858": "atrial-fibrillation",
    "11869": "atrial-fibrillation",
    "12067": "puerperal-mastitis",
    "12509": "acute-coronary-syndrome",
    "1255": "acute-coronary-syndrome",
    "1259": "tachyarrhythmias",
    "1264": "atrial-fibrillation",
    "14607": "fat-necrosis-of-the-breast",
    "14734": "tachyarrhythmias",
    "14735": "cardiac-myxoma",
    "14738": "chronic-heart-failure",
    "18478": "aortic-valve-disease",
    "18485": "atrial-fibrillation",
    "18489": "atrial-fibrillation",
    "18503": "pericardial-disease",
    "18526": "chronic-heart-failure",
    "18528": "acute-coronary-syndrome",
    "20715": "cardiac-myxoma",
    "20785": "pericardial-disease",
    "20802": "acute-coronary-syndrome",
    "20887": "pericardial-disease",
    "20904": "acute-coronary-syndrome",
    "21022": "acute-coronary-syndrome",
    "21132": "atrial-fibrillation",
    "21179": "acute-coronary-syndrome",
    "21181": "mitral-valve-disease",
    "21470": "atrial-fibrillation",
    "21581": "hypertension",
    "21689": "tachyarrhythmias",
    "23588": "rapid-sequence-induction",
    "23664": "acute-coronary-syndrome",
    "23906": "aortic-valve-disease",
    "2409": "tachyarrhythmias",
    "24196": "myocarditis",
    "24434": "chronic-heart-failure",
    "25162": "atrial-fibrillation",
    "2655": "chronic-heart-failure",
    "2974": "bradyarrhythmias",
    "2981": "brugada-syndrome",
    "3168": "atrial-fibrillation",
    "3173": "tachyarrhythmias",
    "3198": "aortic-valve-disease",
    "3678": "acute-coronary-syndrome",
    "3689": "aortic-valve-disease",
    "3707": "acute-coronary-syndrome",
    "4124": "epidural-anaesthesia",
    "4128": "malignant-hyperthermia",
    "4212": "chronic-heart-failure",
    "4215": "bradyarrhythmias",
    "4225": "infective-endocarditis",
    "4840": "acute-pulmonary-oedema",
    "4841": "acute-pulmonary-oedema",
    "4855": "bradyarrhythmias",
    "4857": "cardiomyopathy",
    "4866": "atrial-fibrillation",
    "4868": "bradyarrhythmias",
    "4869": "atrial-fibrillation",
    "5300": "atrial-fibrillation",
    "5422": "aortic-dissection",
    "5433": "wolff-parkinson-white-syndrome",
    "5440": "acute-coronary-syndrome",
    "5446": "bradyarrhythmias",
    "5448": "wolff-parkinson-white-syndrome",
    "5450": "bradyarrhythmias",
    "5452": "atrial-fibrillation",
    "5454": "wolff-parkinson-white-syndrome",
    "5455": "wolff-parkinson-white-syndrome",
    "5475": "atrial-fibrillation",
    "5476": "chronic-heart-failure",
    "5733": "atrial-fibrillation",
    "5735": "atrial-fibrillation",
    "5743": "chronic-heart-failure",
    "5746": "chronic-heart-failure",
    "5748": "infective-endocarditis",
    "5751": "bradyarrhythmias",
    "5767": "atrial-fibrillation",
    "5768": "tachyarrhythmias",
    "5774": "acute-coronary-syndrome",
    "5775": "acute-coronary-syndrome",
    "5778": "acute-coronary-syndrome",
    "9610": "tachyarrhythmias"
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


