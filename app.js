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

  var state = { cards: [], at: 0, day: store("koi.off.day.v1", null), picked: store("koi.off.picked.v1", {}), note: null, notesList: false };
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
      /* the notes nest markers (==**levetiracetam 60 mg/kg**==), so formatting recurses
         inside a highlight or an underline */
      var re2 = rich
        ? /\*\*([^*]+)\*\*|__([^_]+)__|\*([^*\n]+)\*|==([^=]+)==|\+\+([^+]+)\+\+/g
        : /\*\*([^*]+)\*\*|__([^_]+)__|\*([^*\n]+)\*/g;
      var last2 = 0, m2, kid;
      while ((m2 = re2.exec(t))) {
        if (m2.index > last2) node.appendChild(document.createTextNode(t.slice(last2, m2.index)));
        if (m2[1] || m2[2]) kid = el("strong", null, m2[1] || m2[2]);
        else if (m2[3]) kid = el("em", null, m2[3]);
        else if (m2[4]) { kid = el("mark", "koi-md-hl"); fmt(kid, m2[4]); }
        else if (m2[5]) { kid = el("u", "koi-md-u"); fmt(kid, m2[5]); }
        if (kid) node.appendChild(kid);
        last2 = re2.lastIndex;
      }
      if (last2 < t.length) node.appendChild(document.createTextNode(t.slice(last2)));
    }
    function plain(t) {
      if (!inline) { if (t) span.appendChild(document.createTextNode(t)); return; }
      fmt(span, t);
      return;
      var rest = t, last = 0, mm;
      /* the notes also carry ==highlight== and ++underline++; the bank's own text does not,
         and "++" turns up in stems as Ca++, so those two only apply to note text (rich) */
      var re = rich
        ? /\*\*([^*]+)\*\*|__([^_]+)__|\*([^*\n]+)\*|==([^=]+)==|\+\+([^+]+)\+\+/g
        : /\*\*([^*]+)\*\*|__([^_]+)__|\*([^*\n]+)\*/g;
      while ((mm = re.exec(rest))) {
        if (mm.index > last) span.appendChild(document.createTextNode(rest.slice(last, mm.index)));
        if (mm[1] || mm[2]) span.appendChild(el("strong", null, mm[1] || mm[2]));
        else if (mm[3]) span.appendChild(el("em", null, mm[3]));
        else if (mm[4]) span.appendChild(el("mark", "koi-md-hl", mm[4]));
        else if (mm[5]) span.appendChild(el("u", "koi-md-u", mm[5]));
        last = re.lastIndex;
      }
      if (last < rest.length) span.appendChild(document.createTextNode(rest.slice(last)));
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
     Our own notes on the conditions the bank asks about, kept in a separate
     private file the reader imports. Nothing here comes from the bank. */
  var NOTES = (window.__KOI_NOTES || []).slice();
  var noteIdx = null;
  function normText(s) {
    return String(s == null ? "" : s).toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/^\s+|\s+$/g, "");
  }
  function buildNoteIndex() {
    noteIdx = [];
    NOTES.forEach(function (n) {
      [n.condition].concat(n.aliases || []).forEach(function (k) {
        var key = normText(k);
        if (!key) return;
        /* conservative: a phrase of four letters or more, or a written acronym like TIA */
        var acronym = /^[A-Z]{3,}$/.test(String(k).replace(/[^A-Za-z]/g, ""));
        if (key.length < 4 && !(acronym && key.length >= 3)) return;
        if (/^(pain|disease|failure|attack|disorder|syndrome|patients)$/.test(key)) return;
        noteIdx.push({ key: " " + key + " ", slug: n.slug, len: key.length });
      });
    });
    noteIdx.sort(function (a, b) { return b.len - a.len; });
  }
  function noteBySlug(slug) {
    for (var i = 0; i < NOTES.length; i++) if (NOTES[i].slug === slug) return NOTES[i];
    return null;
  }
  /* A note fires only when the condition is the subject of the question, not a passing
     mention: the phrase has to be in the question line or the correct answer, or the card's
     own topic has to belong to the note's specialty. Otherwise no note. */
  var NOTE_TOPICS = {
    "Cardiology": ["Cardiology", "ECG Interpretation", "CVS Physiology", "Pathology: Cardio"],
    "Respiratory": ["Respiratory", "Resp Physiology", "Pathology: Resp"],
    "Endocrinology and diabetes": ["Endocrinology", "Endocrine Physiology", "Clinical Chemistry", "Biochemistry"],
    "Gastroenterology": ["Gastroenterology", "GI Physiology", "Pathology: Gastro", "General Surgery"],
    "Gastroenterology and hepatology": ["Gastroenterology", "GI Physiology", "Pathology: Gastro", "General Surgery"],
    "Gynaecology": ["Gynaecology", "Repro Physiology", "Breast Disease"],
    "Haematology": ["Haematology"],
    "Infectious Diseases": ["Infectious Diseases", "Microbiology"],
    "Neurology": ["Neurology", "Neuroscience", "Pathology: Neuro"],
    "Obstetrics": ["Obstetrics", "Repro Physiology"],
    "Paediatrics": ["Paediatrics", "Embryology"],
    "Psychiatry": ["Psychiatry"],
    "Renal medicine": ["Nephrology", "Renal Physiology", "Pathology: Renal", "Urology"],
    "Rheumatology": ["Rheumatology", "Orthopaedics", "MSK Physiology"]
  };
  function questionLine(text) {
    var parts = String(text || "").split(/\n\s*\n/).filter(function (p) { return p.trim(); });
    return parts.length ? parts[parts.length - 1] : "";
  }
  function noteFor(card) {
    if (!NOTES.length || !card || !card.q) return null;
    if (!noteIdx) buildNoteIndex();
    var stem = " " + normText(card.q) + " ";
    var ql = " " + normText(questionLine(card.q)) + " ";
    var ans = " " + normText(card.o && card.o[0] ? card.o[0] : "") + " ";
    for (var i = 0; i < noteIdx.length; i++) {
      var e = noteIdx[i];
      if (stem.indexOf(e.key) < 0) continue;
      if (ql.indexOf(e.key) >= 0 || ans.indexOf(e.key) >= 0) return noteBySlug(e.slug);
      var n = noteBySlug(e.slug);
      var topics = NOTE_TOPICS[n.specialty] || [n.specialty];
      return topics.indexOf(card.sp) >= 0 ? n : null;
    }
    return null;
  }
  function noteCount() { return NOTES.length; }
  function importNotes() {
    var inp = document.createElement("input");
    inp.type = "file";
    inp.accept = ".txt,.zip,.json,text/plain,application/zip,application/json";
    inp.addEventListener("change", function () {
      var f = inp.files && inp.files[0];
      if (!f) return;
      var fr = new FileReader();
      fr.onload = function () {
        var ready = window.KoiStore && window.KoiStore.readBankFile
          ? window.KoiStore.readBankFile(fr.result, { name: f.name, size: f.size })
          : Promise.resolve(new TextDecoder().decode(fr.result));
        Promise.resolve(ready).then(function (text) {
          var d = null;
          try { d = JSON.parse(text); } catch (e) { d = null; }
          var list = d && Array.isArray(d.notes) ? d.notes : Array.isArray(d) ? d : null;
          if (!list || !list.length) { alert("That file has no notes in it. Pick koi-notes.txt."); return; }
          var save = window.KoiStore && window.KoiStore.put
            ? window.KoiStore.put("notes", { notes: list, version: (d && d.version) || "" })
            : Promise.resolve(localStorage.setItem("koi.off.notes.v1", JSON.stringify({ notes: list })));
          Promise.resolve(save).then(function () { location.reload(); }).catch(function () { alert("Could not save the notes on this device."); });
        }).catch(function (e) { alert("Could not read it: " + (e && e.message ? e.message : e)); });
      };
      fr.onerror = function () { alert("Could not open that file."); };
      fr.readAsArrayBuffer(f);
    });
    inp.click();
  }
  function renderNote(root, slug) {
    var n = noteBySlug(slug);
    if (!n) return;
    var ov = el("div", "koi-note-ov"), panel = el("section", "koi-note-panel");
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", n.condition);
    var head = el("div", "koi-note-head");
    head.appendChild(el("h2", "koi-note-title", n.condition));
    var x = el("button", "koi-note-x", "Close");
    x.type = "button";
    x.addEventListener("click", function () { state.note = null; render(); });
    head.appendChild(x);
    panel.appendChild(head);
    panel.appendChild(el("p", "koi-note-meta", (n.specialty ? n.specialty + " · " : "") + "Not clinician-reviewed · sources checked " + (n.checked_date || "")));
    var body = el("div", "koi-note-scroll");
    if (n.summary) {
      var sumBox = el("div", "koi-note-sum");
      renderMarkdown(sumBox, n.summary, null, true, true);
      body.appendChild(sumBox);
    }
    (n.sections || []).forEach(function (sec) {
      body.appendChild(el("h3", "koi-note-h", sec.heading));
      var md = el("div", "koi-note-md");
      if (/^flowchart\b/i.test(String(sec.heading || "").trim())) renderOutlineFlow(md, sec.body_markdown || "");
      else renderMarkdown(md, sec.body_markdown || "", null, true, true);
      body.appendChild(md);
      if (sec.sources && sec.sources.length) {
        var src = el("p", "koi-note-src");
        src.appendChild(document.createTextNode("Source: "));
        sec.sources.forEach(function (s, i) {
          if (i) src.appendChild(document.createTextNode(" · "));
          var a = el("a", null, s.title);
          a.href = s.url; a.target = "_blank"; a.rel = "noopener noreferrer";
          src.appendChild(a);
        });
        body.appendChild(src);
      }
    });
    panel.appendChild(body);
    ov.appendChild(panel);
    ov.addEventListener("click", function (e) { if (e.target === ov) { state.note = null; render(); } });
    root.appendChild(ov);
  }
  function renderNotesList(root) {
    var ov = el("div", "koi-note-ov"), panel = el("section", "koi-note-panel");
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", "Condition notes");
    var head = el("div", "koi-note-head");
    head.appendChild(el("h2", "koi-note-title", "Condition notes"));
    var x = el("button", "koi-note-x", "Close");
    x.type = "button";
    x.addEventListener("click", function () { state.notesList = false; render(); });
    head.appendChild(x);
    panel.appendChild(head);
    panel.appendChild(el("p", "koi-note-meta", noteCount() + " conditions · our own writing · not clinician-reviewed"));
    var body = el("div", "koi-note-scroll");
    var groups = {};
    NOTES.forEach(function (n) { (groups[n.specialty || "Other"] = groups[n.specialty || "Other"] || []).push(n); });
    Object.keys(groups).sort().forEach(function (g) {
      body.appendChild(el("h3", "koi-note-h", g));
      var list = el("div", "koi-notes-list");
      groups[g].sort(function (a, b) { return a.condition.localeCompare(b.condition); }).forEach(function (n) {
        var row = el("button", "koi-notes-row");
        row.type = "button";
        row.appendChild(el("span", null, n.condition));
        row.appendChild(el("small", null, (n.sections || []).length + " sections · checked " + (n.checked_date || "")));
        row.addEventListener("click", function () { state.notesList = false; state.note = n.slug; render(); });
        list.appendChild(row);
      });
      body.appendChild(list);
    });
    panel.appendChild(body);
    ov.appendChild(panel);
    ov.addEventListener("click", function (e) { if (e.target === ov) { state.notesList = false; render(); } });
    root.appendChild(ov);
  }
  function notesPanel() {
    var wrap = el("section", "koi-panel");
    wrap.appendChild(el("h2", "koi-h", "Condition notes"));
    if (noteCount()) {
      wrap.appendChild(el("p", "koi-pool", noteCount() + " conditions loaded · not clinician-reviewed"));
      var browse = el("button", "koi-primary", "Browse the notes");
      browse.type = "button";
      browse.addEventListener("click", function () { state.notesList = true; render(); });
      wrap.appendChild(browse);
    } else {
      wrap.appendChild(el("p", "koi-pool", "No notes loaded yet. Import koi-notes.txt to read a note after a question."));
    }
    var imp = el("button", "koi-step", noteCount() ? "Replace the notes file" : "Import notes file");
    imp.type = "button";
    imp.addEventListener("click", importNotes);
    wrap.appendChild(imp);
    wrap.appendChild(el("p", "koi-hint", "A separate private file of our own writing. It stays on this device and never goes into the public app."));
    return wrap;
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
    root.appendChild(notesPanel());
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
    if (noteCount()) {
      var notesBtn = el("button", "koi-sheet-open", "Notes");
      notesBtn.type = "button";
      notesBtn.addEventListener("click", function () { state.notesList = true; render(); });
      headBtns.appendChild(notesBtn);
    }
    var sheetBtn = el("button", "koi-sheet-open", state.sheet ? "Hide sheet" : "Sheet");
    sheetBtn.type = "button";
    sheetBtn.addEventListener("click", function () { state.sheet = !state.sheet; render(); });
    headBtns.appendChild(sheetBtn);
    top.appendChild(headBtns);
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

    var q = el("div", "koi-q");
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
        var noteBox = el("div", "koi-note-body");
        renderMarkdown(noteBox, note, null, true);
        d.appendChild(noteBox);
        notes.appendChild(d);
      });
      ans.appendChild(notes);
      var rel = noteFor(card);
      if (rel) {
        var more = el("button", "koi-readmore");
        more.type = "button";
        more.appendChild(el("span", "koi-readmore-k", "Read more"));
        more.appendChild(el("span", "koi-readmore-t", rel.condition));
        more.addEventListener("click", function () { state.note = rel.slug; render(); });
        ans.appendChild(more);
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
    if (state.note) renderNote(root, state.note);
    if (state.notesList) renderNotesList(root);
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
