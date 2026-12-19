/**
 * AI WINNER – Football & Cricket Prediction Server (Cloudflare Worker)
 *
 * কাজ: football-data.org ও CricAPI থেকে আজকের ম্যাচ এনে নিজে হিসাব করে প্রেডিকশন বানায়,
 *      তারপর অ্যাপে JSON হিসেবে পাঠায়। ডাটা ১ ঘণ্টা ক্যাশ থাকে (ফ্রি লিমিট বাঁচাতে)।
 *
 * Secrets (Cloudflare Dashboard → Worker → Settings → Variables and Secrets):
 *   FOOTBALL_KEY  = football-data.org এর API token
 *   CRICKET_KEY   = cricapi.com এর API key
 * অ্যাপে বসানোর লিংক: https://<আপনার-worker>.workers.dev/predictions
 */

const FB = 'https://api.football-data.org/v4';
const CR = 'https://api.cricapi.com/v1';

/* ক্রিকেট টিম রেটিং: আনুমানিক, নিজে বদলে নিন (বেশি = শক্তিশালী)। শুধু পুরুষ জাতীয় দল। */
const RATINGS = {
  'India': 100, 'Australia': 97, 'England': 95, 'South Africa': 94, 'New Zealand': 92,
  'Pakistan': 91, 'Sri Lanka': 85, 'West Indies': 84, 'Afghanistan': 84, 'Bangladesh': 83,
  'Ireland': 74, 'Zimbabwe': 72
};

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type'
};

function json(o, st) {
  return new Response(JSON.stringify(o), {
    status: st || 200,
    headers: Object.assign({ 'Content-Type': 'application/json;charset=utf-8', 'Cache-Control': 'no-store' }, CORS)
  });
}
function iso(n) { return new Date(Date.now() + n * 864e5).toISOString().slice(0, 10); }
function pois(l, k) { var p = Math.exp(-l); for (var i = 1; i <= k; i++) p *= l / i; return p; }
function shr(gf, pg, avg) { return (gf + avg * 3) / (pg + 3); } /* কম ম্যাচে গড়ের দিকে টানা */

/* ---------------- Football ---------------- */
function poissonModel(xh, xa) {
  var H = 0, D = 0, A = 0, o25 = 0, btts = 0, best = 0, bs = '1-1', i, j, p;
  for (i = 0; i <= 8; i++) for (j = 0; j <= 8; j++) {
    p = pois(xh, i) * pois(xa, j);
    if (i > j) H += p; else if (i === j) D += p; else A += p;
    if (i + j >= 3) o25 += p;
    if (i > 0 && j > 0) btts += p;
    if (p > best) { best = p; bs = i + '-' + j; }
  }
  var t = H + D + A;
  var h = Math.round(H / t * 100), d = Math.round(D / t * 100), a = 100 - h - d;
  return { p: [h, d, a], o25: Math.round(o25 / t * 100), btts: Math.round(btts / t * 100), score: bs };
}

async function football(env) {
  if (!env.FOOTBALL_KEY) return { err: 'FOOTBALL_KEY সেট করা নেই', matches: [] };
  var hd = { 'X-Auth-Token': env.FOOTBALL_KEY };
  var r = await fetch(FB + '/matches?dateFrom=' + iso(0) + '&dateTo=' + iso(2), { headers: hd });
  if (!r.ok) return { err: 'Football API ত্রুটি ' + r.status, matches: [] };
  var j = await r.json();
  var ms = (j.matches || []).filter(function (m) { return m.status === 'TIMED' || m.status === 'SCHEDULED'; }).slice(0, 30);
  var comps = [], seen = {};
  ms.forEach(function (m) { if (!seen[m.competition.id]) { seen[m.competition.id] = 1; comps.push(m.competition.id); } });
  comps = comps.slice(0, 6); /* ফ্রি প্ল্যান: প্রতি মিনিটে ১০ রিকোয়েস্ট */
  var tab = {}, dbg = [];
  for (var c = 0; c < comps.length; c++) {
    var id = comps[c], rs = await fetch(FB + '/competitions/' + id + '/standings', { headers: hd });
    if (rs.status === 429) { await new Promise(function (r) { setTimeout(r, 7000); }); rs = await fetch(FB + '/competitions/' + id + '/standings', { headers: hd }); }
    if (!rs.ok) { dbg.push(id + ':' + rs.status); continue; }
    var js = await rs.json(), T = { HOME: {}, AWAY: {} }, sh = 0, sa = 0, ph = 0, pa = 0, tot = null;
    (js.standings || []).forEach(function (g) {
      if (g.type === 'TOTAL' && !tot) tot = g;
      if (g.type !== 'HOME' && g.type !== 'AWAY') return;
      g.table.forEach(function (x) {
        T[g.type][x.team.id] = { pg: x.playedGames, gf: x.goalsFor, ga: x.goalsAgainst };
        if (g.type === 'HOME') { sh += x.goalsFor; ph += x.playedGames; } else { sa += x.goalsFor; pa += x.playedGames; }
      });
    });
    if (ph > 0 && pa > 0) { tab[id] = { T: T, lh: sh / ph, la: sa / pa }; dbg.push(id + ':ok'); }
    else if (tot) { /* HOME/AWAY টেবিল না থাকলে TOTAL থেকে আনুমানিক হিসাব */
      var G = 0, P = 0;
      tot.table.forEach(function (x) { G += x.goalsFor; P += x.playedGames; });
      if (P > 0) {
        var avg = G / P, lh2 = avg * 1.15, la2 = avg * 0.87;
        tot.table.forEach(function (x) {
          var o = { pg: x.playedGames, gf: x.goalsFor, ga: x.goalsAgainst };
          T.HOME[x.team.id] = { pg: o.pg, gf: o.gf * 1.15, ga: o.ga * 0.87 };
          T.AWAY[x.team.id] = { pg: o.pg, gf: o.gf * 0.87, ga: o.ga * 1.15 };
        });
        tab[id] = { T: T, lh: lh2, la: la2 }; dbg.push(id + ':total');
      } else dbg.push(id + ':empty');
    } else dbg.push(id + ':notable');
  }
  var out = [];
  ms.forEach(function (m) {
    var rec = {
      id: m.id, comp: m.competition.name, time: m.utcDate,
      home: m.homeTeam.shortName || m.homeTeam.name, away: m.awayTeam.shortName || m.awayTeam.name
    };
    var cp = tab[m.competition.id], h = cp && cp.T.HOME[m.homeTeam.id], a = cp && cp.T.AWAY[m.awayTeam.id];
    if (h && a && h.pg >= 3 && a.pg >= 3) {
      var lh = cp.lh, la = cp.la;
      var hAtt = shr(h.gf, h.pg, lh) / lh, aDef = shr(a.ga, a.pg, lh) / lh;
      var aAtt = shr(a.gf, a.pg, la) / la, hDef = shr(h.ga, h.pg, la) / la;
      var mo = poissonModel(Math.max(.2, lh * hAtt * aDef), Math.max(.2, la * aAtt * hDef));
      var mx = Math.max(mo.p[0], mo.p[1], mo.p[2]);
      rec.p = mo.p; rec.pick = mo.p[0] === mx ? 'H' : (mo.p[2] === mx ? 'A' : 'D');
      rec.conf = mx; rec.o25 = mo.o25; rec.btts = mo.btts; rec.score = mo.score;
    }
    out.push(rec);
  });
  return { matches: out, dbg: dbg };
}

