#!/usr/bin/env python3
"""Retrain the glyph templates embedded in /timemark-watermark.js.

labels.csv holds hand-read watermark coordinates for real CRF Anapu Timemark
photos (blank = photo has no watermark). This script:
  1. downloads each photo from TrueSightDAO/sunmint images/ (cached in --cache),
  2. runs the module's own glyph extractor in headless Chromium (so training
     sees exactly what the app sees),
  3. labels glyphs from rows whose 17 glyphs line up with the known string,
     drops the 10% farthest samples per class, k-means (k=10) per class,
  4. cross-validates (two folds split by coordinate group) and prints the
     ok / null / WRONG counts — never ship with WRONG > 0,
  5. with --write, rewrites the setTemplates(...) line in timemark-watermark.js.

Usage: python3 tools/timemark_watermark/train.py [--write] [--cache DIR]
Needs: pip install playwright numpy && playwright install chromium
"""
import argparse, csv, json, os, random, re, subprocess, sys, time, urllib.request
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
JS = os.path.join(ROOT, 'timemark-watermark.js')
RAW = 'https://raw.githubusercontent.com/TrueSightDAO/sunmint/main/images/{}'
TH = ['200', '215', '230']
PAT = re.compile(r'^(\d{1,2})(\d{6})([SN])(\d{1,3})(\d{6})([WE])$')
K, MAX_DIST = 10, 0.12


def label(lat, lng):
    return (f"{abs(lat):.6f}".replace('.', '') + ('S' if lat < 0 else 'N') +
            f"{abs(lng):.6f}".replace('.', '') + ('W' if lng < 0 else 'E'))


def load_rows(cache):
    os.makedirs(cache, exist_ok=True)
    rows = []
    with open(os.path.join(HERE, 'labels.csv')) as f:
        for r in csv.DictReader(f):
            # photo file name is recorded in the tree planting tab; the label
            # file keys on tree_id, so resolve via the photo map if present.
            rows.append(r)
    return rows


