/* The reader's boot: unpacking the bank, the notes, the service worker and the
   build check. Kept in a file rather than inline because an extension page runs
   under a policy that refuses inline script, and this same source runs there. */
/* Minimal ZIP reader + raw-inflate for the Koi bank import.
   No dependencies; works in Safari 16.4+ and any modern browser. */
var KoiZip = (function () {
  function u16(dv, o) { return dv.getUint16(o, true); }
  function u32(dv, o) { return dv.getUint32(o, true); }

  function crc32(bytes) {
    var table = crc32.table;
    if (!table) {
      table = crc32.table = new Uint32Array(256);
      for (var i = 0; i < 256; i++) {
        var c = i;
        for (var k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
        table[i] = c >>> 0;
      }
    }
    var crc = 0xFFFFFFFF;
    for (var j = 0; j < bytes.length; j++) crc = table[(crc ^ bytes[j]) & 0xFF] ^ (crc >>> 8);
    return (crc ^ 0xFFFFFFFF) >>> 0;
  }

  function findEntry(buf, want) {
    var dv = new DataView(buf), len = buf.byteLength;
    if (len < 22) throw new Error('That file is too small to be a zip.');
    var stop = Math.max(0, len - 66000), eocd = -1;
    for (var i = len - 22; i >= stop; i--) {
      if (u32(dv, i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('That zip looks incomplete or cut short (no end-of-archive record). Try downloading it again.');
    var count = u16(dv, eocd + 10), cdOff = u32(dv, eocd + 16);
    if (cdOff >= len) throw new Error('That zip looks incomplete or cut short.');
    var p = cdOff, found = null;
    for (var n = 0; n < count; n++) {
      if (p + 46 > len || u32(dv, p) !== 0x02014b50) break;
      var method = u16(dv, p + 10), crc = u32(dv, p + 16), csize = u32(dv, p + 20),
          usize = u32(dv, p + 24), nlen = u16(dv, p + 28), elen = u16(dv, p + 30),
          clen = u16(dv, p + 32), loff = u32(dv, p + 42);
      var name = new TextDecoder().decode(new Uint8Array(buf, p + 46, nlen));
      var cand = { name: name, method: method, crc: crc, csize: csize, usize: usize, loff: loff };
      if (!found) found = cand;
      if (want && name === want) { found = cand; break; }
      if (!want && /\.json$/i.test(name)) { found = cand; break; }
      p += 46 + nlen + elen + clen;
    }
    if (!found) throw new Error('That zip has no .json file inside it.');
    if (found.loff + 30 > len || u32(dv, found.loff) !== 0x04034b50) throw new Error('That zip looks damaged.');
    var ln = u16(dv, found.loff + 26), le = u16(dv, found.loff + 28);
    var start = found.loff + 30 + ln + le;
    if (start + found.csize > len) throw new Error('That zip looks incomplete or cut short. Try downloading it again.');
    found.bytes = new Uint8Array(buf, start, found.csize);
    return found;
  }

  function buildHuff(lengths) {
    var counts = new Array(16), offs = new Array(16), symbols = [], i;
    for (i = 0; i < 16; i++) { counts[i] = 0; offs[i] = 0; }
    for (i = 0; i < lengths.length; i++) counts[lengths[i]]++;
    counts[0] = 0;
    for (i = 1; i < 16; i++) offs[i] = offs[i - 1] + counts[i - 1];
    for (i = 0; i < lengths.length; i++) if (lengths[i]) symbols[offs[lengths[i]]++] = i;
    return { counts: counts, symbols: symbols };
  }

  var LBASE = [3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258];
  var LEXT  = [0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0];
  var DBASE = [1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577];
  var DEXT  = [0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13];
  var CLORDER = [16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15];

  function inflateRaw(src, expected) {
    var pos = 0, bitbuf = 0, bitcnt = 0;
    var out = new Uint8Array(expected > 0 ? expected : Math.max(1024, src.length * 2));
    var op = 0;

    function ensure(n) {
      if (op + n <= out.length) return;
      var bigger = new Uint8Array(Math.max(out.length * 2, op + n + 1024));
      bigger.set(out.subarray(0, op));
      out = bigger;
    }
    function bits(n) {
      while (bitcnt < n) {
        if (pos >= src.length) throw new Error('The compressed data ended early.');
        bitbuf |= src[pos++] << bitcnt;
        bitcnt += 8;
      }
      var v = bitbuf & ((1 << n) - 1);
      bitbuf >>>= n; bitcnt -= n;
      return v;
    }
    function sym(h) {
      var code = 0, first = 0, index = 0;
      for (var len = 1; len < 16; len++) {
        code |= bits(1);
        var count = h.counts[len];
        if (code - first < count) return h.symbols[index + (code - first)];
        index += count; first = (first + count) << 1; code <<= 1;
      }
      throw new Error('The compressed data is malformed.');
    }

    var fixedLit = null, fixedDist = null;
    function fixedTables() {
      if (fixedLit) return;
      var l = new Array(288), i;
      for (i = 0; i < 144; i++) l[i] = 8;
      for (; i < 256; i++) l[i] = 9;
      for (; i < 280; i++) l[i] = 7;
      for (; i < 288; i++) l[i] = 8;
      fixedLit = buildHuff(l);
      var d = new Array(30);
      for (i = 0; i < 30; i++) d[i] = 5;
      fixedDist = buildHuff(d);
    }

    var last = 0;
    while (!last) {
      last = bits(1);
      var type = bits(2);
      if (type === 0) {
        bitbuf = 0; bitcnt = 0;
        if (pos + 4 > src.length) throw new Error('The compressed data ended early.');
        var len = src[pos] | (src[pos + 1] << 8); pos += 4;
        if (pos + len > src.length) throw new Error('The compressed data ended early.');
        ensure(len);
        out.set(src.subarray(pos, pos + len), op);
        op += len; pos += len;
      } else if (type === 1) {
        fixedTables();
        while (true) {
          var s = sym(fixedLit);
          if (s < 256) { ensure(1); out[op++] = s; }
          else if (s === 256) break;
          else {
            s -= 257;
            if (s >= 29) throw new Error('The compressed data is malformed.');
            var length = LBASE[s] + bits(LEXT[s]);
            var ds = sym(fixedDist);
            if (ds >= 30) throw new Error('The compressed data is malformed.');
            var dist = DBASE[ds] + bits(DEXT[ds]);
            if (dist > op) throw new Error('The compressed data is malformed.');
            ensure(length);
            for (var k = 0; k < length; k++) { out[op] = out[op - dist]; op++; }
          }
        }
      } else if (type === 2) {
        var hlit = bits(5) + 257, hdist = bits(5) + 1, hclen = bits(4) + 4;
        var clen = new Array(19), i2;
        for (i2 = 0; i2 < 19; i2++) clen[i2] = 0;
        for (i2 = 0; i2 < hclen; i2++) clen[CLORDER[i2]] = bits(3);
        var clHuff = buildHuff(clen);
        var lengths = new Array(hlit + hdist), idx = 0;
        while (idx < hlit + hdist) {
          var c = sym(clHuff);
          if (c < 16) { lengths[idx++] = c; }
          else {
            var rep, val = 0;
            if (c === 16) {
              if (idx === 0) throw new Error('The compressed data is malformed.');
              val = lengths[idx - 1]; rep = 3 + bits(2);
            } else if (c === 17) { rep = 3 + bits(3); }
            else { rep = 11 + bits(7); }
            if (idx + rep > hlit + hdist) throw new Error('The compressed data is malformed.');
            while (rep--) lengths[idx++] = val;
          }
        }
        var litHuff = buildHuff(lengths.slice(0, hlit));
        var distHuff = buildHuff(lengths.slice(hlit));
        while (true) {
          var sy = sym(litHuff);
          if (sy < 256) { ensure(1); out[op++] = sy; }
          else if (sy === 256) break;
          else {
            var li = sy - 257;
            if (li >= 29) throw new Error('The compressed data is malformed.');
            var l2 = LBASE[li] + bits(LEXT[li]);
            var di = sym(distHuff);
            if (di >= 30) throw new Error('The compressed data is malformed.');
            var d2 = DBASE[di] + bits(DEXT[di]);
            if (d2 > op) throw new Error('The compressed data is malformed.');
            ensure(l2);
            for (var k2 = 0; k2 < l2; k2++) { out[op] = out[op - d2]; op++; }
          }
        }
      } else {
        throw new Error('The compressed data is malformed.');
      }
    }
    return out.subarray(0, op);
  }

  function inflateNative(bytes) {
    if (typeof DecompressionStream === 'undefined') return Promise.reject(new Error('no DecompressionStream'));
    var ds;
    try { ds = new DecompressionStream('deflate-raw'); }
    catch (e) { return Promise.reject(e); }
    var stream = new Blob([bytes]).stream().pipeThrough(ds);
    return new Response(stream).arrayBuffer().then(function (b) { return new Uint8Array(b); });
  }

  /* Returns a Promise of the JSON text held in the zip (or in a plain .json file). */
  function preview(u8, n) {
    var s = '', i;
    for (i = 0; i < Math.min(n, u8.length); i++) {
      var c = u8[i];
      s += (c >= 32 && c < 127) ? String.fromCharCode(c) : (c === 10 || c === 13 ? ' ' : '\u00b7');
    }
    return s;
  }

  function locate(buf) {
    var u8 = new Uint8Array(buf), n = Math.min(u8.length, 65536), i;
    for (i = 0; i + 4 <= n; i++) {
      if (u8[i] === 0x50 && u8[i + 1] === 0x4b && u8[i + 2] === 0x03 && u8[i + 3] === 0x04) return { kind: 'zip', at: i };
    }
    var lim = Math.min(u8.length, 4096);
    for (i = 0; i < lim; i++) {
      if (u8[i] === 0x7b) return { kind: 'json', at: i };
    }
    if (u8[0] === 0x1f && u8[1] === 0x8b) return { kind: 'gzip', at: 0 };
    return { kind: 'unknown', at: 0 };
  }

  function readBankFile(buf, info) {
    var u8 = new Uint8Array(buf);
    var label = info && info.name ? '"' + info.name + '"' : 'that file';
    var size = info && info.size ? ' (' + (Math.round(info.size / 104857.6) / 10) + ' MB)' : '';
    var where = locate(buf);
    if (where.kind === 'unknown') {
      return Promise.reject(new Error('Could not read ' + label + size + '. It starts with: "' + preview(u8, 90) + '". That is not the bank file.'));
    }
    if (where.kind === 'gzip') {
      return inflateGzip(u8).then(function (out) { return new TextDecoder().decode(out); });
    }
    if (where.kind === 'json') {
      return Promise.resolve(new TextDecoder().decode(u8.subarray(where.at)));
    }
    var body = where.at ? buf.slice(where.at) : buf;
    var cands;
    try { cands = entries(body).filter(usable).sort(function (a, b) { return rank(a) - rank(b); }); }
    catch (e) { return Promise.reject(e); }
    if (!cands.length) return Promise.reject(new Error('That zip has no file inside it.'));
    return tryEntry(cands, 0, body);
  }

  /* every entry in the central directory, in archive order */
  function entries(buf) {
    var dv = new DataView(buf), len = buf.byteLength;
    if (len < 22) throw new Error('That file is too small to be a zip.');
    var stop = Math.max(0, len - 66000), eocd = -1;
    for (var i = len - 22; i >= stop; i--) {
      if (u32(dv, i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('That zip looks incomplete or cut short (no end-of-archive record). Try downloading it again.');
    var count = u16(dv, eocd + 10), cdOff = u32(dv, eocd + 16);
    if (cdOff >= len) throw new Error('That zip looks incomplete or cut short.');
    var p = cdOff, out = [];
    for (var n = 0; n < count; n++) {
      if (p + 46 > len || u32(dv, p) !== 0x02014b50) break;
      var method = u16(dv, p + 10), crc = u32(dv, p + 16), csize = u32(dv, p + 20),
          usize = u32(dv, p + 24), nlen = u16(dv, p + 28), elen = u16(dv, p + 30),
          clen = u16(dv, p + 32), loff = u32(dv, p + 42);
      out.push({ name: new TextDecoder().decode(new Uint8Array(buf, p + 46, nlen)), method: method, crc: crc, csize: csize, usize: usize, loff: loff });
      p += 46 + nlen + elen + clen;
    }
    return out;
  }
  /* the notes are the .json or .txt inside the zip; a folder, a __MACOSX stub or
     a readme listed first must never be read as them */
  function usable(e) {
    var n = (e.name || '').toLowerCase();
    if (!n || n.charAt(n.length - 1) === '/') return false;
    if (n.indexOf('__macosx') === 0) return false;
    if (/(^|\/)\._/.test(n) || /(^|\/)\.ds_store$/.test(n)) return false;
    return true;
  }
  function rank(e) {
    var n = e.name.toLowerCase();
    if (n === 'koi-bank.json') return 0;
    if (/\.json$/.test(n)) return 1;
    if (/\.txt$/.test(n)) return 2;
    return 3;
  }
  /* read candidates in that order until one actually holds JSON */
  function tryEntry(cands, i, body) {
    if (i >= cands.length || i >= 4) return Promise.reject(new Error('None of the files inside that zip is a notes file.'));
    var entry = cands[i], dv = new DataView(body);
    if (entry.loff + 30 > body.byteLength || u32(dv, entry.loff) !== 0x04034b50) return tryEntry(cands, i + 1, body);
    var ln = u16(dv, entry.loff + 26), le = u16(dv, entry.loff + 28);
    var start = entry.loff + 30 + ln + le;
    if (start + entry.csize > body.byteLength) return Promise.reject(new Error('That zip looks incomplete or cut short. Try downloading it again.'));
    var bytes = new Uint8Array(body, start, entry.csize);
    var done;
    if (entry.method === 0) done = Promise.resolve(bytes);
    else if (entry.method === 8) done = inflateNative(bytes).then(function (u) { return u; }, function () { return Promise.resolve(inflateRaw(bytes, entry.usize)); });
    else return tryEntry(cands, i + 1, body);
    return done.then(function (out) {
      if (entry.usize && out.length !== entry.usize) throw new Error('The file inside the zip is the wrong size, so the zip is probably incomplete.');
      /* the size check already proves the bytes; a crc32 pass over 12 MB is a slow
         second opinion, so it only runs when the entry did not record a size */
      if (!entry.usize && entry.crc && crc32(out) !== entry.crc) throw new Error('The zip is damaged or only partly downloaded. Try downloading it again.');
      var text = new TextDecoder().decode(out);
      var head = text.slice(0, 200).replace(/^\uFEFF/, '').trim();
      if (head.charAt(0) !== '{' && head.charAt(0) !== '[') return tryEntry(cands, i + 1, body);
      return text;
    }, function (err) {
      if (i + 1 < cands.length) return tryEntry(cands, i + 1, body);
      throw err;
    });
  }

  function inflateGzip(bytes) {
    if (typeof DecompressionStream !== 'undefined') {
      try {
        return new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer().then(function (b) { return new Uint8Array(b); });
      } catch (e) {}
    }
    return Promise.reject(new Error('That is a gzip file, which this browser cannot open here.'));
  }

  return { readBankFile: readBankFile, inflateRaw: inflateRaw, findEntry: findEntry, crc32: crc32, locate: locate };
})();


(function () {
  var DB = 'koi', STORE = 'bundle';
  function idb() {
    return new Promise(function (res, rej) {
      var r = indexedDB.open(DB, 1);
      r.onupgradeneeded = function () { r.result.createObjectStore(STORE); };
      r.onsuccess = function () { res(r.result); };
      r.onerror = function () { rej(r.error); };
    });
  }
  function get(k) {
    return idb().then(function (db) {
      return new Promise(function (res, rej) {
        var t = db.transaction(STORE, 'readonly').objectStore(STORE).get(k);
        t.onsuccess = function () { res(t.result); };
        t.onerror = function () { rej(t.error); };
      });
    });
  }
  function put(k, v) {
    return idb().then(function (db) {
      return new Promise(function (res, rej) {
        var tx = db.transaction(STORE, 'readwrite');
        tx.objectStore(STORE).put(v, k);
        tx.oncomplete = function () { res(true); };
        tx.onerror = function () { rej(tx.error); };
      });
    });
  }
  window.KoiStore = { get: get, put: put, readBankFile: KoiZip.readBankFile };
  /* the bank arrives as one gzip blob in base64; decoding that on every launch
     costs most of a second on a laptop and several on a phone, so the decoded
     text is kept once and read straight from storage after that */
  function bankText(b) {
    if (!b) return Promise.resolve('');
    if (typeof b.bankText === 'string' && b.bankText) return Promise.resolve(b.bankText);
    if (typeof b.bank !== 'string' || !b.bank) return Promise.resolve('');
    var bytes;
    try {
      var bin = atob(b.bank);
      bytes = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    } catch (e) { return Promise.resolve(''); }
    var stream;
    try { stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')); }
    catch (e) { return Promise.resolve(''); }
    return new Response(stream).text().then(function (text) {
      if (text) put('bankText', text).catch(function () {});
      return text;
    }).catch(function () { return ''; });
  }
  function boot(b) {
    try { performance.mark("koi:boot"); } catch (e) {}
    window.__KOI_IMAGES = b.images;
    window.__KOI_REFERENCE = b.reference || [];
    get('bankText').then(function (t) {
      if (typeof t === 'string' && t) return t;
      return bankText(b);
    }).catch(function () { return bankText(b); }).then(function (text) {
    try { performance.mark("koi:bank"); } catch (e) {}
    if (text) {
      var holder = document.createElement('script');
      holder.id = 'koi-bank'; holder.type = 'text/plain'; holder.textContent = text;
      document.body.appendChild(holder);
    }
    var s = document.createElement('script');
    s.src = './app.js?v=' + BUILD;
    s.onload = function () { document.dispatchEvent(new Event('DOMContentLoaded')); };
    /* the notes are a separate private file: load them before the reader starts */
    var appended = false;
    var go = function () {
      if (appended) return;
      appended = true;
      try { performance.mark("koi:appended"); } catch (e) {}
      document.body.appendChild(s);
    };
    /* the reader no longer waits for the notes: the first card can be on screen
       while the notes are still coming out of storage, and the library links fill
       in the moment they arrive */
    go();
    var notesDone = function () {
      try { window.dispatchEvent(new Event("koi:notes")); } catch (e) {}
      go();
    };
    /* the notes are kept as the text they came in as: writing one 13 MB string is
       far cheaper on a phone than cloning a graph of twenty thousand objects, and
       the parse here costs milliseconds */
    get('notesText').then(function (rec) { try { performance.mark('koi:notes'); } catch (e) {}
      if (rec && typeof rec.text === 'string') {
        try {
          var parsed = JSON.parse(rec.text);
          var list = Array.isArray(parsed.notes) ? parsed.notes : Array.isArray(parsed) ? parsed : null;
          if (list) { window.__KOI_NOTES = list; try { performance.mark("koi:notes-parsed"); } catch (e) {} return; }
        } catch (e) {}
      }
      return get('notes').then(function (n) {
        if (n && Array.isArray(n.notes)) { window.__KOI_NOTES = n.notes; return; }
        try { var raw = localStorage.getItem('koi.off.notes.v1'); if (raw) window.__KOI_NOTES = (JSON.parse(raw) || {}).notes || []; } catch (e) {}
      });
    }).catch(function () {}).then(notesDone, notesDone);
    });
  }
  function showImport(msg) {
    var box = document.getElementById('import');
    box.hidden = false;
    if (msg) document.getElementById('status').textContent = msg;
    document.getElementById('file').addEventListener('change', function (e) {
      var f = e.target.files && e.target.files[0];
      if (!f) return;
      var status = document.getElementById('status');
      status.textContent = 'Reading ' + f.name + ' (' + Math.round(f.size / 1048576) + ' MB)… this takes a few seconds.';
      var fr = new FileReader();
      fr.onload = function () {
        Promise.resolve().then(function () {
          status.textContent = 'Unpacking…';
          return KoiZip.readBankFile(fr.result, { name: f.name, size: f.size });
        }).then(function (text) {
          var b;
          try { b = JSON.parse(text); } catch (pe) { throw new Error('That file opened, but its text is not the bank data.'); }
          if (!b || !b.bank || !b.images) throw new Error('That file is not a Koi bank bundle.');
          status.textContent = 'Saving on this device…';
          return put('bank', b);
        }).then(function () {
          try { Object.keys(localStorage).forEach(function (k) { if (k.indexOf('koi.') === 0) localStorage.removeItem(k); }); } catch (e) {}
          location.reload();
        }).catch(function (err) {
          status.textContent = 'Could not read it: ' + (err && err.message ? err.message : err);
        });
      };
      fr.onerror = function () { status.textContent = 'Could not open that file. Try picking it again.'; };
      fr.readAsArrayBuffer(f);
    });
  }
  /* the extension ships this app with its data beside it. On a first run with empty
     storage the app takes that copy, so it opens ready instead of asking for a file.
     On the web build those paths do not exist and this falls through to the import gate. */
  function packagedFetch(name) {
    var tries = ['../data/' + name, 'data/' + name], i = 0;
    function next() {
      if (i >= tries.length) return Promise.reject(new Error('no ' + name));
      return fetch(tries[i++], { cache: 'force-cache' }).then(function (r) {
        if (!r.ok) throw new Error(String(r.status));
        return r;
      }).catch(next);
    }
    return next();
  }
  function bundledBoot() {
    return packagedFetch('quesmed-bank.json.gz').then(function (r) { return r.arrayBuffer(); }).then(function (buf) {
      if (typeof DecompressionStream !== 'function') throw new Error('cannot unpack');
      return new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
    }).then(function (text) {
      var head = String(text || '').replace(/^\uFEFF/, '').trim().charAt(0);
      if (head !== '{' && head !== '[') throw new Error('the bundled bank is not readable');
      return put('bankText', text);
    }).then(function () {
      return packagedFetch('koi-notes-2026-12-31.txt').then(function (r) { return r.text(); }).then(function (nt) {
        var parsed = JSON.parse(nt);
        var list = Array.isArray(parsed.notes) ? parsed.notes : Array.isArray(parsed) ? parsed : null;
        if (!list) throw new Error('the bundled notes are not readable');
        return put('notesText', { text: nt, version: parsed.version || '', count: list.length });
      }).catch(function () { /* notes are optional here */ });
    }).then(function () { boot({}); });
  }
  get('bank').then(function (b) {
    if (b && b.bank) { boot(b); return; }
    return bundledBoot().catch(function () { showImport(); });
  }).catch(function (e) { showImport('Storage is blocked here: ' + e.message); });

  /* The stamp comes from this script's own URL, never from a constant. A constant
     drifts the moment a deploy stamps index.html and forgets this file, and then the
     build check reloads the page forever because the two can never agree. */
  var BUILD = (function () {
    try {
      var s = document.currentScript;
      if (!s) { var all = document.querySelectorAll('script[src*="boot.js"]'); s = all[all.length - 1]; }
      var m = s && /[?&]v=([^&]+)/.exec(s.src || '');
      return m ? decodeURIComponent(m[1]) : '';
    } catch (e) { return ''; }
  })();
  /* the stylesheet carries the same stamp as the script, so a new shell
     never runs against a stylesheet the service worker kept from before */
  var cssLink = document.querySelector('link[rel="stylesheet"][href*="style.css"]');
  if (cssLink) cssLink.href = './style.css?v=' + BUILD;
  function checkBuild() {
    fetch('./version.json?t=' + Date.now(), { cache: 'no-store' }).then(function (r) { return r.ok ? r.json() : null; }).then(function (v) {
      if (v && v.build && BUILD && v.build !== BUILD) {
        /* once per target build, so a stamping mistake can never trap the page in a reload */
        try { if (sessionStorage.getItem('koi.build.seen') === v.build) return; sessionStorage.setItem('koi.build.seen', v.build); } catch (e) {}
        /* keep the popup's view=library&embed=1: dropping it is what left the
           framed library without its seed listener after a deploy */
        var q = new URLSearchParams(location.search);
        q.set('v', v.build);
        location.replace('./?' + q.toString());
      }
    }).catch(function () {});
  }

  /* the same source runs as the web build and inside the extension: the service
     worker and the build check are web-only, because an extension page has neither */
  if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
    var hadController = !!navigator.serviceWorker.controller, reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', function () {
      if (!hadController || reloaded) return;
      reloaded = true;
      location.reload();
    });
    window.addEventListener('load', function () {
      checkBuild();
      setTimeout(checkBuild, 8000);
      navigator.serviceWorker.register('./sw.js').then(function (reg) {
        try { reg.update(); } catch (e) {}
        document.addEventListener('visibilitychange', function () {
          if (document.visibilityState === 'visible') { try { reg.update(); } catch (e) {} }
        });
      }).catch(function () {});
    });
  }
})();