/* ---------------- Cricket ---------------- */
function rate(n) {
  if (!n || /women|u19|u-19|\bA\b/i.test(n)) return null;
  if (RATINGS[n] != null) return RATINGS[n];
  for (var k in RATINGS) if (n.indexOf(k) === 0) return RATINGS[k];
  return null;
}
async function cricket(env) {
  if (!env.CRICKET_KEY) return { err: 'CRICKET_KEY সেট করা নেই', matches: [] };
  var r = await fetch(CR + '/currentMatches?apikey=' + env.CRICKET_KEY + '&offset=0');
  if (!r.ok) return { err: 'Cricket API ত্রুটি ' + r.status, matches: [] };
  var j = await r.json();
  if (j.status && j.status !== 'success') return { err: 'Cricket API: ' + (j.reason || j.status), matches: [] };
  var out = [];
  (j.data || []).forEach(function (m) {
    if (m.matchEnded) return;
    var t = m.teams || [];
    if (t.length < 2) return;
    var rec = {
      id: m.id, name: m.name, type: m.matchType, venue: m.venue, a: t[0], b: t[1], live: !!m.matchStarted,
      time: m.dateTimeGMT ? (m.dateTimeGMT.slice(-1) === 'Z' ? m.dateTimeGMT : m.dateTimeGMT + 'Z') : m.date
    };
    var ra = rate(t[0]), rb = rate(t[1]);
    if (ra != null && rb != null) {
      var pa = Math.round(100 / (1 + Math.pow(10, (rb - ra) / 40)));
      rec.p = [pa, 100 - pa]; rec.pick = pa >= 50 ? 'A' : 'B'; rec.conf = Math.max(pa, 100 - pa);
    }
    out.push(rec);
  });
  return { matches: out.slice(0, 30) };
}

/* ---------------- Entry ---------------- */
export default {
  async fetch(req, env, ctx) {
    if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
    var url = new URL(req.url);
    if (url.pathname !== '/predictions') return json({ ok: false, err: 'not found' }, 404);
    var cache = (typeof caches !== 'undefined' && caches.default) || null;
    var key = new Request(url.origin + '/predictions?h=' + Math.floor(Date.now() / 3600000));
    var fresh = url.searchParams.get('fresh') === '1';
    if (cache && !fresh) {
      var hit = await cache.match(key);
      if (hit) { var b = await hit.text(); return new Response(b, { headers: Object.assign({ 'Content-Type': 'application/json;charset=utf-8' }, CORS) }); }
    }
    var fb, cr;
    try { fb = await football(env); } catch (e) { fb = { err: 'Football ডাটা আনা যায়নি', matches: [] }; }
    try { cr = await cricket(env); } catch (e) { cr = { err: 'Cricket ডাটা আনা যায়নি', matches: [] }; }
    var body = JSON.stringify({ ok: true, at: Date.now(), football: fb, cricket: cr });
    if (cache && (fb.matches.length || cr.matches.length) && fb.matches.some(function (m) { return m.p; })) {
      ctx.waitUntil(cache.put(key, new Response(body, { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600' } })));
    }
    return new Response(body, { headers: Object.assign({ 'Content-Type': 'application/json;charset=utf-8' }, CORS) });
  }
};