def extract(rows, photo_dir):
    from playwright.sync_api import sync_playwright
    srv = subprocess.Popen([sys.executable, '-m', 'http.server', '8766', '--bind', '127.0.0.1', '-d', ROOT],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    time.sleep(1)
    out = {}
    try:
        with sync_playwright() as p:
            b = p.chromium.launch(); pg = b.new_context(service_workers='block').new_page()
            pg.route('https://edgar.truesight.me/**', lambda rt: rt.abort())  # never talk to live Edgar
            pg.route('**/__photo/*', lambda rt: rt.fulfill(path=os.path.join(photo_dir, rt.request.url.rsplit('/', 1)[1])))
            pg.goto('http://127.0.0.1:8766/index.html')
            pg.wait_for_function('window.TimemarkWatermark')
            for r in rows:
                u = 'http://127.0.0.1:8766/__photo/' + r['tree_id'] + '.jpg'
                out[r['tree_id']] = pg.evaluate("""async (u)=>{const bl=await (await fetch(u)).blob();
                  const im=await TimemarkWatermark._toImageData(bl);const r={};
                  for(const t of [200,215,230]){const g=TimemarkWatermark._extractGlyphs(im,t);
                    r[t]=g?g.map(x=>({v:Array.from(x.v),a:x.aspect,cx:x.cx})):null}return r}""", u)
            b.close()
    finally:
        srv.terminate()
    return out


def spacing_ok(gl, li, ni):
    x = [q['cx'] for q in gl]; le = li + 6; ls = le + 1; lend = ls + ni + 6
    st = [x[i] - x[i-1] for i in range(1, le) if i != li] + [x[i] - x[i-1] for i in range(ls + 1, lend) if i != ls + ni]
    p = sorted(st)[len(st) // 2]
    if p <= 0 or any(d < p * 0.8 or d > p * 1.2 for d in st): return False
    return all(p * 1.15 < d < p * 1.9 for d in (x[li] - x[li-1], x[ls+ni] - x[ls+ni-1]))


def samples(rows, G, ids):
    X, Y, A = [], [], []
    for r in rows:
        if r['tree_id'] not in ids or not r['watermark_lat']: continue
        lab = label(float(r['watermark_lat']), float(r['watermark_lng'])); m = PAT.match(lab)
        for t in TH:
            gl = G[r['tree_id']][t]
            if gl and len(gl) == len(lab) and spacing_ok(gl, len(m[1]), len(m[4])):
                for ch, q in zip(lab, gl): X.append(q['v']); Y.append(ch); A.append(q['a'])
    X, Y, A = np.array(X), np.array(Y), np.array(A)
    keep = np.ones(len(Y), bool)
    for c in set(Y):
        ix = np.where(Y == c)[0]; d = ((X[ix] - X[ix].mean(0)) ** 2).sum(1)
        keep[ix[d > np.percentile(d, 90)]] = False
    return X[keep], Y[keep], A[keep]


def build(X, Y, A):
    T = []
    for c in sorted(set(Y)):
        Xc, Ac = X[Y == c], A[Y == c]
        if len(Xc) <= K: T += [(c, v, a) for v, a in zip(Xc, Ac)]; continue
        C = Xc[np.random.default_rng(0).choice(len(Xc), K, replace=False)]
        for _ in range(15):
            a = ((Xc[:, None] - C[None]) ** 2).sum(-1).argmin(1)
            C = np.array([Xc[a == j].mean(0) if (a == j).any() else C[j] for j in range(K)])
        a = ((Xc[:, None] - C[None]) ** 2).sum(-1).argmin(1)
        T += [(c, C[j], Ac[a == j].mean() if (a == j).any() else Ac.mean()) for j in range(K)]
    return T


def read(gls, T):
    best = None
    for t in TH:
        gl = gls[t]
        if not gl: continue
        cl = []
        for q in gl:
            v = np.array(q['v']); per = {}
            for c, tv, ta in T:
                s = ((v - tv) ** 2).sum() + 4 * (q['a'] - ta) ** 2 * len(tv)
                per[c] = min(per.get(c, 1e9), s)
            c = min(per, key=per.get); cl.append((c, per[c] / len(v)))
        if any(d > MAX_DIST for _, d in cl): continue
        s = ''.join(c for c, _ in cl); m = PAT.match(s)
        if not m or not spacing_ok(gl, len(m[1]), len(m[4])): continue
        sc = max(d for _, d in cl)
        if best is None or sc < best[1]: best = (s, sc)
    return best


def main():
    ap = argparse.ArgumentParser(); ap.add_argument('--write', action='store_true')
    ap.add_argument('--cache', default='/tmp/timemark_photos')
    ap.add_argument('--photo-map', default=os.path.join(HERE, 'photo_map.json'))
    a = ap.parse_args()
    rows = load_rows(a.cache); pm = json.load(open(a.photo_map))
    for r in rows:
        dst = os.path.join(a.cache, r['tree_id'] + '.jpg')
        if not os.path.exists(dst): urllib.request.urlretrieve(RAW.format(pm[r['tree_id']]), dst)
    G = extract(rows, a.cache)
    grp = {}
    for r in rows: grp.setdefault((r['watermark_lat'], r['watermark_lng']), []).append(r['tree_id'])
    keys = sorted(grp); random.Random(1).shuffle(keys)
    fA = {i for k in keys[0::2] for i in grp[k]}; fB = {r['tree_id'] for r in rows} - fA
    res = {'ok': 0, 'null': 0, 'WRONG': 0}
    for tr, te in ((fA, fB), (fB, fA)):
        T = build(*samples(rows, G, tr))
        for r in rows:
            if r['tree_id'] not in te: continue
            out = read(G[r['tree_id']], T)
            truth = label(float(r['watermark_lat']), float(r['watermark_lng'])) if r['watermark_lat'] else None
            k = 'null' if out is None else ('ok' if out[0] == truth else 'WRONG')
            res[k] += 1
    print('cross-validated:', res)
    if res['WRONG']:
        sys.exit('refusing: a wrong reading in cross-validation')
    if a.write:
        T = build(*samples(rows, G, {r['tree_id'] for r in rows}))
        q = [{'c': c, 'a': round(float(ta), 3), 'q': ''.join('0123456789abcdef'[int(round(min(1, max(0, x)) * 15))] for x in v)} for c, v, ta in T]
        line = ("  setTemplates(" + json.dumps(q, separators=(',', ':')) +
                ".map((t) => ({ c: t.c, a: t.a, v: Array.from(t.q, (h) => parseInt(h, 16) / 15) })));")
        src = open(JS).read()
        src, n = re.subn(r'^  setTemplates\(.*$', lambda _: line, src, count=1, flags=re.M)
        assert n == 1
        open(JS, 'w').write(src); print('wrote', len(q), 'templates to', JS)


if __name__ == '__main__':
    main()
