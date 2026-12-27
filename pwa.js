/* 해부학 3D 아틀라스 — 홈 화면 앱(웹앱)에서만 쓰는 부분.
 * 서비스 워커(sw.js)를 등록해서 연결이 없어도 열리게 하고, 새 버전이 준비되면 화면에 알린다.
 */
(function () {
  'use strict';
  if (!('serviceWorker' in navigator)) return;
  var local = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
  if (location.protocol !== 'https:' && !local) return;
  if (window.top !== window.self) return;          // 다른 페이지 안에 끼워 넣은 화면에서는 등록하지 않는다

  var host = function () { return document.getElementById('app') || document.body; };
  function chip(id, text) {
    var old = document.getElementById(id);
    if (old) old.remove();
    var box = document.createElement('div');
    box.id = id; box.className = 'notice'; box.setAttribute('role', 'status');
    var span = document.createElement('span'); span.textContent = text;
    box.appendChild(span);
    host().appendChild(box);
    return box;
  }

  // 처음 담기가 끝났을 때 한 번 알린다
  function ready() {
    var box = chip('offlineReady', '이제 인터넷 없이도 열려요');
    setTimeout(function () { box.remove(); }, 5000);
  }

  var asked = false;
  function offer(reg) {
    if (document.getElementById('update')) return;
    var box = chip('update', '새 버전이 준비됐어요');
    var go = document.createElement('button'); go.type = 'button'; go.className = 'go'; go.textContent = '지금 적용';
    var no = document.createElement('button'); no.type = 'button'; no.className = 'no'; no.textContent = '×';
    no.setAttribute('aria-label', '나중에 적용');
    go.addEventListener('click', function () {
      asked = true; go.disabled = true; go.textContent = '바꾸는 중';
      if (reg.waiting) reg.waiting.postMessage('skipWaiting'); else location.reload();
    });
    no.addEventListener('click', function () { box.remove(); });       // 닫아 두면 앱을 완전히 닫았다 열 때 바뀐다
    box.appendChild(go); box.appendChild(no);
  }

  var started = false;
  function start() {
    if (started) return;
    started = true;
    navigator.serviceWorker.register('sw.js').then(function (reg) {
      var first = !navigator.serviceWorker.controller;      // 이 기기에 아직 담아 둔 것이 없다
      if (reg.waiting && !first) offer(reg);
      function watch(w) {
        if (!w) return;
        w.addEventListener('statechange', function () {
          if (w.state === 'installed' && !first) offer(reg);
          else if (w.state === 'activated' && first) { first = false; ready(); }
        });
      }
      watch(reg.installing);
      reg.addEventListener('updatefound', function () { watch(reg.installing); });
      // 홈 화면 앱은 오래 켜 둔 채로 다시 불러오므로, 화면에 돌아올 때 가끔 새 버전을 확인한다
      var last = Date.now();
      document.addEventListener('visibilitychange', function () {
        if (document.visibilityState !== 'visible' || Date.now() - last < 20 * 60 * 1000) return;
        last = Date.now();
        reg.update().catch(function () { /* 연결이 없으면 다음에 */ });
      });
    }).catch(function () { /* 등록이 안 되면 보통 웹 페이지처럼 쓴다 */ });
  }

  if (navigator.serviceWorker.controller) {
    start();                 // 이미 담아 둔 기기: 바로 새 버전이 있는지 확인한다
  } else {
    // 처음 여는 기기: 화면이 모형을 다 받은 뒤에 담기 시작한다 (같은 파일을 동시에 두 번 받지 않게).
    // '불러오는 중' 표시가 사라지면 다 받은 것이다. 표시가 끝내 안 사라져도 30초 뒤에는 시작한다.
    var status = document.getElementById('status');
    if (!status || status.hidden) start();
    else {
      new MutationObserver(function (list, ob) { if (status.hidden) { ob.disconnect(); start(); } }).observe(status, { attributes: true, attributeFilter: ['hidden'] });
      setTimeout(start, 30000);
    }
  }

  navigator.serviceWorker.addEventListener('controllerchange', function () { if (asked) location.reload(); });
})();
