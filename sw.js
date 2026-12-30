/* 해부학 3D 아틀라스 — 홈 화면 앱용 서비스 워커.
 * 한 번 연 뒤에는 연결이 없어도 열리도록 파일을 기기에 담아 둔다.
 *
 * VERSION · FILES · EXTERNAL 은 make_webapp.py 가 채운다. FILES 는 파일마다 내용 지문(SHA-256 앞 16자리)을 가진다.
 *  · 파일이 하나라도 바뀌면 VERSION 이 달라지고, 브라우저가 새 묶음을 준비한다.
 *  · 새 묶음을 담을 때 지문이 같은 파일은 앞 버전에서 옮겨 담고, 바뀐 파일만 새로 받는다.
 *  · 받은 내용의 지문이 다르면(서버에 새 파일이 아직 덜 퍼졌을 때) 설치를 그만둔다. 다음에 열 때 다시 시도한다. 옛 파일과 새 파일이 섞이지 않는다.
 *  · 새 묶음은 다 받은 뒤에도 바로 바꿔 끼우지 않는다: 화면의 '지금 적용'을 누르거나 앱을 완전히 닫았다 열 때 바뀐다.
 */
const VERSION = '179b6c6b1e';
const FILES = {
 "LICENSE.txt": "e06295ed122f6314",
 "app.js": "add281641a1dbdd6",
 "catalog.json": "b471d410dcac8a55",
 "icon-192.png": "a26de03cf4eea85a",
 "index.html": "16edb4250a44593d",
 "m1.json": "ece125099510f5e0",
 "m2.json": "899b482cc72983f1",
 "m3.json": "a636b9d64adae4fc",
 "m4.json": "516b8f5a986530f4",
 "manifest.json": "abdfff8e9d539f56",
 "pwa.js": "1c05eb9c3e151dab",
 "skel.json": "f90abb9137ce1a85"
};
const EXTERNAL = {
 "https://cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.min.js": "9274bbcec8d96168"
};
const CACHE = 'anat3d-' + VERSION, FONTS = 'anat3d-fonts-1', LIST = '__files__';
const FONT_HOSTS = ['fonts.googleapis.com', 'fonts.gstatic.com'];

async function fingerprint(buf) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
  let s = '';
  for (let i = 0; i < 8; i++) s += d[i].toString(16).padStart(2, '0');
  return s;
}
// 받아서 지문을 확인하고, 담아 둘 응답을 새로 만든다 (서버가 주소를 바꿔 보낸 응답은 그대로 담으면 페이지를 여는 데 못 쓴다).
// 먼저 브라우저가 갖고 있는 사본을 써 본다: 방금 화면이 받은 파일을 또 받지 않는다. 그 사본의 지문이 다르면(묵은 사본) 서버에서 새로 받는다.
async function fetchChecked(url, want, init) {
  for (const cache of ['force-cache', 'reload']) {
    let r;
    try { r = await fetch(new Request(url, Object.assign({ cache }, init))); } catch (err) { if (cache === 'reload') throw err; continue; }
    if (!r.ok) { if (cache === 'reload') throw new Error(url + ' ' + r.status); continue; }
    const buf = await r.arrayBuffer();
    if ((await fingerprint(buf)) === want) {
      return new Response(buf, { status: 200, headers: { 'content-type': r.headers.get('content-type') || 'application/octet-stream' } });
    }
  }
  throw new Error(url + ': 내용이 이 버전과 다르다');
}

async function fill() {
  const c = await caches.open(CACHE);
  // 앞 버전들이 담아 둔 것 가운데 지문이 같은 파일은 다시 받지 않고 옮겨 담는다
  const olds = [];
  for (const k of await caches.keys()) {
    if (!k.startsWith('anat3d-') || k === CACHE || k === FONTS) continue;
    const oc = await caches.open(k), m = await oc.match(LIST);
    if (m) olds.push({ c: oc, had: await m.json() });
  }
  const carry = async (u, want) => {
    for (const o of olds) {
      if (o.had[u] !== want) continue;
      const r = await o.c.match(u);
      if (r) { await c.put(u, r); return true; }
    }
    return false;
  };
  await Promise.all(Object.keys(FILES).map(async u => {
    if (!(await carry(u, FILES[u]))) await c.put(u, await fetchChecked(u, FILES[u], {}));
  }));
  await Promise.all(Object.keys(EXTERNAL).map(async u => {
    if (!(await carry(u, EXTERNAL[u]))) await c.put(u, await fetchChecked(u, EXTERNAL[u], { mode: 'cors', credentials: 'omit' }));
  }));
  await c.put(LIST, new Response(JSON.stringify(Object.assign({}, FILES, EXTERNAL)), { headers: { 'content-type': 'application/json' } }));
}

self.addEventListener('install', e => {
  e.waitUntil(fill().catch(async err => {
    await caches.delete(CACHE);          // 덜 담긴 묶음은 남기지 않는다
    throw err;
  }));
});

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith('anat3d-') && k !== CACHE && k !== FONTS) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener('message', e => {
  if (e.data === 'skipWaiting') self.skipWaiting();
  else if (e.data === 'version' && e.ports[0]) e.ports[0].postMessage(VERSION);
});

// 글꼴은 쓰이는 글자 조각만 그때그때 받으므로, 받은 것을 따로 모아 둔다 (버전이 바뀌어도 지우지 않는다)
async function keepFont(url) {
  const r = await fetch(new Request(url, { mode: 'cors', credentials: 'omit' }));
  if (r.ok) { const c = await caches.open(FONTS); await c.put(url, r.clone()); }
  return r;
}

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin === self.location.origin) {
    if (!url.href.startsWith(self.registration.scope)) return;
    e.respondWith((async () => {
      const c = await caches.open(CACHE);
      // 주소 끝의 ?debug=1 같은 꼬리는 떼고 찾는다. 폴더 주소로 열면 index.html 을 준다
      let hit = await c.match(req, { ignoreSearch: true });
      if (!hit && req.mode === 'navigate') hit = await c.match(new URL('index.html', self.registration.scope).href);
      return hit || fetch(req);
    })());
  } else if (FONT_HOSTS.includes(url.hostname)) {
    e.respondWith((async () => {
      const hit = await (await caches.open(FONTS)).match(req.url);
      if (hit) {
        // 글꼴 목록(CSS)은 담아 둔 것을 바로 주고, 뒤에서 새로 받아 둔다
        if (url.hostname === 'fonts.googleapis.com') e.waitUntil(keepFont(req.url).catch(() => {}));
        return hit;
      }
      try { return await keepFont(req.url); } catch (err) { return fetch(req); }
    })());
  } else if (Object.prototype.hasOwnProperty.call(EXTERNAL, req.url)) {
    e.respondWith((async () => (await (await caches.open(CACHE)).match(req.url)) || fetch(req))());
  }
});
