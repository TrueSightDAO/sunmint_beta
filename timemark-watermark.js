/*
 * Read the GPS coordinates that the Timemark camera app burns into a photo.
 *
 * Timemark draws "3.522816°S, 51.574511°W" as white text in the bottom-left
 * corner, but writes no EXIF GPS, so the coordinates exist only as pixels.
 * Generic OCR (Tesseract) misreads this font badly (5↔9), so this reads it with
 * a small nearest-template glyph matcher trained on real Timemark captures.
 *
 * Exposes window.TimemarkWatermark.read(fileOrBlob) -> Promise<{lat,lng,text}|null>.
 * Returns null whenever the read is not confident; callers must then fall back.
 *
 * Safety: a reading is accepted only if all 17 glyphs of D.DDDDDD°S, DD.DDDDDD°W
 * are found, every glyph is close to a template (MAX_DIST), the string matches
 * that shape, and the digit spacing is uniform (a glyph lost to background
 * clutter would otherwise shift the digits and still parse).
 * Measured on 195 CRF Anapu photos (2026-12-17), templates trained on one half of the
 * coordinate groups and tested on the other: 146/184 watermarks read exactly,
 * 38 returned null (fallback), 0 wrong; 0/11 photos without a watermark
 * produced a reading. ~40 ms per photo in Chromium.
 * Templates: 10 per glyph class (0-9, S, W), 10x16 cells, 4-bit quantised.
 * Retrain with tools/timemark_watermark/train.py when Timemark's font changes.
 */
