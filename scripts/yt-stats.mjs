// Собирает публичные цифры наших YouTube-каналов (без ключа и без входа)
// и кладёт их в общую базу доски, во вкладку «Наши ролики».
// Источники: RSS-лента канала (просмотры и лайки 15 последних роликов)
// и страница Shorts канала (примерные просмотры остальных Shorts).
const PROJECT = 'studio-board-ee2d2';
const API_KEY = process.env.FIREBASE_API_KEY || 'AIzaSyB-EzaX7Aums9XBgJHcqfeT-dH7oVnPvvs';
const FS = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents`;
const YT_HEADERS = { 'Accept-Language': 'en-US,en;q=0.9', 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36', Cookie: 'CONSENT=YES+1; SOCS=CAI' };

// ---- Firestore REST: перевод значений туда и обратно ----
const enc = v => v === null || v === undefined ? { nullValue: null }
  : typeof v === 'boolean' ? { booleanValue: v }
  : typeof v === 'number' ? (Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v })
  : typeof v === 'string' ? { stringValue: v }
  : Array.isArray(v) ? { arrayValue: { values: v.map(enc) } }
  : { mapValue: { fields: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, enc(x)])) } };
const dec = x => !x ? null : 'stringValue' in x ? x.stringValue : 'integerValue' in x ? +x.integerValue
  : 'doubleValue' in x ? x.doubleValue : 'booleanValue' in x ? x.booleanValue : 'nullValue' in x ? null
  : 'arrayValue' in x ? (x.arrayValue.values || []).map(dec)
  : 'mapValue' in x ? Object.fromEntries(Object.entries(x.mapValue.fields || {}).map(([k, y]) => [k, dec(y)])) : null;
const decDoc = d => Object.fromEntries(Object.entries(d.fields || {}).map(([k, v]) => [k, dec(v)]));

async function channels() {
  const r = await fetch(`${FS}:runQuery?key=${API_KEY}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ structuredQuery: { from: [{ collectionId: 'tasks' }], where: { fieldFilter: { field: { fieldPath: 'kind' }, op: 'EQUAL', value: { stringValue: 'ytchannel' } } } } }) });
  if (!r.ok) throw new Error('Firestore runQuery ' + r.status + ' ' + await r.text());
  return (await r.json()).filter(x => x.document).map(x => decDoc(x.document)).filter(c => /^UC[\w-]{20,}$/.test(c.ytId || ''));
}
async function getDoc(id) { const r = await fetch(`${FS}/tasks/${id}?key=${API_KEY}`); return r.ok ? decDoc(await r.json()) : null; }
async function putDoc(id, data) {
  const r = await fetch(`${FS}/tasks/${id}?key=${API_KEY}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fields: enc(data).mapValue.fields }) });
  if (!r.ok) throw new Error('Firestore write ' + r.status + ' ' + await r.text());
}

// ---- YouTube: публичные страницы ----
const unent = s => String(s || '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n));
const num = s => { const m = String(s || '').replace(/,/g, '').match(/([\d.]+)\s*([KMB])?/i); if (!m) return 0; return Math.round(+m[1] * ({ K: 1e3, M: 1e6, B: 1e9 }[(m[2] || '').toUpperCase()] || 1)); };
export function parseRss(xml) {
  return [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map(([, e]) => {
    const g = re => (e.match(re) || [])[1];
    const id = g(/<yt:videoId>([^<]+)<\/yt:videoId>/);
    const link = g(/<link rel="alternate" href="([^"]+)"/) || '';
    return { id, t: unent(g(/<title>([^<]*)<\/title>/)), p: g(/<published>([^<]+)<\/published>/) || '', th: g(/<media:thumbnail url="([^"]+)"/) || '', v: +(g(/<media:statistics views="(\d+)"/) || 0), l: +(g(/<media:starRating count="(\d+)"/) || 0), sh: link.includes('/shorts/') };
  }).filter(x => x.id);
}
export function parseShortsPage(html) {
  const out = [], seen = new Set();
  for (const m of html.matchAll(/"shortsLockupViewModel":\{[\s\S]*?"reelWatchEndpoint":\{"videoId":"([\w-]{11})"[\s\S]*?"overlayMetadata":\{"primaryText":\{"content":"((?:[^"\\]|\\.)*)"\},"secondaryText":\{"content":"([^"]*)"/g)) {
    if (seen.has(m[1])) continue; seen.add(m[1]);
    out.push({ id: m[1], t: JSON.parse('"' + m[2] + '"'), v: num(m[3]) });
  }
  return out;
}
export const parseSubs = html => { const m = html.match(/"([\d.,]+\s*[KMB]?) subscribers?"/i); return m ? num(m[1]) : 0; };

async function yt(url) { const r = await fetch(url, { headers: YT_HEADERS, redirect: 'follow' }); if (!r.ok) throw new Error(url + ' → ' + r.status); return r.text(); }

async function syncChannel(c) {
  const id = c.ytId;
  const rss = parseRss(await yt(`https://www.youtube.com/feeds/videos.xml?channel_id=${id}`));
  let page = '', shorts = [], subs = 0;
  try { page = await yt(`https://www.youtube.com/channel/${id}/shorts`); shorts = parseShortsPage(page); subs = parseSubs(page); } catch (e) { console.warn('Страница Shorts недоступна:', e.message); }
  const old = await getDoc('ytstats_' + id) || {};
  const map = new Map((old.videos || []).map(v => [v.id, v]));
  for (const v of rss) {
    const prev = map.get(v.id) || {};
    // RSS иногда отдаёт 0 лайков или просмотров: известное ненулевое значение не затираем
    map.set(v.id, Object.assign({}, prev, v, { v: v.v || prev.v || 0, l: v.l || prev.l || 0, th: v.th || prev.th || '' }));
  }
  const inRss = new Set(rss.map(v => v.id));
  for (const s of shorts) {
    const prev = map.get(s.id);
    if (!prev) map.set(s.id, { id: s.id, t: s.t, v: s.v, l: 0, sh: true, p: '' });
    else if (!inRss.has(s.id) && s.v > (prev.v || 0)) prev.v = s.v;
  }
  const videos = [...map.values()].filter(v => !v.pv || v.pv === 'public' || v.at);
  const doc = {
    kind: 'ytstats', status: 'asset', title: 'Ролики: ' + (c.title || id), ch: id, chTitle: c.title || '', handle: c.handle || '', thumb: c.thumb || '',
    subs: subs || old.subs || 0, totalViews: videos.reduce((s, v) => s + (v.v || 0), 0), videos, updatedAt: Date.now(), updatedBy: 'auto', source: 'auto'
  };
  await putDoc('ytstats_' + id, doc);
  console.log(`${c.title}: RSS ${rss.length}, Shorts ${shorts.length}, всего ${videos.length}, подписчиков ${doc.subs}`);
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  const list = await channels();
  console.log('Каналов:', list.length);
  let fails = 0;
  for (const c of list) { try { await syncChannel(c); } catch (e) { fails++; console.error(c.title, e.message); } }
  if (fails === list.length && list.length) process.exit(1);
}