(function (global) {
  'use strict';

  const GW = 10, GH = 16;            // glyph feature grid
  let TEMPLATES = null;              // [{c:'5', v:Float32Array}] — set below

  function isWhite(d, i, t) {
    const r = d[i], g = d[i + 1], b = d[i + 2];
    const mn = Math.min(r, g, b), mx = Math.max(r, g, b);
    return mn > t && mx - mn < 40;
  }

  function components(m, bw, bh) {
    const lab = new Int32Array(bw * bh); const comps = []; const stack = [];
    for (let p = 0; p < m.length; p++) {
      if (!m[p] || lab[p]) continue;
      const id = comps.length + 1; let minx = 1e9, maxx = -1, miny = 1e9, maxy = -1, cnt = 0;
      stack.push(p); lab[p] = id;
      while (stack.length) {
        const q = stack.pop(); const qx = q % bw, qy = (q / bw) | 0; cnt++;
        if (qx < minx) minx = qx; if (qx > maxx) maxx = qx;
        if (qy < miny) miny = qy; if (qy > maxy) maxy = qy;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const nx = qx + dx, ny = qy + dy;
          if (nx < 0 || ny < 0 || nx >= bw || ny >= bh) continue;
          const r = ny * bw + nx;
          if (m[r] && !lab[r]) { lab[r] = id; stack.push(r); }
        }
      }
      comps.push({ id, minx, maxx, miny, maxy, cnt, h: maxy - miny + 1, w: maxx - minx + 1 });
    }
    return { lab, comps };
  }

  function feature(lab, bw, c) {
    const v = new Float32Array(GW * GH);
    for (let gy = 0; gy < GH; gy++) for (let gx = 0; gx < GW; gx++) {
      const ax = c.minx + Math.floor(gx * c.w / GW), bx = c.minx + Math.max(Math.floor((gx + 1) * c.w / GW), Math.floor(gx * c.w / GW) + 1);
      const ay = c.miny + Math.floor(gy * c.h / GH), by = c.miny + Math.max(Math.floor((gy + 1) * c.h / GH), Math.floor(gy * c.h / GH) + 1);
      let s = 0, t = 0;
      for (let y = ay; y < by; y++) for (let x = ax; x < bx; x++) { t++; if (lab[y * bw + x] === c.id) s++; }
      v[gy * GW + gx] = t ? s / t : 0;
    }
    return { v, aspect: c.w / c.h, cx: c.minx + c.w / 2, h: c.h };
  }

  // Find the coordinate line (the lowest band of white text in the bottom-left
  // corner) and return its tall glyphs (digits + hemisphere letters), left to
  // right, as normalised feature vectors. `t` is the whiteness threshold.
  function extractGlyphs(img, t) {
    t = t || 200;
    const W = img.width, H = img.height, d = img.data;
    const y0 = Math.floor(H * 0.80), x1 = Math.floor(W * 0.75), xs = Math.floor(W * 0.04);
    const rows = [];
    for (let y = y0; y < H; y++) {
      let n = 0;
      for (let x = xs; x < x1; x++) if (isWhite(d, (y * W + x) * 4, t)) n++;
      rows.push(n);
    }
    const mx = Math.max(...rows);
    if (!mx) return null;
    const thr = mx * 0.25, minBand = Math.max(3, H * 0.008);
    const bands = []; let cur = null;
    rows.forEach((v, i) => {
      if (v >= thr) { if (!cur) cur = [i, i]; else cur[1] = i; }
      else if (cur) { bands.push(cur); cur = null; }
    });
    if (cur) bands.push(cur);
    const good = bands.filter((b) => b[1] - b[0] >= minBand);
    if (!good.length) return null;
    const pad = Math.ceil(H * 0.006);
    const by0 = Math.max(0, y0 + good[good.length - 1][0] - pad);
    const by1 = Math.min(H - 1, y0 + good[good.length - 1][1] + pad);
    const bw = x1 - xs, bh = by1 - by0 + 1;
    const m = new Uint8Array(bw * bh);
    for (let y = 0; y < bh; y++)
      for (let x = 0; x < bw; x++)
        if (isWhite(d, ((by0 + y) * W + xs + x) * 4, t)) m[y * bw + x] = 1;
    // Pass 1: estimate the digit cap-height band from clean-looking glyphs.
    let { comps } = components(m, bw, bh);
    const cand = comps.filter((c) => c.h > bh * 0.45 && c.w < c.h && c.cnt >= c.h);
    if (cand.length < 8) return null;
    const med = (a) => { const s = a.slice().sort((x, y) => x - y); return s[s.length >> 1]; };
    const D = med(cand.map((c) => c.h));
    const okc = cand.filter((c) => Math.abs(c.h - D) <= D * 0.12);
    if (okc.length < 8) return null;
    const top = med(okc.map((c) => c.miny)), bot = med(okc.map((c) => c.maxy));
    // Pass 2: cut away everything outside the cap-height rows (detaches
    // background clutter touching a glyph from above or below) and re-label.
    const yA = Math.max(0, top - 1), yB = Math.min(bh - 1, bot + 1), sh = yB - yA + 1;
    const m2 = new Uint8Array(bw * sh);
    for (let y = 0; y < sh; y++) for (let x = 0; x < bw; x++) m2[y * bw + x] = m[(y + yA) * bw + x];
    const r2 = components(m2, bw, sh);
    const Dh = bot - top + 1;
    const glyphs = r2.comps
      .filter((c) => c.h >= Dh * 0.85 && c.w >= Dh * 0.15 && c.w <= Dh * 1.4 && c.cnt >= Dh * 2)
      .sort((a, b) => a.minx - b.minx)
      .map((c) => feature(r2.lab, bw, c));
    return glyphs;
  }

  function classify(g) {
    let best = null, bd = Infinity, second = Infinity;
    for (const t of TEMPLATES) {
      let s = 0; const tv = t.v;
      for (let i = 0; i < tv.length; i++) { const e = g.v[i] - tv[i]; s += e * e; }
      s += 4 * (g.aspect - t.a) * (g.aspect - t.a) * tv.length;
      if (s < bd) { if (best && best.c !== t.c) second = bd; bd = s; best = t; }
      else if (s < second && t.c !== best.c) second = s;
    }
    return { c: best.c, d: bd / (GW * GH), margin: (second - bd) / (GW * GH) };
  }

  const MAX_DIST = 0.12;   // per-cell mean squared distance; calibrated on real captures

  // Timemark digits are tabular (fixed pitch). A glyph lost to background
  // clutter would otherwise shift the string and still parse (51.574978 ->
  // 5.154978), so require every digit-to-digit step to be one pitch, and the
  // step across each decimal point to be a pitch plus a dot.
  function spacingOk(glyphs, latInt, lngInt) {
    const x = glyphs.map((g) => g.cx);
    const latEnd = latInt + 6, lngStart = latEnd + 1, lngEnd = lngStart + lngInt + 6;
    const steps = [];
    for (let i = 1; i < latEnd; i++) if (i !== latInt) steps.push(x[i] - x[i - 1]);
    for (let i = lngStart + 1; i < lngEnd; i++) if (i !== lngStart + lngInt) steps.push(x[i] - x[i - 1]);
    const p = steps.slice().sort((a, b) => a - b)[steps.length >> 1];
    if (!(p > 0)) return false;
    if (steps.some((d) => d < p * 0.8 || d > p * 1.2)) return false;
    const dot1 = x[latInt] - x[latInt - 1], dot2 = x[lngStart + lngInt] - x[lngStart + lngInt - 1];
    return [dot1, dot2].every((d) => d > p * 1.15 && d < p * 1.9);
  }

  function parse(glyphs) {
    if (!glyphs || !TEMPLATES) return null;
    const cls = glyphs.map(classify);
    if (cls.some((k) => k.d > MAX_DIST)) return null;
    const s = cls.map((k) => k.c).join('');
    const m = /^(\d{1,2})(\d{6})([SN])(\d{1,3})(\d{6})([WE])$/.exec(s);
    if (!m) return null;
    if (!spacingOk(glyphs, m[1].length, m[4].length)) return null;
    let lat = parseFloat(m[1] + '.' + m[2]), lng = parseFloat(m[4] + '.' + m[5]);
    if (m[3] === 'S') lat = -lat;
    if (m[6] === 'W') lng = -lng;
    if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
    const score = Math.max(...cls.map((k) => k.d));
    return { lat, lng, score, text: `${m[1]}.${m[2]}°${m[3]}, ${m[4]}.${m[5]}°${m[6]}` };
  }

  async function toImageData(file) {
    const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const c = document.createElement('canvas');
    c.width = bmp.width; c.height = bmp.height;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bmp, 0, 0);
    if (bmp.close) bmp.close();
    return ctx.getImageData(0, 0, c.width, c.height);
  }

  // Try a few whiteness thresholds; accept only a reading that parses, and
  // prefer the one whose glyphs sit closest to the templates.
  function readImageData(img) {
    let best = null;
    for (const t of [200, 215, 230]) {
      const r = parse(extractGlyphs(img, t));
      if (r && (!best || r.score < best.score)) best = r;
    }
    return best;
  }

  async function read(file) {
    try { return readImageData(await toImageData(file)); }
    catch (e) { return null; }
  }

  function setTemplates(list) {
    TEMPLATES = list.map((t) => ({ c: t.c, a: t.a, v: Float32Array.from(t.v) }));
  }

  global.TimemarkWatermark = { read, _extractGlyphs: extractGlyphs, _readImageData: readImageData, _toImageData: toImageData, _parse: parse, _classify: classify, _setTemplates: setTemplates };
  setTemplates([{"c":"0","a":0.5,"q":"0008ffd72004ffa8cff10cf80008f70ff00000dc5fc000008fef0000008fff0000008fff1000008fef1000008fff3000008fff8000008f9ff000008f0ff00000cc0df80007f704ff88aff20019ffe840"},{"c":"0","a":0.531,"q":"0049ffa60004ffb8ff900cf2000bf10f800006f66f600000f8ff400000f8ff400000f9ff400000f9ff100000f8ff100000faff200000f89f600000f80f900004f60cd0000bf004ff88cf90004affe800"},{"c":"0","a":0.5,"q":"0003ada80003bf98afb008f80006f70ff00000980f0000008f2f0000008fdf0000008fbf0000007fdf0000008f9f0000008f0f0000008f0f6000008e0ff00000890af60008f804ff788ff00008edc830"},{"c":"0","a":0.5,"q":"0088ffb8000bffb8bff48ff80008f80ff00000fffff00000bfff0000008ffff000008ffff000008fff0000008fff8000008fff8000008f0ff00000bf0ff00000ff0ff80008fb04ff88bff4000bfff840"},{"c":"0","a":0.5,"q":"0027efa80004ff98cfd10af70006e80ff00000ab2fc000008fcf3000008fff2000008fef0000008fff0000008fcf0000008f8f0000008f0f3000008f0ff00000ad0cf60006f804ff889ff20008ffd940"},{"c":"0","a":0.5,"q":"0008ffe83004ffb8cff10cf80008f80ff00000dccff000008fffe000008fffd000008fffe000008fffc000008fff9000008fffa000008fbff000008f1ff00000ee0df80008f804ff88aff3001befe830"},{"c":"0","a":0.5,"q":"0007efc70004ff88cfd00cf70007f70ff00000ba2f8000008fcf1000008fff0000008fff1000008fff0000008fff0000008fdf2000008f1fc000008f0ff00000ba0cf60006f804ff889ff10018ffe830"},{"c":"0","a":0.5,"q":"0005bfa80004ce88bfb00bf60008f60ff00000a90f0000008e5f0000008faf0000008f8f0000008f8f0000008f2f0000006f2f0000006e0f8000006f0ff00000880bf50000f604fe426fe00008bfb810"},{"c":"0","a":0.5,"q":"0018ffe82004ffa8cfe20df80008f80ff00000ec8ff000008fffd000008fff1000008fff2000008fff5000008fff9000008fff9000008faff000009f0ff00000bd0ef80008f804ff88bff2002afff940"},{"c":"0","a":0.5,"q":"0006bfa80003ef88bfb00bf40004f70ff00000880f2000008e0f0000008e4f0000008faf0000007eef0000007eff0000008f6f0000008f0f6000008e0ff000008809f60002e503fe867ff00007dfa630"},{"c":"1","a":0.316,"q":"0000111efd11289fffffeeeed77fff7610000fff0000000eff0000000eff0000000fff0000000fff0000000fff0000000fff0000000fff0000000fff0000000fff0000000fff0000000eff0000000eff"},{"c":"1","a":0.307,"q":"00000007cd00067effffbbcea88efe4400000dff0000000aef00000008ff00000008ff0000000aff0000000bff0000000bff0000000bff0000000aff0000000aff0000000aff0000000bff00000008fe"},{"c":"1","a":0.309,"q":"000000000f0000188fff678fffffffde98500fff0000000eff0000000eff0000000eff0000000fff0000000fff0000000fff0000000fff0000000fff0000000fff0000000eff0000000eff0000000eff"},{"c":"1","a":0.345,"q":"000002dfe00179effff4defea8fff3841100fff2000000cff3000000fff3000000eff7000000fff5000000eff4000000fff2000000eff3000000eff2000000fff3000000fff4000000fff5000000fff6"},{"c":"1","a":0.33,"q":"000000001f000088dfff68efffffffef78402fff0000001fff0000001fff0000001fff0000002fff0000001fff0000002fff0000001fff0000001fff0000001fff0000002fff0000002fff0000003fff"},{"c":"1","a":0.367,"q":"000000000a000058affb18cffffffa8ff8710ff91000000ffa0000000ffa0000000ffa0000000ffa0000000ffa0000000ff90000000ffa0000000ffa0000000ffb0000000efb0000000ffa0000000ef9"},{"c":"1","a":0.363,"q":"00000000fc011178cffe4afffffffecff8821ffd1000000ffc0000000ffd0000000fff0000000ffe0000000ffe0000000ffc0000000ffd0000000ffc0000000ffc0000000ffc0000000ffd0000000ddc"},{"c":"1","a":0.335,"q":"00000001f3000278fff379fffffff4fc8710fff3000000fff3000000fff3000000fff3000000fff4000000fff4000000fff4000000fff4000000fff3000000fff3000000fff3000000fff3000000fff2"},{"c":"1","a":0.336,"q":"00000010bc001188fffc8bfffeeffdee86509ffe0000006ffe0000008ffe0000009ffe000000affe000000effe000000dffe000000dffe000000bffd000000afff000000bffe000000bffd0000008ffd"},{"c":"1","a":0.381,"q":"008400004728843269ba69bddffffb0dffd68ffa2966002ff80040000ffc0022004ffd0020004ffd0000004ffb0000000ffc0000002ffc0000000ffc0000002ffd0000002ffb0000002ffb0000000eec"},{"c":"2","a":0.548,"q":"0000ef000004cffffe400fe7008ff0ef400008f5ff000002f711000003f600000008f00000000fb0000003ff4000000cf8000000af80000008f8000000afb0000004ff0000003ff2111111efffffffff"},{"c":"2","a":0.551,"q":"001bffe20004efeefe501fe7217ff0ef600008f6ee100005f733000005f600000008f10000004fa0000004ff3000001df8000000bf8000000bf8000000bfb0000005fe0000006ff4333334efffffffff"},{"c":"2","a":0.548,"q":"0000de000003bffffc400dd7007fe08f400007f3ff000000f700000001f400000007f00000000fb0000001ff3000000bf70000009f70000008f60000009fb0000004fd0000001ff0000000ffffffffff"},{"c":"2","a":0.548,"q":"00009a000002afeeeb300cb5006ec06f300005f1de000000f500000000f200000007f00000000d80000000de1000000bf40000006f60000007f40000006fb0000004f80000000ed00000003fffffffff"},{"c":"2","a":0.548,"q":"0000fff10004cffffe400ef7118ff0cf500008f5ff000003f711000003f600000008f00000001fb0000003ff3000000cf8000000af80000008f7000000afb0000004ff0000003ff2211221efffffffff"},{"c":"2","a":0.549,"q":"0000ff000004dffffe400ff8118ff0df500008f5ff000004f722000004f700000008f10000003fb0000004ff4000000df8000000bf8000000af8000000bfb0000005ff1000004ff4436543ffffffffff"},{"c":"2","a":0.549,"q":"001fff000004dffffe400ef8217ff0cf600008f4ff000003f723000003f600000008f10000002fb0000003ff3000000cf8000000af70000009f7000000afb0000004ff0000003ff1111111cfffffffff"},{"c":"2","a":0.545,"q":"0112ae9000028efffe600bfa103df35fa00003e7af400002bb13100002ca00000003f40000001ed10000009e60000009fa0000009fb0000004fb1000002eb0000002ed1000000cf81111115effffeedb"},{"c":"2","a":0.533,"q":"0048ef960009ff88ffb04fb0000bf1ef100004f788000001f700000006f30000000be00000008f70000006fc0000004ff4000001dc0000003ff4000000df4000000bf80000007ff9a999a97888888998"},{"c":"2","a":0.548,"q":"0000ce000003bffffc400dd7007fe08f400007f3ff000001f700000001f400000007f00000000fa0000001ff2000000bf60000008f70000008f50000008fb0000004fd0000000ff00000005fffffffff"},{"c":"3","a":0.496,"q":"0059ec92000bfc68de91afb0000cf5ed000001f800000001f800000006f60000003ed10004adfd3000038aff500000000ce500000001e900000000ed34000000fa6c200008e61bf866afb1018afeb800"},{"c":"3","a":0.525,"q":"004affe81006ffb8ffd10ff20008f6dfa00003f923100001f900000005f80000002df10005ffff4000048dff900000000af800000001ed10000000dfdf800000ed2fe00006f809ff889fe1007dfff930"},{"c":"3","a":0.531,"q":"0048efc80004ffb8ffb00ef00008f40f800002f800000000f800000004f80000000bf00000efff4000008bff800000000af500000000fa00000000feaf800000f80fc00005f706ff888fc0006afff800"},{"c":"3","a":0.531,"q":"0037cfa70004ff98bfb00ce00007f41e700000f800000000f800000004f80000000be00000aeff40000089ff700000000af500000000f900000000fc8f800000f80fc00004f705ff888fc00058ffe800"},{"c":"3","a":0.501,"q":"006affa8000bfe88efb0aff0000ff4ff000002f800000000f800000008f80000004ff00006efff4000048bff800000002ff600000000f900000000fdff000000f9ff800009f70cfb87bfb0028cffc810"},{"c":"3","a":0.531,"q":"0048eff80004ffb8ffb00ef20008f52f800003f801000000f800000005f80000001bf00002ffff4000018cff900000000bf700000000fb00000000fedf800000fb1fd00006f807ff888fc0007dfff920"},{"c":"3","a":0.501,"q":"0018efb80007ff87bfd10ff30007f79f500000e900000000ba00000000f80000002ef40005bdff40000478efa000000007f8000000009d000000008fef1000008e4fe00001f80bfc778ff20079ffc720"},{"c":"3","a":0.501,"q":"0038ff84000aec88dfa08fc0000ef4ff000001f800000000f700000006f70000004fd00004bffe40000488ff700000001df400000000f800000000fcff000000f8ff800007f60cfa77afb0008bffa800"},{"c":"3","a":0.5,"q":"008affb8000bfe88efc09fd1000df7ff200008f821000000f900000006f80020004ff30007efff6000059dff910000002df800000000fc00000000ffff610000fdfff1000bf80dfc88bfd1028cffd920"},{"c":"3","a":0.469,"q":"0038ee86000afc789fe38fb00007fbef000000ff00000000ff00000002fe0000000bf500049cfe70000478ff7200000006fb00000000ff00000000ffef000000ffff600003fd0bf9778df3008affb700"},{"c":"4","a":0.633,"q":"000000ff00000004ff0000000cff0000006fff000001fbbf000008f39f00000f808f10008e008f1000f8008f1004f3008f100cb0008f10afffffffff888878bf880000008f000000008f000000008f00"},{"c":"4","a":0.633,"q":"000000ff00000004ff0000000bff0000005fcf000000c88f000006f08f00000f708f00008f008f0000f8008f0004f4008f000c90008f00fffffffffe777777bf870000008f000000008f000000008f00"},{"c":"4","a":0.633,"q":"000000ff10000004ff1000000cff0000007fdf000000e88f000008f18f10001f808f00008f008f0000f8008f0007f4008f001db0008f10fffffffffe777777cf870000008f000000008f000000008f00"},{"c":"4","a":0.6,"q":"0000005e70000000bf80000008ff8000005fcf800000cf0f800006f00f80000e700f80007e000f8000f8000f8004f3000f700c90000f80ffffffffff8788788fb70000000f800000000f800000000f70"},{"c":"4","a":0.605,"q":"0000026310000002ff10000009ff2000003fff100000bdbf100004f58f20000dc08f10005f50af0000dd008f1006f5008f100ec0009f10fffffffffe888888dfa70000008f10000000af000000009f10"},{"c":"4","a":0.611,"q":"000000ff00000006ff0000003eff000000bfcf000003e28f00001d918f00007e108f0001f8008f0008f1008f002cc1008f005e40008f00dffffffffc788888bf870000008f000000008f000000009f00"},{"c":"4","a":0.602,"q":"0000005f70000000af70000008ff8000004faf800000cd0f800005f00f80000c500f80006c000f8000f7000f8004f2000f800b80000f807fffffffff7888888fb70000000f800000000f800000000f70"},{"c":"4","a":0.633,"q":"000000ff00000004ff0000000bff0000005fcf000000c88f000006f08f00000e708f00007f008f0000f8008f0004f3008f000b90008f008ffffffffd777777bf870000008f000000008f000000008f00"},{"c":"4","a":0.633,"q":"0000008d00000002ff0000000bff0000003ebf000000b78f000004f08f00000c608f00007d008f0000e8008f0004f2008f000b80008f007ffffffffb878778bf850000008f000000008f000000008f00"},{"c":"4","a":0.635,"q":"0000008d00000004ff0000000cff0000005ebf000000c88f000006f08f00000e708f00007f008f0000e8008f0004f4008f000c90008f00fffffffffd888888cf870000008f000000008f000000008f00"},{"c":"5","a":0.516,"q":"07fffffff707fffffff708f700000008f40000000df00000000ff00000000ffdffff400ff857bff100000007f800000000de000000008f000000008fef000000eb5fe00007f70bfb77bfd00079ffb810"},{"c":"5","a":0.516,"q":"05ffffffff07fffffffe07fa00000008f800000008f800000008f71430000affffffb00cfb779ff700000002ff000000008f000000008f000000008fafe000008f0ff40003fc07ff878ff40069fff840"},{"c":"5","a":0.522,"q":"01efffffe903fffffffa05fa00000007f800000007f700000008f402100008feffff8009fc768ff500000001fc000000009f000000008f110000008f8f9000009e1ef30001fa05fe878ff30028efe830"},{"c":"5","a":0.516,"q":"06efefffe607fffffff707f600000007f20000000bf00000000ff00000000ffcfffe400ef836aff000000003f700000000cc000000008f000000008fbe000000ba2fc00004f60afb559fb00048eea700"},{"c":"5","a":0.516,"q":"07fffffff708fffffff708f800000009f70000000ff20000000ff01010000ffeffff400ffa78bff200000008f800000000ff000000009f00000000afff000000fd8ff00008f70bfb77bff0007bffc820"},{"c":"5","a":0.516,"q":"08fffffff808fffffff80af80001000ef70000000ff50000000ff24730001fffffff603ffb88bff40120000af900000000ff00000000df11000000dfff300000ffeff20008f80bfe88cff1008dffe840"},{"c":"5","a":0.485,"q":"09efffffea0bfffffffb0ef10000000ff00000000fd00000000fa00100000fdffffd502fe7569ff600000008fd00000000ff00000000ff00000000efec000000fedf500008fa0cfa778ff3017bffa700"},{"c":"5","a":0.546,"q":"05eeeeeee607fffffff708f600001008f000000008f000000009e02640000bffffff400ef887cff00010000af700000002f800000000fc11000000facf700002f81fb0000af608ff88bfb0007dfff800"},{"c":"5","a":0.515,"q":"07eeeeeee708fffffff708f80001000cf70000000ff50000000ff13730000fffffff500ffb78bff300100008f900000000ff00000000df00000000dfff100000fe8ff10008f80bfc88bff0008cffe830"},{"c":"5","a":0.516,"q":"07fffffff708fffffff708f800000009f70000000ef20000000ff02810000ffeffff400ffa77bff200000007f800000000ff000000009f00000000afef000000fd7ff00007f70bfc78bfe0007bffc820"},{"c":"6","a":0.516,"q":"000000df000008ffff0000efa1000009f80000000ff0000000bf40000000ff0bfffe40fffb008ff0ffa00003f8ff000000f9ff000000afff000000ad8f900000f80ff30008f504fe78bfb00008feb700"},{"c":"6","a":0.516,"q":"00002fff000008ffff0001ffb0000008f80000000ff10000008f80000000ff0afffd40fffb308fe0ff900006f8ff000000eaff000000afff000000bddf800000e80ff40009f604fd88bfc00008ffa810"},{"c":"6","a":0.516,"q":"00002fff00000affff0004ffb600000bfb0000000ff0000000ffd0481000ff0bffff40fffb40bff3ffd00008f8ff000000feff000000ffff000000fffff00000fb0ff60008f808ff88bfd0008bffd830"},{"c":"6","a":0.516,"q":"00000aff000009ffff0001cfb500000bf90000000ff0000000cf80050000ff0bffff40fffb40aff1ffa00008f8ff000000f9fc000000feff000000feff800000f90ff40008f505ff88bfc00009ffb800"},{"c":"6","a":0.516,"q":"0000008f000006fffb0000bf80000008f60000000ff00000000f00000000bf08bbdf40fffb206ff0ff800000f8ff000000b8ff00000089ff0000008d8f800000b60df00008f202fd649fb000069f9800"},{"c":"6","a":0.516,"q":"00000fff000009ffff0004ffb400000bfb0000000ff4000000ff80484000ff0bffff40fffb44bff0fff00008f8ff000000fdff000000ffff000000ffffb00000fb4ff4000ff808ff88bff0008bffd840"},{"c":"6","a":0.516,"q":"00008fff00000bffff0004ffb800000bfb0000008ff4000000fff0484000ff8bffff80fffb88bff4fff00008f8ff000000ffff000000ffff000000fffff00000ff8ff8000ff808ff88bff4008ffff840"},{"c":"6","a":0.516,"q":"000107ff00000affff0000ffb000000bfb0000000ff0000000df80120000ff0bffff40fffb41aff0ffc00008f8ff000000fbff000000ffff100000efeff00000f81ff50008f806ff88bfc0007affc810"},{"c":"6","a":0.516,"q":"000000b0000008fffb0002bfb0000009f90000000ff0000000ff80242000ff0bffff40fffb24bff0ffb00008f8ff000000d9ff000000bfff000000bfbfb00000f90ff40008f404ff88bfb00008ffb800"},{"c":"6","a":0.516,"q":"00000fff00000bffff0000ffb800000bfb0000008ff4000000fff0488000ff8bffff40fffb80bff0fff00008f8ff000000ffff000000ffff000000fffff00000fb0ff40008f808ff88bfb0008bfff840"},{"c":"7","a":0.566,"q":"efafeefeffbba9adadfe00000000f700000005f00000000ca00000007f50000000fe00000005f800000009f50000001ff00000006f70000000bc00000005f60000000ff00000007fa00000009f400000"},{"c":"7","a":0.567,"q":"fffffffffeeeeefffffe00000000f700000005f00000000ba00000008f70000000ff00000006f800000008f70000000ff00000006f50000000ab00000002f70000000ff00000007fb0000000bf300000"},{"c":"7","a":0.598,"q":"9fffffffff9fffffffff00000000f800000007f20000000dd00000004f700000008f00000000fa0000000ff70000002ff20000008fb0000000cf50000004ff0000000af40000001fb00000005e500000"},{"c":"7","a":0.577,"q":"1cffeefefddeeeeefffd00000001f600000007e10000001ca00000005f60000000ed00000006f70000000af60000000fe00000006f50000000bb00000004f60000000ef10000006fb00000009f400000"},{"c":"7","a":0.533,"q":"fefeffefe8aefceceefe000000008f00000000c700000008f20000001fd00000007f70000000df00000000fc0000000ff00000004fa0000000af40000002fa00000008f00000000da00000008e400000"},{"c":"7","a":0.566,"q":"ffffffffeeeeeeeeeffe00000000f700000005f00000000bb00000000f60000000ef00000005f800000009f60000000ff00000006f70000000bb00000004f70000000ff00000007fb0000000bf400000"},{"c":"7","a":0.567,"q":"ffffffffffefffffffff00000000f800000006f10000000cc00000007f70000000ff00000007f80000000cf70000000ff10000007f80000000cc00000008f80000001ff10000008fb0000000cf500000"},{"c":"7","a":0.567,"q":"fefeeffedeaccccdddfc00000000f700000004f00000000b900000000f40000000ee00000004f800000007f40000000ff00000004f200000009b00000000f50000000ee00000004fa0000000ae400000"},{"c":"7","a":0.537,"q":"deffefffefdefeefeefe00000000f800000009f10000002dc00000009f70000000ee00000008e50000002ef30000006fb0000000af20000003fa0000001cf30000003fc0000000cf60000002eb100000"},{"c":"7","a":0.6,"q":"8fffffffff7fffffffff00000000f800000007f00000000cc00000003f700000008f00000000e800000000f70000000ff10000007fb0000000bf40000003ff00000008f20000000fb00000004f400000"},{"c":"8","a":0.499,"q":"0018efd83004ffb8cff30dfb0008f80ff30000fe0ff00000cf0ff50000ea09fb0019f5008fffffa0028fc8dfb00cf90008f93fe000008ffff000008f9fe000008f1ff40000de09ff889ff5006befea40"},{"c":"8","a":0.5,"q":"0007efc82004ffb8bff30bfa0008f80ff30000de0ff000009f0ff40000e908fb0008f4008feeffa0028fb8cfb00bf80008f81ff000008f4ff000008f3fe000008f0ff30000ce08ff888ff40069eff940"},{"c":"8","a":0.5,"q":"0008bfa81004ffb8bff30bf90008f80ff20000ab0ff000008f0ff40000ca08fb0008f4006fffffa0008fb8dfa00af70008f80ff000008f8ff000008f3fe000008f2ff40000bd07fe888ff40008efb840"},{"c":"8","a":0.5,"q":"0007cfc81004ffb8cfe10cf90008f80ff00000cb0ff000008d0ef30000da08fb0009f5008fefef50018fb8bfb00bf60006e80ff000007e8f3000008f8ff000008f0ff30000cd07fe888ff40058efd940"},{"c":"8","a":0.5,"q":"0008dfd80004ffb8cff30bf90008f80ff20000db0ff000009f0ff40000cb08fb0008f5008fffffa0018fc8cfb00bf80008f80ff000008fffe000008f8ff000008f0ff40000ce08ff888ff50088fff840"},{"c":"8","a":0.469,"q":"0048fe84000bfd88ffd04ff0000bf8ef000004f9ff000000fbbf600004f80ef4000bf304ffcdfc2004fe88fe805f90000af7fe000000fff9000000fffa000000ffdf600004fc0dfa677ff4008affb700"},{"c":"8","a":0.53,"q":"0038efd71004ffc9ffb00cf6001bf11fb00006f72f800004f81fd00007f409f8001de000bfffff3002dfcaff400cf4000bf23f800001f9df700000fd8f800000fa1fc00007f709ff88afe0007dfffb20"},{"c":"8","a":0.5,"q":"0007efc82004ffb8cff40df90008fa0ff20000cc0ff00000ad0ff40000eb07fb000bf6008ffbff90028fd8ffb00df80008e8bff000008ffff000008fffd000008e0ff40000ee08fe888ff6004afff950"},{"c":"8","a":0.5,"q":"0008bff80004ff88bff00bf80008f80bf00000b80bf000008b0bf00000b804fb0008f4008fb8bf80008fb8bf800bf80008f40ff000004f0f0000008f8ff000008f0ff40000bb08fb888ff40088fff840"},{"c":"8","a":0.5,"q":"0006cfc82004ffa8bff20cf90008f80ef00000dc0ff100008b0ef30000c807fb0008f4008feaef60018fb8bfb00ae50005e80fd000008f9f2000007f1f9000008e0ef30000bd07fd787ff40007cfe840"},{"c":"9","a":0.515,"q":"0002ef9000019fffff400bfb209ff22ff20008f8dfa00000ecff1000008fff2000008fdfe00000af0ff40007ff09ff88bfff007dffb0be00000000f900000008f70000006ff000078fff40001fff8000"},{"c":"9","a":0.516,"q":"00007e2000006efffb4008fb004ff00ef00006f70f000000b8af0000008daf0000008f1f5000008f0ef30006ff07fe77afdd003bef808900000000b700000004f40000004fd000017bfe40000ee94000"},{"c":"9","a":0.516,"q":"00002f9000005effeb3009fb006ff10ff00008f81f300000c8df1000008dff3000008f5f8000009f0ff40008ff07ef88bfee008bff809c00000000d800000005f60000004ff000057dff40000ffc6000"},{"c":"9","a":0.516,"q":"0001ef8000008fffff400bfb108ff10ff10007f8cf800000dbff0000008fff0000008f6fb00000af0ff40007ff08ff88bfff007bff909c00000000f800000007f70000004ff000058fff40000ffe7000"},{"c":"9","a":0.516,"q":"0000ff5000008fffff400afb107ff10ff00007f87f200000c9ff0000008eff0000008f7f9000008f0ff40008ff08ff88bfff007cff908d00000000d800000007f60000004fe000048fff40000ffd7000"},{"c":"9","a":0.516,"q":"00006d5000006efffe4009fb106ff10ff00007e77f100000b8ef0000008eef0000008f2f7000008f0ff40008ff07fe88bfff005bff808b00000000e800000006f50000004fd000027fff40000efd7000"},{"c":"9","a":0.516,"q":"00008f0000008bffff4009fb008ff00ff00008f88f000000b9ff0000008fff0000008f8f8000009f0ff40008ff08fb889fff004bff80b900000000f800000008f60000004fd000028bff400004b86000"},{"c":"9","a":0.516,"q":"00004f8000008ffffb4009fb206ff20df20008f80f400000db8f0000008fbf4000008f8fb000009f0ff40008ff08ff88bffd008dff909b00000000f800000008d80000004b9000008ff8000004b88000"},{"c":"9","a":0.516,"q":"0002ee9000028ffffe400cfb30aff25ff20008f9efd00000edff9000009fffe000008fdfe00000cf1ff40008ff09ff88bfff008dffa1ce00000000f900000007f70000007ff000078fff40001ffe8000"},{"c":"9","a":0.517,"q":"0001df4100008feefe400afb005ff10ff00007f74f100000b9df0000008edf0000008f0f8000008f0ef40008ff07fe78afee005bff808900000000d800000006f50000004fe000017eff40000dea6000"},{"c":"S","a":0.563,"q":"0028efb60004ff88bfb00ec00005f71f700000fd0f700000570fb00000000bfb10000000bffe80000003bfff400000005cf400000001fc76000000cfff000000cf7fb00004fb0afb788ef30049ffe830"},{"c":"S","a":0.565,"q":"0008ef930003cc789e900bb00004f50f700000c91f500000350eb000000007fb000000008ff8700000008ffc300000003bf300000000f8210000008e9e0000008b5e700001f705fa558cd00048cdb810"},{"c":"S","a":0.562,"q":"004affd70005ffa8dfc01fe10007f8ff800000fedf800000773fb00000000bfb20000000bfff82000004bfff500000007ef400000003fe77000000dfff000000df8fb00004fc0bfc888ff4005afff940"},{"c":"S","a":0.562,"q":"0028efb60004ff88cfb00fd10006f72f800000feff800000571fb00000000bfb20000000bffe81000003bfff500000005cf400000002fd76000000bfff000000bf7fb00003fb0afb788ff3005afff830"},{"c":"S","a":0.562,"q":"0038ffc70004ff88cfb00fc00006f89f800000fe7f700000670fb00000000bfb10000000bfff81000003bfff500000007df500000002fe87000000cfff100000df8fb00003fb0bfc788ff4005afff940"},{"c":"S","a":0.562,"q":"0038ffb60004fe88bfb00ec00005f80f800000fe8f700000670fb00000000afb10000000bffe81000004bfff500000005cf400000002fe77000000cfff000000bf8fb00004fb0afb778ff3004afff830"},{"c":"S","a":0.594,"q":"0007dfd70000cfd8dfc007f70007f80bf00000ff0ef000006809f400000004ff600000004fff820000008fff700000007ef500000003fe58400000ef6f900000ef0cf40004fc04ff888ff40028fff940"},{"c":"S","a":0.562,"q":"0049ffc70004ff98cfc00fd10007f86f800000ffff800000782fb00000000bfb20000000bfff81000004bfff600000007ef500000004fe88000000efff000000ef8fb00004fb0bfc788ff4005bfff940"},{"c":"S","a":0.562,"q":"0017cf840004ec789fa00cb00004f70f700000ea0f400000460fb000000008fb000000009ffa700000029ffe400000004be400000000fb640000008fff0000009e5f900001f906eb757de20048efc720"},{"c":"S","a":0.563,"q":"0018df940004fd88afa00db00004f61f700000db2f600000460fb000000009fb00000000aff9700000029fff300000004be300000000fb750000008eff0000009c8fa00002f909fa647df20038efc810"},{"c":"W","a":0.967,"q":"e30059000ef5006a002fe500ad005a8900cf005a8a00fa20776c00a750a50f059550a50f0554a0e10c2750a0f00a5a30c0f00a5c00d3a0056e00a7a005ca007c6004f8005f5000f5004f5000f4000f00"},{"c":"W","a":0.972,"q":"e20045000dd50059001ec5009d004a7800bf005a7a00fa10562b00a640950f038550a30f055290d00a0650a0f00a4a20b0e0095b00c2a0055d00a69005aa006b5002f7005f5000f5002f3000f3000f00"},{"c":"W","a":0.964,"q":"f40059000ef5007a004ff600af005b8a00df005a8a00fa40887d02b850a52f05a560a50f1555a0f20e4a51a0f10b5a40d0f00a5d00e5b0077f00a8a005ea008d8005f9005f5001f5005f5000e5000f20"},{"c":"W","a":0.967,"q":"f0005a000ff5005a005ff500ac005c8800cf005a8a00fa00aa4c00a550a80f05a550f50f0555c5f00f0550f5f00a5a50f0f00a5a00f0a0055f00c5a005aa008c8003f8005f5000f5005f5000f5000f00"},{"c":"W","a":0.962,"q":"2100530100d5007a003eb500ad005e8900cf005b6a00fc20695b01d950a53f04a660a50f057590e40e3853a0f10a5a40d1f00a5d00d4b0067e00a8a005fa008d8004fa005f5001f5005f5000f5001f10"},{"c":"W","a":0.993,"q":"f50059004fb5008a006fb500ae007d7900cf006a6a00fa50aa4c01b950a60f05a570b50f1575a0f20d4653a0f00a5a50c1f00a5c00d5b0057e00a8a005ea008c6004f9005f5001f5005f4000f5001f20"},{"c":"W","a":1.0,"q":"f5005a000fa5008a004fa600af005c7a00df005a5a00fa40985d02b850a51f05a560b50f0565a0f30f5a51a0f00a5a50d0f00a5d00d5c0077f00a8a005ea008d8005fa005f5001f5005f5000f5001f20"},{"c":"W","a":0.995,"q":"e5005a002eb5008b005fa800af005d8a00ef106a5a00fb50995e03c950a52f05a580c50f2665a0f40f5a54b0f00b5a50f2f00a5e10e5c008ae00aaa005fb009e8005fa005f5002f6005f5000e4001e30"},{"c":"W","a":0.959,"q":"90005a001ed5008b004fe700af005dca00ef205a8b01fc50897e03ca60a63f05a780b50f1885a0f30f5a53c0f00a5a40f2e0096e20e8b007be00baa005fb009e8004fa006f5001f8005f5000e4001b10"},{"c":"W","a":1.0,"q":"f50059000ea5007a003fa500ae005b5900cf005a5a00fa30774c01b850a50f059550a50f0554a0f10d3750a0f00a5a40d0f00a5c00d3b0066e00a7a005ca008d7004f8005f5000f5005f5000f5000f10"}].map((t) => ({ c: t.c, a: t.a, v: Array.from(t.q, (h) => parseInt(h, 16) / 15) })));
})(window);
