/* 해부학 3D 아틀라스 — 뷰어
 * 데이터: catalog.json (이름·설명), skel.json · m4.json · m3.json · m2.json · m1.json (형상, 깊은 층부터)
 * 형상 파일은 한 줄에 부위 하나: {id, nv, ni, w, min, ext, p, i}
 *   p = 꼭짓점 위치 Uint16×3 (min + q/65535×ext 로 풀어 쓴다), i = 삼각형 번호 Uint16 (w=1이면 Uint32). 둘 다 base64.
 * 좌표: 미터, x = 몸의 왼쪽(+), y = 위(+), z = 앞(+). 발바닥이 y ≈ 0.
 * 움직임 모드(관절을 끌거나 사이클을 재생해 근육 길이 변화를 보는 것)는 아래 '움직임 모드' 구역에 모여 있다.
 * 몸의 조각은 모두 body 묶음 아래에 있다: 움직임 모드에서 디딘 발이 바닥에 놓이도록 온몸을 옮길 때 이 묶음을 옮긴다.
 */
(function () {
  'use strict';

  // ───────────────────────── 작은 도우미 ─────────────────────────
  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  // 주소 끝에 ?still=1 을 붙이면 움직임 없이 바로 바뀐다 (화면을 차례로 찍어 확인할 때 쓴다)
  const reduceMotion = (window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches) || /[?&]still=1\b/.test(location.search);

  function h(tag, props, kids) {
    const e = document.createElement(tag);
    if (props) {
      for (const k in props) {
        const v = props[k];
        if (v == null || v === false) continue;
        if (k === 'class') e.className = v;
        else if (k === 'text') e.textContent = v;
        else if (k === 'on') { for (const ev in v) e.addEventListener(ev, v[ev]); }
        else e.setAttribute(k, v === true ? '' : v);
      }
    }
    if (kids != null) for (const c of [].concat(kids)) if (c != null && c !== false) e.append(c);
    return e;
  }

  const store = {
    get(k, d) { try { const v = localStorage.getItem('anat3d.' + k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem('anat3d.' + k, JSON.stringify(v)); } catch (e) { /* 저장소가 없어도 그대로 쓴다 */ } }
  };

  const statusEl = $('#status'), statusText = $('#statusText'), statusBar = $('#statusBar');
  function fail(msg) {
    statusEl.hidden = false;
    statusText.textContent = msg;
    statusBar.parentNode.hidden = true;
  }
  if (!window.THREE) { fail('3D 라이브러리를 불러오지 못했어요. 연결을 확인하고 새로 고침해 주세요.'); return; }
  const THREE = window.THREE;

  // ───────────────────────── 이름표 ─────────────────────────
  const REGION = {
    head: '머리·얼굴', neck: '목', chest: '가슴', abdomen: '복부', back: '등·허리', spine: '척추',
    shoulder: '어깨', arm: '위팔', forearm: '아래팔', hand: '손',
    pelvis: '골반·엉덩이', thigh: '허벅지', leg: '종아리', foot: '발'
  };
  const REGION_GROUP = {
    head: ['head', 'neck'],
    trunk: ['chest', 'abdomen', 'back', 'spine'],
    arm: ['shoulder', 'arm', 'forearm', 'hand'],
    leg: ['pelvis', 'thigh', 'leg', 'foot']
  };
  const LAYER = { 1: '표층', 2: '중간층', 3: '심층', 4: '최심층' };
  const SIDE = { L: '왼쪽', R: '오른쪽', M: '' };
  const QUICK = [
    ['set', 'quadriceps'], ['set', 'hamstrings'], ['def', 'gluteus_maximus'], ['set', 'iliopsoas'],
    ['set', 'rotator_cuff'], ['set', 'erector_spinae'], ['act', 'hip.ext'], ['act', 'ankle.pf']
  ];

  const defs = new Map();     // key → 정의(이름·설명) + parts
  const sets = new Map();     // key → 묶음 + defs
  const joints = [];          // 관절과 동작
  const parts = new Map();    // 파일 id → 부위(좌우 따로)
  const partList = [];
  let chunkNames = [];

  function kindLabel(d) {
    if (d.c === 'm') return '근육';
    if (d.c === 'b') return d.kind === 'tooth' ? '치아' : '뼈';
    return d.kind === 'cart' ? '연골' : '인대·힘줄';
  }
  function actLabel(code) {
    const [j, a] = code.split('.');
    const jj = joints.find(x => x.k === j);
    const aa = jj && jj.acts.find(x => x[0] === a);
    return jj && aa ? { joint: jj, act: aa, text: jj.ko + ' ' + aa[1], alt: (jj.alt ? jj.alt + ' ' : '') + aa[2] } : null;
  }

  // ───────────────────────── 3D 무대 ─────────────────────────
  const canvas = $('#stage');
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: 'high-performance' });
  } catch (e) {
    fail('이 브라우저에서는 3D(WebGL)를 쓸 수 없어요.');
    return;
  }
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputEncoding = THREE.sRGBEncoding;
  renderer.setClearColor(0x000000, 0);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(27, 1, 0.05, 40);
  scene.add(camera);

  // 조명은 카메라에 붙어 있어서 어느 쪽에서 봐도 보는 면이 밝다
  scene.add(new THREE.HemisphereLight(0xffffff, 0x93a79e, 0.56));
  const keyLight = new THREE.DirectionalLight(0xfff0dc, 0.60);
  keyLight.position.set(-0.55, 0.8, 1);
  keyLight.target.position.set(0, 0, -1);
  camera.add(keyLight, keyLight.target);
  const rimLight = new THREE.DirectionalLight(0xdbe9ff, 0.34);
  rimLight.position.set(0.9, 0.25, -1.7);
  rimLight.target.position.set(0, 0, -1);
  camera.add(rimLight, rimLight.target);

  // 발밑 그림자
  const ground = (function () {
    const c = document.createElement('canvas');
    c.width = c.height = 128;
    const g = c.getContext('2d');
    const grad = g.createRadialGradient(64, 64, 4, 64, 64, 62);
    grad.addColorStop(0, 'rgba(8,18,15,.34)');
    grad.addColorStop(0.55, 'rgba(8,18,15,.12)');
    grad.addColorStop(1, 'rgba(8,18,15,0)');
    g.fillStyle = grad;
    g.fillRect(0, 0, 128, 128);
    const m = new THREE.Mesh(
      new THREE.PlaneGeometry(1.5, 1.0),
      new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(c), transparent: true, depthWrite: false })
    );
    m.rotation.x = -Math.PI / 2;
    m.position.set(0, -0.012, 0.02);
    m.renderOrder = -1;
    scene.add(m);
    return m;
  })();

  const lin = hex => new THREE.Color(hex).convertSRGBToLinear();
  const GOLD = lin(0xf2b93b), ORANGE = lin(0xe8743a), BLACK = new THREE.Color(0x000000);
  const HOVER = lin(0x3a2c14);

  // 몸의 조각은 모두 이 묶음 아래에 둔다. 평소에는 제자리이고, 움직임 모드에서 디딘 발이 바닥에 놓이도록 온몸을 옮길 때 이 묶음을 옮긴다.
  const body = new THREE.Group();
  body.matrixAutoUpdate = false;
  scene.add(body);
  // 몸이 아닌 것(바닥 격자·무게중심 표시·바벨). 어느 쪽에서 봐야 잘 보이는지 잴 때는 숨긴다.
  const props = new THREE.Group();
  scene.add(props);
  // 바닥 격자: 움직임 모드에서만 보인다. 10cm·50cm 간격의 선이 멀어질수록 옅어지고, uScroll 만큼 뒤로 흘러간다(달리기).
  const floor = (function () {
    const mat = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, side: THREE.DoubleSide,
      uniforms: { uScroll: { value: 0 }, uColor: { value: new THREE.Color(0x15231f) } },
      vertexShader: [
        'varying vec3 vW;',
        'void main() {',
        '  vec4 w = modelMatrix * vec4(position, 1.0);',
        '  vW = w.xyz;',
        '  gl_Position = projectionMatrix * viewMatrix * w;',
        '}'
      ].join('\n'),
      fragmentShader: [
        'uniform float uScroll;',
        'uniform vec3 uColor;',
        'varying vec3 vW;',
        // 화면에서 px 픽셀 굵기의 선. 칸이 한 픽셀보다 촘촘해지는 먼 곳에서는 지운다(얼룩무늬가 생기지 않게).
        'float grid(vec2 p, float cell, float px) {',
        '  vec2 q = p / cell;',
        '  vec2 fw = max(fwidth(q), vec2(0.00001));',
        '  vec2 f = abs(fract(q - 0.5) - 0.5) / fw;',
        '  float a = 1.0 - min(min(f.x, f.y) / px, 1.0);',
        '  return a * (1.0 - smoothstep(0.2, 0.6, max(fw.x, fw.y)));',
        '}',
        'void main() {',
        '  vec2 p = vec2(vW.x, vW.z + uScroll);',
        '  float a = max(grid(p, 0.5, 1.3) * 0.40, grid(p, 0.1, 1.0) * 0.15);',
        '  a *= 1.0 - smoothstep(0.7, 2.9, length(vW.xz - vec2(0.0, 0.1)));',
        '  if (a < 0.004) discard;',
        '  gl_FragColor = vec4(uColor, a);',
        '}'
      ].join('\n')
    });
    mat.extensions.derivatives = true;
    const m = new THREE.Mesh(new THREE.PlaneGeometry(7, 7), mat);
    m.rotation.x = -Math.PI / 2;
    m.position.set(0, -0.002, 0.1);
    m.renderOrder = -2;
    m.visible = false;
    props.add(m);
    return m;
  })();
  // 무게중심 표시: 무게중심의 점, 거기서 바닥까지 내린 선, 바닥의 고리. 몸에 가려도 보이게 그린다.
  // 발바닥 위에 있으면 초록, 벗어나면 빨강.
  const COMV = (function () {
    const good = lin(0x10b68a), bad = lin(0xe5484d);
    const mat = new THREE.MeshBasicMaterial({ color: good.clone(), depthTest: false, depthWrite: false, transparent: true, opacity: 0.95, side: THREE.DoubleSide });
    const group = new THREE.Group();
    const dot = new THREE.Mesh(new THREE.SphereGeometry(0.017, 20, 14), mat);
    const line = new THREE.Mesh(new THREE.CylinderGeometry(0.003, 0.003, 1, 8), mat);
    const ring = new THREE.Mesh(new THREE.RingGeometry(0.02, 0.032, 40), mat);
    ring.rotation.x = -Math.PI / 2;
    for (const m of [line, ring, dot]) { m.renderOrder = 30; group.add(m); }
    group.visible = false;
    props.add(group);
    return { group, dot, line, ring, mat, good, bad };
  })();


  // 가장자리를 살짝 어둡게 해서 이웃한 근육의 경계가 보이게 한다. 반투명일 때는 윤곽이 더 진하다.
  function tuneShader(shader) {
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <dithering_fragment>',
      [
        'float ndv = clamp(dot(normal, normalize(vViewPosition)), 0.0, 1.0);',
        'gl_FragColor.rgb *= mix(0.46, 1.0, pow(ndv, 0.6));',
        'if (opacity < 0.995) gl_FragColor.a = clamp(gl_FragColor.a * mix(2.4, 0.6, ndv), 0.0, 1.0);',
        '#include <dithering_fragment>'
      ].join('\n')
    );
  }

  function hash01(str, salt) {
    let x = 2166136261 ^ (salt || 0);
    for (let i = 0; i < str.length; i++) { x ^= str.charCodeAt(i); x = Math.imul(x, 16777619); }
    return ((x >>> 0) % 10007) / 10007;
  }
  // tendon: 근육 모양에서 떼어 낸 힘줄 조각 (그 근육에 딸려 있고 색만 힘줄색이다)
  function baseColor(d, tendon) {
    const c = new THREE.Color();
    if (tendon) c.setHSL(0.17 + (hash01(d.k, 5) - 0.5) * 0.03, 0.10, 0.83 + (hash01(d.k, 6) - 0.5) * 0.03);
    else if (d.c === 'm') {
      const a = hash01(d.k, 1), b = hash01(d.k, 2), e = hash01(d.k, 3);
      c.setHSL(0.010 + (a - 0.5) * 0.030, 0.47 + (b - 0.5) * 0.12, 0.445 + (e - 0.5) * 0.10);
    } else if (d.c === 'b') {
      if (d.kind === 'tooth') c.set(0xf4f1e7);
      else c.setHSL(0.115, 0.40, 0.855 + (hash01(d.k, 4) - 0.5) * 0.035);
    } else if (d.kind === 'cart') c.set(0xb4cbd6);
    else c.set(0xd7dcd6);
    return c.convertSRGBToLinear();
  }
  function makeMaterial(d, tendon) {
    const m = new THREE.MeshStandardMaterial({
      color: baseColor(d, tendon),
      roughness: tendon ? 0.5 : (d.c === 'm' ? 0.6 : (d.c === 'b' ? 0.8 : 0.55)),
      metalness: 0
    });
    m.onBeforeCompile = tuneShader;
    return m;
  }

  // ───────────────────────── 상태 ─────────────────────────
  const state = {
    depth: clamp(store.get('depth', 1) | 0, 1, 5),      // 1 표층 … 4 최심층, 5 뼈대만
    side: ['both', 'L', 'R'].includes(store.get('side', 'both')) ? store.get('side', 'both') : 'both',
    ghost: !!store.get('ghost', false),
    bones: store.get('bones', true) !== false,
    focus: null,           // {type:'def', key, ids} | {type:'set', key, side} | {type:'act', code}
                           //   + see: 1 주변 근육을 흐리게, 2 뼈까지 흐리게 (가려진 것을 골랐을 때 자동으로 정한다)
    isolate: false,
    hidden: new Set()
  };
  const focusTint = new Map();   // 부위 id → 'sel' | 'pri' | 'ast'
  const pickables = [];
  const anim = new Set();
  let hoverPart = null;
  let needsRender = true;

  function computeFocus() {
    focusTint.clear();
    const f = state.focus;
    if (!f) return;
    if (f.type === 'def') {
      for (const id of f.ids) focusTint.set(id, 'sel');
    } else if (f.type === 'set') {
      const s = sets.get(f.key);
      for (const d of s.defs) for (const p of d.parts) {
        if (f.side === 'both' || p.side === 'M' || p.side === f.side) focusTint.set(p.id, 'sel');
      }
    } else if (f.type === 'act') {
      for (const d of defs.values()) {
        if (!d.acts) continue;
        const tint = d.acts.includes(f.code) ? 'pri' : (d.acts.includes(f.code + '~') ? 'ast' : null);
        if (tint) for (const p of d.parts) focusTint.set(p.id, tint);
      }
    }
  }

  function resolve(p) {
    const d = p.def, f = state.focus;
    const inFocus = focusTint.has(p.id);
    const see = (f && f.see) || 0;
    let show = true, alpha = 1;
    if (state.hidden.has(p.id)) return { show: false, alpha: 1, tint: null };
    if (d.c === 'b' || d.ly === 0) {
      show = state.bones || inFocus;
      if (see === 2 && !inFocus) alpha = 0.13;
    } else {
      const sideOK = state.side === 'both' || p.side === 'M' || p.side === state.side;
      if (f && f.type === 'act') {
        if (inFocus) show = sideOK;
        else { show = sideOK && d.ly >= state.depth; alpha = 0.07; }
      } else if (f && state.isolate) {
        show = inFocus;
      } else if (see && !inFocus) {
        show = sideOK && d.ly >= state.depth; alpha = 0.07;
      } else {
        show = inFocus || (sideOK && d.ly >= state.depth);
        if (state.ghost && !inFocus) alpha = 0.26;
      }
      if (d.veil && !inFocus) alpha = Math.min(alpha, 0.14);      // 얇게 덮는 근육은 비치게 (누르면 그 아래 근육이 잡힌다)
    }
    return { show, alpha, tint: show && inFocus ? focusTint.get(p.id) : null };
  }

  function paint(p) {
    const t = p.tint;
    if (t) {
      const c = t === 'ast' ? ORANGE : GOLD;
      p.gc.copy(c);
      p.ge.copy(c).multiplyScalar(p === hoverPart ? 0.30 : 0.16);
    } else if (p.pale && moveOn()) {
      // 움직임 모드: 근육은 옅은 바탕색에서, 늘어난 만큼 파랑·줄어든 만큼 주황으로 물든다
      const u = MV.unitOf.get(p.id), f = state.focus;
      p.gc.copy(p.pale);
      if (u && !u.flat) {
        const k = Math.min(1, Math.abs(u.pct) / FULL_PCT);
        if (k > 0.02) p.gc.lerp(u.pct > 0 ? C_LONG : C_SHORT, Math.pow(k, 0.75));
      }
      if (u && picked(f, u)) p.ge.copy(GOLD).multiplyScalar(p === hoverPart ? 0.3 : 0.2);
      else if (p === hoverPart) p.ge.copy(HOVER); else p.ge.copy(BLACK);
    } else {
      p.gc.copy(p.base);
      if (p === hoverPart) p.ge.copy(HOVER); else p.ge.copy(BLACK);
    }
    anim.add(p);
  }

  function refresh() {
    computeFocus();
    pickables.length = 0;
    for (const p of partList) {
      if (!p.mesh) continue;
      const r = resolve(p);
      p.show = r.show; p.ga = r.alpha; p.tint = r.tint;
      if (r.show && r.alpha > 0.2) pickables.push(p.mesh);
      paint(p);
    }
    if (hoverPart && !(hoverPart.show && hoverPart.ga > 0.2)) setHover(null);
    updateHiddenNote();
    needsRender = true;
  }

  function stepParts(dt) {
    if (!anim.size) return false;
    const k = reduceMotion ? 1 : 1 - Math.exp(-dt * 13);
    let changed = false;          // 이미 목표 색인 부위(마우스를 올려 바로 칠한 것)만 남았다면 다시 그릴 일이 없다
    for (const p of anim) {
      const ta = p.show ? p.ga : 0;
      const m = p.mat;
      if (!changed && (ta !== p.a || !m.color.equals(p.gc) || !m.emissive.equals(p.ge))) changed = true;
      p.a += (ta - p.a) * k;
      m.color.lerp(p.gc, k);
      m.emissive.lerp(p.ge, k);
      const cd = Math.abs(m.color.r - p.gc.r) + Math.abs(m.color.g - p.gc.g) + Math.abs(m.color.b - p.gc.b) +
                 Math.abs(m.emissive.r - p.ge.r) + Math.abs(m.emissive.g - p.ge.g) + Math.abs(m.emissive.b - p.ge.b);
      if (Math.abs(ta - p.a) < 0.006 && cd < 0.006) {
        p.a = ta; m.color.copy(p.gc); m.emissive.copy(p.ge);
        anim.delete(p);
      }
      p.mesh.visible = p.a > 0.004;
      m.transparent = p.a < 0.995;
      m.opacity = p.a;
      m.depthWrite = p.a > 0.55;
    }
    return changed;
  }

  // ───────────────────────── 데이터 불러오기 ─────────────────────────
  async function loadCatalog() {
    const res = await fetch('catalog.json');
    if (!res.ok) throw new Error('catalog.json ' + res.status);
    const recs = await res.json();
    for (const r of recs) {
      if (r.t === 'meta') chunkNames = r.chunks;
      else if (r.t === 'joint') joints.push(r);
      else if (r.t === 'set') { r.defs = []; sets.set(r.k, r); }
      else if (r.t === 'def') {
        r.parts = []; r.sets = r.sets || [];
        defs.set(r.k, r);
        for (const s of r.sets) { const ss = sets.get(s); if (ss) ss.defs.push(r); }
      } else if (r.t === 'part') {
        const d = defs.get(r.d);
        if (!d) continue;
        const p = {
          id: r.id, index: partList.length, def: d, side: r.s, chunk: r.ch, tendon: !!r.tn, mesh: null, box: null, pm: null,
          mat: makeMaterial(d, !!r.tn), base: null, gc: new THREE.Color(), ge: new THREE.Color(0x000000),
          a: 0, ga: 1, show: false, tint: null, pale: null
        };
        p.base = p.mat.color.clone();
        if (d.c === 'm' && !r.tn) p.pale = p.base.clone().lerp(C_PALE, 0.8);
        p.gc.copy(p.base);
        parts.set(p.id, p); partList.push(p); d.parts.push(p);
      }
    }
  }

  async function fetchBuffer(url, onProgress) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(url + ' ' + res.status);
    const total = +res.headers.get('content-length') || 0;
    if (!res.body || !res.body.getReader) { const b = await res.arrayBuffer(); onProgress(1); return b; }
    const reader = res.body.getReader();
    const chunks = [];
    let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value); got += value.length;
      if (total) onProgress(Math.min(0.99, got / total));
    }
    const out = new Uint8Array(got);
    let o = 0;
    for (const c of chunks) { out.set(c, o); o += c.length; }
    onProgress(1);
    return out.buffer;
  }

  function b64bytes(str) {
    const bin = atob(str), n = bin.length, out = new Uint8Array(n);
    for (let i = 0; i < n; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function buildChunk(buf) {
    const recs = JSON.parse(new TextDecoder().decode(buf));
    const made = [];
    for (const m of recs) {
      const p = parts.get(m.id);
      if (!p || p.mesh) continue;
      const q = new Uint16Array(b64bytes(m.p).buffer, 0, m.nv * 3);
      const pos = new Float32Array(m.nv * 3);
      const hx = m.ext[0] / 2, hy = m.ext[1] / 2, hz = m.ext[2] / 2;
      const sx = m.ext[0] / 65535, sy = m.ext[1] / 65535, sz = m.ext[2] / 65535;
      for (let i = 0; i < pos.length; i += 3) {
        pos[i] = q[i] * sx - hx; pos[i + 1] = q[i + 1] * sy - hy; pos[i + 2] = q[i + 2] * sz - hz;
      }
      const ib = b64bytes(m.i).buffer;
      const idx = m.w ? new Uint32Array(ib, 0, m.ni) : new Uint16Array(ib, 0, m.ni);
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      g.setIndex(new THREE.BufferAttribute(idx, 1));
      g.computeVertexNormals();
      g.boundingBox = new THREE.Box3(new THREE.Vector3(-hx, -hy, -hz), new THREE.Vector3(hx, hy, hz));
      g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), Math.sqrt(hx * hx + hy * hy + hz * hz));
      const mesh = new THREE.Mesh(g, p.mat);
      mesh.position.set(m.min[0] + hx, m.min[1] + hy, m.min[2] + hz);
      mesh.matrixAutoUpdate = false;
      mesh.updateMatrix();
      mesh.visible = false;
      mesh.userData.part = p;
      p.mesh = mesh;
      p.box = new THREE.Box3(
        new THREE.Vector3(m.min[0], m.min[1], m.min[2]),
        new THREE.Vector3(m.min[0] + m.ext[0], m.min[1] + m.ext[1], m.min[2] + m.ext[2]));
      body.add(mesh);
      mesh.updateMatrixWorld(true);
      made.push(p);
    }
    return made;
  }

  async function loadMeshes() {
    const frac = chunkNames.map(() => 0);
    let built = 0;
    const show = () => {
      // 받기 80% + 화면에 올리기 20%
      const f = 0.8 * frac.reduce((a, b) => a + b, 0) / frac.length + 0.2 * built / frac.length;
      statusBar.style.width = Math.round(f * 100) + '%';
      statusText.textContent = '모형을 불러오는 중 ' + Math.round(f * 100) + '%';
    };
    const pending = chunkNames.map((n, i) => fetchBuffer(n + '.json', v => { frac[i] = v; show(); }));
    for (let i = 0; i < pending.length; i++) {
      const buf = await pending[i];
      buildChunk(buf);
      built = i + 1; show();
      refresh();
      if (i === 0) { frameAll(true); introSwing(); }
      await new Promise(r => setTimeout(r, 0));
    }
    statusEl.hidden = true;
  }

  // ───────────────────────── 카메라 ─────────────────────────
  const cam = {
    theta: 0, phi: 1.5, radius: 6, target: new THREE.Vector3(0, 0.85, 0),
    gTheta: 0, gPhi: 1.5, gRadius: 6, gTarget: new THREE.Vector3(0, 0.85, 0)
  };
  const inset = { x: 0, y: 0, gx: 0, gy: 0, freeW: 300, freeH: 300 };
  const LIMIT = new THREE.Box3(new THREE.Vector3(-0.7, -0.1, -0.5), new THREE.Vector3(0.7, 1.8, 0.5));
  let W = 0, H = 0;
  const appEl = $('#app'), panelEl = $('#panel'), cardEl = $('#card'), safeEl = $('#safe');
  // 좁은 화면 배치(조작판은 위, 카드는 아래)인가. index.html의 '좁은 화면' 조건과 같아야 한다: 눕힌 휴대폰(낮고 넓은 화면)은 넓은 화면 배치를 쓴다
  const narrow = () => W <= 560 || (W <= 820 && H > 480);

  function measure() {
    const w = canvas.clientWidth || 300, hh = canvas.clientHeight || 300;
    if (w !== W || hh !== H) {          // 크기가 그대로면 캔버스를 다시 잡지 않는다 (다시 잡으면 그림이 지워진다)
      W = w; H = hh;
      renderer.setSize(W, H, false);
      camera.aspect = W / H;
    }
    const a = canvas.getBoundingClientRect();
    const pr = panelEl.getBoundingClientRect(), cr = cardEl.getBoundingClientRect();
    let l = 0, r = 0, t = 0, b = 0;
    if (!narrow()) {
      const sf = safeEl ? getComputedStyle(safeEl) : null;
      l = pr.right - a.left; r = cardEl.hidden ? 0 : a.right - cr.left;
      t = 56 + (sf ? parseFloat(sf.paddingTop) || 0 : 0); b = 24 + (sf ? parseFloat(sf.paddingBottom) || 0 : 0);
    } else {
      t = pr.bottom - a.top; b = cardEl.hidden ? 20 : a.bottom - cr.top;
    }
    inset.freeW = Math.max(140, W - l - r); inset.freeH = Math.max(140, H - t - b);
    inset.gx = (l - r) / 2; inset.gy = (t - b) / 2;
    needsRender = true;
  }

  function stepCamera(dt) {
    const k = reduceMotion ? 1 : 1 - Math.exp(-dt * 9);
    const dTheta = cam.gTheta - cam.theta, dPhi = cam.gPhi - cam.phi, dR = cam.gRadius - cam.radius;
    const dT = cam.target.distanceTo(cam.gTarget);
    const dI = Math.abs(inset.gx - inset.x) + Math.abs(inset.gy - inset.y);
    const moving = Math.abs(dTheta) > 1e-4 || Math.abs(dPhi) > 1e-4 || Math.abs(dR) > 1e-4 || dT > 1e-4 || dI > 0.3;
    if (moving) {
      cam.theta += dTheta * k; cam.phi += dPhi * k; cam.radius += dR * k;
      cam.target.lerp(cam.gTarget, k);
      inset.x += (inset.gx - inset.x) * k; inset.y += (inset.gy - inset.y) * k;
    }
    const sp = Math.sin(cam.phi);
    camera.position.set(
      cam.target.x + cam.radius * sp * Math.sin(cam.theta),
      cam.target.y + cam.radius * Math.cos(cam.phi),
      cam.target.z + cam.radius * sp * Math.cos(cam.theta));
    camera.lookAt(cam.target);
    camera.setViewOffset(W, H, -inset.x, -inset.y, W, H);
    return moving;
  }

  function nearestAngle(from, to) {
    let d = (to - from) % (Math.PI * 2);
    if (d > Math.PI) d -= Math.PI * 2;
    if (d < -Math.PI) d += Math.PI * 2;
    return from + d;
  }

  function fitRadius(size) {
    const tanV = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
    const tv = tanV * (inset.freeH / H), th = tanV * (inset.freeW / H);
    const halfW = Math.max(size.x, size.z) / 2;
    return Math.max((size.y / 2) / tv, halfW / th) * 1.1 + halfW;
  }

  function frameBox(box, opts) {
    if (!box || box.isEmpty()) return;
    const size = box.getSize(new THREE.Vector3());
    const minSpan = (opts && opts.minSpan) || 0.16;
    size.x = Math.max(size.x, minSpan); size.y = Math.max(size.y, minSpan); size.z = Math.max(size.z, minSpan * 0.5);
    box.getCenter(cam.gTarget);
    cam.gRadius = clamp(fitRadius(size), 0.3, (opts && opts.max) || 9);
    if (opts && opts.theta != null) cam.gTheta = nearestAngle(cam.gTheta, opts.theta);
    if (opts && opts.phi != null) cam.gPhi = opts.phi;
    if (opts && opts.snap) {
      cam.theta = cam.gTheta; cam.phi = cam.gPhi; cam.radius = cam.gRadius; cam.target.copy(cam.gTarget);
      inset.x = inset.gx; inset.y = inset.gy;
    }
    needsRender = true;
  }

  function unionBox(list) {
    const b = new THREE.Box3();
    for (const p of list) if (p.box) b.union(p.box);
    return b;
  }
  function frameAll(snap) {
    const sk = partList.filter(p => p.mesh && p.def.c === 'b');
    frameBox(unionBox(sk.length ? sk : partList.filter(p => p.mesh)), { snap, phi: 1.5 });
  }
  function introSwing() {
    if (reduceMotion || restored.cam) return;
    cam.theta = -0.9; cam.gTheta = -0.36;
    cam.radius = cam.gRadius * 1.12;
  }

  // 부위가 몸의 어느 쪽 겉에 있는지 보고 그쪽에서 바라본다 (팔다리는 그 마디의 뼈를 기준으로)
  const REF_BONE = {
    arm: ['humerus'], forearm: ['radius', 'ulna'], hand: ['third_metacarpal_bone'],
    thigh: ['femur'], leg: ['tibia', 'fibula'], foot: ['third_metatarsal_bone', 'cuboid_bone']
  };
  function outwardView(list) {
    const c = new THREE.Vector3(), ref = new THREE.Vector3();
    let n = 0, rn = 0;
    for (const p of list) {
      if (!p.box) continue;
      const pc = p.box.getCenter(new THREE.Vector3());
      const sz = p.box.getSize(new THREE.Vector3());
      const w = sz.x * sz.y + sz.y * sz.z + sz.x * sz.z + 1e-6;
      c.addScaledVector(pc, w); n += w;
      const bones = REF_BONE[p.def.rg];
      let r = null;
      if (bones && p.def.c !== 'b') {
        r = new THREE.Vector3(); let k = 0;
        for (const bk of bones) {
          const bd = defs.get(bk);
          const bp = bd && bd.parts.find(x => x.side === p.side && x.box);
          if (bp) { r.add(bp.box.getCenter(new THREE.Vector3())); k++; }
        }
        if (k) r.multiplyScalar(1 / k); else r = null;
      }
      if (!r) r = new THREE.Vector3(0, pc.y, 0);
      ref.addScaledVector(r, w); rn += w;
    }
    if (!n) return null;
    c.multiplyScalar(1 / n); ref.multiplyScalar(1 / rn);
    const d = c.sub(ref);
    const flat = Math.hypot(d.x, d.z);
    const out = {};
    if (flat > 0.012) out.theta = Math.atan2(d.x, d.z);
    const len = d.length();
    if (len > 0.012) out.phi = clamp(Math.acos(clamp(d.y / len, -1, 1)), 0.9, 2.5);
    else out.phi = 1.5;
    if (out.phi > 1.2 && out.phi < 1.9) out.phi = 1.5;
    return out;
  }

  function frameParts(list) {
    const live = list.filter(p => p.box);
    if (live.length) frameBox(unionBox(live));
  }

  // ───────────────────────── 어느 쪽에서 봐야 잘 보이는지 재기 ─────────────────────────
  // 고른 부위를 24방향에서 작은 그림으로 그려 보고, 다른 것에 가리지 않고 가장 넓게 보이는 방향을 고른다.
  // 방향마다 두 번 그린다: 뼈만 가릴 때(흐려진 근육 너머로 보이는 넓이), 화면에 나오는 것 전부가 가릴 때(몸 겉에서 보이는 넓이).
  // 타일 48장을 그림 한 장에 모아 한 번에 읽는다.
  const DIRS = [];
  (function () {
    const Q = Math.PI / 4;
    // 정면·후면을 먼저 치고, 비스듬한 방향·옆·위·아래는 뚜렷하게 나을 때만 고른다 (59개 동작에 대어 보고 정한 값)
    const around = [[0, 1], [Math.PI, 1], [-Q, 0.88], [Q, 0.88], [-2 * Q, 0.84], [2 * Q, 0.84], [-3 * Q, 0.88], [3 * Q, 0.88]];
    for (const [phi, pb] of [[1.5, 1], [1.02, 0.85], [2.08, 0.83]]) {
      for (const [theta, tb] of around) DIRS.push({ theta, phi, bias: pb * tb });
    }
  })();
  const TILE = 112, COLS = 8;
  const probe = { rt: null, buf: null, black: null, cam: new THREE.OrthographicCamera(-1, 1, 1, -1, 0.05, 10) };

  function probeMaterial(p) {
    if (!p.pm) {
      const id = p.index + 1;       // 부위 번호를 색으로 적는다 (빨강 = 아래 8비트, 초록 = 위 8비트)
      p.pm = new THREE.MeshBasicMaterial({ color: new THREE.Color((id & 255) / 255, (id >> 8) / 255, 0), side: THREE.DoubleSide });
      p.pm.toneMapped = false;
    }
    return p.pm;
  }

  function bestView(list) {
    const S = TILE, n = DIRS.length;
    const RW = COLS * S, RH = Math.ceil(n * 2 / COLS) * S;
    if (!probe.rt) {
      probe.rt = new THREE.WebGLRenderTarget(RW, RH, { minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, stencilBuffer: false });
      probe.rt.scissorTest = true;
      probe.buf = new Uint8Array(RW * RH * 4);
      probe.black = new THREE.MeshBasicMaterial({ color: 0x000000, side: THREE.DoubleSide });
    }
    const rt = probe.rt, buf = probe.buf, pc = probe.cam;
    const want = new Set(list);
    // 좌우 한 쌍은 한 근육으로 센다 (한쪽이라도 온전히 보이는 방향이, 양쪽이 조금씩 보이는 방향보다 낫다)
    const units = new Map();
    for (const p of list) {
      let u = units.get(p.def);
      if (!u) units.set(p.def, u = { w: focusTint.get(p.id) === 'ast' ? 0.25 : 1, parts: [] });
      u.parts.push(p);
    }
    const box = unionBox(list), c = box.getCenter(new THREE.Vector3());
    const reach = box.getSize(new THREE.Vector3()).length() / 2;
    const corners = [];
    for (let i = 0; i < 8; i++) {
      corners.push(new THREE.Vector3(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z));
    }
    // 움직임 모드에서 온몸이 옮겨져 있으면(뿌리 변환) 상자도 그 자리로 옮긴다
    c.applyMatrix4(body.matrix);
    for (const k of corners) k.applyMatrix4(body.matrix).sub(c);

    // 지금 화면 규칙으로 보이는 것만 가리개가 된다. 뼈·연골과 근육을 나눠 둔다.
    // 동작 보기에서는 나머지 근육이 거의 안 보일 만큼 흐리므로, 깊이 설정과 상관없이 근육을 모두 가리개로 친다
    // (그 근육이 몸의 어느 쪽 겉에 있는지를 재는 셈이라, 깊이를 바꿔 두었어도 같은 방향이 나온다).
    const actView = state.focus && state.focus.type === 'act';
    const blocks = p => {
      if (p.def.veil) return false;
      if (actView && p.def.c !== 'b' && p.def.ly > 0) {
        return !state.hidden.has(p.id) && (state.side === 'both' || p.side === 'M' || p.side === state.side);
      }
      return resolve(p).show;
    };
    const live = partList.filter(p => p.mesh);
    const was = live.map(p => p.mesh.visible);
    const hard = [], soft = [];
    for (const p of live) {
      p.mesh.visible = false;
      if (want.has(p)) { p.mesh.material = probeMaterial(p); p.mesh.visible = true; }
      else if (blocks(p)) { p.mesh.material = probe.black; (p.def.c === 'b' || p.def.ly === 0 ? hard : soft).push(p); }
    }
    const keepTarget = renderer.getRenderTarget();
    ground.visible = false; props.visible = false;

    const right = new THREE.Vector3(), up = new THREE.Vector3();
    const pxArea = new Float32Array(n);
    function point(d) {
      const sp = Math.sin(d.phi);
      pc.position.set(c.x + 4 * sp * Math.sin(d.theta), c.y + 4 * Math.cos(d.phi), c.z + 4 * sp * Math.cos(d.theta));
      pc.lookAt(c);
      pc.updateMatrixWorld(true);
      const e = pc.matrixWorld.elements;
      right.set(e[0], e[1], e[2]); up.set(e[4], e[5], e[6]);
      let hw = 0.02, hv = 0.02;
      for (const k of corners) { hw = Math.max(hw, Math.abs(k.dot(right))); hv = Math.max(hv, Math.abs(k.dot(up))); }
      pc.left = -hw; pc.right = hw; pc.top = hv; pc.bottom = -hv;
      pc.far = 4 + reach + 0.01;
      pc.updateProjectionMatrix();
      return (2 * hw) * (2 * hv) / (S * S);
    }
    function draw(tile) {
      const x = (tile % COLS) * S, y = Math.floor(tile / COLS) * S;
      rt.viewport.set(x, y, S, S); rt.scissor.set(x, y, S, S);
      renderer.setRenderTarget(rt);
      renderer.render(scene, pc);
    }
    const count = new Uint32Array(partList.length + 1);
    function tally(tile) {
      count.fill(0);
      const x0 = (tile % COLS) * S, y0 = Math.floor(tile / COLS) * S;
      for (let y = 0; y < S; y++) {
        let o = ((y0 + y) * RW + x0) * 4;
        for (let x = 0; x < S; x++, o += 4) {
          const id = buf[o] | (buf[o + 1] << 8);
          if (id && id < count.length) count[id]++;
        }
      }
    }

    let out = null;
    try {
      for (let pass = 0; pass < 2; pass++) {
        for (const p of hard) p.mesh.visible = true;
        for (const p of soft) p.mesh.visible = pass === 1;
        for (let i = 0; i < n; i++) { const a = point(DIRS[i]); if (pass === 0) pxArea[i] = a; draw(pass * n + i); }
      }
      renderer.readRenderTargetPixels(rt, 0, 0, RW, RH, buf);

      const score = new Float32Array(n), bone = new Float32Array(n), full = new Float32Array(n);
      const raw = !!appEl.dataset.debug;
      if (raw) {
        for (const [d, u] of units) { u.k = d.k; u.full = new Array(n).fill(0); u.bone = new Array(n).fill(0); }
        window.__probeRaw = { dirs: DIRS, units: Array.from(units.values()) };
      }
      for (let t = 0; t < n * 2; t++) {
        tally(t);
        const i = t % n, second = t >= n;
        let area = 0, s = 0;
        for (const u of units.values()) {
          let a = 0;
          for (const p of u.parts) a += count[p.index + 1];
          a *= pxArea[i];
          area += a;
          s += u.w * Math.pow(a, 0.65);   // 큰 근육 하나가 다 정하지 않도록, 근육마다 넓이를 눌러서 더한다
          if (raw) (second ? u.full : u.bone)[i] = a;
        }
        if (second) { full[i] = area; score[i] += s; } else { bone[i] = area; score[i] += 0.5 * s; }
      }
      // 앞쪽에 적은 방향(앞 → 뒤 → 비스듬히 → 옆 → 위 → 아래)을 먼저 치고, 2.5% 넘게 나아야 바꾼다
      let best = 0, top = score[0] * DIRS[0].bias;
      for (let i = 1; i < n; i++) { const v = score[i] * DIRS[i].bias; if (v > top * 1.025) { top = v; best = i; } }

      // 고른 방향에서, 아무것도 가리지 않을 때의 넓이를 한 번 더 재서 얼마나 가려졌는지 본다
      for (const p of hard) p.mesh.visible = false;
      for (const p of soft) p.mesh.visible = false;
      point(DIRS[best]); draw(0);
      renderer.readRenderTargetPixels(rt, 0, 0, S, S, buf.subarray(0, S * S * 4));
      let alone = 0;
      const tile = buf.subarray(0, S * S * 4);
      for (let o = 0; o < tile.length; o += 4) if (tile[o] | tile[o + 1]) alone++;
      alone *= pxArea[best];
      out = {
        rank: appEl.dataset.debug ? Array.from(score, (v, i) => [Math.round(DIRS[i].theta * 180 / Math.PI), DIRS[i].phi, +(v * DIRS[i].bias).toFixed(3), +full[i].toFixed(4), +bone[i].toFixed(4)]) : null,
        theta: DIRS[best].theta, phi: DIRS[best].phi,
        full: alone > 0 ? full[best] / alone : 1,      // 몸 겉에서 보이는 비율
        bone: alone > 0 ? bone[best] / alone : 1       // 근육을 흐리게 했을 때 보이는 비율
      };
    } finally {
      live.forEach((p, i) => { p.mesh.material = p.mat; p.mesh.visible = was[i]; });
      ground.visible = true; props.visible = true;
      renderer.setRenderTarget(keepTarget);
      needsRender = true;
    }
    return out;
  }

  // 팔·손처럼 좌우가 멀리 떨어진 부위는 한쪽만 크게 잡는다 (보던 쪽, 아니면 오른쪽)
  const FAR_APART = { arm: 1, forearm: 1, hand: 1 };
  function nearSide(list) {
    if (!list.every(p => FAR_APART[p.def.rg] && p.side !== 'M')) return list;
    const L = list.filter(p => p.side === 'L'), R = list.filter(p => p.side === 'R');
    if (!L.length || !R.length || unionBox(L).min.x - unionBox(R).max.x < 0.15) return list;
    const side = state.side !== 'both' ? state.side : (cam.gTarget.x > 0.08 ? 'L' : 'R');
    return side === 'L' ? L : R;
  }

  // 고른 것이 바로 보이도록: 잘 보이는 쪽으로 돌리고, 화면에 맞추고, 가려져 있으면 주변을 흐리게 한다
  function aim(opts) {
    const f = state.focus;
    if (!f) return;
    let list = focusParts().filter(p => p.box && resolve(p).show);
    if (!list.length) return;
    if (!(opts && opts.wide)) list = nearSide(list);
    const t0 = performance.now();
    let view = null;
    try { view = bestView(list); } catch (e) { view = null; }
    if (view) {
      if (f.type === 'act') f.see = view.bone < 0.25 ? 2 : 0;
      else f.see = view.full >= 0.35 ? 0 : (view.bone < 0.25 ? 2 : 1);
      appEl.dataset.aim = [Math.round(view.theta * 180 / Math.PI), view.phi, f.see, view.full.toFixed(2), view.bone.toFixed(2), Math.round(performance.now() - t0)].join(',');
      if (view.rank) appEl.dataset.rank = JSON.stringify(view.rank);
    } else {
      view = outwardView(list) || {};
      appEl.dataset.aim = 'fallback';
    }
    frameBox(unionBox(list), { theta: view.theta, phi: view.phi });
  }

  // ───────────────────────── 조작: 끌기·확대·누르기 ─────────────────────────
  const ray = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  // 마우스 아래의 부위 찾기. 마우스가 움직일 때마다 불리므로 가볍게 한다:
  // 광선이 지나는 덩어리(부위를 감싼 상자)만 가까운 순서로 살피고, 이미 찾은 면보다 뒤에서 시작하는 덩어리는 보지 않는다.
  // (three.js의 intersectObjects는 광선이 스치는 덩어리의 삼각형을 전부 살펴서, 몸통을 확대하면 한 번에 10~20ms가 들었다)
  const pickBox = new THREE.Box3(), pickInv = new THREE.Matrix4(), pickRay = new THREE.Ray(), pickPt = new THREE.Vector3();
  const pickList = [];
  // 광선이 상자에 들어서는 거리. 상자 안에서 출발하면 0, 비껴가면 -1
  function boxEntry(r, b) {
    const o = r.origin, d = r.direction;
    let t0 = 0, t1 = Infinity, k, a, c, s;
    k = 1 / d.x; a = (b.min.x - o.x) * k; c = (b.max.x - o.x) * k;
    if (a > c) { s = a; a = c; c = s; }
    if (a > t0) t0 = a;
    if (c < t1) t1 = c;
    if (t0 > t1) return -1;
    k = 1 / d.y; a = (b.min.y - o.y) * k; c = (b.max.y - o.y) * k;
    if (a > c) { s = a; a = c; c = s; }
    if (a > t0) t0 = a;
    if (c < t1) t1 = c;
    if (t0 > t1) return -1;
    k = 1 / d.z; a = (b.min.z - o.z) * k; c = (b.max.z - o.z) * k;
    if (a > c) { s = a; a = c; c = s; }
    if (a > t0) t0 = a;
    if (c < t1) t1 = c;
    if (t0 > t1) return -1;
    return t0;
  }
  // 광선이 이 부위의 겉면에 처음 닿는 거리. 닿지 않으면 Infinity.
  // 화면에 그려지는 앞면만 센다 (뒷면은 그리지 않으므로 고를 수도 없어야 한다).
  function meshEntry(mesh, r) {
    const g = mesh.geometry, pos = g.attributes.position.array, idx = g.index.array;
    pickRay.copy(r).applyMatrix4(pickInv.copy(mesh.matrixWorld).invert());
    const o = pickRay.origin, d = pickRay.direction;
    const ox = o.x, oy = o.y, oz = o.z, dx = d.x, dy = d.y, dz = d.z;
    let best = Infinity;
    for (let i = 0, n = idx.length; i < n; i += 3) {
      const ia = idx[i] * 3, ib = idx[i + 1] * 3, ic = idx[i + 2] * 3;
      const ax = pos[ia], ay = pos[ia + 1], az = pos[ia + 2];
      const ux = pos[ib] - ax, uy = pos[ib + 1] - ay, uz = pos[ib + 2] - az;
      const vx = pos[ic] - ax, vy = pos[ic + 1] - ay, vz = pos[ic + 2] - az;
      const px = dy * vz - dz * vy, py = dz * vx - dx * vz, pz = dx * vy - dy * vx;
      const det = ux * px + uy * py + uz * pz;
      if (det < 1e-14) continue;                        // 뒷면이거나 광선과 나란하다
      const tx = ox - ax, ty = oy - ay, tz = oz - az;
      const e = tx * px + ty * py + tz * pz;
      if (e < 0 || e > det) continue;
      const qx = ty * uz - tz * uy, qy = tz * ux - tx * uz, qz = tx * uy - ty * ux;
      const f = dx * qx + dy * qy + dz * qz;
      if (f < 0 || e + f > det) continue;
      const t = (vx * qx + vy * qy + vz * qz) / det;
      if (t > 0 && t < best) best = t;
    }
    if (best === Infinity) return best;
    return pickPt.copy(d).multiplyScalar(best).add(o).applyMatrix4(mesh.matrixWorld).distanceTo(r.origin);
  }
  function pickAt(clientX, clientY) {
    const a = canvas.getBoundingClientRect();
    ndc.set(((clientX - a.left) / a.width) * 2 - 1, -((clientY - a.top) / a.height) * 2 + 1);
    camera.updateMatrixWorld();
    ray.setFromCamera(ndc, camera);
    const r = ray.ray;
    let n = 0;
    for (const mesh of pickables) {
      const d = boxEntry(r, pickBox.copy(mesh.geometry.boundingBox).applyMatrix4(mesh.matrixWorld));
      if (d < 0) continue;
      const c = pickList[n] || (pickList[n] = { mesh: null, d: 0 });
      c.mesh = mesh; c.d = d; n++;
    }
    for (let i = 1; i < n; i++) {                       // 가까운 순서로 (후보는 보통 스무 개 안팎이다)
      const c = pickList[i];
      let j = i - 1;
      while (j >= 0 && pickList[j].d > c.d) { pickList[j + 1] = pickList[j]; j--; }
      pickList[j + 1] = c;
    }
    let best = Infinity, hit = null;
    for (let i = 0; i < n; i++) {
      const c = pickList[i];
      if (c.d > best) break;
      const d = meshEntry(c.mesh, r);
      if (d < best) { best = d; hit = c.mesh; }
    }
    return hit ? { part: hit.userData.part, dist: best } : null;
  }

  function rotateBy(dx, dy) {
    cam.gTheta -= dx * 0.0068;
    cam.gPhi = clamp(cam.gPhi - dy * 0.0068, 0.06, Math.PI - 0.06);
  }
  function panBy(dx, dy) {
    const s = 2 * cam.radius * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) / H;
    const e = camera.matrixWorld.elements;
    cam.gTarget.x += (-dx * e[0] + dy * e[4]) * s;
    cam.gTarget.y += (-dx * e[1] + dy * e[5]) * s;
    cam.gTarget.z += (-dx * e[2] + dy * e[6]) * s;
    LIMIT.clampPoint(cam.gTarget, cam.gTarget);
  }
  const plane = new THREE.Plane(), fwd = new THREE.Vector3(), hitPt = new THREE.Vector3();
  function zoomBy(k, clientX, clientY) {
    const r0 = cam.gRadius, r1 = clamp(r0 * k, 0.16, Math.max(10, r0));     // 전신 보기로 더 멀리 가 있었다면 거기서부터 당겨 온다
    if (clientX != null && r1 !== r0) {
      const a = canvas.getBoundingClientRect();
      ndc.set(((clientX - a.left) / a.width) * 2 - 1, -((clientY - a.top) / a.height) * 2 + 1);
      camera.updateMatrixWorld();
      ray.setFromCamera(ndc, camera);
      camera.getWorldDirection(fwd);
      plane.setFromNormalAndCoplanarPoint(fwd, cam.gTarget);
      if (ray.ray.intersectPlane(plane, hitPt)) {
        cam.gTarget.sub(hitPt).multiplyScalar(r1 / r0).add(hitPt);
        LIMIT.clampPoint(cam.gTarget, cam.gTarget);
      }
    }
    cam.gRadius = r1;
  }

  const pointers = new Map();
  let drag = null, pinch = null, lastClick = null, hoverQueued = null;
  function pinchState() {
    const [a, b] = Array.from(pointers.values());
    return { dist: Math.hypot(a.x - b.x, a.y - b.y) || 1, cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2 };
  }
  canvas.addEventListener('pointerdown', e => {
    try { canvas.setPointerCapture(e.pointerId); } catch (err) { /* 일부 브라우저는 포인터 잡기를 지원하지 않는다 */ }
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 1) {
      // 손가락은 누르는 동안에도 조금 미끄러진다: 마우스는 5픽셀, 손가락은 10픽셀까지는 끌기로 치지 않는다
      drag = { x0: e.clientX, y0: e.clientY, t0: performance.now(), moved: false, slop: e.pointerType === 'mouse' ? 5 : 10, pan: e.button === 2 || e.button === 1 || e.shiftKey };
      // 움직임 모드에서 관절 손잡이를 잡았으면, 화면을 돌리는 대신 그 관절을 움직인다
      drag.joint = (MV.ready && moveOn() && !drag.pan) ? hitHandle(e.clientX, e.clientY, e.pointerType !== 'mouse') : null;
      if (drag.joint) {
        // 잡는 순간에는 재생만 멈춘다. 자세는 실제로 끌기 시작할 때 사이클에서 떼어 낸다: 누르기만 하고 떼면 보던 사이클이 그대로 이어진다
        drag.wasPlaying = MV.playing;
        drag.jslop = e.pointerType === 'mouse' ? 2 : 8;
        drag.moved = true; setPlaying(false); setHover(null); markHandle(drag.joint.hd, true);
      }
    } else if (pointers.size === 2) {
      if (drag) {
        drag.moved = true;
        // 두 번째 손가락이 닿으면 관절 끌기는 그만두고 화면 확대·이동으로 넘어간다
        if (drag.joint) {
          if (!drag.jmoved) setPlaying(drag.wasPlaying);
          drag.joint = null; markHandle(MV.overHandle, !!MV.overHandle); MV.uiDirty = true;
        }
      }
      pinch = pinchState();
    }
    closeResults();
  });
  canvas.addEventListener('pointermove', e => {
    const p = pointers.get(e.pointerId);
    if (!p) {
      if (e.pointerType === 'mouse') {
        const g = MV.ready && moveOn() ? hitHandle(e.clientX, e.clientY, false) : null;
        if (g) {
          hoverQueued = null; setHover(null);
          if (MV.overHandle !== g.hd) { MV.overHandle = g.hd; markHandle(g.hd, true); canvas.style.cursor = 'move'; }
        } else {
          if (MV.overHandle) { MV.overHandle = null; markHandle(null, false); canvas.style.cursor = ''; }
          hoverQueued = { x: e.clientX, y: e.clientY };       // 무엇 위에 있는지는 다음 프레임에 한 번 찾는다. 가리키는 부위가 바뀔 때만 다시 그린다
        }
      }
      return;
    }
    const dx = e.clientX - p.x, dy = e.clientY - p.y;
    p.x = e.clientX; p.y = e.clientY;
    if (pointers.size === 1 && drag && drag.joint) {
      if (!drag.jmoved && Math.hypot(e.clientX - drag.x0, e.clientY - drag.y0) > drag.jslop) { drag.jmoved = true; grabJoint(drag.joint); }
      if (drag.jmoved) { dragJoint(drag.joint, e.clientX, e.clientY); needsRender = true; }
    } else if (pointers.size === 1 && drag) {
      if (!drag.moved && Math.hypot(e.clientX - drag.x0, e.clientY - drag.y0) > drag.slop) { drag.moved = true; setHover(null); }
      if (drag.moved) { if (drag.pan) panBy(dx, dy); else rotateBy(dx, dy); needsRender = true; }
    } else if (pointers.size === 2 && pinch) {
      const s = pinchState();
      zoomBy(pinch.dist / s.dist, s.cx, s.cy);
      panBy(s.cx - pinch.cx, s.cy - pinch.cy);
      pinch = s; needsRender = true;
    }
  });
  function pointerEnd(e) {
    if (!pointers.has(e.pointerId)) return;
    pointers.delete(e.pointerId);
    if (pointers.size < 2) pinch = null;
    if (pointers.size === 0 && drag) {
      const quick = e.type === 'pointerup' && performance.now() - drag.t0 < 700, wasClick = quick && !drag.moved;
      const joint = drag.joint, held = joint && !drag.jmoved, wasPlaying = drag.wasPlaying;
      const at = e.pointerType === 'mouse' ? { x: e.clientX, y: e.clientY } : { x: drag.x0, y: drag.y0 };
      drag = null;
      if (joint) {
        markHandle(MV.overHandle, !!MV.overHandle); tip.hidden = true; MV.uiDirty = true;
        if (held) {
          // 손잡이를 끌지 않았다: 멈춰 둔 재생을 잇는다. 손가락으로 짧게 눌렀다면 손잡이 아래의 근육을 고른 것으로 친다
          setPlaying(wasPlaying); needsRender = true;
          if (quick && e.pointerType !== 'mouse') onClick(e, at);
        }
        return;
      }
      if (wasClick) onClick(e, at);
    }
  }
  canvas.addEventListener('pointerup', pointerEnd);
  canvas.addEventListener('pointercancel', pointerEnd);
  canvas.addEventListener('pointerleave', () => { hoverQueued = null; setHover(null); });
  canvas.addEventListener('contextmenu', e => e.preventDefault());
  // 사파리: 두 손가락을 벌려도 페이지 전체가 확대되지 않게 (모형 확대는 위의 포인터 처리에서 한다)
  for (const t of ['gesturestart', 'gesturechange']) document.addEventListener(t, e => e.preventDefault());
  canvas.addEventListener('wheel', e => {
    e.preventDefault();
    zoomBy(Math.exp(e.deltaY * (e.ctrlKey ? 0.011 : 0.0016)), e.clientX, e.clientY);
    needsRender = true;
  }, { passive: false });

  function onClick(e, at) {
    const hit = pickAt(at.x, at.y);
    const now = performance.now();
    if (moveOn()) {      // 움직임 모드에서는 근육을 눌러도 모드가 이어진다
      lastClick = null;
      if (MV.ready) { moveClick(hit); if (hit && e.pointerType !== 'mouse') touchTip(hit.part, at.x, at.y); }
      return;
    }
    if (!hit) { lastClick = null; if (state.focus) setFocus(null); return; }
    const p = hit.part;
    const mates = p.def.parts.filter(q => q.side === p.side);      // 같은 쪽의 근육과 거기 딸린 힘줄 조각
    if (lastClick && lastClick.key === p.def.k + p.side && now - lastClick.t < 380) {
      frameParts(mates);
      lastClick = null;
      return;
    }
    lastClick = { key: p.def.k + p.side, t: now };
    setFocus({ type: 'def', key: p.def.k, ids: mates.map(q => q.id) });
  }

  const tip = $('#tip');
  let tipHold = 0, tipTimer = 0;
  function tipLabel(p) {
    let label = (SIDE[p.side] ? SIDE[p.side] + ' ' : '') + p.def.ko + (p.tendon ? ' 힘줄' : '');
    if (moveOn()) { const u = MV.unitOf.get(p.id); if (u && !u.flat && Math.abs(u.pct) >= 0.05) label += ' · ' + fmtPct(u.pct); }
    return label;
  }
  // 손가락에는 '올려 두기'가 없으니, 움직임 모드에서 누른 근육의 이름과 길이 변화를 손가락 위에 잠깐 띄운다
  function touchTip(p, x, y) {
    const a = appEl.getBoundingClientRect();
    tip.textContent = tipLabel(p);
    tip.dataset.touch = '1';
    tip.hidden = false;
    const half = tip.offsetWidth / 2 + 6;
    tip.style.left = clamp(x - a.left, half, Math.max(half, a.width - half)) + 'px';
    tip.style.top = Math.max(60, y - a.top) + 'px';
    tipHold = performance.now() + 2200;
    clearTimeout(tipTimer);
    tipTimer = setTimeout(() => { tipHold = 0; tip.hidden = true; }, 2200);
  }
  function setHover(p, x, y) {
    if (p !== hoverPart) {
      const old = hoverPart;
      hoverPart = p;
      // 가리킨 부위의 빛은 서서히 바꾸지 않고 바로 칠한다: 서서히 바꾸면 그동안 프레임마다 모형 전체를 다시 그려야 한다
      if (old && old.mesh) { paint(old); old.mat.emissive.copy(old.ge); }
      if (p) { paint(p); p.mat.emissive.copy(p.ge); }
      canvas.style.cursor = p ? 'pointer' : '';
      needsRender = true;
    }
    if (p && x != null) {
      const a = $('#app').getBoundingClientRect();
      const label = tipLabel(p);
      if (tip.textContent !== label) tip.textContent = label;
      if (tip.dataset.touch === '1') { tip.dataset.touch = '0'; clearTimeout(tipTimer); tipHold = 0; }
      tip.style.left = (x - a.left) + 'px'; tip.style.top = (y - a.top) + 'px';
      tip.hidden = false;
    } else if (!p && performance.now() >= tipHold) tip.hidden = true;
  }

  canvas.addEventListener('keydown', e => {
    const k = e.key;
    let used = true;
    if (k === 'ArrowLeft') cam.gTheta -= 0.2;
    else if (k === 'ArrowRight') cam.gTheta += 0.2;
    else if (k === 'ArrowUp') cam.gPhi = clamp(cam.gPhi - 0.12, 0.06, Math.PI - 0.06);
    else if (k === 'ArrowDown') cam.gPhi = clamp(cam.gPhi + 0.12, 0.06, Math.PI - 0.06);
    else if (k === '+' || k === '=') zoomBy(0.85);
    else if (k === '-' || k === '_') zoomBy(1.18);
    else if (k === '[') setDepth(state.depth - 1);
    else if (k === ']') setDepth(state.depth + 1);
    else if (k === 'Escape') setFocus(null);
    else if (k === 'Backspace') goBack();
    else if (k === 'f' || k === 'F') {
      const l = focusParts();
      if (moveOn() && MV.ready) frameMove(state.focus.side, narrow() ? state.focus.limb : 'body'); else if (l.length) frameParts(l); else frameAll(false);
    }
    else used = false;
    if (used) { e.preventDefault(); needsRender = true; }
  });

  // ───────────────────────── 선택(초점) ─────────────────────────
  function focusParts() {
    const out = [];
    for (const id of focusTint.keys()) { const p = parts.get(id); if (p && p.mesh) out.push(p); }
    return out;
  }

  // 지나온 선택. 카드의 '뒤로'가 여기서 하나씩 꺼낸다 (그때의 깊이와 보던 방향도 함께 돌려놓는다)
  const trail = [];
  function sameCard(a, b) {
    if (!a || !b || a.type !== b.type) return false;
    if (a.type === 'move') return true;
    return a.type === 'act' ? a.code === b.code : a.key === b.key;
  }
  function focusTitle(f) {
    if (!f) return '';
    if (f.type === 'move') return '움직임 모드';
    if (f.type === 'def') return defs.get(f.key).ko;
    if (f.type === 'set') return sets.get(f.key).ko;
    const a = actLabel(f.code);
    return a ? a.text : '';
  }
  function remember() {
    trail.push({
      focus: state.focus, isolate: state.isolate, depth: state.depth,
      cam: { theta: cam.gTheta, phi: cam.gPhi, radius: cam.gRadius, target: cam.gTarget.toArray() }
    });
    if (trail.length > 40) trail.shift();
  }

  function setFocus(f, opts) {
    opts = opts || {};
    const prev = state.focus;
    if (prev && !sameCard(prev, f)) remember();
    // 주변이 흐려진 화면(동작 보기 등)에서 모형을 직접 눌러 고르면, 눌렀던 것이 다시 가려지지 않게 흐린 상태를 이어 간다
    if (f && f.type !== 'move' && !opts.reveal && prev && (prev.type === 'act' || prev.see)) f.see = Math.max(1, prev.see || 0);
    state.focus = f;
    state.isolate = false;
    // 좁은 화면: 조작판·검색·목록에서 고른 것은 바로 보이게 조작판을 접고 카드를 편다.
    // 모형을 직접 눌러 같은 종류의 카드로 넘어갈 때는 접어 둔 카드를 그대로 둔다 (모형을 넓게 보며 차례로 눌러 볼 수 있게)
    if (f) setPanelOpen(false);
    if (!f || opts.reveal || !prev || prev.type !== f.type) setCardMin(false);
    computeFocus();
    if (f) for (const id of focusTint.keys()) state.hidden.delete(id);      // 고른 것은 숨겨 두었더라도 다시 보인다
    if (f && opts.reveal && f.type !== 'act') {
      // 목록에서 고른 것은 가려져 있을 수 있으니, 그 층이 드러나도록 깊이를 맞춘다
      let minLayer = 9;
      for (const id of focusTint.keys()) { const p = parts.get(id); if (p && p.def.ly > 0) minLayer = Math.min(minLayer, p.def.ly); }
      if (minLayer < 9 && state.depth < minLayer) setDepth(minLayer, true);
    }
    renderCard();
    syncActUI(true);
    syncMove();
    if (f && opts.reveal) {
      measure();          // 카드 크기가 정해진 뒤에 화면을 맞춘다
      aim(opts);
    }
    refresh();
  }

  function goBack() {
    const s = trail.pop();
    if (!s) return;
    state.focus = s.focus;
    state.isolate = !!s.isolate;
    setCardMin(false);
    setDepth(s.depth, true);
    computeFocus();
    for (const id of focusTint.keys()) state.hidden.delete(id);
    cam.gTheta = nearestAngle(cam.gTheta, s.cam.theta);
    cam.gPhi = s.cam.phi; cam.gRadius = s.cam.radius; cam.gTarget.fromArray(s.cam.target);
    renderCard();
    syncActUI(true);
    syncMove();
    refresh();
  }

  function selectDef(key, sideWanted, opts) {
    const d = defs.get(key);
    if (!d) return;
    const ids = d.parts.filter(p => !sideWanted || sideWanted === 'both' || p.side === 'M' || p.side === sideWanted).map(p => p.id);
    setFocus({ type: 'def', key, ids: ids.length ? ids : d.parts.map(p => p.id) }, opts);
  }

  // ───────────────────────── 설명 카드 ─────────────────────────
  function chip(text, onClick, cls, pressed) {
    return h('button', { type: 'button', class: 'chip' + (cls ? ' ' + cls : ''), 'aria-pressed': pressed ? 'true' : null, on: { click: onClick } }, text);
  }
  function sideSeg(current, has, onPick) {
    const mk = (v, label) => h('button', { type: 'button', 'aria-pressed': current === v ? 'true' : 'false', on: { click: () => onPick(v) } }, label);
    return h('div', { class: 'seg sides', role: 'group', 'aria-label': '좌우 선택' }, [
      has.L && mk('L', '왼쪽'), has.R && mk('R', '오른쪽'), has.L && has.R && mk('both', '양쪽')
    ]);
  }
  // 좁은 화면: 카드를 접어 제목만 남기고 모형을 넓게 본다. 손잡이를 누르거나 위아래로 쓸어서 접고 편다
  function setCardMin(min) {
    const v = min ? '1' : '0';
    if ((cardEl.dataset.min || '0') === v) return;
    cardEl.dataset.min = v;
    const g = $('.grab', cardEl);
    if (g) { g.setAttribute('aria-expanded', min ? 'false' : 'true'); g.setAttribute('aria-label', min ? '설명 펴기' : '설명 접기'); }
    if (!min) cardEl.scrollTop = 0;
    measure();
    requestAnimationFrame(measure);
  }
  function grabBtn() {
    const min = cardEl.dataset.min === '1';
    let y0 = null, swiped = false;
    return h('button', {
      type: 'button', class: 'grab', 'aria-expanded': min ? 'false' : 'true', 'aria-label': min ? '설명 펴기' : '설명 접기',
      on: {
        pointerdown: e => { y0 = e.clientY; swiped = false; try { e.currentTarget.setPointerCapture(e.pointerId); } catch (err) { /* 없어도 된다 */ } },
        pointerup: e => {
          if (y0 == null) return;
          const dy = e.clientY - y0; y0 = null;
          if (Math.abs(dy) > 14) { swiped = true; setCardMin(dy > 0); }
        },
        pointercancel: () => { y0 = null; },
        click: e => { e.stopPropagation(); if (swiped) { swiped = false; return; } setCardMin(cardEl.dataset.min !== '1'); }
      }
    }, h('i', { 'aria-hidden': 'true' }));
  }
  // 접힌 카드는 아무 데나 눌러도 펴진다 (그 안의 단추·막대는 제 일을 한다)
  cardEl.addEventListener('click', e => {
    if (cardEl.dataset.min === '1' && narrow() && !e.target.closest('button, input, select, label, a')) setCardMin(false);
  });
  function closeBtn() {
    return h('button', { type: 'button', class: 'card-close', 'aria-label': '선택 해제', on: { click: () => setFocus(null) } }, '×');
  }
  // 바로 앞에 보던 카드로 돌아가는 버튼. 지나온 것이 없으면 만들지 않는다
  function backBtn() {
    const s = trail[trail.length - 1];
    if (!s) return null;
    const name = focusTitle(s.focus);
    return h('button', { type: 'button', class: 'back', title: '뒤로', 'aria-label': '뒤로: ' + name, on: { click: goBack } },
      h('span', { text: name }));
  }
  function toolRow() {
    const list = focusParts();
    return h('div', { class: 'actions' }, [
      h('button', { type: 'button', class: 'btn', on: { click: () => { aim(); refresh(); } } }, '이 부위로 이동'),
      state.focus.type !== 'act' && h('button', {
        type: 'button', class: 'btn', 'aria-pressed': state.isolate ? 'true' : 'false',
        on: { click: () => { state.isolate = !state.isolate; refresh(); renderCard(); } }
      }, '이것만 보기'),
      state.focus.type !== 'act' && h('button', {
        type: 'button', class: 'btn',
        on: { click: () => { for (const p of list) state.hidden.add(p.id); setFocus(null); } }
      }, '숨기기')
    ]);
  }
  function memberList(items) {
    return h('ul', { class: 'members' }, items.map(it => h('li', null,
      h('button', { type: 'button', on: { click: it.go } }, [
        it.dot && h('span', { class: 'dot ' + it.dot, 'aria-hidden': 'true' }),
        h('span', { class: 'm-name', text: it.name }),
        h('span', { class: 'm-en', text: it.en })
      ]))));
  }

  function renderCard() {
    const f = state.focus;
    cardEl.textContent = '';
    cardEl.dataset.mode = f ? f.type : 'empty';
    cardEl.setAttribute('aria-live', f && f.type === 'move' ? 'off' : 'polite');     // 움직임 모드의 숫자는 계속 바뀌므로 읽어 주지 않는다
    if (f) cardEl.append(grabBtn());
    if (!f) renderEmpty();
    else if (f.type === 'def') renderDef(f);
    else if (f.type === 'set') renderSet(f);
    else if (f.type === 'move') renderMove(f);
    else renderAct(f);
    cardEl.scrollTop = 0;
    requestAnimationFrame(measure);
  }

  function renderEmpty() {
    const back = backBtn();
    if (back) cardEl.append(back);
    cardEl.append(
      h('p', { class: 'eyebrow', text: '시작하기' }),
      h('h2', { class: 'title', text: '근육이나 뼈를 눌러 보세요' }),
      h('p', { class: 'lead', text: '끌면 돌아가고, 휠이나 두 손가락으로 확대합니다. 누르면 이름과 기시·정지·작용이 나오고, 두 번 누르면 그 부위로 다가갑니다.' }),
      h('p', { class: 'label', text: '바로 보기' }),
      h('div', { class: 'row' }, [chip('관절 움직여 보기', enterMove, 'mode')].concat(QUICK.map(([type, key]) => {
        if (type === 'def' && defs.has(key)) return chip(defs.get(key).ko, () => selectDef(key, 'both', { reveal: true }));
        if (type === 'set' && sets.has(key)) return chip(sets.get(key).ko, () => setFocus({ type: 'set', key, side: 'both' }, { reveal: true }));
        if (type === 'act') { const a = actLabel(key); return a ? chip(a.text, () => setFocus({ type: 'act', code: key }, { reveal: true })) : null; }
        return null;
      })))
    );
  }

  function renderDef(f) {
    const d = defs.get(f.key);
    const sel = f.ids.map(id => parts.get(id)).filter(Boolean);
    const has = { L: d.parts.some(p => p.side === 'L'), R: d.parts.some(p => p.side === 'R') };
    const selL = sel.some(p => p.side === 'L'), selR = sel.some(p => p.side === 'R');
    const cur = selL && selR ? 'both' : (selL ? 'L' : (selR ? 'R' : 'M'));
    const eyebrow = [kindLabel(d), d.c === 'm' ? LAYER[d.ly] : null, REGION[d.rg], cur === 'both' ? '양쪽' : SIDE[cur]].filter(Boolean).join(' · ');
    cardEl.append(
      closeBtn(),
      backBtn() || '',
      h('p', { class: 'eyebrow', text: eyebrow }),
      h('h2', { class: 'title', text: d.ko }),
      h('p', { class: 'sub' }, [d.kn && d.kn !== d.ko ? d.kn + ' · ' : '', h('em', { text: d.en })])
    );
    const facts = [];
    if (d.o) facts.push(['기시', d.o]);
    if (d.i) facts.push(['정지', d.i]);
    if (d.a) facts.push(['작용', d.a]);
    if (d.n) facts.push(['신경', d.n]);
    if (d.note) facts.push(['설명', d.note]);
    if (facts.length) {
      cardEl.append(h('dl', { class: 'facts' }, facts.flatMap(([k, v]) => [h('dt', { text: k }), h('dd', { text: v })])));
    }
    if (has.L && has.R) cardEl.append(sideSeg(cur, has, v => selectDef(d.k, v, { reveal: true, wide: v === 'both' })));
    if (d.acts && d.acts.length) {
      cardEl.append(
        h('p', { class: 'label', text: '이 근육이 하는 동작' }),
        h('div', { class: 'row' }, d.acts.map(code => {
          const assist = code.endsWith('~');
          const c = assist ? code.slice(0, -1) : code;
          const a = actLabel(c);
          return a ? chip(a.text, () => setFocus({ type: 'act', code: c }, { reveal: true }), assist ? 'assist' : '') : null;
        }))
      );
    }
    if (d.sets.length) {
      cardEl.append(
        h('p', { class: 'label', text: '함께 보기' }),
        h('div', { class: 'row' }, d.sets.map(k => {
          const s = sets.get(k);
          return s ? chip(s.ko, () => setFocus({ type: 'set', key: k, side: cur === 'M' ? 'both' : cur }, { reveal: true })) : null;
        }))
      );
    }
    cardEl.append(toolRow());
  }

  function renderSet(f) {
    const s = sets.get(f.key);
    const has = { L: s.defs.some(d => d.parts.some(p => p.side === 'L')), R: s.defs.some(d => d.parts.some(p => p.side === 'R')) };
    cardEl.append(
      closeBtn(),
      backBtn() || '',
      h('p', { class: 'eyebrow', text: ['묶음', s.defs.length + '개', f.side === 'both' ? '양쪽' : SIDE[f.side]].filter(Boolean).join(' · ') }),
      h('h2', { class: 'title', text: s.ko }),
      h('p', { class: 'sub' }, [s.kn && s.kn !== s.ko ? s.kn + ' · ' : '', h('em', { text: s.en })])
    );
    if (has.L && has.R) cardEl.append(sideSeg(f.side, has, v => setFocus({ type: 'set', key: f.key, side: v }, { reveal: true, wide: v === 'both' })));
    cardEl.append(
      h('p', { class: 'label', text: '들어 있는 부위' }),
      memberList(s.defs.map(d => ({ name: d.ko, en: d.en, go: () => selectDef(d.k, f.side, { reveal: true }) }))),
      toolRow()
    );
  }

  function renderAct(f) {
    const a = actLabel(f.code);
    const pri = [], ast = [];
    for (const d of defs.values()) {
      if (!d.acts) continue;
      if (d.acts.includes(f.code)) pri.push(d); else if (d.acts.includes(f.code + '~')) ast.push(d);
    }
    cardEl.append(
      closeBtn(),
      backBtn() || '',
      h('p', { class: 'eyebrow', text: '관절 동작 · 근육 ' + (pri.length + ast.length) + '개' }),
      h('h2', { class: 'title', text: a.text }),
      h('p', { class: 'sub', text: a.alt }),
      h('div', { class: 'legend' }, [
        h('span', null, [h('span', { class: 'dot pri', 'aria-hidden': 'true' }), '주로 하는 근육']),
        ast.length ? h('span', null, [h('span', { class: 'dot ast', 'aria-hidden': 'true' }), '돕는 근육']) : null
      ]),
      h('p', { class: 'label', text: '참여하는 근육' }),
      memberList(pri.map(d => ({ dot: 'pri', name: d.ko, en: d.en, go: () => selectDef(d.k, 'both', { reveal: true }) }))
        .concat(ast.map(d => ({ dot: 'ast', name: d.ko, en: d.en, go: () => selectDef(d.k, 'both', { reveal: true }) })))),
      toolRow()
    );
  }

  // ───────────────────────── 조작판 ─────────────────────────
  const depthButtons = $$('#depth button');
  function setDepth(v, quiet) {
    state.depth = clamp(v | 0, 1, 5);
    store.set('depth', state.depth);
    for (const b of depthButtons) {
      const d = +b.dataset.d;
      b.setAttribute('aria-checked', d === state.depth ? 'true' : 'false');
      b.tabIndex = d === state.depth ? 0 : -1;
      b.classList.toggle('peeled', d < state.depth);
    }
    if (!quiet) refresh();
  }
  depthButtons.forEach(b => b.addEventListener('click', () => setDepth(+b.dataset.d)));
  $('#depth').addEventListener('keydown', e => {
    const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : (e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0);
    if (!step) return;
    e.preventDefault();
    setDepth(state.depth + step);
    const b = depthButtons.find(x => +x.dataset.d === state.depth);
    if (b) b.focus();
  });

  const sideButtons = $$('#side button');
  function setSide(v) {
    state.side = v; store.set('side', v);
    sideButtons.forEach(b => b.setAttribute('aria-pressed', b.dataset.side === v ? 'true' : 'false'));
    // 움직임 모드에서 한쪽 근육만 보이게 하면, 길이 목록도 그 다리를 따라간다
    const follow = v !== 'both' && moveOn() && state.focus.side !== v;
    if (follow) { state.focus.side = v; MV.rootDirty = true; }
    refresh();
    if (follow) { if (MV.ui) MV.ui.pickKey = null; updateMoveUI(); }
  }
  sideButtons.forEach(b => b.addEventListener('click', () => setSide(b.dataset.side)));

  const ghostBox = $('#ghost'), bonesBox = $('#bones');
  ghostBox.addEventListener('change', () => { state.ghost = ghostBox.checked; store.set('ghost', state.ghost); refresh(); });
  bonesBox.addEventListener('change', () => { state.bones = bonesBox.checked; store.set('bones', state.bones); refresh(); });

  const VIEW = { front: 0, back: Math.PI, left: Math.PI / 2, right: -Math.PI / 2 };
  $$('#views button').forEach(b => b.addEventListener('click', () => {
    cam.gTheta = nearestAngle(cam.gTheta, VIEW[b.dataset.view]);
    cam.gPhi = 1.5; needsRender = true;
    if (narrow()) setPanelOpen(false);         // 좁은 화면에서는 조작판이 모형을 가리므로, 고르면 접어서 바로 보이게 한다
  }));
  $$('#regions button').forEach(b => b.addEventListener('click', () => {
    const key = b.dataset.region;
    if (narrow()) { setPanelOpen(false); measure(); }
    if (key === 'all') { frameAll(false); return; }
    const rg = REGION_GROUP[key];
    frameBox(unionBox(partList.filter(p => p.mesh && rg.includes(p.def.rg))), { phi: 1.5 });
  }));

  const jointSel = $('#joint'), actsRow = $('#acts');
  function buildActUI() {
    jointSel.textContent = '';
    for (const j of joints) {
      if (!j.acts.length) continue;
      jointSel.append(h('option', { value: j.k }, j.ko + (j.alt ? ' (' + j.alt + ')' : '')));
    }
    jointSel.value = store.get('joint', 'hip');
    if (!jointSel.value && jointSel.options.length) jointSel.selectedIndex = 0;
    // 관절을 바꾸면 그 관절의 동작 단추가 바로 나온다. 켜 둔 동작은 다른 동작을 고를 때까지 그대로 둔다
    jointSel.addEventListener('change', () => { store.set('joint', jointSel.value); syncActUI(false); });
    syncActUI(true);
  }
  // follow: 선택이 동작으로 바뀌었을 때만 관절 목록을 그 동작의 관절로 맞춘다.
  //         (목록을 손으로 바꿀 때까지 따라가면, 동작을 켜 둔 동안 다른 관절로 넘어갈 수 없다)
  function syncActUI(follow) {
    const f = state.focus;
    if (follow && f && f.type === 'act') { const j = f.code.split('.')[0]; if (jointSel.value !== j) jointSel.value = j; }
    const j = joints.find(x => x.k === jointSel.value);
    actsRow.textContent = '';
    if (!j) return;
    for (const a of j.acts) {
      const code = j.k + '.' + a[0];
      const on = !!(f && f.type === 'act' && f.code === code);
      actsRow.append(chip(a[1], () => setFocus(on ? null : { type: 'act', code }, { reveal: true }), '', on));
    }
  }

  const hiddenGroup = $('#hiddenGroup'), hiddenText = $('#hiddenText');
  function updateHiddenNote() {
    const n = state.hidden.size;
    hiddenGroup.hidden = n === 0;
    if (n) hiddenText.textContent = '숨긴 부위 ' + n + '개';
  }
  $('#unhide').addEventListener('click', () => { state.hidden.clear(); refresh(); });

  const moreToggle = $('#moreToggle'), moreText = $('span', moreToggle);
  function setPanelOpen(open) {
    if ((panelEl.dataset.open === '1') === !!open) return;
    panelEl.dataset.open = open ? '1' : '0';
    moreToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    moreToggle.setAttribute('aria-label', open ? '보기 설정 접기' : '보기 설정 더 보기');
    if (moreText) moreText.textContent = open ? '접기' : '설정';
    if (open) panelEl.scrollTop = 0;
    requestAnimationFrame(measure);
  }
  moreToggle.addEventListener('click', () => setPanelOpen(panelEl.dataset.open !== '1'));

  // ───────────────────────── 검색 ─────────────────────────
  const qInput = $('#q'), resultsEl = $('#results');
  const norm = s => (s || '').toLowerCase().replace(/[\s·()\-–.,]/g, '');
  let index = [], shown = [], cursor = -1;
  function buildIndex() {
    index = [];
    for (const d of defs.values()) {
      index.push({
        type: 'def', key: d.k, name: d.ko, sub: (d.kn && d.kn !== d.ko ? d.kn + ' · ' : '') + d.en, kind: kindLabel(d),
        main: norm(d.ko), more: norm(d.kn) + '|' + norm(d.en) + '|' + norm(d.al) + '|' + d.sets.map(s => norm(sets.get(s) && sets.get(s).ko)).join('|')
      });
    }
    for (const s of sets.values()) {
      if (!s.defs.length) continue;
      index.push({ type: 'set', key: s.k, name: s.ko, sub: (s.kn !== s.ko ? s.kn + ' · ' : '') + s.en, kind: '묶음 ' + s.defs.length + '개', main: norm(s.ko), more: norm(s.kn) + '|' + norm(s.en) });
    }
    index.push({ type: 'move', key: 'move', name: '움직임 모드', sub: '관절을 끌어 근육 길이 변화 보기', kind: '모드', main: norm('움직임 모드'), more: norm('관절 끌기|스프린트|sprint|길이 변화|늘어남|줄어듦|스쿼트|squat|데드리프트|deadlift|힙 힌지|루마니안|바벨|무게중심|바닥|지면|런지|킥|고관절|무릎|발목|회내|회외|발가락|어깨|견갑골|팔꿈치|아래팔|손목|손바닥|몸통|목|스로인') });
    for (const j of joints) for (const a of j.acts) {
      index.push({ type: 'act', key: j.k + '.' + a[0], name: j.ko + ' ' + a[1], sub: (j.alt ? j.alt + ' ' : '') + a[2], kind: '동작', main: norm(j.ko + a[1]), more: norm(j.alt + a[2]) + '|' + norm(j.alt + a[1]) });
    }
  }
  function search(q) {
    const n = norm(q);
    if (!n) return [];
    const scored = [];
    for (const it of index) {
      let s = -1;
      if (it.main === n) s = 0;
      else if (it.main.startsWith(n)) s = 1;
      else if (it.main.includes(n)) s = 2;
      else if (it.more.includes(n)) s = 3;
      if (s >= 0) scored.push([s + (it.type === 'set' ? -0.5 : 0), it.name.length, it]);
    }
    scored.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    return scored.slice(0, 40).map(x => x[2]);
  }
  function choose(it) {
    closeResults();
    qInput.value = '';
    qInput.blur();
    if (it.type === 'def') selectDef(it.key, 'both', { reveal: true });
    else if (it.type === 'set') setFocus({ type: 'set', key: it.key, side: 'both' }, { reveal: true });
    else if (it.type === 'move') enterMove();
    else setFocus({ type: 'act', code: it.key }, { reveal: true });
  }
  function renderResults() {
    resultsEl.textContent = '';
    if (!qInput.value.trim()) { closeResults(); return; }
    shown = search(qInput.value);
    cursor = shown.length ? 0 : -1;
    if (!shown.length) {
      resultsEl.append(h('li', { class: 'r-empty', text: '찾는 이름이 없어요. 한자어·우리말·영어 이름 모두 됩니다.' }));
    } else {
      shown.forEach((it, i) => resultsEl.append(h('li', {
        role: 'option', id: 'res' + i, 'aria-selected': i === cursor ? 'true' : 'false',
        on: { click: () => choose(it) }
      }, [h('span', { class: 'r-name', text: it.name }), h('span', { class: 'r-sub', text: it.sub }), h('span', { class: 'r-kind', text: it.kind })])));
    }
    resultsEl.hidden = false;
    qInput.setAttribute('aria-expanded', 'true');
  }
  function closeResults() {
    resultsEl.hidden = true;
    qInput.setAttribute('aria-expanded', 'false');
  }
  function moveCursor(step) {
    if (!shown.length) return;
    cursor = (cursor + step + shown.length) % shown.length;
    $$('li', resultsEl).forEach((li, i) => {
      li.setAttribute('aria-selected', i === cursor ? 'true' : 'false');
      if (i === cursor) li.scrollIntoView({ block: 'nearest' });
    });
  }
  qInput.addEventListener('input', renderResults);
  qInput.addEventListener('focus', () => { if (qInput.value.trim()) renderResults(); });
  qInput.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown') { e.preventDefault(); moveCursor(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); moveCursor(-1); }
    else if (e.key === 'Enter') { e.preventDefault(); if (cursor >= 0 && shown[cursor]) choose(shown[cursor]); }
    else if (e.key === 'Escape') { closeResults(); qInput.blur(); }
  });
  document.addEventListener('pointerdown', e => { if (!e.target.closest('.search')) closeResults(); });
  window.addEventListener('keydown', e => {
    if (e.key === '/' && document.activeElement !== qInput) { e.preventDefault(); qInput.focus(); }
  });

  // ───────────────────────── 새 버전으로 바뀌어도 보던 상태 유지 ─────────────────────────
  const hot = window.claude && window.claude.hot;
  let restored = {};
  function exportState() {
    return {
      depth: state.depth, side: state.side, ghost: state.ghost, bones: state.bones,
      hidden: Array.from(state.hidden), focus: state.focus, isolate: state.isolate,
      cam: { theta: cam.gTheta, phi: cam.gPhi, radius: cam.gRadius, target: cam.gTarget.toArray() },
      trail: trail.slice(-12)
    };
  }
  function validFocus(f) {
    return !!f && typeof f === 'object' && (
      f.type === 'move' ||
      (f.type === 'def' && defs.has(f.key) && Array.isArray(f.ids)) ||
      (f.type === 'set' && sets.has(f.key)) ||
      (f.type === 'act' && !!actLabel(f.code)));
  }
  function importState(s) {
    if (!s || typeof s !== 'object') return;
    if (s.depth) state.depth = clamp(s.depth | 0, 1, 5);
    if (['both', 'L', 'R'].includes(s.side)) state.side = s.side;
    if (typeof s.ghost === 'boolean') state.ghost = s.ghost;
    if (typeof s.bones === 'boolean') state.bones = s.bones;
    if (Array.isArray(s.hidden)) for (const id of s.hidden) if (parts.has(id)) state.hidden.add(id);
    if (validFocus(s.focus)) { state.focus = s.focus.type === 'move' ? cleanMoveFocus(s.focus) : s.focus; state.isolate = !!s.isolate; }
    if (s.cam && Array.isArray(s.cam.target)) restored.cam = s.cam;
    if (Array.isArray(s.trail)) {
      for (const t of s.trail) {
        if (t && validFocus(t.focus) && t.cam && Array.isArray(t.cam.target) && t.cam.target.length === 3) {
          trail.push({ focus: t.focus.type === 'move' ? cleanMoveFocus(t.focus) : t.focus, isolate: !!t.isolate, depth: clamp(t.depth | 0, 1, 5), cam: t.cam });
        }
      }
    }
  }

  // ───────────────────────── 움직임 모드 ─────────────────────────
  // 관절을 움직이고, 그에 따라 근육-힘줄 길이가 모형의 처음 자세보다 얼마나 달라지는지 색과 숫자로 보여 준다.
  //  · 뼈대: 다리 둘(고관절 → 무릎 → 발목 → 거골하 → 발가락), 팔 둘(흉쇄 → 견쇄 → 어깨 → 팔꿈치 → 요척 → 손목), 척추(요추·흉추·경추 마디에 각도를 나눠 준다).
  //    골반이 뿌리다. 팔은 흉곽에, 머리는 경추 끝에 달려 있다. 발을 디딘 채로 볼 때는 디딘 발이 제자리에 있도록 온몸을 옮긴다(뿌리 변환).
  //  · 뼈는 마디마다 통째로 돈다. 슬개골은 무릎 각도의 PATELLA_FOLLOW 만큼 따라 돈다.
  //    팔을 올리면 견갑골이 올린 각도의 RHYTHM 만큼 위쪽으로 돌고, 쇄골은 견갑골의 봉우리(견봉)를 따라간다.
  //  · 근육 꼭짓점은 가까운 뼈를 따라간다. 관절 양쪽 뼈까지의 거리 비로 0(몸쪽 뼈)~1(먼쪽 뼈)을 정하고, 그 비율만큼 관절 회전을 받는다.
  //    그 근육이 넘지 않는 관절의 회전은 받지 않는다 (이름표의 동작 목록으로 정한다).
  //    몸통에 있는 것은 높이에 따라 척추 마디의 회전을 받는다 (골반 가까이는 골반을, 머리뼈 가까이는 머리를 따른다).
  //  · 길이는 근육 가운데를 따라가는 선(중심선)에서 고른 몇 점으로 잰다.
  //    뼈에 붙은 점들을 곧게 이은 길이가 관절 각도에 따라 얼마나 달라지는지 본다 (고관절·어깨, 그리고 무릎·팔꿈치를 굽히는 근육).
  //    고관절 앞뒤를 지나는 근육이 관절 한가운데를 뚫고 반대편으로 넘어가지 않도록, 고관절 중심을 좌우로 꿰는 원기둥을 감아 돌게 한다.
  //    관절을 펴는 근육과 발목·손목을 넘는 힘줄은 뼈에 눌려 감기므로 (관절 축에서의 거리) × (돌아간 각도)로 잰다.
  //    몸통·목의 근육은 중심선을 척추와 함께 휘어서 잰다.
  //    처음 자세의 모양에서 뽑은 근사라서, 크게 굽힌 자세일수록 실제와 차이가 난다.
  const DEG = Math.PI / 180;
  const DEBUG = /[?&]debug=1\b/.test(location.search);
  const MQ = 120;                      // 회전 비율을 나누는 단계 수 (성기면 겹친 근육끼리 계단처럼 어긋나 서로 비쳐 보인다)
  const PATELLA_FOLLOW = 0.9;
  const FAN = 70 * Math.PI / 180;      // 오금에서 부채처럼 나눠 접는 범위(무릎 축에서 본 각도, 위아래로 이만큼씩)
  const MB = 16;                       // 고관절에서 '돌려서 옮기기'와 '곧게 옮기기'를 섞는 단계 수
  const LBS_TEST = DEBUG ? (/[?&]lbs=([01])\b/.exec(location.search) || [])[1] : undefined;
  const ID12 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];
  // 다리: 고관절 굴곡·외전·내회전, 무릎 굴곡·내회전, 발목 배측굴곡, 발 회외(내번)·외회전(외전), 발가락 신전
  // 팔: 견갑골 거상·전인·상방회전(더 주는 몫), 어깨 굴곡·외전·내회전, 팔꿈치 굴곡, 아래팔 회내, 손목 굴곡·요측편위
  // 몸통·목: 굴곡, 오른쪽 측굴, 왼쪽 회전
  const LEG_KEYS = ['hf', 'ha', 'hr', 'kf', 'kr', 'af', 'ai', 'ab', 'tf'];
  const ARM_KEYS = ['ce', 'cp', 'cu', 'sf', 'sa', 'sr', 'ef', 'fp', 'wf', 'wd'];
  const AX_KEYS = ['tx', 'tl', 'tr', 'nx', 'nl', 'nr'];
  const SIDE_KEYS = LEG_KEYS.concat(ARM_KEYS);
  const POSE_SETS = [['L', SIDE_KEYS], ['R', SIDE_KEYS], ['C', AX_KEYS]];
  // 팔꿈치(ef)는 모형의 기본 자세에서 잰 값이다. 모형의 팔꿈치는 조금 굽어 있어서, 화면에는 그만큼(MV.ef0)을 더해 보여 준다.
  // 아래팔(fp)은 모형의 기본 자세(손바닥이 앞 = 다 뒤침)에서 엎친 각도다. 화면에는 중립(엄지가 앞)을 0으로 삼아 FP0 만큼 빼서 보여 준다.
  const FP0 = 90;
  const POSE_LIMIT = {
    hf: [-30, 140], ha: [-30, 50], hr: [-40, 40], kf: [0, 150], kr: [-30, 30], af: [-50, 45], ai: [-20, 35], ab: [-25, 25], tf: [-40, 70],
    ce: [-10, 35], cp: [-25, 30], cu: [-20, 30], sf: [-60, 180], sa: [-30, 180], sr: [-90, 90], ef: [-14, 136], fp: [0, 170], wf: [-70, 80], wd: [-30, 20],
    tx: [-30, 80], tl: [-35, 35], tr: [-45, 45], nx: [-60, 50], nl: [-40, 40], nr: [-75, 75]
  };
  const POSE_NAME = {
    hf: ['고관절', '굴곡', '신전'], ha: ['고관절', '외전', '내전'], hr: ['고관절', '내회전', '외회전'],
    kf: ['무릎', '굴곡', '신전'], kr: ['무릎', '내회전', '외회전'],
    af: ['발목', '배측굴곡', '저측굴곡'], ai: ['발목', '회외', '회내'], ab: ['발목', '외회전', '내회전'], tf: ['발가락', '신전', '굴곡'],
    ce: ['견갑골', '거상', '하강'], cp: ['견갑골', '전인', '후인'], cu: ['견갑골', '상방회전', '하방회전'],
    sf: ['어깨', '굴곡', '신전'], sa: ['어깨', '외전', '내전'], sr: ['어깨', '내회전', '외회전'], ef: ['팔꿈치', '굴곡', '신전'],
    fp: ['아래팔', '회내', '회외'], wf: ['손목', '굴곡', '신전'], wd: ['손목', '요측편위', '척측편위'],
    tx: ['몸통', '굴곡', '신전'], tl: ['몸통', '오른쪽 측굴', '왼쪽 측굴'], tr: ['몸통', '왼쪽 회전', '오른쪽 회전'],
    nx: ['목', '굴곡', '신전'], nl: ['목', '오른쪽 측굴', '왼쪽 측굴'], nr: ['목', '왼쪽 회전', '오른쪽 회전']
  };
  const LEG_INDEX = { pelvis: 0, thigh: 1, leg: 2, foot: 3 };
  // 근육이 아닌 것(힘줄·인대) 가운데 관절을 따라 휘는 것. 적지 않은 것은 제 마디에 붙어 통째로 움직인다.
  const LIG_JOINTS = { calcaneal_tendon: ['ankle'], iliotibial_tract: ['hip', 'knee'] };
  const EXTRA_JOINTS = { plantaris: ['knee'] };       // 동작 목록에는 없지만 실제로 넘는 관절
  const NOT_ANKLE = { popliteus: 1 };                  // 종아리에 있지만 발목을 넘지 않는 근육
  // 제 모양이 닿는 곳(정지)까지 이어지지 않는 근육은, 이어지는 힘줄의 선을 뒤에 붙여서 잰다
  const CHAIN = {
    tensor_fasciae_latae: 'iliotibial_tract',
    vastus_lateralis: 'patellar_ligament', vastus_medialis: 'patellar_ligament', vastus_intermedius: 'patellar_ligament',
    medial_head_of_gastrocnemius: 'calcaneal_tendon', lateral_head_of_gastrocnemius: 'calcaneal_tendon', soleus: 'calcaneal_tendon'
  };
  const C_LONG = lin(0x2f73d8), C_SHORT = lin(0xf08a1c), C_PALE = lin(0xcbc4bd);
  const FULL_PCT = 12;                 // 이만큼(%) 변하면 색이 가장 진하다
  const zeroPose = () => { const P = {}; for (const k of SIDE_KEYS) P[k] = 0; return P; };
  const zeroAx = () => { const P = {}; for (const k of AX_KEYS) P[k] = 0; return P; };
  const zeroBody = () => ({ L: zeroPose(), R: zeroPose(), C: zeroAx() });
  const MV = {
    loaded: false, ready: false, failed: false, rigs: { L: null, R: null }, arms: { L: null, R: null }, list: [], ef0: 14, unitOf: new Map(),
    cur: zeroBody(), zero: zeroBody(), snap: false, playing: false,
    laps: 0, scroll: 0, runY: 0, rootDirty: false,
    ui: null, uiDirty: false, uiT: 0, freeze: false, hold: 0, handles: [], overHandle: null
  };
  const moveOn = () => !!(state.focus && state.focus.type === 'move');
  const otherSide = s => (s === 'L' ? 'R' : 'L');

  // ── 작은 수학 ──
  const smooth = (a, b, v) => { const t = clamp((v - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
  // 3×4 행렬(행 우선): 점 c를 지나는 단위 축 ax 둘레로 ang 만큼 도는 변환을 out[o…]에 쓴다
  function axisAffine(ax, ang, c, out, o) {
    const co = Math.cos(ang), s = Math.sin(ang), t = 1 - co, x = ax.x, y = ax.y, z = ax.z;
    const r00 = co + x * x * t, r01 = x * y * t - z * s, r02 = x * z * t + y * s;
    const r10 = y * x * t + z * s, r11 = co + y * y * t, r12 = y * z * t - x * s;
    const r20 = z * x * t - y * s, r21 = z * y * t + x * s, r22 = co + z * z * t;
    out[o] = r00; out[o + 1] = r01; out[o + 2] = r02; out[o + 3] = c.x - (r00 * c.x + r01 * c.y + r02 * c.z);
    out[o + 4] = r10; out[o + 5] = r11; out[o + 6] = r12; out[o + 7] = c.y - (r10 * c.x + r11 * c.y + r12 * c.z);
    out[o + 8] = r20; out[o + 9] = r21; out[o + 10] = r22; out[o + 11] = c.z - (r20 * c.x + r21 * c.y + r22 * c.z);
  }
  // out = a 다음에 적용할 것이 아니라, b를 먼저 하고 a를 하는 변환 (out은 a·b와 겹치면 안 된다)
  function affMul(a, ao, b, bo, out, oo) {
    for (let r = 0; r < 12; r += 4) {
      const a0 = a[ao + r], a1 = a[ao + r + 1], a2 = a[ao + r + 2];
      out[oo + r] = a0 * b[bo] + a1 * b[bo + 4] + a2 * b[bo + 8];
      out[oo + r + 1] = a0 * b[bo + 1] + a1 * b[bo + 5] + a2 * b[bo + 9];
      out[oo + r + 2] = a0 * b[bo + 2] + a1 * b[bo + 6] + a2 * b[bo + 10];
      out[oo + r + 3] = a0 * b[bo + 3] + a1 * b[bo + 7] + a2 * b[bo + 11] + a[ao + r + 3];
    }
  }
  const R3 = [0, 0, 0];
  function spin(ax, ang, x, y, z) {
    const c = Math.cos(ang), s = Math.sin(ang), d = (ax.x * x + ax.y * y + ax.z * z) * (1 - c);
    R3[0] = x * c + (ax.y * z - ax.z * y) * s + ax.x * d;
    R3[1] = y * c + (ax.z * x - ax.x * z) * s + ax.y * d;
    R3[2] = z * c + (ax.x * y - ax.y * x) * s + ax.z * d;
  }
  // 먼 관절부터 몸쪽 관절까지, 저마다 받는 비율(w)만큼 돌린다. 결과는 R3. (rig의 각도는 setAngles로 먼저 정해 둔다)
  function chainPoint(rig, w, x, y, z) {
    for (let k = rig.nj - 1; k >= 0; k--) {
      const a = rig.jang[k] * w[k];
      if (!a) continue;
      const c = rig.jc[k];
      spin(rig.jax[k], a, x - c.x, y - c.y, z - c.z);
      x = R3[0] + c.x; y = R3[1] + c.y; z = R3[2] + c.z;
    }
    R3[0] = x; R3[1] = y; R3[2] = z;
  }
  const AX_FLEX = new THREE.Vector3(-1, 0, 0), AX_ABD = new THREE.Vector3(0, 0, 1), AX_UP = new THREE.Vector3(0, 1, 0), AX_X = new THREE.Vector3(1, 0, 0);
  const QA = new THREE.Quaternion(), QB = new THREE.Quaternion(), QC = new THREE.Quaternion(), QD = new THREE.Quaternion(), QE = new THREE.Quaternion(), QF = new THREE.Quaternion();
  const VA = new THREE.Vector3(), VB = new THREE.Vector3();
  // 회전을 축 하나·각도 하나로 바꿔 k번째 관절에 적는다. 근육이 일부만 따라갈 때는 그 각도의 일부만큼 같은 축으로 돈다.
  function setJoint(rig, k, q) {
    const f = q.w < 0 ? -1 : 1, w = q.w * f, s = Math.sqrt(Math.max(0, 1 - w * w));
    if (s < 1e-7) { rig.jax[k].set(1, 0, 0); rig.jang[k] = 0; }
    else { rig.jax[k].set(f * q.x / s, f * q.y / s, f * q.z / s); rig.jang[k] = 2 * Math.atan2(s, w); }
  }
  function setAngles(rig, P) {
    rig.P = P;
    if (rig.kind === 'arm') setArmAngles(rig, P); else setLegAngles(rig, P);
  }
  function setLegAngles(rig, P) {
    // 고관절: 굴곡(−X 둘레) → 외전(앞뒤 축 둘레) → 회전(허벅지 긴축 둘레)을 겹친 회전
    QA.setFromAxisAngle(AX_FLEX, P.hf * DEG);
    QB.setFromAxisAngle(AX_ABD, rig.sg * P.ha * DEG);
    QC.setFromAxisAngle(rig.long, rig.sg * P.hr * DEG);
    QA.multiply(QB).multiply(QC);
    setJoint(rig, 0, QA);
    // 무릎: 종아리 긴축 둘레로 돌린 뒤에 굽힌다
    if (P.kr) {
      QA.setFromAxisAngle(rig.kneeAxis, P.kf * DEG);
      QC.setFromAxisAngle(rig.shank, rig.sg * P.kr * DEG);
      setJoint(rig, 1, QA.multiply(QC));
    } else { rig.jax[1].copy(rig.kneeAxis); rig.jang[1] = P.kf * DEG; }
    rig.jang[2] = P.af * DEG;
    // 거골하: 비스듬한 축 둘레의 회외(내번)·회내(외번), 그리고 곧은 축 둘레의 외회전(발끝이 바깥으로)·내회전
    if (P.ai || P.ab) {
      QA.setFromAxisAngle(AX_UP, rig.sg * P.ab * DEG);
      QB.setFromAxisAngle(rig.subAxis, -rig.sg * P.ai * DEG);
      setJoint(rig, 3, QA.multiply(QB));
    } else rig.jang[3] = 0;
    rig.jang[4] = P.tf * DEG;                                      // 발가락: 양수가 신전(발끝이 위로)
  }
  const RHYTHM = 55 / 180;             // 팔을 올린 각도 가운데 견갑골이 위로 돌아서 맡는 몫 (나머지는 어깨 관절이 맡는다)
  // 팔: 굴곡·외전은 '올리는 방향과 크기'로 합쳐 한 번에 돌리고(앞으로 90°와 옆으로 90°를 함께 주면 비스듬한 앞쪽으로 127°),
  // 그 뒤에 위팔 긴축 둘레의 회전을 더한다. 이것이 몸통에서 본 위팔의 방향이다.
  // 그 가운데 일부는 견갑골이 위쪽으로 돌아서 맡고(견갑상완 리듬), 쇄골은 견갑골의 견봉 끝을 따라가도록 흉쇄관절에서 돈다.
  // 견갑골을 따로 움직일 때: 거상·하강은 쇄골이 흉쇄관절에서 오르내리고 견갑골은 기울지 않은 채 따라간다.
  // 전인·후인은 쇄골과 견갑골이 흉쇄관절을 지나는 곧은 축 둘레로 함께 돈다(견갑골이 흉곽을 돌아 나간다). 상방·하방회전은 리듬에 더한다.
  function setArmAngles(rig, P) {
    const e = Math.min(180, Math.hypot(P.sf, P.sa)), en = Math.hypot(P.sf, P.sa);
    if (e > 1e-6) { VA.set(-P.sf / en, 0, rig.sg * P.sa / en); QA.setFromAxisAngle(VA, e * DEG); } else QA.set(0, 0, 0, 1);
    QC.setFromAxisAngle(rig.long, rig.sg * P.sr * DEG);
    QA.multiply(QC);                                               // 몸통에서 본 위팔
    // 견갑골의 상방회전: 팔을 뒤로 뻗거나(신전) 몸에 붙일 때(내전)는 돌지 않는다
    let beta = 0;
    if (e > 1e-6) {
      const fw = P.sf / en;
      beta = Math.min(58, RHYTHM * e) * smooth(-0.95, -0.35, fw) * (P.sa < 0 ? smooth(0, 0.6, fw) : 1);
    }
    beta = clamp(beta + P.cu, -20, 62);
    QB.setFromAxisAngle(rig.scapN, rig.sg * beta * DEG);           // 몸통에서 본 견갑골 (리듬)
    // 쇄골: 견갑골이 제 가운데를 중심으로 돌았을 때 견봉 끝이 가는 곳을 향한다
    VA.copy(rig.ac).sub(rig.scapC).applyQuaternion(QB).add(rig.scapC).sub(rig.sc).normalize();
    VB.copy(rig.ac).sub(rig.sc).normalize();
    QD.setFromUnitVectors(VB, VA);
    if (P.cp || P.ce) {
      QE.setFromAxisAngle(AX_UP, -rig.sg * P.cp * DEG);            // 전인: 어깨가 앞으로
      QF.setFromAxisAngle(AX_ABD, rig.sg * P.ce * DEG);            // 거상: 어깨가 위로
      QB.premultiply(QE);
      QD.premultiply(QF).premultiply(QE);
    }
    setJoint(rig, 0, QD);                                          // 흉쇄관절
    QD.invert().multiply(QB);
    setJoint(rig, 1, QD);                                          // 견쇄관절: 쇄골에서 본 견갑골
    QB.invert().multiply(QA);
    setJoint(rig, 2, QB);                                          // 어깨 관절: 견갑골에서 본 위팔
    rig.jang[3] = P.ef * DEG;
    rig.jang[4] = rig.sg * P.fp * DEG;                             // 요척관절: 요골이 척골 둘레로 돈다 (회내)
    if (P.wf || P.wd) {
      QA.setFromAxisAngle(rig.wfAxis, P.wf * DEG);
      QC.setFromAxisAngle(rig.palmN, rig.sg * P.wd * DEG);
      setJoint(rig, 5, QA.multiply(QC));
    } else rig.jang[5] = 0;
    rig.twist = P.sr * DEG;
    rig.back = Math.min(0, P.sf) * DEG;                            // 뒤로 보낸 각도(신전)만
  }
  // 묶음 = [관절마다의 비율 …, 공 모양 관절을 곧게 옮기는 정도]. 같은 묶음의 꼭짓점은 같은 변환을 받는다.
  function comboMaker(rig) {
    const index = new Map(), nj = rig.nj;
    return (q, m) => {
      if (q[rig.ball] === 0 || q[rig.ball] === MQ) m = 0;          // 전혀 안 돌거나 다 도는 점은 어느 방식이든 같다
      // 관절이 많아서 한 수에 다 담기지 않는다: 앞의 넷과 나머지로 나눠 두 번 찾는다
      let a = 0, b = m;
      for (let j = 0; j < nj; j++) { if (j < 4) a = a * 128 + q[j]; else b = b * 128 + q[j]; }
      let sub = index.get(a);
      if (!sub) index.set(a, sub = new Map());
      let i = sub.get(b);
      if (i === undefined) { i = rig.comboList.length / (nj + 1); sub.set(b, i); for (let j = 0; j < nj; j++) rig.comboList.push(q[j]); rig.comboList.push(m); }
      return i;
    };
  }

  // ── 뼈까지의 거리 ──
  function fieldGrid(box, cell) {
    const gs = cell || 0.0125, pad = 3;
    return {
      gs, x0: box.min.x - pad * gs, y0: box.min.y - pad * gs, z0: box.min.z - pad * gs,
      nx: Math.ceil((box.max.x - box.min.x) / gs) + 2 * pad + 1,
      ny: Math.ceil((box.max.y - box.min.y) / gs) + 2 * pad + 1,
      nz: Math.ceil((box.max.z - box.min.z) / gs) + 2 * pad + 1
    };
  }
  // 뼈 겉면 위에 촘촘히 찍은 점에서 가까운 격자점에 거리를 적고, 이웃(26방향)으로 두 번 훑어 퍼뜨린다
  function distField(g, bones) {
    const gs = g.gs, x0 = g.x0, y0 = g.y0, z0 = g.z0, nx = g.nx, ny = g.ny, nz = g.nz, nxy = nx * ny;
    const f = new Float32Array(nx * ny * nz).fill(9);
    const step = gs * 0.7;
    const x1 = x0 + (nx - 1) * gs, y1 = y0 + (ny - 1) * gs, z1 = z0 + (nz - 1) * gs;
    let seeded = 0;
    for (const p of bones) {
      const b = p.box;
      if (b.max.x < x0 || b.min.x > x1 || b.max.y < y0 || b.min.y > y1 || b.max.z < z0 || b.min.z > z1) continue;
      const a = p.mesh.geometry.attributes.position.array, idx = p.mesh.geometry.index.array, c = p.mesh.position;
      for (let t = 0; t < idx.length; t += 3) {
        const i0 = idx[t] * 3, i1 = idx[t + 1] * 3, i2 = idx[t + 2] * 3;
        const ax = a[i0] + c.x, ay = a[i0 + 1] + c.y, az = a[i0 + 2] + c.z;
        const ux = a[i1] - a[i0], uy = a[i1 + 1] - a[i0 + 1], uz = a[i1 + 2] - a[i0 + 2];
        const vx = a[i2] - a[i0], vy = a[i2 + 1] - a[i0 + 1], vz = a[i2 + 2] - a[i0 + 2];
        const e = Math.max(Math.hypot(ux, uy, uz), Math.hypot(vx, vy, vz), Math.hypot(ux - vx, uy - vy, uz - vz));
        const n = Math.min(24, Math.max(1, Math.ceil(e / step)));
        for (let i = 0; i <= n; i++) for (let j = 0; j <= n - i; j++) {
          const gx = (ax + (ux * i + vx * j) / n - x0) / gs, gy = (ay + (uy * i + vy * j) / n - y0) / gs, gz = (az + (uz * i + vz * j) / n - z0) / gs;
          const ix = Math.floor(gx), iy = Math.floor(gy), iz = Math.floor(gz);
          if (ix < 0 || iy < 0 || iz < 0 || ix >= nx - 1 || iy >= ny - 1 || iz >= nz - 1) continue;
          for (let k = 0; k < 8; k++) {
            const X = ix + (k & 1), Y = iy + ((k >> 1) & 1), Z = iz + (k >> 2);
            const d = gs * Math.hypot(gx - X, gy - Y, gz - Z), o = X + nx * Y + nxy * Z;
            if (d < f[o]) f[o] = d;
          }
          seeded++;
        }
      }
    }
    if (!seeded) return null;
    const off = [], cost = [];
    for (let dz = -1; dz <= 1; dz++) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      if (dz < 0 || (dz === 0 && (dy < 0 || (dy === 0 && dx < 0)))) { off.push(dx + nx * dy + nxy * dz); cost.push(gs * Math.hypot(dx, dy, dz)); }
    }
    for (let z = 1; z < nz - 1; z++) for (let y = 1; y < ny - 1; y++) {
      let o = 1 + nx * y + nxy * z;
      for (let x = 1; x < nx - 1; x++, o++) { let v = f[o]; for (let k = 0; k < 13; k++) { const t = f[o + off[k]] + cost[k]; if (t < v) v = t; } f[o] = v; }
    }
    for (let z = nz - 2; z > 0; z--) for (let y = ny - 2; y > 0; y--) {
      let o = nx - 2 + nx * y + nxy * z;
      for (let x = nx - 2; x > 0; x--, o--) { let v = f[o]; for (let k = 0; k < 13; k++) { const t = f[o - off[k]] + cost[k]; if (t < v) v = t; } f[o] = v; }
    }
    return f;
  }
  function fieldAt(f, g, x, y, z) {
    if (!f) return 9;
    const gx = clamp((x - g.x0) / g.gs, 1, g.nx - 2.001), gy = clamp((y - g.y0) / g.gs, 1, g.ny - 2.001), gz = clamp((z - g.z0) / g.gs, 1, g.nz - 2.001);
    const ix = gx | 0, iy = gy | 0, iz = gz | 0, tx = gx - ix, ty = gy - iy, tz = gz - iz;
    const sy = g.nx, sz = g.nx * g.ny, o = ix + sy * iy + sz * iz;
    const c00 = f[o] + (f[o + 1] - f[o]) * tx, c10 = f[o + sy] + (f[o + sy + 1] - f[o + sy]) * tx;
    const c01 = f[o + sz] + (f[o + sz + 1] - f[o + sz]) * tx, c11 = f[o + sz + sy] + (f[o + sz + sy + 1] - f[o + sz + sy]) * tx;
    const c0 = c00 + (c10 - c00) * ty, c1 = c01 + (c11 - c01) * ty;
    return c0 + (c1 - c0) * tz;
  }
  // 몸쪽 뼈까지 dP, 먼쪽 뼈까지 dD 떨어진 점이 먼쪽 뼈를 따라가는 비율 (0~1).
  // 거리 비로 정하되, 한쪽 뼈에서 10~14cm 넘게 떨어지고 다른 쪽에는 가까우면 가까운 쪽에 붙인다.
  function follow(dP, dD) {
    const w = smooth(0.3, 0.7, dP / (dP + dD + 1e-6));
    const sP = smooth(0.10, 0.14, dP), sD = smooth(0.10, 0.14, dD);
    return w + (1 - w) * sP * (1 - sD) - w * sD * (1 - sP);
  }

  // ── 뼈대 준비 ──
  function localCopy(p) { return new Float32Array(p.mesh.geometry.attributes.position.array); }
  function sidePart(key, side) { const d = defs.get(key); return d && d.parts.find(p => p.side === side && p.mesh); }
  function worldOf(p) {
    const a = p.mesh.geometry.attributes.position.array, c = p.mesh.position, out = new Float32Array(a.length);
    for (let i = 0; i < a.length; i += 3) { out[i] = a[i] + c.x; out[i + 1] = a[i + 1] + c.y; out[i + 2] = a[i + 2] + c.z; }
    return out;
  }
  // 점들에 공을 맞춘다 (최소제곱): x²+y²+z² = 2ax+2by+2cz+d
  function sphereFit(pts) {
    const M = [[0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]], r = [0, 0, 0, 0];
    for (let i = 0; i < pts.length; i += 3) {
      const v = [2 * pts[i], 2 * pts[i + 1], 2 * pts[i + 2], 1], s = pts[i] * pts[i] + pts[i + 1] * pts[i + 1] + pts[i + 2] * pts[i + 2];
      for (let a = 0; a < 4; a++) { r[a] += v[a] * s; for (let b = 0; b < 4; b++) M[a][b] += v[a] * v[b]; }
    }
    for (let i = 0; i < 4; i++) {
      let piv = i;
      for (let j = i + 1; j < 4; j++) if (Math.abs(M[j][i]) > Math.abs(M[piv][i])) piv = j;
      const tm = M[i]; M[i] = M[piv]; M[piv] = tm; const tr = r[i]; r[i] = r[piv]; r[piv] = tr;
      if (Math.abs(M[i][i]) < 1e-12) return null;
      for (let j = i + 1; j < 4; j++) { const k = M[j][i] / M[i][i]; for (let q = i; q < 4; q++) M[j][q] -= k * M[i][q]; r[j] -= k * r[i]; }
    }
    const x = [0, 0, 0, 0];
    for (let i = 3; i >= 0; i--) { let s = r[i]; for (let q = i + 1; q < 4; q++) s -= M[i][q] * x[q]; x[i] = s / M[i][i]; }
    return { c: [x[0], x[1], x[2]], r: Math.sqrt(Math.max(0, x[3] + x[0] * x[0] + x[1] * x[1] + x[2] * x[2])) };
  }
  // 이 조각이 어느 관절을 따라 휘는지: 근육은 동작 목록에서, 근육에서 떼어 낸 힘줄 조각은 그 근육을 따른다
  function jointsOf(p) {
    const base = parts.get(p.id.replace(/t\d+$/, ''));
    const d = base ? base.def : p.def;
    let list = [];
    if (d.c === 'm') {
      for (const j of ['hip', 'knee', 'ankle']) if ((d.acts || []).some(a => a.indexOf(j + '.') === 0)) list.push(j);
      if (d.rg === 'leg' && !NOT_ANKLE[d.k] && list.indexOf('ankle') < 0) list.push('ankle');
      for (const j of EXTRA_JOINTS[d.k] || []) if (list.indexOf(j) < 0) list.push(j);
    } else list = LIG_JOINTS[d.k] || [];
    return { def: d, hip: list.indexOf('hip') >= 0, knee: list.indexOf('knee') >= 0, ankle: list.indexOf('ankle') >= 0, ri: LEG_INDEX[d.rg] || 0 };
  }
  // 점수(f)가 가장 큰 꼭짓점에서 span 안에 드는 꼭짓점들의 가운데 (뼈의 한쪽 끝)
  function endOf(v, f, span) {
    let top = -1e9, n = 0;
    for (let i = 0; i < v.length; i += 3) { const s = f(v[i], v[i + 1], v[i + 2]); if (s > top) top = s; }
    const out = new THREE.Vector3();
    for (let i = 0; i < v.length; i += 3) if (f(v[i], v[i + 1], v[i + 2]) >= top - span) { out.x += v[i]; out.y += v[i + 1]; out.z += v[i + 2]; n++; }
    return out.multiplyScalar(1 / n);
  }
  // 같은 묶음·같은 척추 높이의 꼭짓점뿐이면 통째로 움직이는 조각으로 넘긴다
  function fileEntry(rig, e) {
    let same = true;
    for (let i = 1; i < e.n && same; i++) if (e.combo[i] !== e.combo[0] || (e.lv && e.lv[i] !== e.lv[0])) same = false;
    rig.all.push(e);
    if (same) {
      const lv = e.lv ? e.lv[0] : 0;
      if (e.combo[0] !== 0 || lv) rig.rigid.push({ p: e.p, combo: e.combo[0], lv, box0: e.box0 });
    } else {
      if (e.lv && !e.lv.some(v => v)) e.lv = null;
      e.n0 = new Float32Array(e.p.mesh.geometry.attributes.normal.array);
      rig.soft.push(e);
    }
  }

  function buildRig(side) {
    const sg = side === 'L' ? 1 : -1;
    const femP = sidePart('femur', side), tibP = sidePart('tibia', side), fibP = sidePart('fibula', side), patP = sidePart('patella', side);
    const calP = sidePart('calcaneus', side), m1P = sidePart('first_metatarsal_bone', side), m2P = sidePart('second_metatarsal_bone', side), m5P = sidePart('fifth_metatarsal_bone', side);
    if (!femP || !tibP || !fibP || !calP || !m1P || !m2P || !m5P) throw new Error('다리뼈가 없다');
    const fem = worldOf(femP), tib = worldOf(tibP), fib = worldOf(fibP);
    let ymax = -1e9, ymin = 1e9;
    for (let i = 1; i < fem.length; i += 3) { if (fem[i] > ymax) ymax = fem[i]; if (fem[i] < ymin) ymin = fem[i]; }
    // 고관절 중심: 대퇴골 위쪽에서 가장 안쪽으로 나온 곳(대퇴골두)에 공을 맞춘다
    let best = -1, bx = 1e9;
    for (let i = 0; i < fem.length; i += 3) if (fem[i + 1] > ymax - 0.08 && sg * fem[i] < bx) { bx = sg * fem[i]; best = i; }
    let hc = [fem[best] + sg * 0.023, fem[best + 1], fem[best + 2]], hr = 0.024;
    for (let it = 0; it < 5; it++) {
      const sel = [];
      for (let i = 0; i < fem.length; i += 3) {
        const dx = fem[i] - hc[0], dy = fem[i + 1] - hc[1], dz = fem[i + 2] - hc[2];
        if (Math.hypot(dx, dy, dz) < hr * 1.18 && (-sg * dx + 0.5 * dy) > -0.25 * hr) sel.push(fem[i], fem[i + 1], fem[i + 2]);
      }
      const fit = sel.length >= 30 ? sphereFit(sel) : null;
      if (!fit || !(fit.r > 0.015 && fit.r < 0.035)) break;
      hc = fit.c; hr = fit.r;
    }
    const hip = new THREE.Vector3(hc[0], hc[1], hc[2]);
    // 무릎 축: 대퇴골 아래 끝에서 가장 안쪽·바깥쪽으로 나온 두 점(위관절융기)을 잇는다
    let hi = -1, lo = -1, hx = -1e9, lx = 1e9;
    for (let i = 0; i < fem.length; i += 3) if (fem[i + 1] < ymin + 0.05) { if (fem[i] > hx) { hx = fem[i]; hi = i; } if (fem[i] < lx) { lx = fem[i]; lo = i; } }
    const eHi = new THREE.Vector3(fem[hi], fem[hi + 1], fem[hi + 2]), eLo = new THREE.Vector3(fem[lo], fem[lo + 1], fem[lo + 2]);
    const knee = eHi.clone().add(eLo).multiplyScalar(0.5);
    const kneeAxis = eHi.clone().sub(eLo).normalize();                  // +x 쪽을 향한다 → 양수 각도가 굴곡(종아리가 뒤로)
    // 발목 축: 안쪽 복사(경골 맨 아래)와 가쪽 복사(비골 맨 아래)를 잇는다
    let ti = 1, fi = 1;
    for (let i = 1; i < tib.length; i += 3) if (tib[i] < tib[ti]) ti = i;
    for (let i = 1; i < fib.length; i += 3) if (fib[i] < fib[fi]) fi = i;
    const mT = new THREE.Vector3(tib[ti - 1], tib[ti], tib[ti + 1]), mF = new THREE.Vector3(fib[fi - 1], fib[fi], fib[fi + 1]);
    const ankle = mT.clone().add(mF).multiplyScalar(0.5);
    const ankleAxis = (mT.x < mF.x ? mT.clone().sub(mF) : mF.clone().sub(mT)).normalize();   // −x 쪽 → 양수 각도가 배측굴곡(발끝이 위로)
    // 발: 뒤꿈치에서 둘째 발허리뼈 머리로 가는 쪽이 '앞'. 거골하 관절의 축은 앞·안쪽·위로 비스듬하다(수평에서 42°, 발의 긴축에서 안쪽으로 16°).
    const back = (x, y, z) => -z, front = (x, y, z) => z;
    const heel = endOf(worldOf(calP), back, 0.01), h1 = endOf(worldOf(m1P), front, 0.012), h2 = endOf(worldOf(m2P), front, 0.012), h5 = endOf(worldOf(m5P), front, 0.012);
    const fwd = h2.clone().sub(heel); fwd.y = 0; fwd.normalize();
    const med = fwd.clone().cross(AX_UP).multiplyScalar(sg);
    const subAxis = fwd.clone().multiplyScalar(Math.cos(42 * DEG) * Math.cos(16 * DEG)).addScaledVector(med, Math.cos(42 * DEG) * Math.sin(16 * DEG)).addScaledVector(AX_UP, Math.sin(42 * DEG)).normalize();
    const subC = ankle.clone(); subC.y -= 0.012;
    // 발가락 관절(중족지절): 첫째와 다섯째 발허리뼈 머리를 잇는 축. −x 쪽을 향하게 → 양수 각도가 신전(발끝이 위로)
    const mtpAxis = h1.clone().sub(h5); if (mtpAxis.x > 0) mtpAxis.negate(); mtpAxis.normalize();
    const mtpC = h1.clone().add(h5).multiplyScalar(0.5);
    const rig = {
      kind: 'leg', side, sg, nj: 5, ball: 0, keys: LEG_KEYS, wBall: [0, 0, 0, 0, 0], lvBall: 0, P: null,
      jc: [hip, knee, ankle, subC, mtpC], jax: [new THREE.Vector3(1, 0, 0), kneeAxis.clone(), ankleAxis, new THREE.Vector3(1, 0, 0), mtpAxis], jang: [0, 0, 0, 0, 0], live: [0, 0, 0, 0, 0],
      hip, headR: hr, knee, kneeAxis, ankle, ankleAxis, subC, subAxis, mtpC, mtpAxis, heel, fwd,
      long: knee.clone().sub(hip).normalize(), shank: ankle.clone().sub(knee).normalize(), toe: new THREE.Vector3(),
      rigid: [], soft: [], all: [], units: [], sig: '', comboList: [], mats: null,
      T: [0, 1, 2, 3, 4].map(() => new Float32Array(12 * (MQ + 1))), TL: new Float32Array(12 * (MQ + 1)),
      tmp: new Float32Array(12), tmp2: new Float32Array(12), tmp3: new Float32Array(12),
      footPts: null, toePts: null, footCombo: 0, toeCombo: 0
    };
    // 오금(무릎 뒤)은 굽히면 안쪽으로 접히는 곳이다. 뼈까지의 거리만으로 나누면 좁은 띠에서 한꺼번에 꺾여
    // 종아리 쪽과 허벅지 쪽이 서로 파고든다. 그래서 무릎 축 뒤쪽에서는 축에서 본 각도에 따라 고르게 나눠 돌려
    // 부채처럼 접히게 한다. 보이는 모양에만 쓰고, 길이를 잴 때는 뼈에 붙은 자리 그대로 둔다.
    const kDown = ankle.clone().sub(knee);
    kDown.addScaledVector(kneeAxis, -kDown.dot(kneeAxis)).normalize();
    const kBack = kneeAxis.clone().cross(kDown);
    // 묶음 = [고관절, 무릎, 발목, 거골하, 발가락 비율, 고관절을 곧게 옮기는 정도]
    const combo5 = comboMaker(rig), QQ = [0, 0, 0, 0, 0];
    const comboId = (a, b, c, d, e, m) => { QQ[0] = a; QQ[1] = b; QQ[2] = c; QQ[3] = d; QQ[4] = e; return combo5(QQ, m); };
    comboId(0, 0, 0, 0, 0, 0);
    const SEG = {
      FE: comboId(MQ, 0, 0, 0, 0, 0), PA: comboId(MQ, Math.round(PATELLA_FOLLOW * MQ), 0, 0, 0, 0), SH: comboId(MQ, MQ, 0, 0, 0, 0),
      TA: comboId(MQ, MQ, MQ, 0, 0, 0), FT: comboId(MQ, MQ, MQ, MQ, 0, 0), PH: comboId(MQ, MQ, MQ, MQ, MQ, 0)
    };
    rig.footCombo = SEG.FT; rig.toeCombo = SEG.PH;

    // 뼈: 마디마다 통째로. 거리 재기에 쓸 뼈 묶음도 함께 모은다. 거골은 발목만 따르고, 발가락뼈는 발가락 관절까지 따른다.
    const G = { TR: [], FE: [femP], PA: patP ? [patP] : [], SH: [tibP, fibP], FT: [], PH: [] };
    const box = new THREE.Box3();
    const foot = [];
    for (const p of partList) {
      if (!p.mesh || p.def.c !== 'b') continue;
      const rg = p.def.rg;
      if (rg === 'pelvis' || rg === 'spine') { G.TR.push(p); continue; }
      if (p.side !== side) continue;
      let seg = '';
      if (p === femP) seg = 'FE'; else if (p === patP) seg = 'PA'; else if (rg === 'leg') seg = 'SH';
      else if (rg === 'foot') { seg = p.def.k === 'talus' ? 'TA' : (/phalanx/.test(p.def.k) ? 'PH' : 'FT'); (seg === 'PH' ? G.PH : G.FT).push(p); foot.push([p, seg]); }
      if (!seg) continue;
      rig.rigid.push({ p, combo: SEG[seg], lv: 0, box0: p.box.clone() });
      box.union(p.box);
    }
    // 발의 맨 앞·뒤·아래 점들: 손잡이 자리와 바닥 높이를 잡는 데 쓴다 (발가락뼈의 것은 따로)
    const fp = [], tp = [];
    let toeZ = -1e9;
    for (const [p, seg] of foot) {
      if (seg === 'TA') continue;
      const v = worldOf(p), dst = seg === 'PH' ? tp : fp;
      let a = 0, b = 0, c = 0;
      for (let i = 0; i < v.length; i += 3) { if (v[i + 1] < v[a + 1]) a = i; if (v[i + 2] > v[b + 2]) b = i; if (v[i + 2] < v[c + 2]) c = i; }
      for (const i of [a, b, c]) dst.push(v[i], v[i + 1], v[i + 2]);
      if (v[b + 2] > toeZ) { toeZ = v[b + 2]; rig.toe.set(v[b], v[b + 1], v[b + 2]); }
    }
    rig.footPts = new Float32Array(fp); rig.toePts = new Float32Array(tp);

    // 근육·힘줄·인대: 이 다리에 있는 것
    const cand = [];
    for (const p of partList) {
      if (!p.mesh || p.side !== side || p.def.c === 'b' || !(p.def.rg in LEG_INDEX)) continue;
      cand.push(p); box.union(p.box);
    }
    const g = fieldGrid(box);
    const F = { TR: distField(g, G.TR), FE: distField(g, G.FE), PA: distField(g, G.PA), SH: distField(g, G.SH), FT: distField(g, G.FT), PH: distField(g, G.PH) };
    rig.grid = g;

    for (const p of cand) {
      const J = jointsOf(p);
      const l0 = localCopy(p), c = p.mesh.position, n = l0.length / 3;
      const w = new Float32Array(n * 5), combo = new Uint32Array(n);
      // 대요근은 요추에서 시작한다: 몸통을 굽히면 그쪽 끝이 척추를 따라가야 한다
      const lv = AX.ready && J.def.k === 'psoas_major' ? new Uint16Array(n) : null;
      for (let i = 0, j = 0; i < n; i++, j += 3) {
        const x = l0[j] + c.x, y = l0[j + 1] + c.y, z = l0[j + 2] + c.z, o = i * 5;
        let wh = J.ri >= 1 ? 1 : 0, wk = J.ri >= 2 ? 1 : 0, wa = J.ri >= 3 ? 1 : 0, wm = 0, straight = 0;
        if (J.hip) {
          wh = follow(fieldAt(F.TR, g, x, y, z), fieldAt(F.FE, g, x, y, z));
          straight = LBS_TEST !== undefined ? +LBS_TEST : smooth(-0.02, 0.03, z - hip.z);
        }
        let seen = wk;                                             // 화면에서 무릎을 따라 도는 비율
        if (J.knee) {
          const dF = fieldAt(F.FE, g, x, y, z), dS = fieldAt(F.SH, g, x, y, z), dP = fieldAt(F.PA, g, x, y, z);
          wk = follow(dF, dS);
          // 슬개골이 다른 뼈보다 훨씬 가까운 곳은 슬개골을 따른다
          const near = (1 - smooth(0.3, 0.7, dP / (dP + Math.min(dF, dS) + 1e-6))) * (1 - smooth(0.02, 0.05, dP));
          wk += (PATELLA_FOLLOW - wk) * near;
          seen = wk;
          const ox = x - knee.x, oy = y - knee.y, oz = z - knee.z, bk = ox * kBack.x + oy * kBack.y + oz * kBack.z;
          if (bk > 0.004) {
            const fan = clamp((Math.atan2(ox * kDown.x + oy * kDown.y + oz * kDown.z, bk) + FAN) / (2 * FAN), 0, 1);
            seen += (fan - seen) * smooth(0.004, 0.024, bk);
          }
        }
        if (J.ankle || J.ri >= 3) {
          const dT = fieldAt(F.FT, g, x, y, z), dH = fieldAt(F.PH, g, x, y, z);
          if (J.ankle) wa = follow(fieldAt(F.SH, g, x, y, z), Math.min(dT, dH));
          wm = Math.min(wa, follow(dT, dH));                       // 발가락뼈 가까이는 발가락을 따른다
        }
        w[o] = wh; w[o + 1] = wk; w[o + 2] = wa; w[o + 3] = wa; w[o + 4] = wm;
        const qa = Math.round(wa * MQ);
        combo[i] = comboId(Math.round(wh * MQ), Math.round(seen * MQ), qa, qa, Math.round(wm * MQ), Math.round(straight * MB));
        if (lv) lv[i] = axIdx(axEff(x, y, z) * (1 - wh) + AX.y0 * wh);
      }
      fileEntry(rig, { p, J, l0, w, combo, lv, n, box0: p.box.clone(), n0: null });
    }
    rig.mats = new Float32Array(12 * (rig.comboList.length / (rig.nj + 1)));
    return rig;
  }
  // ── 팔 뼈대 ──
  // 관절 여섯: 흉쇄관절 → 견쇄관절 → 어깨 관절 → 팔꿈치 → 요척관절(회내·회외) → 손목.
  // 앞의 둘은 팔을 올리는 만큼 저절로 따라 돌고, 견갑골을 따로 움직일 때도 쓴다(setArmAngles). 손가락은 손과 한 덩어리다.
  const ARM_LEVEL = { T: 0, C: 1, S: 2, H: 3, F: 4 };               // 몸통 · 쇄골 · 견갑골 · 상완골 · 아래팔과 손
  // 근육이 붙거나 타고 가는 뼈 (몸쪽 → 먼쪽). 적지 않은 것은 있는 자리(ARM_REGION)의 뼈를 따른다.
  const ARM_ATTACH = {
    clavicular_part_of_pectoralis_major: 'CH', sternocostal_part_of_pectoralis_major: 'TH', abdominal_part_of_pectoralis_major: 'TH',
    pectoralis_minor: 'TS', serratus_anterior: 'TS', subclavius: 'TC', sternocleidomastoid: 'TC', omohyoid: 'TS',
    descending_part_of_trapezius: 'TCS', transverse_part_of_trapezius: 'TS', ascending_part_of_trapezius: 'TS',
    latissimus_dorsi: 'TSH', rhomboid_major: 'TS', rhomboid_minor: 'TS', levator_scapulae: 'TS',
    clavicular_part_of_deltoid: 'CH', acromial_part_of_deltoid: 'SH', spinal_part_of_deltoid: 'SH',
    supraspinatus: 'SH', infraspinatus_muscle: 'SH', teres_minor: 'SH', teres_major: 'SH', subscapularis: 'SH', coracobrachialis: 'SH',
    long_head_of_biceps_brachii: 'SHF', short_head_of_biceps_brachii: 'SHF', long_head_of_triceps_brachii: 'SHF',
    brachialis: 'HF', lateral_head_of_triceps_brachii: 'HF', medial_head_of_triceps_brachii: 'HF', anconeus: 'HF',
    brachioradialis: 'HF', humeral_head_of_pronator_teres: 'HF', extensor_carpi_radialis_longus: 'HF', extensor_carpi_radialis_brevis: 'HF',
    flexor_carpi_radialis: 'HF', palmaris_longus: 'HF', humeral_head_of_flexor_carpi_ulnaris: 'HF', humeroulnar_head_of_flexor_digitorum_superficialis: 'HF',
    extensor_digitorum: 'HF', extensor_digiti_minimi: 'HF', humeral_head_of_extensor_carpi_ulnaris: 'HF'
  };
  const ARM_REGION = { shoulder: 'SH', arm: 'HF', forearm: 'F', hand: 'F' };
  // 제 모양이 닿는 곳(정지)까지 이어지지 않는 근육은, 이어지는 근육·힘줄의 선을 뒤에 붙여서 잰다
  const ARM_CHAIN = { short_head_of_biceps_brachii: 'long_head_of_biceps_brachii' };
  // 가슴·등에서 팔로 펴지는 넓은 근육: 어깨에서 돌려서 옮기지 않고 곧게 옮긴다
  const ARM_STRAIGHT = { sternocostal_part_of_pectoralis_major: 1, abdominal_part_of_pectoralis_major: 1, clavicular_part_of_pectoralis_major: 1, latissimus_dorsi: 1 };
  // 아래팔을 엎칠 때: 보통은 팔꿈치에서 손목으로 갈수록 더 따라 돈다(비틀림). 요골과 척골을 잇는 것은 가까운 뼈를 따른다.
  const PRON_BY_BONE = { pronator_quadratus: 1, supinator: 1, interosseous_membrane_of_forearm: 1 };
  function armAttach(p) {
    const base = parts.get(p.id.replace(/t\d+$/, ''));
    const d = base ? base.def : p.def;
    return { def: d, B: ARM_ATTACH[d.k] || ARM_REGION[d.rg] || '' };
  }
  function buildArm(side) {
    const sg = side === 'L' ? 1 : -1;
    const claP = sidePart('clavicle', side), scaP = sidePart('scapula', side), humP = sidePart('humerus', side), radP = sidePart('radius', side), ulnP = sidePart('ulna', side);
    const lunP = sidePart('lunate', side), capP = sidePart('capitate', side), mc3P = sidePart('third_metacarpal_bone', side), tipP = sidePart('distal_phalanx_of_middle_finger', side);
    if (!claP || !scaP || !humP || !radP || !ulnP || !lunP || !capP || !mc3P) throw new Error('팔뼈가 없다');
    const cla = worldOf(claP), sca = worldOf(scaP), hum = worldOf(humP), rad = worldOf(radP), uln = worldOf(ulnP);
    const at = (v, i) => new THREE.Vector3(v[i], v[i + 1], v[i + 2]);
    // 점수(f)가 가장 큰 꼭짓점의 자리
    const far = (v, f) => { let b = 0, bv = -1e9; for (let i = 0; i < v.length; i += 3) { const s = f(v[i], v[i + 1], v[i + 2]); if (s > bv) { bv = s; b = i; } } return b; };
    const ymax = hum[far(hum, (x, y) => y) + 1], ymin = hum[far(hum, (x, y) => -y) + 1];
    // 어깨 관절 중심: 상완골 위쪽에서 가장 안쪽으로 나온 곳(상완골두)에 공을 맞춘다
    const top = far(hum, (x, y) => (y > ymax - 0.06 ? -sg * x : -1e9));
    let hc = [hum[top] + sg * 0.022, hum[top + 1], hum[top + 2]], hr = 0.023;
    for (let it = 0; it < 5; it++) {
      const sel = [];
      for (let i = 0; i < hum.length; i += 3) {
        const dx = hum[i] - hc[0], dy = hum[i + 1] - hc[1], dz = hum[i + 2] - hc[2];
        if (Math.hypot(dx, dy, dz) < hr * 1.18 && (-sg * dx + 0.5 * dy) > -0.25 * hr) sel.push(hum[i], hum[i + 1], hum[i + 2]);
      }
      const fit = sel.length >= 30 ? sphereFit(sel) : null;
      if (!fit || !(fit.r > 0.014 && fit.r < 0.034)) break;
      hc = fit.c; hr = fit.r;
    }
    const gh = new THREE.Vector3(hc[0], hc[1], hc[2]);
    // 팔꿈치 축: 상완골 아래 끝에서 가장 안쪽·바깥쪽으로 나온 두 점(내측·외측 상과)을 잇는다
    const eHi = at(hum, far(hum, (x, y) => (y < ymin + 0.04 ? x : -1e9))), eLo = at(hum, far(hum, (x, y) => (y < ymin + 0.04 ? -x : -1e9)));
    const elbowAxis = eLo.clone().sub(eHi).normalize();             // −x 쪽을 향한다 → 양수 각도가 굴곡(아래팔이 앞으로)
    // 중심은 그 바로 아래 관절면(활차·소두)의 가운데
    const elbow = new THREE.Vector3();
    let cn = 0;
    for (let i = 0; i < hum.length; i += 3) if (hum[i + 1] < ymin + 0.022) { elbow.x += hum[i]; elbow.y += hum[i + 1]; elbow.z += hum[i + 2]; cn++; }
    elbow.multiplyScalar(1 / cn);
    // 손목: 요골과 척골 맨 아래 끝의 가운데
    const wrist = at(rad, far(rad, (x, y) => -y)).add(at(uln, far(uln, (x, y) => -y))).multiplyScalar(0.5);
    // 요골·척골의 아래 끝과 요골 머리 (끝 가까운 꼭짓점들의 가운데)
    const down = (x, y) => -y, up = (x, y) => y;
    const radBot = endOf(rad, down, 0.008), ulnBot = endOf(uln, down, 0.008), radTop = endOf(rad, up, 0.01);
    // 회내·회외 축: 요골 머리의 가운데 → 척골 아래 끝. 요골이 이 축 둘레로 척골을 감아 돈다.
    const pronAxis = ulnBot.clone().sub(radTop).normalize();
    // 손목 중심: 월상골과 유두골 사이(유두골 머리 언저리). 굴곡 축은 요골·척골 아래 끝을 잇는 방향(−x 쪽 → 양수 각도가 굴곡), 편위 축은 손바닥이 보는 방향.
    const wristC = unionBox([lunP]).getCenter(new THREE.Vector3()).lerp(unionBox([capP]).getCenter(new THREE.Vector3()), 0.4);
    const fore = wristC.clone().sub(elbow), foreLen = fore.length();
    fore.multiplyScalar(1 / foreLen);
    const wfAxis = radBot.clone().sub(ulnBot);
    wfAxis.addScaledVector(fore, -wfAxis.dot(fore)); if (wfAxis.x > 0) wfAxis.negate(); wfAxis.normalize();
    const palmN = wfAxis.clone().cross(fore).normalize();
    // 손: 쥐는 자리(셋째 손허리뼈 앞, 손바닥 쪽으로 봉 굵기만큼)와 손끝
    const mc3 = worldOf(mc3P), knuckle = endOf(mc3, down, 0.006);
    const grip = unionBox([mc3P]).getCenter(new THREE.Vector3()).lerp(knuckle, 0.55).addScaledVector(palmN, 0.024);
    const tip = tipP ? endOf(worldOf(tipP), down, 0.004) : knuckle.clone();
    // 쇄골의 양 끝: 흉쇄관절(안쪽 끝)과 견쇄관절(바깥쪽 끝)
    const sc = at(cla, far(cla, x => -sg * x)), ac = at(cla, far(cla, x => sg * x));
    // 견갑골: 가운데와, 넓적한 면에 수직인 방향(앞쪽을 향하게)
    const scapC = new THREE.Vector3(), ns = sca.length / 3;
    for (let i = 0; i < sca.length; i += 3) { scapC.x += sca[i]; scapC.y += sca[i + 1]; scapC.z += sca[i + 2]; }
    scapC.multiplyScalar(1 / ns);
    let cxx = 0, cxy = 0, cxz = 0, cyy = 0, cyz = 0, czz = 0;
    for (let i = 0; i < sca.length; i += 3) {
      const x = sca[i] - scapC.x, y = sca[i + 1] - scapC.y, z = sca[i + 2] - scapC.z;
      cxx += x * x; cxy += x * y; cxz += x * z; cyy += y * y; cyz += y * z; czz += z * z;
    }
    let vx = 0.3, vy = 0.2, vz = 1;
    const tr = cxx + cyy + czz;                                     // 가장 얇은 방향 = (대각합 − 공분산)에서 가장 큰 방향
    for (let it = 0; it < 80; it++) {
      const ax = (tr - cxx) * vx - cxy * vy - cxz * vz, ay = -cxy * vx + (tr - cyy) * vy - cyz * vz, az = -cxz * vx - cyz * vy + (tr - czz) * vz;
      const l = Math.hypot(ax, ay, az) || 1;
      vx = ax / l; vy = ay / l; vz = az / l;
    }
    if (vz < 0) { vx = -vx; vy = -vy; vz = -vz; }
    const scapN = new THREE.Vector3(vx, vy, vz);
    // 모형의 기본 자세에서 팔꿈치가 굽어 있는 각도
    VA.copy(gh).sub(elbow); VA.addScaledVector(elbowAxis, -VA.dot(elbowAxis));
    VB.copy(wrist).sub(elbow); VB.addScaledVector(elbowAxis, -VB.dot(elbowAxis));
    const ef0 = 180 - VA.angleTo(VB) / DEG;
    // 이 팔이 달린 척추 높이: 흉쇄관절이 있는 곳
    const girdle = AX.ready ? axIdx(sc.y) : 0;
    const rig = {
      kind: 'arm', side, sg, nj: 6, ball: 2, keys: ARM_KEYS, wBall: [1, 1, 0, 0, 0, 0], lvBall: girdle, girdle, P: null,
      jc: [sc, ac, gh, elbow, radTop, wristC],
      jax: [new THREE.Vector3(1, 0, 0), new THREE.Vector3(1, 0, 0), new THREE.Vector3(1, 0, 0), elbowAxis, pronAxis, new THREE.Vector3(1, 0, 0)], jang: [0, 0, 0, 0, 0, 0], live: [0, 0, 0, 0, 0, 0],
      sc, ac, gh, headR: hr, elbow, elbowAxis, wrist, wristC, pronAxis, pronC: radTop, wfAxis, palmN, fore, grip, knuckle, tip,
      long: elbow.clone().sub(gh).normalize(), scapC, scapN, ef0,
      rigid: [], soft: [], all: [], units: [], sig: '', comboList: [], mats: null,
      T: [0, 1, 2, 3, 4, 5].map(() => new Float32Array(12 * (MQ + 1))), TL: new Float32Array(12 * (MQ + 1)),
      tmp: new Float32Array(12), tmp2: new Float32Array(12), tmp3: new Float32Array(12)
    };
    const comboOf = comboMaker(rig), Q6 = [0, 0, 0, 0, 0, 0];
    const cid = (a, b, c, d, e, f, m) => { Q6[0] = a; Q6[1] = b; Q6[2] = c; Q6[3] = d; Q6[4] = e; Q6[5] = f; return comboOf(Q6, m); };
    cid(0, 0, 0, 0, 0, 0, 0);
    const SEG = {
      C: cid(MQ, 0, 0, 0, 0, 0, 0), S: cid(MQ, MQ, 0, 0, 0, 0, 0), H: cid(MQ, MQ, MQ, 0, 0, 0, 0),
      U: cid(MQ, MQ, MQ, MQ, 0, 0, 0), R: cid(MQ, MQ, MQ, MQ, MQ, 0, 0), W: cid(MQ, MQ, MQ, MQ, MQ, MQ, 0)
    };
    rig.handCombo = SEG.W;

    // 뼈: 마디마다 통째로. 거리 재기에 쓸 뼈 묶음도 함께 모은다
    const G = { T: [], C: [claP], S: [scaP], H: [humP], F: [], U: [ulnP], R: [radP], W: [] };
    const box = new THREE.Box3();
    for (const p of partList) {
      if (!p.mesh || p.def.c !== 'b') continue;
      const rg = p.def.rg;
      if (p === claP || p === scaP || p === humP) { rig.rigid.push({ p, combo: SEG[p === claP ? 'C' : (p === scaP ? 'S' : 'H')], lv: girdle, box0: p.box.clone() }); box.union(p.box); continue; }
      if (rg === 'forearm' || rg === 'hand') {
        if (p.side === side) {
          G.F.push(p); if (rg === 'hand') G.W.push(p);
          rig.rigid.push({ p, combo: SEG[rg === 'hand' ? 'W' : (p === ulnP ? 'U' : 'R')], lv: girdle, box0: p.box.clone() }); box.union(p.box);
        }
        continue;
      }
      if (rg === 'chest' || rg === 'spine' || rg === 'pelvis' || rg === 'head' || rg === 'neck') G.T.push(p);
    }
    // 근육·힘줄·인대: 이 팔과 어깨에 있는 것
    const cand = [];
    for (const p of partList) {
      if (!p.mesh || p.side !== side || p.def.c === 'b') continue;
      const J = armAttach(p);
      if (!J.B) continue;
      cand.push({ p, J }); box.union(p.box);
    }
    const g = fieldGrid(box);
    const F = [distField(g, G.T), distField(g, G.C), distField(g, G.S), distField(g, G.H), distField(g, G.F)];
    const FU = distField(g, G.U), FR = distField(g, G.R), FW = distField(g, G.W);
    rig.grid = g;
    // 팔오금(팔꿈치 앞)은 굽히면 안쪽으로 접히는 곳이다: 무릎 뒤와 같은 방식으로, 축에서 본 각도에 따라 부채처럼 나눠 접는다
    const dn = wrist.clone().sub(elbow);
    dn.addScaledVector(elbowAxis, -dn.dot(elbowAxis)).normalize();
    const fold = elbowAxis.clone().cross(dn);
    // 붙는 뼈 → 관절마다 [몸쪽에 있는 뼈 층, 먼쪽에 있는 뼈 층]. 관절 k는 층 k 이하와 k+1 이상 사이에 있다.
    const plans = new Map();
    const planOf = B => {
      let pl = plans.get(B);
      if (!pl) { const lv = B.split('').map(ch => ARM_LEVEL[ch]); pl = [0, 1, 2, 3].map(k => [lv.filter(l => l <= k), lv.filter(l => l > k)]); plans.set(B, pl); }
      return pl;
    };
    const D5 = [0, 0, 0, 0, 0], yG = AX.ready ? AX.y0 + girdle * AX.dy : 0;
    for (const { p, J } of cand) {
      const pl = planOf(J.B), straight = ARM_STRAIGHT[J.def.k] ? MB : 0, bendsElbow = pl[3][0].length > 0 && pl[3][1].length > 0;
      const byBone = !!PRON_BY_BONE[J.def.k];
      const l0 = localCopy(p), c = p.mesh.position, n = l0.length / 3;
      const w = new Float32Array(n * 6), combo = new Uint32Array(n), lv = AX.ready ? new Uint16Array(n) : null;
      for (let i = 0, j = 0; i < n; i++, j += 3) {
        const x = l0[j] + c.x, y = l0[j + 1] + c.y, z = l0[j + 2] + c.z, o = i * 6;
        for (let l = 0; l < 5; l++) D5[l] = fieldAt(F[l], g, x, y, z);
        for (let k = 0; k < 4; k++) {
          const pr = pl[k][0], di = pl[k][1];
          let v = 1;
          if (!di.length) v = 0;
          else if (pr.length) {
            let a = 9, b = 9;
            for (const l of pr) if (D5[l] < a) a = D5[l];
            for (const l of di) if (D5[l] < b) b = D5[l];
            v = follow(a, b);
          }
          w[o + k] = v;
        }
        const w3 = w[o + 3];
        let seen = w3;                                             // 화면에서 팔꿈치를 따라 도는 비율
        if (bendsElbow) {
          const ox = x - elbow.x, oy = y - elbow.y, oz = z - elbow.z, fr = ox * fold.x + oy * fold.y + oz * fold.z;
          if (fr > 0.004) {
            const fan = clamp((Math.atan2(ox * dn.x + oy * dn.y + oz * dn.z, fr) + FAN) / (2 * FAN), 0, 1);
            seen += (fan - seen) * smooth(0.004, 0.024, fr);
          }
        }
        // 회내: 아래팔에 있는 것만. 뼈에 바짝 붙은 점은 그 뼈(요골이면 다 돌고, 척골이면 안 돈다)를 따르고,
        // 뼈에서 떨어진 점은 팔꿈치에서 손목으로 갈수록 더 따라 돈다. 손목: 아래팔 뼈와 손뼈 가운데 가까운 쪽
        let w4 = 0, w5 = 0;
        if (w3 > 0) {
          const dU = fieldAt(FU, g, x, y, z), dR = fieldAt(FR, g, x, y, z);
          const s = ((x - elbow.x) * fore.x + (y - elbow.y) * fore.y + (z - elbow.z) * fore.z) / foreLen;
          const near = follow(dU, dR), tw = smooth(0.06, 0.94, s);
          w4 = w3 * (byBone ? near : tw + (near - tw) * (1 - smooth(0.008, 0.03, Math.min(dU, dR))));
          w5 = Math.min(w3, follow(Math.min(dU, dR), fieldAt(FW, g, x, y, z)));
          if (w5 > w4) w4 = w5;                                    // 손을 따르는 점은 요골도 다 따른다
        }
        w[o + 4] = w4; w[o + 5] = w5;
        combo[i] = cid(Math.round(w[o] * MQ), Math.round(w[o + 1] * MQ), Math.round(w[o + 2] * MQ), Math.round(seen * MQ), Math.round(w4 * MQ), Math.round(w5 * MQ), straight);
        // 몸통에 붙은 쪽은 그 높이의 척추를, 팔에 붙은 쪽은 팔이 달린 높이를 따른다
        if (lv) lv[i] = axIdx(axEff(x, y, z) * (1 - w[o]) + yG * w[o]);
      }
      fileEntry(rig, { p, J, B: J.B, l0, w, combo, lv, n, box0: p.box.clone(), n0: null });
    }
    rig.mats = new Float32Array(12 * (rig.comboList.length / (rig.nj + 1)));
    return rig;
  }

  // ── 근육 가운데를 따라가는 선 ── (nj: 그 뼈대의 관절 수. 꼭짓점마다 관절 수만큼 비율이 있다.
  //    ns: 몸쪽·먼쪽을 가릴 때 더하는 관절 수 — 다리는 고관절·무릎·발목, 팔은 흉쇄·견쇄·어깨·팔꿈치까지)
  function centreline(list, nj, ns) {
    let n = 0;
    for (const e of list) n += e.n;
    if (n < 8) return null;
    const wsum = (e, i) => { let s = 0; for (let k = 0, o = i * nj; k < (ns || nj); k++) s += e.w[o + k]; return s; };
    let mx = 0, my = 0, mz = 0, smin = 9, smax = -9;
    for (const e of list) {
      const c = e.p.mesh.position;
      for (let i = 0, j = 0; i < e.n; i++, j += 3) {
        mx += e.l0[j] + c.x; my += e.l0[j + 1] + c.y; mz += e.l0[j + 2] + c.z;
        const s = wsum(e, i);
        if (s < smin) smin = s; if (s > smax) smax = s;
      }
    }
    mx /= n; my /= n; mz /= n;
    let cxx = 0, cxy = 0, cxz = 0, cyy = 0, cyz = 0, czz = 0;
    for (const e of list) {
      const c = e.p.mesh.position;
      for (let j = 0; j < e.l0.length; j += 3) {
        const x = e.l0[j] + c.x - mx, y = e.l0[j + 1] + c.y - my, z = e.l0[j + 2] + c.z - mz;
        cxx += x * x; cxy += x * y; cxz += x * z; cyy += y * y; cyz += y * z; czz += z * z;
      }
    }
    // 가장 긴 방향
    let vx = 0.2, vy = 1, vz = 0.3;
    for (let it = 0; it < 48; it++) {
      const ax = cxx * vx + cxy * vy + cxz * vz, ay = cxy * vx + cyy * vy + cyz * vz, az = cxz * vx + cyz * vy + czz * vz;
      const l = Math.hypot(ax, ay, az) || 1;
      vx = ax / l; vy = ay / l; vz = az / l;
    }
    const l1 = vx * (cxx * vx + cxy * vy + cxz * vz) + vy * (cxy * vx + cyy * vy + cyz * vz) + vz * (cxz * vx + cyz * vy + czz * vz);
    const range = smax - smin;
    if (l1 < 3 * (cxx + cyy + czz - l1) && range > 0.5) {
      // 넓적한 근육은 긴 방향이 섬유 방향과 다를 수 있다: 몸쪽 뼈에 붙은 꼭짓점들의 가운데 → 먼쪽 뼈에 붙은 꼭짓점들의 가운데
      let px = 0, py = 0, pz = 0, pn = 0, dx = 0, dy = 0, dz = 0, dn = 0;
      for (const e of list) {
        const c = e.p.mesh.position;
        for (let i = 0, j = 0; i < e.n; i++, j += 3) {
          const s = wsum(e, i);
          if (s <= smin + 0.15 * range) { px += e.l0[j] + c.x; py += e.l0[j + 1] + c.y; pz += e.l0[j + 2] + c.z; pn++; }
          else if (s >= smax - 0.15 * range) { dx += e.l0[j] + c.x; dy += e.l0[j + 1] + c.y; dz += e.l0[j + 2] + c.z; dn++; }
        }
      }
      if (pn && dn) {
        const ax = dx / dn - px / pn, ay = dy / dn - py / pn, az = dz / dn - pz / pn, l = Math.hypot(ax, ay, az);
        if (l > 0.01) { vx = ax / l; vy = ay / l; vz = az / l; }
      }
    }
    // 몸쪽에서 먼쪽으로 가도록 방향을 맞춘다
    let tmin = 1e9, tmax = -1e9, corr = 0;
    for (const e of list) {
      const c = e.p.mesh.position;
      for (let i = 0, j = 0; i < e.n; i++, j += 3) {
        const t = (e.l0[j] + c.x - mx) * vx + (e.l0[j + 1] + c.y - my) * vy + (e.l0[j + 2] + c.z - mz) * vz;
        if (t < tmin) tmin = t; if (t > tmax) tmax = t;
        corr += t * (wsum(e, i) - smin);
      }
    }
    let flip = range > 0.2 ? corr < 0 : vy > 0;
    // (corr는 t의 평균이 0이라 σ와 t가 같은 방향으로 커지는지를 말해 준다)
    if (flip) { vx = -vx; vy = -vy; vz = -vz; const a = -tmax; tmax = -tmin; tmin = a; }
    const nb = clamp(Math.round((tmax - tmin) / 0.012), 4, 60);
    const acc = new Float64Array(nb * 4), accW = new Float64Array(nb * nj);
    for (const e of list) {
      const c = e.p.mesh.position;
      for (let i = 0, j = 0; i < e.n; i++, j += 3) {
        const x = e.l0[j] + c.x, y = e.l0[j + 1] + c.y, z = e.l0[j + 2] + c.z;
        const t = (x - mx) * vx + (y - my) * vy + (z - mz) * vz;
        const b = Math.min(nb - 1, Math.floor((t - tmin) / (tmax - tmin + 1e-9) * nb));
        acc[b * 4] += x; acc[b * 4 + 1] += y; acc[b * 4 + 2] += z; acc[b * 4 + 3]++;
        for (let k = 0; k < nj; k++) accW[b * nj + k] += e.w[i * nj + k];
      }
    }
    const pts = [], w = [];
    for (let b = 0; b < nb; b++) {
      const k = acc[b * 4 + 3];
      if (k < 1) continue;
      pts.push(acc[b * 4] / k, acc[b * 4 + 1] / k, acc[b * 4 + 2] / k);
      for (let q = 0; q < nj; q++) w.push(accW[b * nj + q] / k);
    }
    return pts.length >= 6 ? { pts, w, st: nj } : null;
  }
  // 근육 선 뒤에 힘줄 선을 잇는다. 힘줄 선에서 근육 끝보다 위에 있는 부분은 버린다(겹쳐 재지 않게).
  function joinLines(a, b) {
    const n = a.pts.length, m = b.pts.length, st = a.st;
    const dx = b.pts[m - 3] - b.pts[0], dy = b.pts[m - 2] - b.pts[1], dz = b.pts[m - 1] - b.pts[2], l = Math.hypot(dx, dy, dz) || 1;
    const s0 = ((a.pts[n - 3] - b.pts[0]) * dx + (a.pts[n - 2] - b.pts[1]) * dy + (a.pts[n - 1] - b.pts[2]) * dz) / l;
    const pts = a.pts.slice(), w = a.w.slice();
    let added = 0;
    for (let i = 0; i < m; i += 3) {
      const s = ((b.pts[i] - b.pts[0]) * dx + (b.pts[i + 1] - b.pts[1]) * dy + (b.pts[i + 2] - b.pts[2]) * dz) / l;
      if (s > s0 + 0.004 || i === m - 3 && !added) { pts.push(b.pts[i], b.pts[i + 1], b.pts[i + 2]); for (let k = 0, o = i / 3 * st; k < st; k++) w.push(b.w[o + k]); added++; }
    }
    return { pts, w, st };
  }
  // 고관절을 넘는 구간의 길이. a·b는 고관절 중심에서 본 두 점.
  // 좌우 방향 원기둥(반지름 R)을 뚫지 않는 가장 짧은 길이며, 해부학 자세에서 지나던 쪽(앞 또는 뒤)으로만 돈다:
  // 옆에서 본 각도(psi)를 해부학 자세의 값(u.psi0)에서 이어지게 잡아서, 반 바퀴를 넘으면 원기둥을 감은 만큼 길어진다.
  function hipWrap(u, ax, ay, az, bx, by, bz, first) {
    const ra = Math.hypot(ay, az), rb = Math.hypot(by, bz);
    // 원기둥은 대퇴골두가 있는 폭에서만 막는다: 관절 옆(바깥·안쪽)으로 비켜 지나가는 근육은 감기지 않는다
    const dy = by - ay, dz = bz - az, t = clamp(-(ay * dy + az * dz) / (dy * dy + dz * dz + 1e-12), 0, 1);
    const R = Math.min(u.R * (1 - smooth(0.8 * u.R, 1.6 * u.R, Math.abs(ax + t * (bx - ax)))), 0.92 * ra, 0.92 * rb);
    let psi = Math.atan2(by, bz) - Math.atan2(ay, az);
    psi -= 2 * Math.PI * Math.round(psi / (2 * Math.PI));
    if (first) u.psi0 = psi; else psi = u.psi0 + (psi - u.psi0) - 2 * Math.PI * Math.round((psi - u.psi0) / (2 * Math.PI));
    const sweep = Math.abs(psi), ta = Math.acos(Math.min(1, R / (ra + 1e-9))), tb = Math.acos(Math.min(1, R / (rb + 1e-9)));
    const flat = sweep <= ta + tb ? Math.hypot(by - ay, bz - az)
      : Math.sqrt(Math.max(0, ra * ra - R * R)) + Math.sqrt(Math.max(0, rb * rb - R * R)) + R * (sweep - ta - tb);
    return Math.hypot(flat, bx - ax);
  }
  // 어깨 관절을 넘는 구간의 길이. a·b는 어깨 관절 중심에서 본 두 점. 상완골두(반지름 R인 공)를 뚫지 않는 가장 짧은 길이.
  function ballWrap(R, ax, ay, az, bx, by, bz) {
    const ra = Math.hypot(ax, ay, az), rb = Math.hypot(bx, by, bz), r = Math.min(R, 0.92 * ra, 0.92 * rb);
    const g = Math.acos(clamp((ax * bx + ay * by + az * bz) / (ra * rb + 1e-12), -1, 1));
    const ta = Math.acos(Math.min(1, r / (ra + 1e-9))), tb = Math.acos(Math.min(1, r / (rb + 1e-9)));
    if (g <= ta + tb) return Math.hypot(bx - ax, by - ay, bz - az);
    return Math.sqrt(Math.max(0, ra * ra - r * r)) + Math.sqrt(Math.max(0, rb * rb - r * r)) + r * (g - ta - tb);
  }
  // 관절 k를 넘는 구간: 중심선에서 몸쪽 뼈를 따르는 마지막 점(iP)과 먼쪽 뼈를 따르는 첫 점(iD)
  function zone(line, k) {
    const w = line.w, st = line.st, n = w.length / st;
    let lo = 9, hi = -9, imin = 0, imax = 0;
    for (let i = 0; i < n; i++) { const v = w[st * i + k]; if (v < lo) { lo = v; imin = i; } if (v > hi) { hi = v; imax = i; } }
    if (hi - lo < 0.3) return null;
    const tP = lo + 0.03 * (hi - lo), tD = hi - 0.03 * (hi - lo);
    let iD = -1, iP = -1;
    for (let i = 0; i < n; i++) if (w[st * i + k] >= tD) { iD = i; break; }
    for (let i = 0; i < iD; i++) if (w[st * i + k] <= tP) iP = i;
    if (iP < 0) { iP = Math.min(imin, imax); iD = Math.max(imin, imax); if (iP === iD) return null; }
    else {
      // 뼈에서 막 떨어지는 자리에 가깝도록 한 칸씩 뼈 쪽으로 물린다
      if (iP > 0 && w[st * (iP - 1) + k] <= tP) iP--;
      if (iD < n - 1 && w[st * (iD + 1) + k] >= tD) iD++;
    }
    return { iP, iD, lo, hi };
  }
  // 경첩 관절 k(무릎·발목·팔꿈치)에서의 팔 길이(m/rad): 중심선이 몸쪽 뼈에서 먼쪽 뼈로 넘어가는 구간에서, 관절 축에서 근육까지의 거리.
  // 양수면 그 관절 각도가 커질 때(무릎 굴곡·발목 배측굴곡·팔꿈치 굴곡) 길어진다.
  function lever(line, k, axis, c) {
    const p = line.pts, w = line.w, st = line.st, n = p.length / 3;
    let m = 0;
    for (let i = 0; i < n - 1; i++) {
      const dw = w[st * (i + 1) + k] - w[st * i + k];
      if (!dw) continue;
      const i0 = 3 * Math.max(0, i - 1), i1 = 3 * Math.min(n - 1, i + 2);       // 방향은 앞뒤 칸까지 넓혀 잡아 흔들림을 줄인다
      let ex = p[i1] - p[i0], ey = p[i1 + 1] - p[i0 + 1], ez = p[i1 + 2] - p[i0 + 2];
      const l = Math.hypot(ex, ey, ez) || 1;
      ex /= l; ey /= l; ez /= l;
      const rx = (p[3 * i] + p[3 * i + 3]) / 2 - c.x, ry = (p[3 * i + 1] + p[3 * i + 4]) / 2 - c.y, rz = (p[3 * i + 2] + p[3 * i + 5]) / 2 - c.z;
      m += dw * ((axis.y * rz - axis.z * ry) * ex + (axis.z * rx - axis.x * rz) * ey + (axis.x * ry - axis.y * rx) * ez);
    }
    return m;
  }
  // 이름표에 적힌 동작과 어긋나지 않게 한다: 예를 들어 무릎 굴곡근은 무릎을 굽힐 때 길어질 수 없다.
  // (모형의 근육이 관절 축에 바짝 붙어 지나가면 부호가 뒤집혀 나올 수 있어서, 주동근 1cm·보조근 0.5cm를 최소로 둔다)
  // 팔을 뒤로 보낼 때(어깨 신전) 줄어드는 근육과, 어깨 관절 중심에서 그 힘줄까지의 거리(어림값, m).
  // 이 근육들은 붙는 점 둘을 곧게 이은 길이로 재면 뒤로 갈수록 도로 늘어난다 (힘줄이 위팔뼈를 감아 도는 것을 담지 못해서).
  // 그래서 뒤로 보낸 각도 × 이 거리만큼은 줄어들게 한다. 대흉근 아래 갈래도 '신전'이 동작에 있지만, 올린 팔을 내릴 때의 일이라 넣지 않는다.
  const ARM_BACK = { latissimus_dorsi: 0.02, teres_major: 0.02, long_head_of_triceps_brachii: 0.01 };
  const BACK_STEP = 10 * Math.PI / 180, BACK_N = 6;
  // scale: 팔 길이가 짧은 관절(아래팔 돌림)에서는 최소값도 그만큼 줄인다
  function prior(m, d, shortens, lengthens, scale) {
    const a = d.acts || [], k = scale || 1, lv = s => (a.indexOf(s) >= 0 ? 0.010 * k : (a.indexOf(s + '~') >= 0 ? 0.005 * k : 0));
    const s = lv(shortens), g = lv(lengthens);
    if (s && !g) return Math.min(m, -s);
    if (g && !s) return Math.max(m, g);
    return m;
  }
  function groupMuscles(rig) {
    const groups = new Map();
    for (const e of rig.all) {
      const baseId = e.p.id.replace(/t\d+$/, '');
      const base = parts.get(baseId);
      if (!base || base.def.c !== 'm') continue;
      if (!groups.has(baseId)) groups.set(baseId, []);
      groups.get(baseId).push(e);
    }
    return groups;
  }
  // 관절 각도(key)가 1rad 커질 때 길이가 얼마나(m) 달라지는지를 적어 둔다. 거의 0이면 적지 않는다.
  function addDof(u, key, m) { if (Math.abs(m) >= 0.0005) u.dof.push(key, m); }
  function buildUnits(rig) {
    const sg = rig.sg;
    for (const [baseId, list] of groupMuscles(rig)) {
      const d = parts.get(baseId).def, J = list[0].J, acts = d.acts || [];
      const toes = acts.some(a => a.indexOf('toes.flex') === 0 || a.indexOf('toes.ext') === 0);
      if (!(J.hip || J.knee || J.ankle || toes)) continue;
      let line = centreline(list, 5, 3);
      if (!line) continue;
      if (CHAIN[d.k]) {
        const tail = centreline(rig.all.filter(e => e.p.def.k === CHAIN[d.k]), 5, 3);
        if (tail) line = joinLines(line, tail);
      }
      const p = line.pts, n = p.length / 3;
      let L0 = 0;
      for (let i = 3; i < p.length; i += 3) L0 += Math.hypot(p[i] - p[i - 3], p[i + 1] - p[i - 2], p[i + 2] - p[i - 1]);
      const bends = acts.indexOf('knee.flex') >= 0 || acts.indexOf('knee.flex~') >= 0 || (EXTRA_JOINTS[d.k] || []).indexOf('knee') >= 0;
      const zh = J.hip ? zone(line, 0) : null, zk = J.knee ? zone(line, 1) : null;
      const spinal = AX.ready && d.k === 'psoas_major';
      const at = (i, wh, wk) => {
        const r = [p[3 * i], p[3 * i + 1], p[3 * i + 2]];
        return { r, w: [wh, wk, 0, 0, 0], lv: spinal ? axIdx(axEff(r[0], r[1], r[2]) * (1 - wh) + AX.y0 * wh) : 0, x: 0, y: 0, z: 0 };
      };
      // 길이를 재는 점들. 사이는 곧게 잇는다.
      const path = [];
      if (zh) {
        path.push(at(zh.iP, zh.lo, 0));
        if (!zk) path.push(at(zh.iD, zh.hi, 0));                     // 대퇴골에 붙는 근육: 골반 → 대퇴골
        else if (bends) path.push(at(zk.iD, 1, zk.hi));              // 허벅지에서는 뼈에 붙지 않고 무릎 아래까지 가는 근육(햄스트링·박근·봉공근)
        else path.push(at(zk.iP, 1, zk.lo));                         // 대퇴직근: 골반 → 무릎 바로 위. 무릎은 아래에서 따로 더한다
      } else if (zk && bends) {
        path.push(at(0, 1, zk.lo));                                  // 대퇴골에서 시작해 무릎을 굽히는 근육
        path.push(J.ankle ? at(n - 1, 1, zk.hi) : at(zk.iD, 1, zk.hi));   // 비복근·족척근은 발뒤꿈치까지 뼈에 붙지 않는다
      }
      const u = {
        def: d, side: rig.side, limb: 'leg', ax: AX.ready && acts.some(a => /^(trunk|neck)\./.test(a)), L0, dL: 0, pct: 0, shown: 0, parts: list.map(e => e.p), line: DEBUG ? line : null,
        path: path.length ? path : null, R: zh ? rig.headR + 0.006 : 0, psi0: 0, P0: 0, dof: [], tw: 0, back: null
      };
      if (zk && !bends) addDof(u, 'kf', prior(lever(line, 1, rig.kneeAxis, rig.knee), d, 'knee.flex', 'knee.ext'));
      if (J.ankle) {
        addDof(u, 'af', prior(lever(line, 2, rig.ankleAxis, rig.ankle), d, 'ankle.df', 'ankle.pf'));
        // 거골하 관절: 회외(내번)하면 내번근이 줄어든다. 발끝을 바깥으로 돌리는 것(외전)은 모양에서 잰 대로 둔다.
        addDof(u, 'ai', prior(-sg * lever(line, 3, rig.subAxis, rig.subC), d, 'ankle.inv', 'ankle.ev'));
        addDof(u, 'ab', sg * lever(line, 3, AX_UP, rig.subC));
      }
      if (J.ankle || toes) addDof(u, 'tf', prior(lever(line, 4, rig.mtpAxis, rig.mtpC), d, 'toes.ext', 'toes.flex'));
      if (u.path) u.P0 = pathLength(u, rig, true);
      u.flat = L0 < 0.02 || (!u.path && !u.dof.some((v, i) => i % 2 && Math.abs(v) >= 0.002));
      rig.units.push(u);
      for (const e of list) MV.unitOf.set(e.p.id, u);
    }
    for (const e of rig.all) e.w = null;        // 꼭짓점마다의 비율은 묶음 번호로 옮겨 두었으니 더 쓰지 않는다
  }
  // 팔: 견갑골·어깨 관절을 넘는 근육은 붙는 점 사이를 곧게 이은 길이로 잰다(어깨에서는 상완골두를 감아 돈다).
  // 팔꿈치를 굽히는 근육도 그렇게 재고, 팔꿈치를 펴는 근육(삼두근)은 뼈에 눌려 감기므로 (관절 축에서의 거리) × (각도)로 잰다.
  // 아래팔의 회내·회외와 손목도 (관절 축에서의 거리) × (각도)로 잰다.
  function buildArmUnits(rig) {
    const sg = rig.sg;
    // 뼈 층 L에 붙은 점: 그보다 몸쪽에 있는 관절(0 … L−1)은 다 따르고, 먼쪽 관절은 따르지 않는다
    const on = L => [L > 0 ? 1 : 0, L > 1 ? 1 : 0, L > 2 ? 1 : 0, L > 3 ? 1 : 0, 0, 0];
    for (const [baseId, list] of groupMuscles(rig)) {
      const d = parts.get(baseId).def, acts = d.acts || [], B = list[0].B;
      if (!acts.some(a => /^(scap|shoulder|elbow|forearm|wrist|fingers|thumb|neck)\./.test(a))) continue;
      let line = centreline(list, 6, 4);
      if (!line) continue;
      if (ARM_CHAIN[d.k]) {
        const tail = centreline(rig.all.filter(e => e.J.def.k === ARM_CHAIN[d.k]), 6, 4);
        if (tail) line = joinLines(line, tail);
      }
      const p = line.pts, n = p.length / 3;
      let L0 = 0;
      for (let i = 3; i < p.length; i += 3) L0 += Math.hypot(p[i] - p[i - 3], p[i + 1] - p[i - 2], p[i + 2] - p[i - 1]);
      const lo = ARM_LEVEL[B[0]], hi = ARM_LEVEL[B[B.length - 1]];
      const bends = acts.indexOf('elbow.flex') >= 0 || acts.indexOf('elbow.flex~') >= 0;
      // 중심선의 i번째 점을 뼈 층 L에 붙은 점으로 삼는다. 몸통에 붙은 점은 그 높이의 척추를, 나머지는 팔이 달린 높이를 따른다.
      const pt = (i, L) => {
        const r = [p[3 * i], p[3 * i + 1], p[3 * i + 2]];
        return { r, w: on(L), lv: !AX.ready ? 0 : (L ? rig.girdle : axIdx(axEff(r[0], r[1], r[2]))), x: 0, y: 0, z: 0 };
      };
      // 어깨 관절을 넘는다. (이두근 장두처럼 시작부터 상완골두 위에 얹혀 있어 구간이 잡히지 않으면 맨 앞 점을 시작으로 삼는다)
      const zg = lo <= 2 && hi >= 3 ? (zone(line, 2) || { iP: 0, iD: n - 1 }) : null;
      const ze = lo <= 3 && hi === 4 ? zone(line, 3) : null;         // 팔꿈치를 넘는다
      const path = [];
      if (hi <= 2) {
        // 몸통에서 쇄골·견갑골까지 (승모근·능형근·전거근·견갑거근·소흉근·흉쇄유돌근)
        const k = B.indexOf('C') > 0 ? 0 : hi - 1, z = zone(line, k);
        // 흉쇄유돌근은 맨 위 끝(꼭지돌기)이 머리를 따라간다: 구간이 잡히지 않아도 양 끝을 잇는다
        if (d.k === 'sternocleidomastoid') path.push(pt(0, 0), pt(z ? z.iD : n - 1, 1));
        else if (z) path.push(pt(z.iP, 0), pt(z.iD, k + 1));
      } else if (zg) {
        path.push(pt(zg.iP, lo));
        // 상완골에 붙는 근육: 붙는 곳은 근육의 먼쪽 끝이다 (삼각근처럼 상완골두를 덮고 지나가는 근육은 뼈에 가까워도 붙은 것이 아니다)
        if (!ze) path.push(pt(n - 1, 3));
        else if (bends) path.push(pt(ze.iD, 4));                     // 이두근: 견갑골 → 아래팔
        else path.push(pt(ze.iP, 3));                                // 삼두근 장두: 견갑골 → 팔꿈치 바로 위. 팔꿈치는 따로 더한다
      } else if (ze && bends) {
        path.push(pt(0, 3), pt(ze.iD, 4));                           // 상완골에서 시작해 팔꿈치를 굽히는 근육
      }
      const u = {
        def: d, side: rig.side, limb: 'arm', ax: AX.ready && acts.some(a => /^(trunk|neck)\./.test(a)), L0, dL: 0, pct: 0, shown: 0, parts: list.map(e => e.p), line: DEBUG ? line : null,
        path: path.length ? path : null, R: zg ? rig.headR + 0.004 : 0, psi0: 0, P0: 0, dof: [], tw: 0, back: null
      };
      if (ze && !bends) addDof(u, 'ef', prior(lever(line, 3, rig.elbowAxis, rig.elbow), d, 'elbow.flex', 'elbow.ext'));
      if (hi === 4) {
        // 엎치면(회내) 회내근이 줄어들고 회외근이 늘어난다. 손목: 굴곡하면 굴근이, 요측편위하면 요측 근육이 줄어든다.
        addDof(u, 'fp', prior(sg * lever(line, 4, rig.pronAxis, rig.pronC), d, 'forearm.pron', 'forearm.sup', 0.6));
        addDof(u, 'wf', prior(lever(line, 5, rig.wfAxis, rig.wristC), d, 'wrist.flex', 'wrist.ext'));
        addDof(u, 'wd', prior(sg * lever(line, 5, rig.palmN, rig.wristC), d, 'wrist.rdev', 'wrist.udev'));
      }
      if (u.path) u.P0 = pathLength(u, rig, true);
      if (u.path && zg) {
        // 위팔의 내회전·외회전: 붙는 점이 뼈 한가운데에 가깝게 잡히면 길이가 거의 달라지지 않는다.
        // 이름표의 동작과 어긋나지 않도록, 처음 자세에서의 기울기에 최소값을 둔다 (무릎·발목·팔꿈치와 같은 방식).
        const Z = zeroPose();
        Z.sr = 10; setAngles(rig, Z); const a = pathLength(u, rig);
        Z.sr = -10; setAngles(rig, Z); const b = pathLength(u, rig);
        Z.sr = 0; setAngles(rig, Z);
        const m = (a - b) / (20 * DEG);
        u.tw = prior(m, d, 'shoulder.ir', 'shoulder.er') - m;
        // 팔을 뒤로 보낼 때(신전): ARM_BACK의 근육은 각도에 비례해 줄어드는 만큼에 못 미치는 부분을 채운다 (10°마다 재 둔다).
        const lv = ARM_BACK[d.k];
        if (lv) {
          u.back = new Float32Array(BACK_N + 1);
          for (let i = 1; i <= BACK_N; i++) {
            Z.sf = -10 * i; setAngles(rig, Z);
            u.back[i] = Math.min(0, -lv * i * BACK_STEP - (pathLength(u, rig) - u.P0));
          }
          Z.sf = 0; setAngles(rig, Z);
        }
      }
      u.flat = L0 < 0.02 || (!u.path && !u.dof.some((v, i) => i % 2 && Math.abs(v) >= 0.002));
      rig.units.push(u);
      for (const e of list) MV.unitOf.set(e.p.id, u);
    }
    for (const e of rig.all) e.w = null;
  }
  // 지금 각도에서 잰 점들을 이은 길이. rig의 각도는 setAngles로 먼저 정해 둔다 (처음에는 모두 0).
  // 척추를 따르는 점은 화면에 그려진 척추 자세(AX.T)로 한 번 더 옮긴다.
  function pathLength(u, rig, first) {
    const a = u.path, b = rig.ball, T = AX.T;
    let L = 0, cx = 0, cy = 0, cz = 0;
    if (u.R) {
      // 공 모양 관절(고관절·어깨)의 지금 자리. 어깨는 쇄골·견갑골을 따라 움직인다.
      const c = rig.jc[b];
      chainPoint(rig, rig.wBall, c.x, c.y, c.z);
      if (rig.lvBall) axMove(T, rig.lvBall);
      cx = R3[0]; cy = R3[1]; cz = R3[2];
    }
    for (let i = 0; i < a.length; i++) {
      const q = a[i];
      chainPoint(rig, q.w, q.r[0], q.r[1], q.r[2]);
      if (q.lv) axMove(T, q.lv);
      q.x = R3[0]; q.y = R3[1]; q.z = R3[2];
      if (!i) continue;
      const o = a[i - 1];
      if (u.R && Math.abs(o.w[b] - q.w[b]) > 0.3) {
        L += rig.kind === 'leg' ? hipWrap(u, o.x - cx, o.y - cy, o.z - cz, q.x - cx, q.y - cy, q.z - cz, first)
          : ballWrap(u.R, o.x - cx, o.y - cy, o.z - cz, q.x - cx, q.y - cy, q.z - cz);
      } else L += Math.hypot(q.x - o.x, q.y - o.y, q.z - o.z);
    }
    return L;
  }
  // 지금 각도에서 처음 자세보다 달라진 길이(m)
  function unitDelta(u, rig) {
    let d = u.path ? pathLength(u, rig) - u.P0 : 0;
    const P = rig.P, f = u.dof;
    let lev = 0;
    for (let i = 0; i < f.length; i += 2) lev += f[i + 1] * P[f[i]] * DEG;
    // 각도에 곧게 비례시킨 어림이라, 크게 도는 관절의 짧은 근육에서는 지나치게 나온다: 길이의 절반쯤을 넘지 않게 한다
    d += clamp(lev, -0.45 * u.L0, 0.6 * u.L0);
    if (u.tw) d += u.tw * rig.twist;
    if (u.back && rig.back < 0) {
      const t = Math.min(BACK_N, -rig.back / BACK_STEP), i = Math.min(BACK_N - 1, t | 0);
      d += u.back[i] + (u.back[i + 1] - u.back[i]) * (t - i);
    }
    return d;
  }

  // ── 척추 ──
  // 추간판마다 관절 하나(맨 위 둘은 후두–환추, 환추–축추). 몸통(tx·tl·tr)은 요추 5마디와 흉추 12마디에, 목(nx·nl·nr)은 경추 8마디에 나눠 준다.
  // 높이마다의 변환을 표(AX.T)로 만들어 두고, 꼭짓점은 제 높이의 칸을 따른다: 관절 높이를 지날 때마다 그 마디의 회전이 차례로 더해진다.
  const AX = {
    ready: false, joints: [], n: 1, y0: 0, y1: 0, dy: 0.002, zj: new Uint8Array(1), zk: new Int8Array(1).fill(-1), zw: new Float32Array(1),
    A: new Float32Array(ID12), T: new Float32Array(ID12), T0: new Float32Array(ID12), tmp: new Float32Array(12),
    grid: null, fP: null, fT: null, fH: null, rigid: [], soft: [], units: [], sig: '', zero: true
  };
  // 돌림근: [같은 쪽으로 돌릴 때 줄어들면 +1 · 반대쪽으로 돌릴 때 줄어들면 −1, 돌린 각도 1rad에 달라지는 길이(m, 어림값)].
  // 넓적하거나 척추에 바짝 붙은 근육은 모양만으로는 섬유 방향을 알 수 없어서, 돌림은 이 표로 잰다.
  const AX_ROT = {
    external_oblique: [-1, 0.06], internal_oblique: [1, 0.06], multifidus: [-1, 0.01], semispinalis_thoracis: [-1, 0.01], lumbar_rotator: [-1, 0.006],
    splenius_capitis: [1, 0.02], splenius_cervicis: [1, 0.018], obliquus_capitis_inferior: [1, 0.015], longissimus_capitis: [1, 0.008],
    rectus_capitis_posterior_major: [1, 0.006], semispinalis_cervicis: [-1, 0.008], cervical_rotator: [-1, 0.005]
  };
  const axIdx = y => clamp(Math.round((y - AX.y0) / AX.dy), 0, AX.n - 1);
  // 이 점이 따를 척추 높이: 제 높이 그대로이되, 골반 가까이는 골반(맨 아래)을, 머리뼈 가까이는 머리(맨 위)를 따른다
  function axEff(x, y, z) {
    const g = AX.grid, dP = fieldAt(AX.fP, g, x, y, z), dT = fieldAt(AX.fT, g, x, y, z), dH = fieldAt(AX.fH, g, x, y, z);
    let e = y + (AX.y0 - y) * follow(dT, dP);
    e += (AX.y1 - e) * follow(Math.min(dT, dP), dH);
    return e;
  }
  // R3에 든 점을 표 T의 i번째 칸으로 옮긴다
  function axMove(T, i) {
    const o = i * 12, x = R3[0], y = R3[1], z = R3[2];
    R3[0] = T[o] * x + T[o + 1] * y + T[o + 2] * z + T[o + 3];
    R3[1] = T[o + 4] * x + T[o + 5] * y + T[o + 6] * z + T[o + 7];
    R3[2] = T[o + 8] * x + T[o + 9] * y + T[o + 10] * z + T[o + 11];
  }
  // 마디마다의 회전을 정하고, 아래에서부터 겹친 변환을 만든다 (A[j] = 아래 j마디를 다 돈 것). noRot: 돌림은 빼고.
  function axSet(C, noRot) {
    const A = AX.A, J = AX.joints, t = AX.tmp;
    for (let q = 0; q < 12; q++) A[q] = ID12[q];
    for (let j = 0; j < J.length; j++) {
      const jt = J[j], neck = jt.rg === 'C', s = jt.s;
      const fx = neck ? C.nx : C.tx, lt = neck ? C.nl : C.tl, rt = noRot ? 0 : (neck ? C.nr : C.tr);
      const a = fx * (fx >= 0 ? s[0] : s[1]) * DEG, b = lt * s[2] * DEG, c = rt * s[3] * DEG;
      jt.ang = 0;
      if (a || b || c) {
        // 굴곡(+X 둘레: 윗몸이 앞으로) → 오른쪽 측굴(앞뒤 축 둘레) → 왼쪽 회전(척추가 뻗은 방향 둘레)
        QA.setFromAxisAngle(jt.up, c); QB.setFromAxisAngle(jt.fw, b); QC.setFromAxisAngle(AX_X, a);
        QA.multiply(QB).multiply(QC);
        const f = QA.w < 0 ? -1 : 1, w = QA.w * f, sn = Math.sqrt(Math.max(0, 1 - w * w));
        if (sn >= 1e-7) { jt.ax.set(f * QA.x / sn, f * QA.y / sn, f * QA.z / sn); jt.ang = 2 * Math.atan2(sn, w); }
      }
      if (!jt.ang) { for (let q = 0; q < 12; q++) A[(j + 1) * 12 + q] = A[j * 12 + q]; continue; }
      axisAffine(jt.ax, jt.ang, jt.c, t, 0);
      affMul(A, j * 12, t, 0, A, (j + 1) * 12);
    }
  }
  function axTables(T) {
    const A = AX.A, t = AX.tmp, J = AX.joints;
    for (let i = 0, o = 0; i < AX.n; i++, o += 12) {
      const a = AX.zj[i] * 12, k = AX.zk[i];
      if (k < 0 || !J[k].ang) { for (let q = 0; q < 12; q++) T[o + q] = A[a + q]; }
      else { axisAffine(J[k].ax, J[k].ang * AX.zw[i], J[k].c, t, 0); affMul(A, a, t, 0, T, o); }
    }
  }
  // 점 하나를 방금 axSet으로 정한 자세로 옮긴다 (표를 만들지 않고). 결과는 R3.
  function axPoint(i, x, y, z) {
    const A = AX.A, a = AX.zj[i] * 12, k = AX.zk[i];
    if (k >= 0 && AX.joints[k].ang) {
      const J = AX.joints[k], c = J.c;
      spin(J.ax, J.ang * AX.zw[i], x - c.x, y - c.y, z - c.z);
      x = R3[0] + c.x; y = R3[1] + c.y; z = R3[2] + c.z;
    }
    R3[0] = A[a] * x + A[a + 1] * y + A[a + 2] * z + A[a + 3];
    R3[1] = A[a + 4] * x + A[a + 5] * y + A[a + 6] * z + A[a + 7];
    R3[2] = A[a + 8] * x + A[a + 9] * y + A[a + 10] * z + A[a + 11];
  }
  function buildAxial() {
    const centers = [];
    for (const d of defs.values()) {
      if (d.c === 'b' || d.rg !== 'spine' || d.k.indexOf('intervertebral_disk') !== 0) continue;
      const live = d.parts.filter(p => p.mesh);
      if (live.length) { const c = unionBox(live).getCenter(new THREE.Vector3()); c.x = 0; centers.push(c); }
    }
    const atlasDef = defs.get('atlas'), atlas = atlasDef && atlasDef.parts.find(p => p.mesh);
    if (centers.length < 20 || !atlas) throw new Error('척추가 없다');
    const ab = atlas.box, az = (ab.min.z + ab.max.z) / 2 + 0.008;
    centers.push(new THREE.Vector3(0, ab.min.y + 0.002, az), new THREE.Vector3(0, ab.max.y - 0.002, az));
    centers.sort((a, b) => a.y - b.y);
    const nj = centers.length;
    const J = AX.joints = centers.map((c, i) => ({
      c, y: c.y, rg: i < 5 ? 'L' : (i >= nj - 8 ? 'C' : 'T'), up: new THREE.Vector3(), fw: new THREE.Vector3(), d: 0, s: null, ax: new THREE.Vector3(1, 0, 0), ang: 0
    }));
    for (let i = 0; i < nj; i++) {
      const a = centers[Math.max(0, i - 1)], b = centers[Math.min(nj - 1, i + 1)];
      J[i].up.copy(b).sub(a).normalize();
      J[i].fw.copy(AX_X).cross(J[i].up).normalize();
      J[i].d = 0.4 * Math.min(i ? J[i].y - J[i - 1].y : 0.03, i < nj - 1 ? J[i + 1].y - J[i].y : 0.03);
    }
    // 마디마다 맡는 몫: [굴곡, 신전, 측굴, 회전]. 굽히고 펴는 것은 요추가, 돌리는 것은 흉추가 더 많이 맡는다.
    const part = (list, f) => { for (const j of list) j.s = f.map(v => v / list.length); };
    part(J.filter(j => j.rg === 'L'), [0.62, 0.6, 0.45, 0.15]);
    part(J.filter(j => j.rg === 'T'), [0.38, 0.4, 0.55, 0.85]);
    // 목: 맨 위 두 마디가 끄덕임(후두–환추)과 돌림(환추–축추)의 큰 몫을 맡는다
    const neck = J.filter(j => j.rg === 'C');
    part(neck.slice(0, neck.length - 2), [0.7, 0.65, 0.88, 0.48]);
    neck[neck.length - 2].s = [0.08, 0.1, 0.04, 0.5];
    neck[neck.length - 1].s = [0.22, 0.25, 0.08, 0.02];
    AX.y0 = J[0].y - J[0].d - 0.006; AX.y1 = J[nj - 1].y + J[nj - 1].d + 0.006;
    const n = AX.n = Math.ceil((AX.y1 - AX.y0) / AX.dy) + 1;
    AX.zj = new Uint8Array(n); AX.zk = new Int8Array(n); AX.zw = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const y = AX.y0 + i * AX.dy;
      let full = 0, pk = -1, pw = 0;
      for (let j = 0; j < nj; j++) { const w = smooth(J[j].y - J[j].d, J[j].y + J[j].d, y); if (w >= 1) full++; else if (w > 0) { pk = j; pw = w; } }
      AX.zj[i] = full; AX.zk[i] = pk; AX.zw[i] = pw;
    }
    AX.A = new Float32Array(12 * (nj + 1)); AX.T = new Float32Array(12 * n); AX.T0 = new Float32Array(12 * n);
    // 골반 · 척추와 흉곽 · 머리뼈까지의 거리
    const gP = [], gT = [], gH = [], box = new THREE.Box3();
    for (const p of partList) {
      if (!p.mesh || p.def.c !== 'b') continue;
      const rg = p.def.rg;
      if (rg === 'pelvis' || p.def.k === 'sacrum') gP.push(p);
      else if (rg === 'head') gH.push(p);
      else if (rg === 'spine' || rg === 'chest' || rg === 'neck') gT.push(p);
      else continue;
      box.union(p.box);
    }
    box.expandByScalar(0.06);
    AX.grid = fieldGrid(box, 0.015);
    AX.fP = distField(AX.grid, gP); AX.fT = distField(AX.grid, gT); AX.fH = distField(AX.grid, gH);
    AX.ready = true;
    axSet(MV.zero.C); axTables(AX.T); axTables(AX.T0);
  }
  // 팔다리 뼈대에 들지 않은 몸통·목·머리의 조각들
  function buildAxialParts() {
    const taken = new Set();
    for (const rig of MV.list) { for (const r of rig.rigid) taken.add(r.p.id); for (const e of rig.all) taken.add(e.p.id); }
    const top = AX.n - 1, J = AX.joints;
    for (const p of partList) {
      if (!p.mesh || taken.has(p.id)) continue;
      const d = p.def, rg = d.rg;
      if (rg === 'pelvis' || d.k === 'sacrum') continue;
      if (rg === 'head') { AX.rigid.push({ p, combo: 0, lv: top, box0: p.box.clone() }); continue; }
      if (!(rg === 'spine' || rg === 'chest' || rg === 'neck' || rg === 'abdomen' || rg === 'back')) continue;
      const l0 = localCopy(p), c = p.mesh.position, n = l0.length / 3;
      if (d.c === 'b' && rg !== 'chest') {
        // 척추뼈·설골은 통째로: 몸통(앞쪽 절반)의 높이가 놓인 마디 사이를 따른다
        const zm = (p.box.min.z + p.box.max.z) / 2 - c.z;
        let sy = 0, k = 0;
        for (let j = 0; j < l0.length; j += 3) if (l0[j + 2] >= zm) { sy += l0[j + 1] + c.y; k++; }
        const y = k ? sy / k : (p.box.min.y + p.box.max.y) / 2;
        let below = 0;
        while (below < J.length && J[below].y < y) below++;
        const lv = rg === 'neck' ? axIdx(y) : (below === 0 ? 0 : (below === J.length ? top : axIdx((J[below - 1].y + J[below].y) / 2)));
        if (lv) AX.rigid.push({ p, combo: 0, lv, box0: p.box.clone() });
        continue;
      }
      const lv = new Uint16Array(n);
      let same = true;
      for (let i = 0, j = 0; i < n; i++, j += 3) { lv[i] = axIdx(axEff(l0[j] + c.x, l0[j + 1] + c.y, l0[j + 2] + c.z)); if (lv[i] !== lv[0]) same = false; }
      if (same) { if (lv[0]) AX.rigid.push({ p, combo: 0, lv: lv[0], box0: p.box.clone() }); continue; }
      AX.soft.push({ p, l0, combo: null, lv, n, box0: p.box.clone(), n0: new Float32Array(p.mesh.geometry.attributes.normal.array) });
    }
  }
  // 조각들의 꼭짓점 구름에서 가장 긴 방향을 따라 1.2cm마다 가운데를 잡은 선
  function cloudLine(list) {
    let n = 0, mx = 0, my = 0, mz = 0;
    for (const e of list) { const c = e.p.mesh.position; for (let j = 0; j < e.l0.length; j += 3) { mx += e.l0[j] + c.x; my += e.l0[j + 1] + c.y; mz += e.l0[j + 2] + c.z; n++; } }
    if (n < 8) return null;
    mx /= n; my /= n; mz /= n;
    let cxx = 0, cxy = 0, cxz = 0, cyy = 0, cyz = 0, czz = 0;
    for (const e of list) {
      const c = e.p.mesh.position;
      for (let j = 0; j < e.l0.length; j += 3) {
        const x = e.l0[j] + c.x - mx, y = e.l0[j + 1] + c.y - my, z = e.l0[j + 2] + c.z - mz;
        cxx += x * x; cxy += x * y; cxz += x * z; cyy += y * y; cyz += y * z; czz += z * z;
      }
    }
    let vx = 0.2, vy = 1, vz = 0.3;
    for (let it = 0; it < 48; it++) {
      const ax = cxx * vx + cxy * vy + cxz * vz, ay = cxy * vx + cyy * vy + cyz * vz, az = cxz * vx + cyz * vy + czz * vz;
      const l = Math.hypot(ax, ay, az) || 1;
      vx = ax / l; vy = ay / l; vz = az / l;
    }
    let tmin = 1e9, tmax = -1e9;
    for (const e of list) {
      const c = e.p.mesh.position;
      for (let j = 0; j < e.l0.length; j += 3) { const t = (e.l0[j] + c.x - mx) * vx + (e.l0[j + 1] + c.y - my) * vy + (e.l0[j + 2] + c.z - mz) * vz; if (t < tmin) tmin = t; if (t > tmax) tmax = t; }
    }
    const nb = clamp(Math.round((tmax - tmin) / 0.012), 4, 60), acc = new Float64Array(nb * 4);
    for (const e of list) {
      const c = e.p.mesh.position;
      for (let j = 0; j < e.l0.length; j += 3) {
        const x = e.l0[j] + c.x, y = e.l0[j + 1] + c.y, z = e.l0[j + 2] + c.z;
        const b = Math.min(nb - 1, Math.floor(((x - mx) * vx + (y - my) * vy + (z - mz) * vz - tmin) / (tmax - tmin + 1e-9) * nb));
        acc[b * 4] += x; acc[b * 4 + 1] += y; acc[b * 4 + 2] += z; acc[b * 4 + 3]++;
      }
    }
    const pts = [];
    for (let b = 0; b < nb; b++) { const k = acc[b * 4 + 3]; if (k >= 1) pts.push(acc[b * 4] / k, acc[b * 4 + 1] / k, acc[b * 4 + 2] / k); }
    return pts.length >= 12 ? new Float32Array(pts) : null;
  }
  // 몸통·목의 근육: 중심선을 척추와 함께 휘어서 잰다 (굴곡·신전·측굴). 돌림은 AX_ROT의 표로 더한다.
  function buildAxialUnits() {
    const groups = new Map();
    for (const e of AX.soft) {
      const baseId = e.p.id.replace(/t\d+$/, ''), base = parts.get(baseId);
      if (!base || base.def.c !== 'm' || !(base.def.acts || []).some(a => /^(trunk|neck)\./.test(a))) continue;
      if (!groups.has(baseId)) groups.set(baseId, []);
      groups.get(baseId).push(e);
    }
    for (const [baseId, list] of groups) {
      const d = parts.get(baseId).def, side = list[0].p.side, pts = cloudLine(list);
      if (!pts) continue;
      const n = pts.length / 3, lv = new Uint16Array(n);
      let L0 = 0;
      for (let i = 0; i < n; i++) {
        lv[i] = axIdx(axEff(pts[3 * i], pts[3 * i + 1], pts[3 * i + 2]));
        if (i) L0 += Math.hypot(pts[3 * i] - pts[3 * i - 3], pts[3 * i + 1] - pts[3 * i - 2], pts[3 * i + 2] - pts[3 * i - 1]);
      }
      const rot = AX_ROT[d.k], sgn = side === 'L' ? 1 : (side === 'R' ? -1 : 0);
      const u = {
        def: d, side, limb: 'axial', L0, dL: 0, pct: 0, shown: 0, parts: list.map(e => e.p), line: DEBUG ? { pts } : null, pts, lv,
        rotKey: d.rg === 'neck' ? 'nr' : 'tr', rot: rot ? -rot[0] * sgn * rot[1] : 0, flat: L0 < 0.02
      };
      AX.units.push(u);
      for (const e of list) MV.unitOf.set(e.p.id, u);
    }
  }
  function axUnitDelta(u, C) {
    const p = u.pts, lv = u.lv, T = AX.T0;
    let L = 0, px = 0, py = 0, pz = 0;
    for (let i = 0, j = 0; i < lv.length; i++, j += 3) {
      R3[0] = p[j]; R3[1] = p[j + 1]; R3[2] = p[j + 2];
      if (lv[i]) axMove(T, lv[i]);
      if (i) L += Math.hypot(R3[0] - px, R3[1] - py, R3[2] - pz);
      px = R3[0]; py = R3[1]; pz = R3[2];
    }
    return L - u.L0 + u.rot * C[u.rotKey] * DEG;
  }

  function initMove() {
    if (MV.ready) return true;
    if (!MV.loaded || MV.failed) return false;
    const t0 = performance.now();
    try {
      try { buildAxial(); } catch (e) { AX.ready = false; if (window.console) console.error(e); }      // 척추를 준비하지 못해도 팔다리는 쓴다
      for (const side of ['L', 'R']) { const rig = buildRig(side); buildUnits(rig); MV.rigs[side] = rig; MV.list.push(rig); }
      try {
        const arms = ['L', 'R'].map(side => { const rig = buildArm(side); buildArmUnits(rig); return rig; });
        MV.arms.L = arms[0]; MV.arms.R = arms[1]; MV.list.push(arms[0], arms[1]);
        MV.ef0 = Math.round((arms[0].ef0 + arms[1].ef0) / 2);
        POSE_LIMIT.ef = [-MV.ef0, 150 - MV.ef0];
      } catch (e) {
        MV.arms.L = MV.arms.R = null;                              // 팔을 준비하지 못해도 다리는 쓴다
        if (window.console) console.error(e);
      }
      if (AX.ready) { buildAxialParts(); buildAxialUnits(); }
      initRoot();
      buildHandles();
      MV.ready = true;
    } catch (e) {
      MV.failed = true;
      if (window.console) console.error(e);
      return false;
    }
    appEl.dataset.moveInit = Math.round(performance.now() - t0);
    return true;
  }

  // ── 자세 적용 ──
  const M4 = new THREE.Matrix4(), V3 = new THREE.Vector3(), AFF = new Float32Array(12);
  function poseRig(rig, P) {
    setAngles(rig, P);
    const nj = rig.nj, T = rig.T;
    for (let k = 0; k < nj; k++) {
      const ax = rig.jax[k], ang = rig.jang[k], c = rig.jc[k], t = T[k];
      if (!ang && !rig.live[k]) continue;                           // 이 관절은 계속 0이다: 표가 이미 제자리 변환이다
      rig.live[k] = ang ? 1 : 0;
      for (let q = 0; q <= MQ; q++) axisAffine(ax, ang * q / MQ, c, t, q * 12);
    }
    // 곧게 옮기기: 제자리와 다 돈 자리 사이를 직선으로 나눈다 (공 모양 관절에서만)
    const B = T[rig.ball], BL = rig.TL, full = MQ * 12;
    for (let q = 0; q <= MQ; q++) { const t = q / MQ; for (let j = 0; j < 12; j++) BL[q * 12 + j] = (1 - t) * ID12[j] + t * B[full + j]; }
    const cl = rig.comboList, st = nj + 1, mats = rig.mats, mix = rig.tmp3;
    for (let i = 0, o = 0; i < cl.length; i += st, o += 12) {
      // 먼 관절의 변환부터 차례로 겹친다
      let cur = null;
      for (let k = nj - 1; k >= 0; k--) {
        const q = cl[i + k];
        if (!q || !rig.live[k]) continue;                           // 이 관절은 따라 돌지 않는다
        let src = T[k], so = q * 12;
        if (k === rig.ball && cl[i + nj]) {
          const mu = cl[i + nj] / MB;
          for (let j = 0; j < 12; j++) mix[j] = (1 - mu) * B[so + j] + mu * BL[so + j];
          src = mix; so = 0;
        }
        if (!cur) { cur = rig.tmp; for (let j = 0; j < 12; j++) cur[j] = src[so + j]; }
        else { const nx = cur === rig.tmp ? rig.tmp2 : rig.tmp; affMul(src, so, cur, 0, nx, 0); cur = nx; }
      }
      if (cur) for (let j = 0; j < 12; j++) mats[o + j] = cur[j]; else for (let j = 0; j < 12; j++) mats[o + j] = ID12[j];
    }
  }
  // 통째로 움직이는 조각. T: 척추가 움직였을 때의 높이별 변환(아니면 null) — 팔다리의 변환을 한 뒤에 그 조각이 달린 높이의 변환을 겹친다.
  function placeRigid(r, mats, zero, T) {
    const mesh = r.p.mesh, c = mesh.position, lo = T && r.lv ? r.lv * 12 : -1;
    if (zero && lo < 0) { mesh.matrix.makeTranslation(c.x, c.y, c.z); r.p.box.copy(r.box0); }
    else {
      let A = mats, m = r.combo * 12;
      if (zero) { A = T; m = lo; }
      else if (lo >= 0) { affMul(T, lo, mats, m, AFF, 0); A = AFF; m = 0; }
      M4.set(A[m], A[m + 1], A[m + 2], A[m + 3], A[m + 4], A[m + 5], A[m + 6], A[m + 7], A[m + 8], A[m + 9], A[m + 10], A[m + 11], 0, 0, 0, 1);
      mesh.matrix.makeTranslation(c.x, c.y, c.z).premultiply(M4);
      r.p.box.copy(r.box0).applyMatrix4(M4);
    }
    mesh.updateMatrixWorld(true);
  }
  // 휘어진 모양에서 음영 방향(법선)을 다시 낸다: 면마다의 방향을 꼭짓점에 모아 평균한다 (처음 불러올 때와 같은 방식)
  function renormal(pos, nor, idx) {
    nor.fill(0);
    for (let t = 0; t < idx.length; t += 3) {
      const a = idx[t] * 3, b = idx[t + 1] * 3, c = idx[t + 2] * 3;
      const ux = pos[b] - pos[a], uy = pos[b + 1] - pos[a + 1], uz = pos[b + 2] - pos[a + 2];
      const vx = pos[c] - pos[a], vy = pos[c + 1] - pos[a + 1], vz = pos[c + 2] - pos[a + 2];
      const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      nor[a] += nx; nor[a + 1] += ny; nor[a + 2] += nz;
      nor[b] += nx; nor[b + 1] += ny; nor[b + 2] += nz;
      nor[c] += nx; nor[c + 1] += ny; nor[c + 2] += nz;
    }
    for (let i = 0; i < nor.length; i += 3) {
      const l = Math.hypot(nor[i], nor[i + 1], nor[i + 2]) || 1;
      nor[i] /= l; nor[i + 1] /= l; nor[i + 2] /= l;
    }
  }
  // 휘는 조각: 꼭짓점마다 제 묶음의 팔다리 변환(mats)을 받고, 척추가 움직였으면 제 높이의 변환(T)을 한 번 더 받는다
  function skin(e, mats, zero, T) {
    const geo = e.p.mesh.geometry, pos = geo.attributes.position.array, nor = geo.attributes.normal.array;
    const l0 = e.l0, n0 = e.n0, combo = zero ? null : e.combo, lv = T ? e.lv : null, c = e.p.mesh.position, cx = c.x, cy = c.y, cz = c.z;
    if (!combo && !lv) {
      pos.set(l0); nor.set(n0);
      e.p.box.copy(e.box0);
    } else {
      let ax = 1e9, ay = 1e9, az = 1e9, bx = -1e9, by = -1e9, bz = -1e9;
      for (let i = 0, j = 0; i < e.n; i++, j += 3) {
        let x = l0[j] + cx, y = l0[j + 1] + cy, z = l0[j + 2] + cz;
        if (combo) {
          const m = combo[i] * 12;
          if (m) {
            const X = mats[m] * x + mats[m + 1] * y + mats[m + 2] * z + mats[m + 3];
            const Y = mats[m + 4] * x + mats[m + 5] * y + mats[m + 6] * z + mats[m + 7];
            z = mats[m + 8] * x + mats[m + 9] * y + mats[m + 10] * z + mats[m + 11]; x = X; y = Y;
          }
        }
        if (lv) {
          const o = lv[i] * 12;
          if (o) {
            const X = T[o] * x + T[o + 1] * y + T[o + 2] * z + T[o + 3];
            const Y = T[o + 4] * x + T[o + 5] * y + T[o + 6] * z + T[o + 7];
            z = T[o + 8] * x + T[o + 9] * y + T[o + 10] * z + T[o + 11]; x = X; y = Y;
          }
        }
        pos[j] = x - cx; pos[j + 1] = y - cy; pos[j + 2] = z - cz;
        if (x < ax) ax = x; if (x > bx) bx = x; if (y < ay) ay = y; if (y > by) by = y; if (z < az) az = z; if (z > bz) bz = z;
      }
      renormal(pos, nor, geo.index.array);
      e.p.box.min.set(ax, ay, az); e.p.box.max.set(bx, by, bz);
    }
    const b = e.p.box;
    geo.boundingBox.min.set(b.min.x - cx, b.min.y - cy, b.min.z - cz);
    geo.boundingBox.max.set(b.max.x - cx, b.max.y - cy, b.max.z - cz);
    geo.boundingBox.getCenter(geo.boundingSphere.center);
    geo.boundingSphere.radius = geo.boundingBox.min.distanceTo(geo.boundingBox.max) / 2;
    geo.attributes.position.needsUpdate = true;
    geo.attributes.normal.needsUpdate = true;
  }
  function tintUnit(u, zero) {
    if (Math.abs(u.pct - u.shown) > 0.12 || (zero && u.shown)) { u.shown = u.pct; for (const p of u.parts) if (p.pale) paint(p); }
  }
  function applyPose() {
    const cur = MV.cur;
    let axMoved = false;
    if (AX.ready) {
      const C = cur.C, sig = AX_KEYS.map(k => C[k].toFixed(2)).join(',');
      if (sig !== AX.sig) {
        AX.sig = sig; axMoved = true;
        AX.zero = AX_KEYS.every(k => Math.abs(C[k]) < 0.005);
        axSet(C, true); axTables(AX.T0);                           // 돌림을 뺀 것: 몸통 근육의 길이를 잴 때 쓴다
        axSet(C); axTables(AX.T);
      }
    }
    const T = AX.ready && !AX.zero ? AX.T : null;
    let changed = axMoved;
    for (const rig of MV.list) {
      const P = cur[rig.side];
      const sig = rig.keys.map(k => P[k].toFixed(2)).join(',');
      const moved = sig !== rig.sig;
      if (!moved && !axMoved) continue;
      changed = true;
      const zero = rig.keys.every(k => Math.abs(P[k]) < 0.005);
      if (moved) { rig.sig = sig; poseRig(rig, P); } else setAngles(rig, P);
      for (const r of rig.rigid) if (moved || r.lv) placeRigid(r, rig.mats, zero, T);
      for (const e of rig.soft) if (moved || e.lv) skin(e, rig.mats, zero, T);
      const still = zero && !T;
      for (const u of rig.units) {
        if (u.flat) continue;
        u.dL = still ? 0 : unitDelta(u, rig);
        u.pct = u.dL / u.L0 * 100;
        tintUnit(u, still);
      }
    }
    if (axMoved) {
      for (const r of AX.rigid) placeRigid(r, null, true, T);
      for (const e of AX.soft) skin(e, null, true, T);
      for (const u of AX.units) {
        if (u.flat) continue;
        u.dL = T ? axUnitDelta(u, cur.C) : 0;
        u.pct = u.dL / u.L0 * 100;
        tintUnit(u, !T);
      }
    }
    if (changed) { MV.uiDirty = true; needsRender = true; }
    return changed;
  }

  // ── 디딤과 뿌리 변환 ──
  // 몸 안의 좌표는 골반에 붙어 있다. 화면에서는 온몸을 통째로 옮겨(뿌리 변환) 디딘 발이 바닥에 놓이게 한다.
  //  · 'none' 골반 고정: 골반은 곧게 선 채, 가장 낮은 발이 바닥에 닿게 위아래로만 옮긴다.
  //  · 'L'·'R' 한 발 디딤: 그 발이 처음 자리에 그대로 있도록 온몸을 옮긴다 (발목을 굽히면 정강이가, 고관절을 굽히면 상체가 움직인다).
  //  · 'both' 두 발 디딤: 두 다리가 같은 각도로 움직인다. 발바닥이 바닥에 닿도록 온몸을 앞뒤로 기울이고, 뒤꿈치는 앞뒤로 제자리에 둔다.
  //  · 'run' 달리기: 상체를 조금 숙이고, 높이는 사이클 표에서 읽는다.
  const ROOT = {
    cur: new THREE.Matrix4(), to: new THREE.Matrix4(), from: new THREE.Matrix4(), mix: 1, key: 'none',
    restLow: 0, zStar: 0, zLift: 0, heelZ: 0, toeZ: 0, pivot: new THREE.Vector3(), segs: [], com: new THREE.Vector3(), comOK: true
  };
  const RT = new Float32Array(12), RT2 = new Float32Array(12);
  const W_FOOT = [1, 1, 1, 1, 0], W_TOE = [1, 1, 1, 1, 1], W_ARM = [1, 1, 1, 1, 1, 1];
  const RUN_LEAN = 6 * DEG;
  // 관절 비율 w대로 겹친 변환 (rig의 각도는 setAngles로 먼저 정해 둔다)
  function chainMat(rig, w, out) {
    const a = rig.tmp, b = rig.tmp2, t = rig.tmp3;
    let cur = null;
    for (let k = rig.nj - 1; k >= 0; k--) {
      const ang = rig.jang[k] * w[k];
      if (!ang) continue;
      if (!cur) { axisAffine(rig.jax[k], ang, rig.jc[k], a, 0); cur = a; }
      else { axisAffine(rig.jax[k], ang, rig.jc[k], t, 0); const nx = cur === a ? b : a; affMul(t, 0, cur, 0, nx, 0); cur = nx; }
    }
    for (let j = 0; j < 12; j++) out[j] = cur ? cur[j] : ID12[j];
  }
  // 회전과 옮김으로 된 3×4 변환의 역 (out은 a와 겹치면 안 된다)
  function affInv(a, out) {
    out[0] = a[0]; out[1] = a[4]; out[2] = a[8];
    out[4] = a[1]; out[5] = a[5]; out[6] = a[9];
    out[8] = a[2]; out[9] = a[6]; out[10] = a[10];
    out[3] = -(out[0] * a[3] + out[1] * a[7] + out[2] * a[11]);
    out[7] = -(out[4] * a[3] + out[5] * a[7] + out[6] * a[11]);
    out[11] = -(out[8] * a[3] + out[9] * a[7] + out[10] * a[11]);
  }
  // 이 다리의 발(F)과 발가락(G)이 골반에서 본 어디에 있는지
  function legFrame(rig, P) {
    setAngles(rig, P);
    chainMat(rig, W_FOOT, rig.F);
    chainMat(rig, W_TOE, rig.G);
  }
  // 뿌리 회전의 둘째 행이 (0, ry, rz)일 때 가장 낮은 발 점의 높이
  function lowOf(rig, ry, rz) {
    let low = 1e9, p = rig.footPts, M = rig.F;
    for (let i = 0; i < p.length; i += 3) {
      const v = ry * (M[4] * p[i] + M[5] * p[i + 1] + M[6] * p[i + 2] + M[7]) + rz * (M[8] * p[i] + M[9] * p[i + 1] + M[10] * p[i + 2] + M[11]);
      if (v < low) low = v;
    }
    p = rig.toePts; M = rig.G;
    for (let i = 0; i < p.length; i += 3) {
      const v = ry * (M[4] * p[i] + M[5] * p[i + 1] + M[6] * p[i + 2] + M[7]) + rz * (M[8] * p[i] + M[9] * p[i + 1] + M[10] * p[i + 2] + M[11]);
      if (v < low) low = v;
    }
    return low;
  }
  // 자세 B(L·R·C)와 디딤 방식에서의 뿌리 변환을 out(3×4)에 쓴다. lead: 두 발 디딤에서 기준으로 삼는 다리.
  function rootFor(B, stance, out, lead) {
    for (let j = 0; j < 12; j++) out[j] = ID12[j];
    if (stance === 'L' || stance === 'R') {
      const rig = MV.rigs[stance];
      legFrame(rig, B[stance]);
      affInv(rig.F, out);
      return out;
    }
    if (stance === 'both') {
      const rig = MV.rigs[lead || 'R'];
      legFrame(rig, B[rig.side]);
      const F = rig.F, a = -Math.atan2(F[9], F[5]), c = Math.cos(a), s = Math.sin(a), h = rig.heel;
      out[5] = c; out[6] = -s; out[9] = s; out[10] = c;
      out[7] = ROOT.restLow - lowOf(rig, c, -s);
      const hy = F[4] * h.x + F[5] * h.y + F[6] * h.z + F[7], hz = F[8] * h.x + F[9] * h.y + F[10] * h.z + F[11];
      out[11] = h.z - (s * hy + c * hz);
      return out;
    }
    let c = 1, s = 0;
    if (stance === 'run') {
      // 고관절 높이의 좌우 축 둘레로 앞으로 숙인다
      c = Math.cos(RUN_LEAN); s = Math.sin(RUN_LEAN);
      const p = ROOT.pivot;
      out[5] = c; out[6] = -s; out[9] = s; out[10] = c;
      out[7] = p.y - (c * p.y - s * p.z); out[11] = p.z - (s * p.y + c * p.z);
      out[7] += MV.runY;
      return out;
    }
    let low = 1e9;
    for (const side of ['L', 'R']) { const rig = MV.rigs[side]; legFrame(rig, B[side]); low = Math.min(low, lowOf(rig, 1, 0)); }
    out[7] = ROOT.restLow - Math.min(low, ROOT.restLow + 0.9);
    return out;
  }
  // 무게중심: 마디마다 몸무게에서 차지하는 몫과 그 마디의 무게중심 자리 (Winter의 표를 따른 어림값)
  function initRoot() {
    const L = MV.rigs.L, R = MV.rigs.R;
    for (const rig of [L, R]) { rig.F = new Float32Array(ID12); rig.G = new Float32Array(ID12); }
    let low = 1e9, hz = 0, tz = 0;
    for (const rig of [L, R]) {
      for (const pts of [rig.footPts, rig.toePts]) for (let i = 1; i < pts.length; i += 3) if (pts[i] < low) low = pts[i];
      hz += rig.heel.z / 2; tz += rig.toe.z / 2;
    }
    ROOT.restLow = low; ROOT.heelZ = hz; ROOT.toeZ = tz;
    floor.position.y = low - 0.002;
    ROOT.pivot.copy(L.hip).add(R.hip).multiplyScalar(0.5); ROOT.pivot.x = 0;
    const segs = ROOT.segs = [], mid = (a, b, t) => a.clone().lerp(b, t);
    for (const rig of [L, R]) {
      segs.push({ rig, w: [1, 0, 0, 0, 0], lv: 0, p: mid(rig.hip, rig.knee, 0.433), m: 0.1 });
      segs.push({ rig, w: [1, 1, 0, 0, 0], lv: 0, p: mid(rig.knee, rig.ankle, 0.433), m: 0.0465 });
      segs.push({ rig, w: W_FOOT, lv: 0, p: mid(rig.heel, rig.mtpC, 0.5).setY((rig.ankle.y + low) / 2), m: 0.0145 });
    }
    let armMass = 0;
    for (const side of ['L', 'R']) {
      const rig = MV.arms[side];
      if (!rig) continue;
      segs.push({ rig, w: [1, 1, 1, 0, 0, 0], lv: rig.girdle, p: mid(rig.gh, rig.elbow, 0.436), m: 0.028 });
      segs.push({ rig, w: [1, 1, 1, 1, 0.5, 0], lv: rig.girdle, p: mid(rig.elbow, rig.wrist, 0.43), m: 0.016 });
      segs.push({ rig, w: W_ARM, lv: rig.girdle, p: mid(rig.wristC, rig.knuckle, 0.8), m: 0.006 });
      armMass += 0.05;
    }
    // 몸통: 골반 · 배(요추 높이) · 가슴(흉추 높이) · 머리와 목. 팔을 준비하지 못했으면 그 몫을 가슴에 얹는다.
    const P = ROOT.pivot;
    segs.push({ rig: null, w: null, lv: 0, p: new THREE.Vector3(0, P.y + 0.04, P.z), m: 0.142 });
    if (AX.ready) {
      const J = AX.joints, nj = J.length, top = AX.n - 1;
      const ab = mid(J[1].c, J[5].c, 0.5), th = J[Math.min(nj - 1, 10)].c.clone();
      ab.z += 0.015; th.z += 0.04;
      segs.push({ rig: null, w: null, lv: axIdx(ab.y), p: ab, m: 0.139 });
      segs.push({ rig: null, w: null, lv: axIdx(th.y), p: th, m: 0.216 + (0.1 - armMass) });
      segs.push({ rig: null, w: null, lv: top, p: new THREE.Vector3(0, J[nj - 1].y + 0.045, J[nj - 1].c.z + 0.01), m: 0.081 });
    } else {
      segs.push({ rig: null, w: null, lv: 0, p: new THREE.Vector3(0, P.y + 0.36, P.z + 0.01), m: 0.436 + (0.1 - armMass) });
    }
    // 균형의 기준: 곧게 선 처음 자세의 무게중심이 떨어지는 자리 (발 길이의 35~55% 안으로 잡는다)
    const Z = MV.zero;
    comWorld(Z, 'none', 'R', null);
    const len = tz - hz;
    ROOT.zStar = clamp(CM[2], hz + 0.35 * len, hz + 0.55 * len);
    // 바벨을 들 때의 기준: 발 가운데 (바벨과 몸을 합친 무게중심이 여기 위에 온다)
    ROOT.zLift = hz + 0.46 * len;
    ROOT.comRest = CM[2];
  }
  // 자세 B의 무게중심(세계 좌표)을 CM에 쓴다. bar: 바벨 {m: 몸무게에 대한 비, y, z}를 더한다 (자리는 세계 좌표).
  const CM = [0, 0, 0];
  function comBody(B) {
    for (const rig of MV.list) setAngles(rig, B[rig.side]);
    if (AX.ready) axSet(B.C);
    let x = 0, y = 0, z = 0;
    for (const s of ROOT.segs) {
      if (s.rig) chainPoint(s.rig, s.w, s.p.x, s.p.y, s.p.z); else { R3[0] = s.p.x; R3[1] = s.p.y; R3[2] = s.p.z; }
      if (s.lv) axPoint(s.lv, R3[0], R3[1], R3[2]);
      x += s.m * R3[0]; y += s.m * R3[1]; z += s.m * R3[2];
    }
    CM[0] = x; CM[1] = y; CM[2] = z;
  }
  function toWorld(M, v) {
    const x = v[0], y = v[1], z = v[2];
    v[0] = M[0] * x + M[1] * y + M[2] * z + M[3]; v[1] = M[4] * x + M[5] * y + M[6] * z + M[7]; v[2] = M[8] * x + M[9] * y + M[10] * z + M[11];
  }
  function comWorld(B, stance, lead, bar) {
    rootFor(B, stance, RT, lead);
    comBody(B);
    toWorld(RT, CM);
    if (bar) { const k = 1 / (1 + bar.m); CM[1] = (CM[1] + bar.m * bar.y) * k; CM[2] = (CM[2] + bar.m * bar.z) * k; CM[0] *= k; }
    return CM;
  }
  const mirrorLegs = (B, from) => { const a = B[from], b = B[otherSide(from)]; for (const k of LEG_KEYS) b[k] = a[k]; };
  const mirrorArms = (B, from) => { const a = B[from], b = B[otherSide(from)]; for (const k of ARM_KEYS) b[k] = a[k]; };
  // 디딘 다리의 각도 하나(key)를 고쳐, 무게중심이 발 가운데(ROOT.zStar) 위에 오게 한다. 못 맞추면 가장 가까운 데서 멈춘다.
  function balance(B, stance, side, key, bar) {
    const P = B[side], lim = POSE_LIMIT[key], both = stance === 'both';
    const f = v => { P[key] = v; if (both) mirrorLegs(B, side); return comWorld(B, stance, side, bar)[2] - ROOT.zStar; };
    let x0 = P[key], f0 = f(x0);
    if (Math.abs(f0) < 0.0015) return true;
    let x1 = clamp(x0 + (f0 > 0 ? -2 : 2) * (key === 'hf' ? 1 : 1), lim[0], lim[1]), f1 = f(x1);
    if (Math.abs(f1) > Math.abs(f0)) { x1 = clamp(x0 - (x1 - x0), lim[0], lim[1]); f1 = f(x1); }
    let bx = Math.abs(f1) < Math.abs(f0) ? x1 : x0, bf = Math.min(Math.abs(f0), Math.abs(f1));
    for (let it = 0; it < 10 && bf > 0.0015; it++) {
      const d = f1 - f0;
      if (Math.abs(d) < 1e-7) break;
      let x2 = x1 - f1 * (x1 - x0) / d;
      x2 = clamp(clamp(x2, x1 - 25, x1 + 25), lim[0], lim[1]);
      if (x2 === x1) break;
      x0 = x1; f0 = f1; x1 = x2; f1 = f(x1);
      if (Math.abs(f1) < bf) { bf = Math.abs(f1); bx = x1; }
    }
    f(bx);
    return bf < 0.004;
  }
  const planted = (f, side) => f.stance === 'both' || f.stance === side;
  // 사이클을 보다가 직접 움직이기 시작하면 사이클에서 벗어난다 (바벨도 내려놓는다). 달리던 중이었으면 골반 고정으로 본다.
  function leaveCycle(f) {
    if (f.phase == null) return;
    if ((CYCLES[f.cycle] || CYCLES.sprint).stance === 'run') f.stance = 'none';
    f.phase = null;
    MV.rootDirty = true; MV.uiDirty = true;
  }
  // 지금 화면에 쓸 디딤 방식: 사이클을 보는 중이면 사이클이 정한다
  function stanceOf(f) {
    if (!f || f.type !== 'move') return 'none';
    if (f.phase != null) return (CYCLES[f.cycle] || CYCLES.sprint).stance;
    return f.stance;
  }
  const QS = new THREE.Quaternion(), QT = new THREE.Quaternion(), PS = new THREE.Vector3(), PT = new THREE.Vector3(), SC = new THREE.Vector3();
  // 매 프레임: 지금 자세(MV.cur)의 뿌리 변환으로 온몸을 옮긴다. 디딤 방식이 바뀌면 잠깐 사이를 이어 준다.
  function stepRoot(dt, force) {
    const f = state.focus, st = stanceOf(f), lead = f && f.side === 'L' ? 'L' : 'R';
    const key = st + (st === 'both' ? lead : '');
    if (key !== ROOT.key) {
      ROOT.key = key;
      if (!reduceMotion) { ROOT.from.copy(ROOT.cur); ROOT.mix = 0; }
      force = true;
    }
    const mixing = ROOT.mix < 1;
    if (!force && !mixing) return false;
    rootFor(MV.cur, st, RT, lead);
    ROOT.to.set(RT[0], RT[1], RT[2], RT[3], RT[4], RT[5], RT[6], RT[7], RT[8], RT[9], RT[10], RT[11], 0, 0, 0, 1);
    if (mixing) {
      ROOT.mix = Math.min(1, ROOT.mix + dt * 4.5);
      const t = ROOT.mix * ROOT.mix * (3 - 2 * ROOT.mix);
      ROOT.from.decompose(PS, QS, SC); ROOT.to.decompose(PT, QT, SC);
      QS.slerp(QT, t); PS.lerp(PT, t); SC.set(1, 1, 1);
      ROOT.cur.compose(PS, QS, SC);
    } else ROOT.cur.copy(ROOT.to);
    body.matrix.copy(ROOT.cur);
    body.updateMatrixWorld(true);
    stageProps(f, st, lead);
    needsRender = true;
    return true;
  }
  // 무게중심 표시와 바벨: 지금 자세(MV.cur)에서의 자리로 옮긴다
  function stageProps(f, st, lead) {
    const on = !!(f && f.type === 'move');
    const lift = on && f.phase != null ? CYCLES[f.cycle].lift : null;
    floor.material.uniforms.uScroll.value = MV.scroll;
    // 바벨
    let bar = null;
    if (lift && BAR.mesh) {
      barPoint(lift, MV.cur);
      V3.set(0, R3[1], R3[2]).applyMatrix4(ROOT.cur);
      BAR.mesh.position.set(0, V3.y, V3.z);
      bar = { m: lift.mass, y: V3.y, z: V3.z };
    }
    if (BAR.mesh) BAR.mesh.visible = !!bar;
    // 무게중심: 발을 디딘 자세에서만 보여 준다
    const show = on && (st === 'both' || st === 'L' || st === 'R');
    COMV.group.visible = show;
    if (!show) return;
    comBody(MV.cur);
    V3.set(CM[0], CM[1], CM[2]).applyMatrix4(ROOT.cur);
    if (bar) { const k = 1 / (1 + bar.m); V3.set(V3.x * k, (V3.y + bar.m * bar.y) * k, (V3.z + bar.m * bar.z) * k); }
    ROOT.com.copy(V3);
    const y0 = ROOT.restLow + 0.003, hgt = Math.max(0.01, V3.y - y0);
    COMV.dot.position.copy(V3);
    COMV.ring.position.set(V3.x, y0, V3.z);
    COMV.line.position.set(V3.x, y0 + hgt / 2, V3.z);
    COMV.line.scale.set(1, hgt, 1);
    // 앞뒤로 발바닥 위에 있는지 (뒤꿈치와 발끝에서 2cm 안쪽).
    // 한 발 디딤이어도 다른 발이 바닥에 닿아 있으면(3.5cm 안) 그 발까지가 지지면이다 (런지처럼 앞뒤로 벌려 선 자세).
    let z0 = ROOT.heelZ, z1 = ROOT.toeZ;
    if (st !== 'both') {
      const rig = MV.rigs[otherSide(st)], M = ROOT.cur.elements;
      for (const [p, w] of [[rig.heel, W_FOOT], [rig.mtpC, W_FOOT], [rig.toe, W_TOE]]) {
        chainPoint(rig, w, p.x, p.y, p.z);
        const y = M[1] * R3[0] + M[5] * R3[1] + M[9] * R3[2] + M[13], z = M[2] * R3[0] + M[6] * R3[1] + M[10] * R3[2] + M[14];
        if (y < ROOT.restLow + 0.035) { z0 = Math.min(z0, z); z1 = Math.max(z1, z); }
      }
    }
    const ok = ROOT.com.z > z0 + 0.02 && ROOT.com.z < z1 - 0.02;
    if (ok !== ROOT.comOK) { ROOT.comOK = ok; COMV.mat.color.copy(ok ? COMV.good : COMV.bad); MV.uiDirty = true; }
  }
  // 움직임 모드를 벗어날 때: 처음 자세로 바로 돌려놓는다 (이어서 고른 것에 화면을 맞출 때 제자리의 모양을 보도록)
  function restNow() {
    let d = 0;
    for (const [s, keys] of POSE_SETS) for (const k of keys) { d = Math.max(d, Math.abs(MV.cur[s][k])); MV.cur[s][k] = 0; }
    if (d >= 1e-4) applyPose();
    ROOT.key = 'none'; ROOT.mix = 1;
    stepRoot(0, true);
  }
  // 매 프레임: 재생 중이면 사이클을 넘기고, 보여 줄 자세(움직임 모드가 아니면 처음 자세)로 다가간다
  function stepPose(dt) {
    if (!MV.ready) return false;
    const f = state.focus, on = !!(f && f.type === 'move');
    if (on && MV.playing) { cyclePose(f, ((f.phase || 0) + dt * 100 / (CYCLES[f.cycle] || CYCLES.sprint).sec) % 100, dt); MV.snap = true; }
    const goal = on ? f.pose : MV.zero, cur = MV.cur;
    let diff = 0;
    for (const [s, keys] of POSE_SETS) for (const k of keys) diff = Math.max(diff, Math.abs(goal[s][k] - cur[s][k]));
    let moved = false;
    if (diff >= 1e-4) {
      const kk = (MV.snap || reduceMotion) ? 1 : 1 - Math.exp(-dt * 10);
      for (const [s, keys] of POSE_SETS) for (const k of keys) {
        const t = goal[s][k];
        let v = cur[s][k] + (t - cur[s][k]) * kk;
        if (Math.abs(t - v) < 0.06) v = t;
        cur[s][k] = v;
      }
      moved = applyPose();
    }
    MV.snap = false;
    const rooted = stepRoot(dt, moved || MV.rootDirty);
    MV.rootDirty = false;
    return moved || rooted;
  }

  // ── 사이클 ──
  // 전력 질주 한 사이클의 대략적인 관절 각도. [사이클 %, 고관절 굴곡, 무릎 굴곡, 발목 배측굴곡], 0% = 발이 닿는 순간
  const SPRINT = [
    [0, 45, 25, 0], [6, 30, 38, 12], [12, 15, 42, 20], [18, 0, 35, 10], [24, -12, 25, -25], [32, -15, 55, -20],
    [40, 0, 90, -5], [50, 30, 120, 5], [60, 60, 125, 8], [70, 80, 105, 8], [80, 85, 70, 5], [90, 70, 35, 2]
  ];
  // 사이클마다: 이름, 한 번 도는 시간(실제보다 훨씬 느리게), 디딤 방식, 바벨(무게는 몸무게에 대한 비), 바로 가기, 구간 이름
  const CYCLES = {
    sprint: {
      name: '스프린트', label: '스프린트 한 사이클', sec: 2.8, stance: 'run', lift: null,
      stops: [['접지', 0], ['지지 중기', 12], ['밀어내기', 24], ['발 당기기', 40], ['무릎 올리기', 65], ['접지 직전', 90]],
      phases: [[0, '접지'], [5, '지지 중기'], [18, '밀어내기'], [27, '스윙 초기 · 발 당기기'], [50, '스윙 중기 · 무릎 올리기'], [80, '스윙 후기 · 접지 직전'], [97, '접지']]
    },
    squat: {
      name: '스쿼트', label: '스쿼트 한 번', sec: 4.6, stance: 'both', lift: { kind: 'squat', mass: 1, neck: 0.55 },
      stops: [['선 자세', 0], ['내려가는 중', 27], ['맨 아래', 50], ['올라오는 중', 73]],
      phases: [[0, '선 자세'], [4, '내려가는 구간'], [45, '맨 아래'], [55, '올라오는 구간'], [96, '선 자세']]
    },
    dead: {
      name: '데드리프트', label: '데드리프트 한 번', sec: 4.6, stance: 'both', lift: { kind: 'dead', mass: 1.2, neck: 0.35 },
      stops: [['바닥', 0], ['무릎 높이', 22], ['선 자세', 50], ['내려놓는 중', 78]],
      phases: [[0, '바닥에서 시작'], [4, '바닥 → 무릎'], [22, '무릎 → 선 자세'], [45, '선 자세'], [55, '내려놓는 구간'], [96, '바닥']]
    },
    hinge: {
      name: '힙 힌지', label: '힙 힌지(루마니안 데드리프트) 한 번', sec: 4.6, stance: 'both', lift: { kind: 'hinge', mass: 0.6, neck: 0.35 },
      stops: [['선 자세', 0], ['내려가는 중', 27], ['맨 아래', 50], ['올라오는 중', 73]],
      phases: [[0, '선 자세'], [4, '엉덩이를 뒤로 빼는 구간'], [45, '맨 아래'], [55, '올라오는 구간'], [96, '선 자세']]
    }
  };
  const CYCLE_KEYS = ['sprint', 'squat', 'dead', 'hinge'];
  function sprintAt(t) {
    const n = SPRINT.length;
    t = ((t % 100) + 100) % 100;
    // 표는 100%에서 0%로 이어진다: k번째 점의 시각과 값 (k는 −1 … n+1)
    const T = k => SPRINT[((k % n) + n) % n][0] + 100 * Math.floor(k / n);
    const V = (k, c) => SPRINT[((k % n) + n) % n][c];
    let i = 0;
    for (let k = 0; k < n; k++) if (T(k) <= t) i = k;
    const span = T(i + 1) - T(i), u = (t - T(i)) / span, u2 = u * u, u3 = u2 * u, out = [0, 0, 0];
    for (let c = 1; c <= 3; c++) {
      const m0 = (V(i + 1, c) - V(i - 1, c)) / (T(i + 1) - T(i - 1)) * span, m1 = (V(i + 2, c) - V(i, c)) / (T(i + 2) - T(i)) * span;
      out[c - 1] = (2 * u3 - 3 * u2 + 1) * V(i, c) + (u3 - 2 * u2 + u) * m0 + (-2 * u3 + 3 * u2) * V(i + 1, c) + (u3 - u2) * m1;
    }
    return {
      hf: clamp(out[0], POSE_LIMIT.hf[0], POSE_LIMIT.hf[1]),
      kf: clamp(out[1], POSE_LIMIT.kf[0], POSE_LIMIT.kf[1]), af: clamp(out[2], POSE_LIMIT.af[0], POSE_LIMIT.af[1])
    };
  }
  function phaseName(cycle, t) {
    const list = CYCLES[cycle].phases;
    let name = list[0][1];
    for (const [from, label] of list) if (t >= from) name = label;
    return name;
  }
  // 한쪽의 온몸 자세: 다리는 표에서 읽고, 팔은 반대쪽 다리와 같은 박자로 흔든다 (같은 쪽 다리가 앞으로 나올 때 그 팔은 뒤로 간다).
  // 팔은 표가 아니라 대략 잡은 값이다: 어깨 신전 50° ~ 굴곡 45°, 팔꿈치 굴곡 70° ~ 105°. 손은 엄지가 위로 오게 돌려 둔다.
  // 발끝으로 밀어낼 때는 발가락이 젖혀진다.
  function sprintSide(t) {
    const P = Object.assign(zeroPose(), sprintAt(t)), o = sprintAt(t + 50), u = ((t % 100) + 100) % 100;
    P.tf = 40 * smooth(13, 23, u) * (1 - smooth(25, 33, u));
    P.sf = clamp(0.95 * o.hf - 36, POSE_LIMIT.sf[0], POSE_LIMIT.sf[1]);
    P.sa = 6; P.sr = 12; P.fp = FP0;
    P.ef = clamp(88 + 17 * (P.sf + 5) / 50 - MV.ef0, POSE_LIMIT.ef[0], POSE_LIMIT.ef[1]);
    return P;
  }
  // 달리기의 높이와 바닥이 흘러간 거리: 디딤 구간(0~25%, 50~75%)에는 가장 낮은 발이 바닥에 닿고,
  // 뜬 구간에는 앞뒤 높이를 이으며 조금 떠오른다. 바닥은 디딘 발의 앞꿈치가 뒤로 가는 만큼 흘러간다.
  let RUN = null;
  function buildRun() {
    if (RUN) return RUN;
    const n = 100, low = new Float32Array(n + 1), ball = new Float32Array(n + 1), B = zeroBody();
    const c = Math.cos(RUN_LEAN), s = Math.sin(RUN_LEAN), p = ROOT.pivot, ty = p.y - (c * p.y - s * p.z);
    const R = MV.rigs.R, L = MV.rigs.L, m = R.mtpC;
    for (let i = 0; i <= n; i++) {
      B.R = sprintSide(i); B.L = sprintSide(i + 50);
      legFrame(L, B.L); legFrame(R, B.R);
      low[i] = Math.min(lowOf(L, c, -s), lowOf(R, c, -s)) + ty;
      const F = R.F;
      ball[i] = s * (F[4] * m.x + F[5] * m.y + F[6] * m.z + F[7]) + c * (F[8] * m.x + F[9] * m.y + F[10] * m.z + F[11]);
    }
    const y = new Float32Array(n + 1), sc = new Float32Array(n + 1), at = i => ROOT.restLow - low[i];
    const step = ball[0] - ball[25], v = step / 25;
    for (let i = 0; i <= n; i++) {
      const t = i % 50, base = i - t;
      if (t <= 25) { y[i] = at(i); sc[i] = ball[0] - ball[t]; }
      else {
        const u = (t - 25) / 25, a = at(base + 25), b = at(base + 50);
        y[i] = Math.max(a + (b - a) * u + 0.035 * 4 * u * (1 - u), at(i));
        sc[i] = step + v * (t - 25);
      }
      if (i >= 50) sc[i] += step + v * 25;
    }
    sc[n] = 2 * (step + v * 25);
    RUN = { y, s: sc, total: sc[n] };
    return RUN;
  }
  // 각도 몇 개(vars: [자세, 이름])를 고쳐 resid(r)가 모두 0이 되게 한다 (뉴턴법. 기울기는 조금 움직여서 재고, 나아지는 걸음만 딛는다)
  function solveVars(vars, resid) {
    const n = vars.length, r0 = new Float64Array(n), r1 = new Float64Array(n), dx = new Float64Array(n), x0 = new Float64Array(n), J = [];
    for (let i = 0; i < n; i++) J.push(new Float64Array(n + 1));
    const worst = r => { let e = 0; for (let i = 0; i < n; i++) e = Math.max(e, Math.abs(r[i])); return e; };
    const size = r => { let e = 0; for (let i = 0; i < n; i++) e += r[i] * r[i]; return e; };
    for (let it = 0; it < 24; it++) {
      resid(r0);
      if (worst(r0) < 2e-4) return worst(r0);
      for (let j = 0; j < n; j++) {
        const P = vars[j][0], k = vars[j][1], keep = P[k];
        x0[j] = keep;
        P[k] = keep + 0.5; resid(r1); P[k] = keep;
        for (let i = 0; i < n; i++) J[i][j] = (r1[i] - r0[i]) / 0.5;
      }
      for (let i = 0; i < n; i++) J[i][n] = -r0[i];
      let ok = true;
      for (let i = 0; i < n; i++) {
        let piv = i;
        for (let q = i + 1; q < n; q++) if (Math.abs(J[q][i]) > Math.abs(J[piv][i])) piv = q;
        if (Math.abs(J[piv][i]) < 1e-10) { ok = false; break; }
        const tm = J[i]; J[i] = J[piv]; J[piv] = tm;
        for (let q = i + 1; q < n; q++) { const f = J[q][i] / J[i][i]; for (let cc = i; cc <= n; cc++) J[q][cc] -= f * J[i][cc]; }
      }
      if (!ok) break;
      for (let i = n - 1; i >= 0; i--) { let sm = J[i][n]; for (let cc = i + 1; cc < n; cc++) sm -= J[i][cc] * dx[cc]; dx[i] = sm / J[i][i]; }
      let big = 0;
      for (let j = 0; j < n; j++) big = Math.max(big, Math.abs(dx[j]));
      let k = big > 12 ? 12 / big : 1, better = false;
      const base = size(r0);
      for (let tr = 0; tr < 6 && !better; tr++, k *= 0.5) {
        for (let j = 0; j < n; j++) { const P = vars[j][0], key = vars[j][1], lim = POSE_LIMIT[key]; P[key] = clamp(x0[j] + dx[j] * k, lim[0], lim[1]); }
        resid(r1);
        better = size(r1) < base;
      }
      if (!better) { for (let j = 0; j < n; j++) vars[j][0][vars[j][1]] = x0[j]; break; }
    }
    resid(r0);
    return worst(r0);
  }
  // 각도 몇 개를 조금씩 옮겨 가며 cost()가 가장 작아지는 데를 찾는다 (큰 걸음에서 작은 걸음으로)
  function fitVars(vars, cost) {
    let best = cost();
    for (let step = 16; step >= 0.125; step /= 2) {
      for (let pass = 0, moved = true; moved && pass < 24; pass++) {
        moved = false;
        for (const v of vars) for (const dir of [1, -1]) {
          const P = v[0], k = v[1], keep = P[k], nv = clamp(keep + dir * step, POSE_LIMIT[k][0], POSE_LIMIT[k][1]);
          if (nv === keep) continue;
          P[k] = nv;
          const c = cost();
          if (c < best - 1e-9) { best = c; moved = true; } else P[k] = keep;
        }
      }
    }
    return best;
  }

  // ── 바벨 ──
  const BAR = { mesh: null, back: new THREE.Vector3(), lvBack: 0, w: [0, 0], lean: 0 };
  function buildBar() {
    if (BAR.mesh) return;
    // 스쿼트에서 바벨이 얹히는 자리: 견봉 높이에서 등 쪽 겉면(승모근) 바로 뒤
    const arm = MV.arms.R, y = arm.ac.y - 0.004;
    let zmin = 1e9;
    for (const e of arm.all) {
      if (!/trapezius|deltoid|supraspinatus/.test(e.J.def.k)) continue;
      const c = e.p.mesh.position;
      for (let j = 0; j < e.l0.length; j += 3) {
        const x = Math.abs(e.l0[j] + c.x), yy = e.l0[j + 1] + c.y, z = e.l0[j + 2] + c.z;
        if (x > 0.03 && x < 0.13 && Math.abs(yy - y) < 0.012 && z < zmin) zmin = z;
      }
    }
    if (zmin > 1e8) zmin = arm.scapC.z - 0.05;
    BAR.back.set(0, y, zmin - 0.013);
    // 바벨은 흉곽을 따라간다 (목을 젖혀도 움직이지 않게, 목의 맨 아래 마디보다 낮은 칸에 붙인다)
    BAR.lvBack = 0;
    if (AX.ready) { const J = AX.joints, c7 = J[J.length - 8]; BAR.lvBack = Math.min(axIdx(y), axIdx(c7.y - c7.d - 0.004)); }
    // 봉은 또렷하게, 원판은 비치게 그린다 (옆에서 볼 때 원판이 몸을 가리지 않도록)
    const g = new THREE.Group();
    const steel = new THREE.MeshStandardMaterial({ color: lin(0xc3cad0), roughness: 0.42, metalness: 0.25 });
    const hub = new THREE.MeshStandardMaterial({ color: lin(0x8f989e), roughness: 0.5, metalness: 0.2 });
    const plate = new THREE.MeshStandardMaterial({ color: lin(0x56646c), roughness: 0.85, metalness: 0, transparent: true, opacity: 0.3, depthWrite: false });
    const cyl = (r, len, x, mat, seg) => { const m = new THREE.Mesh(new THREE.CylinderGeometry(r, r, len, seg || 24), mat); m.rotation.z = Math.PI / 2; m.position.x = x; g.add(m); return m; };
    cyl(0.0125, 1.32, 0, steel);
    for (const s of [1, -1]) {
      cyl(0.036, 0.03, s * 0.675, hub);
      cyl(0.025, 0.41, s * 0.895, steel);
      cyl(0.225, 0.13, s * 0.761, plate, 56).renderOrder = 5;
      cyl(0.07, 0.136, s * 0.761, hub);
      cyl(0.04, 0.045, s * 0.855, hub);
    }
    g.visible = false;
    props.add(g);
    BAR.mesh = g;
  }
  // 바벨 가운데의 자리(골반에서 본 좌표)를 R3에 쓴다. 스쿼트는 등 위, 데드리프트·힙 힌지는 두 손 사이.
  function barPoint(lift, B) {
    if (lift.kind === 'squat') {
      R3[0] = 0; R3[1] = BAR.back.y; R3[2] = BAR.back.z;
      if (BAR.lvBack) { axSet(B.C); axPoint(BAR.lvBack, R3[0], R3[1], R3[2]); }
      return;
    }
    const arm = MV.arms.R, g = arm.grip;
    setAngles(arm, B.R);
    chainPoint(arm, W_ARM, g.x, g.y, g.z);
    if (AX.ready) { axSet(B.C); axPoint(arm.girdle, R3[0], R3[1], R3[2]); }
    R3[0] = 0;
  }
  // 상체가 숙여지는 만큼(lean, 도) 목을 젖혀 앞을 본다 (스쿼트는 많이, 데드리프트는 조금)
  const liftNeck = (lift, lean) => clamp(-lift.neck * lean, POSE_LIMIT.nx[0], POSE_LIMIT.nx[1]);
  // 자세 B의 무게중심(바벨 포함)과 바벨의 자리(세계 좌표: BAR.w = [y, z]), 상체가 숙여진 각도(BAR.lean)
  function liftCom(B, lift) {
    mirrorLegs(B, 'R'); mirrorArms(B, 'R');
    rootFor(B, 'both', RT, 'R');
    BAR.lean = Math.atan2(RT[9], RT[5]) / DEG;
    B.C.nx = liftNeck(lift, BAR.lean);
    comWorld(B, 'both', 'R', null);
    barPoint(lift, B);
    toWorld(RT, R3);
    BAR.w[0] = R3[1]; BAR.w[1] = R3[2];
    return (CM[2] + lift.mass * R3[2]) / (1 + lift.mass);
  }
  // ── 다리 앞면 ── 데드리프트·힙 힌지에서는 바벨이 정강이와 허벅지를 스치며 오르내린다.
  // 처음 자세에서 높이마다 가장 앞에 있는 점을, 정강이를 따라 움직이는 점들과 허벅지를 따라 움직이는 점들로 나눠 적어 둔다.
  const W_THIGH = [1, 0, 0, 0, 0], W_SHIN = [1, 1, 0, 0, 0];
  let FRONT = null;
  function legFront() {
    if (FRONT) return FRONT;
    const leg = MV.rigs.R, kY = leg.knee.y, hY = leg.hip.y, aY = leg.ankle.y, x0 = leg.hip.x, clouds = [];
    for (const e of leg.soft) {
      const c = e.p.mesh.position, a = e.l0, o = new Float32Array(a.length);
      for (let j = 0; j < a.length; j += 3) { o[j] = a[j] + c.x; o[j + 1] = a[j + 1] + c.y; o[j + 2] = a[j + 2] + c.z; }
      clouds.push(o);
    }
    for (const e of leg.rigid) clouds.push(worldOf(e.p));
    const scan = y => {
      let best = -1e9;
      for (const a of clouds) for (let j = 0; j < a.length; j += 3) if (Math.abs(a[j + 1] - y) < 0.012 && Math.abs(a[j] - x0) < 0.09 && a[j + 2] > best) best = a[j + 2];
      return [y, best > -1e8 ? best : leg.knee.z + 0.04];
    };
    FRONT = {
      x: x0,
      shin: [aY + 0.08, aY + 0.16, aY + 0.24, kY - 0.07, kY - 0.03, kY + 0.005, kY + 0.035].map(scan),
      thigh: [kY + 0.075, kY + 0.12, kY + 0.18, kY + 0.26, hY - 0.1, hY - 0.04].map(scan),
      q: new Float64Array(26)
    };
    return FRONT;
  }
  // 점 (y, z)(세계 좌표)에서 다리 앞면까지의 거리. 앞에 있으면 +. (방금 liftCom으로 잡은 자세에서)
  function frontGap(by, bz) {
    const F = FRONT, leg = MV.rigs.R, q = F.q;
    let n = 0;
    for (const [y, z] of F.shin) { chainPoint(leg, W_SHIN, F.x, y, z); toWorld(RT, R3); q[n++] = R3[1]; q[n++] = R3[2]; }
    for (const [y, z] of F.thigh) { chainPoint(leg, W_THIGH, F.x, y, z); toWorld(RT, R3); q[n++] = R3[1]; q[n++] = R3[2]; }
    let best = 1e9, sign = 1;
    for (let i = 0; i + 3 < n; i += 2) {
      const ay = q[i], az = q[i + 1], dy = q[i + 2] - ay, dz = q[i + 3] - az;
      const t = clamp(((by - ay) * dy + (bz - az) * dz) / (dy * dy + dz * dz || 1e-12), 0, 1), ey = by - ay - dy * t, ez = bz - az - dz * t, d2 = ey * ey + ez * ez;
      if (d2 < best) { best = d2; sign = dy * (bz - az) - dz * (by - ay) >= 0 ? 1 : -1; }
    }
    return sign * Math.sqrt(best);
  }
  // 스쿼트의 팔: 손이 어깨 바깥에서 바벨을 뒤·아래로 받친다 (손바닥은 앞·위를 본다). 팔꿈치는 아래·뒤를 향한다.
  // 팔꿈치 자리 → 손목 자리 → 손의 방향 순서로 맞추고, 마지막에 한꺼번에 다듬는다.
  function squatArm(A, arm) {
    const W_UP = [1, 1, 1, 0, 0, 0], BETA = 30 * DEG, PSI = 28 * DEG, V = THREE.Vector3;
    A.cp = -8;                                              // 견갑골을 모은다
    setAngles(arm, A);
    chainPoint(arm, [1, 1, 0, 0, 0, 0], arm.gh.x, arm.gh.y, arm.gh.z);
    const S = new V(R3[0], R3[1], R3[2]), side = S.x < 0 ? -1 : 1;
    const Lu = arm.gh.distanceTo(arm.elbow), Lf = arm.elbow.distanceTo(arm.wristC);
    const nt = new V(0, Math.sin(BETA), Math.cos(BETA)), g = arm.grip, n = arm.palmN, a = arm.wfAxis;
    let G = null, Wt = null, grip = 0.15;
    // 손 너비: 팔꿈치가 다 접히지 않고도 닿는 데까지 넓힌다
    for (; grip < 0.3; grip += 0.01) {
      G = new V(S.x + side * grip, BAR.back.y, BAR.back.z);
      Wt = G.clone().add(new V(0, -0.072, -0.008));
      const D = Wt.distanceTo(S), bend = 180 - Math.acos(clamp((Lu * Lu + Lf * Lf - D * D) / (2 * Lu * Lf), -1, 1)) / DEG;
      if (bend <= POSE_LIMIT.ef[1] + MV.ef0 - 8) break;
    }
    const u = Wt.clone().sub(S), D = u.length();
    u.normalize();
    const along = clamp((Lu * Lu - Lf * Lf + D * D) / (2 * D), -Lu, Lu), rad = Math.sqrt(Math.max(0, Lu * Lu - along * along));
    const e1 = new V(0, -1, 0).addScaledVector(u, u.y).normalize(), e2 = new V().crossVectors(u, e1);
    if (e2.z > 0) e2.negate();
    const E = S.clone().addScaledVector(u, along).addScaledVector(e1, rad * Math.cos(PSI)).addScaledVector(e2, rad * Math.sin(PSI));
    const d2 = (w, p, t) => { setAngles(arm, A); chainPoint(arm, w, p.x, p.y, p.z); const x = R3[0] - t.x, y = R3[1] - t.y, z = R3[2] - t.z; return x * x + y * y + z * z; };
    const full = () => {
      setAngles(arm, A);
      chainPoint(arm, W_ARM, g.x, g.y, g.z);
      const gx = R3[0], gy = R3[1], gz = R3[2];
      let c = ((gx - G.x) * (gx - G.x) + (gy - G.y) * (gy - G.y) + (gz - G.z) * (gz - G.z)) / 1e-4;
      chainPoint(arm, W_ARM, g.x + n.x * 0.05, g.y + n.y * 0.05, g.z + n.z * 0.05);
      c += 3 * (1 - ((R3[0] - gx) * nt.x + (R3[1] - gy) * nt.y + (R3[2] - gz) * nt.z) / 0.05);
      chainPoint(arm, W_ARM, g.x + a.x * 0.05, g.y + a.y * 0.05, g.z + a.z * 0.05);
      const ax = (R3[0] - gx) / 0.05;
      return c + 3 * (1 - ax * ax);
    };
    Object.assign(A, { sf: -20, sa: 30, sr: -40, ef: 120 - MV.ef0, fp: 150, wf: -40, wd: 0 });
    fitVars([[A, 'sf'], [A, 'sa']], () => d2(W_UP, arm.elbow, E));
    fitVars([[A, 'sr'], [A, 'ef']], () => d2(W_ARM, arm.wristC, Wt));
    fitVars([[A, 'fp'], [A, 'wf'], [A, 'wd']], full);
    const keys = ['sf', 'sa', 'sr', 'ef', 'fp', 'wf', 'wd'], A1 = {};
    for (const k of keys) A1[k] = A[k];
    const err = fitVars(keys.map(k => [A, k]), () => { let c = full(); for (const k of keys) c += 2e-4 * (A[k] - A1[k]) * (A[k] - A1[k]); return c; });
    return { grip, err };
  }
  // ── 스쿼트·데드리프트·힙 힌지 ── 깊이(0~1)를 K칸으로 나눠 자세를 미리 풀어 둔다. 무게중심(몸 + 바벨)은 늘 발 가운데 위에 둔다.
  //  · 스쿼트(역도 선수의 하이바 스쿼트): 무릎과 발목을 깊이에 따라 굽히고(무릎이 발끝을 넘어 앞으로 많이 나간다),
  //    무게중심이 맞도록 고관절 각도를 푼다. 그래서 상체가 서 있다. 발은 어깨너비에 발끝을 22° 벌리고,
  //    발바닥이 바닥에 붙어 있도록 고관절의 외전·회전과 발의 회내·회외를 함께 푼다.
  //  · 데드리프트: 바닥에서는 바벨이 발 가운데 위에서 정강이에 닿아 있다. 무릎을 펴 가는 동안 바벨은 다리 앞면을 스치고,
  //    정강이는 바벨이 무릎을 지날 때 곧게 선다. 고관절과 어깨 각도는 바벨이 다리에 닿고 무게중심이 맞도록 푼다.
  //  · 힙 힌지(루마니안 데드리프트): 무릎은 살짝만 굽힌 채 고관절을 접는다. 발목과 어깨 각도를 풀면 엉덩이가 뒤로 빠진다.
  const LIFT = {}, LIFT_K = 24, BAR_GAP = 0.0125 + 0.004;
  function buildLift(kind) {
    if (LIFT[kind]) return LIFT[kind];
    buildBar();
    const lift = CYCLES[kind].lift, K = LIFT_K, B = zeroBody(), P = B.R, A = B.R, leg = MV.rigs.R, arm = MV.arms.R, zS = ROOT.zLift;
    const legs = new Array(K + 1), arms = new Array(K + 1), out = { leg: legs, arm: null, arms: null, miss: 0, y: new Float32Array(K + 1), lean: new Float32Array(K + 1), com: new Float32Array(K + 1), gap: new Float32Array(K + 1), info: {} };
    const keepLeg = () => { const o = {}; for (const k of LEG_KEYS) o[k] = P[k]; return o; };
    const keepArm = () => { const o = {}; for (const k of ARM_KEYS) o[k] = A[k]; return o; };
    // 못 풀면 풀기 전 값으로 되돌린다
    const tryVars = (vars, resid) => {
      const keep = vars.map(v => v[0][v[1]]);
      if (solveVars(vars, resid) <= 4e-3) return true;
      out.miss++;
      vars.forEach((v, i) => { v[0][v[1]] = keep[i]; });
      return false;
    };
    // i번째 칸에 지금 자세를 적는다
    const note = i => { out.com[i] = liftCom(B, lift); legs[i] = keepLeg(); arms[i] = keepArm(); out.y[i] = BAR.w[0]; out.lean[i] = BAR.lean; if (FRONT) out.gap[i] = frontGap(BAR.w[0], BAR.w[1]) - 0.0125; };
    LIFT[kind] = out;
    if (kind === 'squat') {
      out.info.arm = squatArm(A, arm);
      out.arm = keepArm();
      out.arms = null;
      // 다리: 발 자리(너비·벌림·바닥에 붙기)와 무게중심
      const h = leg.heel, fw = leg.fwd, F = leg.F;
      const half = clamp(Math.abs(arm.gh.x) - 0.035, Math.abs(h.x) + 0.02, Math.abs(h.x) + 0.11), toe = 22 * DEG;
      const resid = r => {
        r[0] = liftCom(B, lift) - zS;
        r[1] = -(F[0] * h.x + F[1] * h.y + F[2] * h.z + F[3]) - half;
        const fx = F[0] * fw.x + F[1] * fw.y + F[2] * fw.z, fy = F[4] * fw.x + F[5] * fw.y + F[6] * fw.z, fz = F[8] * fw.x + F[9] * fw.y + F[10] * fw.z;
        r[2] = Math.atan2(-fx, RT[9] * fy + RT[10] * fz) - toe;
        r[3] = F[1];
      };
      // 선 자세: 바벨을 지면 몸 전체가 발목에서 조금 앞으로 기운다
      Object.assign(P, { hf: 2, kf: 0, af: 3, ha: 8, hr: -12 });
      tryVars([[P, 'af'], [P, 'ha'], [P, 'hr'], [P, 'ai']], resid);
      const a0 = P.af, KF = 138, AF = 43;
      for (let i = 0; i <= K; i++) {
        const d = i / K;
        P.kf = KF * d; P.af = a0 + (AF - a0) * (1 - Math.pow(1 - d, 1.7));
        tryVars([[P, 'hf'], [P, 'ha'], [P, 'hr'], [P, 'ai']], resid);
        note(i);
      }
      return out;
    }
    // 데드리프트·힙 힌지. 팔: 곧게 펴고 손등이 앞을 보게(오버핸드) 잡는다. 손은 허벅지 바로 바깥에 온다.
    // 상체가 숙여질수록 팔이 늘어뜨려져 견갑골이 내려가고 앞으로 나온다(scap: 0~1).
    out.arms = arms;
    Object.assign(A, { ef: -MV.ef0, sr: 18, fp: 160 });
    const g = arm.grip, gx = Math.abs(arm.gh.x) + 0.05, W_GH = [1, 1, 0, 0, 0, 0];
    const hang = scap => {
      A.ce = -8 * scap; A.cp = 18 * scap;
      fitVars([[A, 'sa']], () => { setAngles(arm, A); chainPoint(arm, W_ARM, g.x, g.y, g.z); const e = Math.abs(R3[0]) - gx; return e * e; });
    };
    legFront();
    const gap = () => frontGap(BAR.w[0], BAR.w[1]) - BAR_GAP;
    // 어깨 관절이 바벨보다 얼마나 앞에 있는지 (방금 liftCom으로 잡은 자세에서)
    const ahead = () => {
      chainPoint(arm, W_GH, arm.gh.x, arm.gh.y, arm.gh.z);
      if (AX.ready) axPoint(arm.girdle, R3[0], R3[1], R3[2]);
      toWorld(RT, R3);
      return R3[2] - BAR.w[1];
    };
    // 발 자리: 고관절·무릎을 접어도 발뒤꿈치 너비와 발끝 방향이 선 자세 그대로이고 발바닥이 바닥에 붙어 있게 한다
    // (무릎 축이 조금 비스듬해서, 앞뒤로만 접으면 깊이 숙일수록 두 발 사이가 벌어진다). 방금 liftCom으로 잡은 자세에서 잰다.
    const fh = leg.heel, ffw = leg.fwd, FF = leg.F, half0 = -fh.x, toe0 = Math.atan2(-ffw.x, ffw.z);
    const FOOT = [[P, 'ha'], [P, 'hr'], [P, 'ai']];
    const foot = (r, o) => {
      r[o] = -(FF[0] * fh.x + FF[1] * fh.y + FF[2] * fh.z + FF[3]) - half0;
      const fx = FF[0] * ffw.x + FF[1] * ffw.y + FF[2] * ffw.z, fy = FF[4] * ffw.x + FF[5] * ffw.y + FF[6] * ffw.z, fz = FF[8] * ffw.x + FF[9] * ffw.y + FF[10] * ffw.z;
      r[o + 1] = Math.atan2(-fx, RT[9] * fy + RT[10] * fz) - toe0;
      r[o + 2] = FF[1];
    };
    const held = r => { const cz = liftCom(B, lift); r[0] = gap(); r[1] = cz - zS; foot(r, 2); };
    // 선 자세(락아웃): 고관절과 무릎을 다 펴고, 바벨은 허벅지 앞에 닿아 있다. 무게중심이 발 가운데 위에 오도록 몸이 살짝 뒤로 기운다.
    hang(0);
    P.af = -2; A.sf = 6;
    tryVars([[P, 'af'], [A, 'sf']].concat(FOOT), held);
    liftCom(B, lift);
    const top = { af: P.af, y: BAR.w[0], z: BAR.w[1], ahead: ahead(), leg: keepLeg(), arm: keepArm() };
    out.info.top = { af: P.af, sf: A.sf, y: BAR.w[0], z: BAR.w[1], ahead: top.ahead };
    if (kind === 'dead') {
      // 바닥: 바벨은 원판 반지름 높이에서 발 가운데보다 조금 앞에 있고, 정강이가 거기에 닿아 있다. 어깨는 바벨보다 조금 앞에 온다.
      // (바벨이 바닥에 놓여 있는 동안에는 몸의 무게중심이 발 가운데보다 뒤에 있어도 된다. 그래서 여기서는 무게중심 대신 어깨 자리로 푼다.)
      const yF = ROOT.restLow + 0.225, zB = zS + 0.015, yK = leg.knee.y + 0.02, D0 = 0.09;
      hang(1);
      Object.assign(P, { af: 7, kf: 70, hf: 125 }); A.sf = 58;
      tryVars([[P, 'af'], [P, 'kf'], [P, 'hf'], [A, 'sf']].concat(FOOT), r => { liftCom(B, lift); r[0] = BAR.w[0] - yF; r[1] = BAR.w[1] - zB; r[2] = gap(); r[3] = ahead() - D0; foot(r, 4); });
      const kf0 = P.kf;
      note(0);
      out.info.bot = { af: P.af, kf: P.kf, hf: P.hf, sf: A.sf, y: BAR.w[0], z: BAR.w[1], lean: BAR.lean };
      // 무릎을 고르게 펴 간다.
      //  · 바벨이 무릎을 지날 때까지: 바벨은 곧게 위로 오르고 정강이가 바벨에 닿은 채 따라 선다 (무릎이 뒤로 빠진다). 어깨는 바벨보다 앞에 있다.
      //  · 그 뒤: 무릎과 고관절을 같은 박자로 펴고, 바벨은 허벅지를 스치며 오른다. 발목과 어깨는 무게중심이 맞도록 푼다
      //    (무게중심은 무릎을 지날 때의 자리에서 발 가운데로 옮겨 간다).
      let up = null;
      const low = [[P, 'hf'], [A, 'sf'], [P, 'af']].concat(FOOT);
      for (let i = 1; i < K; i++) {
        const u = i / K, keep = [P.hf, A.sf, P.af, P.ha, P.hr, P.ai];
        P.kf = kf0 * (1 - u);
        hang(1 - u);
        if (!up) {
          const ok = tryVars(low, r => { liftCom(B, lift); r[0] = BAR.w[1] - zB; r[1] = gap(); r[2] = ahead() - D0; foot(r, 3); });
          liftCom(B, lift);
          if (!ok || BAR.w[0] > yK) { up = { i: i - 1, hf: keep[0], com: out.com[i - 1] }; if (!ok) out.miss--; P.hf = keep[0]; A.sf = keep[1]; P.af = keep[2]; P.ha = keep[3]; P.hr = keep[4]; P.ai = keep[5]; }
        }
        if (up) {
          const v = (i - up.i) / (K - up.i), zT = up.com + (zS - up.com) * smooth(0, 1, v);
          P.hf = up.hf * (1 - v);
          tryVars([[P, 'af'], [A, 'sf']].concat(FOOT), r => { const cz = liftCom(B, lift); r[0] = gap(); r[1] = cz - zT; foot(r, 2); });
        }
        note(i);
      }
      Object.assign(P, top.leg, top.arm);
      note(K);
      out.info.knee = up ? up.i / K : 0.5;
      return out;
    }
    // 힙 힌지: 고관절을 접어 가며(무릎은 처음에 살짝 풀리고 그대로 있다) 발목과 어깨를 푼다. 무게중심은 늘 발 가운데 위.
    const HMAX = 95;
    const at = hf => { P.hf = hf; P.kf = 18 * smooth(0, 50, hf); hang(hf / HMAX); tryVars([[P, 'af'], [A, 'sf']].concat(FOOT), held); liftCom(B, lift); return BAR.w[0]; };
    // 맨 아래: 바벨이 무릎 바로 아래에 올 때의 고관절 각도 (거기까지 못 가면 HMAX)
    const yLow = leg.knee.y - 0.03;
    let HF = HMAX, y0 = top.y;
    for (let hf = 4; hf <= HMAX; hf += 4) { const y = at(hf); if (y <= yLow) { HF = hf - 4 * (yLow - y) / (y0 - y || 1); break; } y0 = y; }
    Object.assign(P, top.leg, top.arm);
    out.miss = 0;
    note(0);
    for (let i = 1; i <= K; i++) { at(HF * i / K); note(i); }
    out.info.HF = HF;
    return out;
  }
  // 깊이 d(0~1)에서의 자세를 B에 쓴다
  function liftPose(tab, lift, d, B, lead) {
    const x = clamp(d, 0, 1) * LIFT_K, i = Math.min(LIFT_K - 1, Math.floor(x)), t = x - i, P = B[lead];
    for (const k of SIDE_KEYS) P[k] = 0;
    for (const k of LEG_KEYS) P[k] = tab.leg[i][k] + (tab.leg[i + 1][k] - tab.leg[i][k]) * t;
    for (const k of ARM_KEYS) P[k] = tab.arms ? tab.arms[i][k] + (tab.arms[i + 1][k] - tab.arms[i][k]) * t : tab.arm[k];
    mirrorLegs(B, lead); mirrorArms(B, lead);
    for (const k of AX_KEYS) B.C[k] = 0;
    B.C.nx = liftNeck(lift, tab.lean[i] + (tab.lean[i + 1] - tab.lean[i]) * t);
  }
  // 사이클의 t(0~100)에서의 자세를 초점에 쓴다
  function cyclePose(f, t, dt) {
    if (!CYCLES[f.cycle] || (CYCLES[f.cycle].lift && !MV.arms.R)) f.cycle = 'sprint';
    const cy = CYCLES[f.cycle];
    if (!cy.lift) {
      const run = buildRun(), x = clamp(t, 0, 100), i = Math.min(99, Math.floor(x)), u = x - i;
      if (dt && f.phase != null && t < f.phase - 50) MV.laps++;
      f.pose[f.side] = sprintSide(t);
      f.pose[otherSide(f.side)] = sprintSide(t + 50);
      f.pose.C = zeroAx();
      MV.runY = run.y[i] + (run.y[i + 1] - run.y[i]) * u;
      MV.scroll = MV.laps * run.total + run.s[i] + (run.s[i + 1] - run.s[i]) * u;
    } else {
      liftPose(buildLift(f.cycle), cy.lift, (1 - Math.cos(2 * Math.PI * t / 100)) / 2, f.pose, f.side);
      f.stance = 'both';
    }
    f.phase = t;
    MV.uiDirty = true; MV.rootDirty = true;
  }
  function setPlaying(on) {
    MV.playing = on;
    const ui = MV.ui;
    if (ui && ui.play) { ui.play.textContent = on ? '멈춤' : '재생'; ui.play.setAttribute('aria-pressed', on ? 'true' : 'false'); }
  }
  // 사이클을 고른다: 처음부터 바로 재생한다
  function setCycle(f, key, play) {
    f.cycle = key;
    cyclePose(f, 0);
    MV.snap = false;
    setPlaying(!!play);
  }
  // [이름, 살펴보는 쪽, 반대쪽, 디딤('main' 살펴보는 쪽 발 · 'other' 반대쪽 발 · 'both' 두 발 · 없으면 그대로), 몸통·목]
  // 팔꿈치(ef)만은 실제 굴곡 각도로, 아래팔(fp)은 중립을 0으로 적는다 (presetPose가 모형 기준으로 바꾼다)
  const POSES = [
    ['처음 자세', {}, {}, null, null],
    // 런지: 앞발은 바닥에 붙이고 골반은 수평·정면, 뒷다리는 무릎이 바닥 가까이·앞꿈치가 바닥에 닿게 풀어 둔 값
    ['런지', { hf: 89.6, ha: -3.2, hr: -13.2, kf: 100.6, af: 16, sf: -20, sa: 5, ef: 75, fp: 0 }, { hf: -6.9, hr: -7.6, kf: 81.8, af: 34.1, tf: 65, sf: 35, sa: 5, ef: 85, fp: 0 }, 'main', null],
    ['킥 백스윙', { hf: -25, kf: 95, af: -25, sf: 25, sa: 20, ef: 40, fp: 0 }, { hf: 15, kf: 20, af: 8, sf: -25, sa: 75, ef: 25, fp: 0 }, 'other', { tr: 0 }],
    ['킥 임팩트', { hf: 35, ha: -5, kf: 15, af: -35, sf: -30, sa: 25, ef: 35, fp: 0 }, { hf: 5, kf: 15, af: 5, sf: 50, sa: 35, ef: 50, fp: 0 }, 'other', null],
    ['팔 올리기', { sf: 170, ef: 5 }, { sf: 170, ef: 5 }, null, null],
    ['스로인', { hf: -6, kf: 8, af: -2, sf: 150, ef: 110, fp: 0 }, { hf: -6, kf: 8, af: -2, sf: 150, ef: 110, fp: 0 }, 'both', { tx: -18, nx: -10 }]
  ];
  function presetPose(src) {
    const P = Object.assign(zeroPose(), src);
    if ('ef' in src) P.ef = clamp(src.ef - MV.ef0, POSE_LIMIT.ef[0], POSE_LIMIT.ef[1]);
    if ('fp' in src) P.fp = clamp(src.fp + FP0, POSE_LIMIT.fp[0], POSE_LIMIT.fp[1]);
    return P;
  }
  function setPreset(f, main, other, stance, C) {
    setPlaying(false);
    f.phase = null;
    f.pose[f.side] = presetPose(main);
    f.pose[otherSide(f.side)] = presetPose(other);
    f.pose.C = Object.assign(zeroAx(), C || {});
    if (stance) f.stance = stance === 'main' ? f.side : (stance === 'other' ? otherSide(f.side) : stance);
    // 두 발로 선 자세는 무게중심이 발 위에 오도록 발목을 맞춘다 (팔을 머리 뒤로 넘기면 그만큼 골반이 앞으로 나간다)
    if (f.stance === 'both' && MV.ready) { balance(f.pose, 'both', f.side, 'af', null); mirrorLegs(f.pose, f.side); }
    MV.uiDirty = true; MV.rootDirty = true;
  }

  // ── 관절 손잡이 ──
  // 다리: 고관절·무릎·발목·발끝, 팔: 어깨·팔꿈치·손목·손끝, 몸통: 가슴·머리.
  // 골반 고정에서는 고관절과 어깨의 동그라미가 제자리에 있다: 끌면 끄는 쪽으로 무릎·팔꿈치가 따라온다.
  // 발을 디딘 다리에서는 사슬이 거꾸로다: 엉덩이 동그라미는 무릎과 발목을 굽혀 따라가고(앉았다 일어서기),
  // 무릎 동그라미는 엉덩이를 제 앞뒤 자리에 둔 채 정강이를 기울이고(무릎이 나가는 만큼 엉덩이가 내려간다), 가슴 동그라미는 고관절을 접어 상체를 숙인다.
  const HANDLES = [
    ['leg', 'hip'], ['leg', 'knee'], ['leg', 'ankle'], ['leg', 'toe'],
    ['arm', 'shoulder'], ['arm', 'elbow'], ['arm', 'wrist'], ['arm', 'hand'], ['axial', 'chest'], ['axial', 'head']
  ];
  const DRIVE = { hip: 'knee', shoulder: 'elbow' };                    // 이 손잡이를 끌 때 손가락을 따라오는 점 (골반 고정일 때)
  const DRIVE_KEYS = { knee: ['hf', 'ha'], ankle: ['kf'], toe: ['af'], elbow: ['sf', 'sa'], wrist: ['ef', 'sr'], hand: ['wf', 'wd'], chest: ['tx', 'tl'], head: ['nx', 'nl'] };
  const HANDLE_AT = { hip: 'hip', knee: 'knee', ankle: 'ankle', toe: 'toe', shoulder: 'gh', elbow: 'elbow', wrist: 'wristC', hand: 'tip' };
  const HANDLE_W = {
    hip: [0, 0, 0, 0, 0], knee: [1, 0, 0, 0, 0], ankle: [1, 1, 0, 0, 0], toe: [1, 1, 1, 1, 1],
    shoulder: [1, 1, 0, 0, 0, 0], elbow: [1, 1, 1, 0, 0, 0], wrist: [1, 1, 1, 1, 1, 0], hand: [1, 1, 1, 1, 1, 1]
  };
  const AXH = {};                                                      // 몸통 손잡이의 자리와 그 높이
  const AXRIG = { kind: 'axial', keys: AX_KEYS, units: AX.units };
  const rigOf = (side, limb) => (limb === 'axial' ? (AX.ready ? AXRIG : null) : (limb === 'arm' ? MV.arms[side] : MV.rigs[side]));
  // 화면에 보여 주는 각도: 팔꿈치는 실제 굴곡 각도로, 아래팔은 중립(엄지가 앞)을 0으로
  const shownAngle = (k, v) => (k === 'ef' ? v + MV.ef0 : (k === 'fp' ? v - FP0 : v));
  const limbName = (side, limb) => (limb === 'axial' ? '몸통·목' : (side === 'R' ? '오른' : '왼') + (limb === 'arm' ? '팔' : '다리'));
  function buildHandles() {
    // 손잡이는 화면을 덮는 틀 안에 둔다: 화면 밖으로 나간 손잡이가 잘려서, 페이지가 밀려 올라갈 여지가 생기지 않는다
    const box = h('div', { class: 'jhs', 'aria-hidden': 'true' });
    appEl.insertBefore(box, canvas.nextSibling);
    if (AX.ready) {
      const J = AX.joints, top = AX.n - 1, arm = MV.arms.R;
      const cy = arm ? arm.sc.y - 0.015 : J[J.length - 9].y, cz = arm ? arm.sc.z + 0.02 : J[J.length - 9].c.z + 0.09;
      AXH.chest = { p: new THREE.Vector3(0, cy, cz), lv: axIdx(cy) };
      const skull = unionBox(partList.filter(p => p.mesh && p.def.c === 'b' && p.def.rg === 'head'));
      AXH.head = { p: new THREE.Vector3(0, skull.max.y - 0.065, skull.max.z - 0.012), lv: top };
    }
    for (const side of ['R', 'L']) for (const [limb, kind] of HANDLES) {
      if (limb === 'axial' ? (side === 'L' || !AXH[kind]) : !rigOf(side, limb)) continue;
      const el = h('div', { class: 'jh', 'data-kind': kind });
      box.append(el);
      MV.handles.push({ side, limb, kind, el, x: -99, y: -99, far: null, off: null });
    }
  }
  // 손잡이의 자리(골반에서 본 좌표)를 R3에 쓴다. 척추 자세는 axSet으로 먼저 정해 둔다.
  function handleBody(kind, side, limb, B) {
    if (limb === 'axial') {
      const a = AXH[kind];
      R3[0] = a.p.x; R3[1] = a.p.y; R3[2] = a.p.z;
      axPoint(a.lv, R3[0], R3[1], R3[2]);
      return;
    }
    const rig = rigOf(side, limb), r = rig[HANDLE_AT[kind]];
    setAngles(rig, B[side]);
    chainPoint(rig, HANDLE_W[kind], r.x, r.y, r.z);
    if (rig.kind === 'arm' && AX.ready) axPoint(rig.girdle, R3[0], R3[1], R3[2]);
  }
  const HS = { x: 0, y: 0, z: 0 };
  function handleScreen(kind, side, limb, B, M) {
    handleBody(kind, side, limb, B);
    V3.set(R3[0], R3[1], R3[2]).applyMatrix4(M).project(camera);
    HS.x = (V3.x * 0.5 + 0.5) * W; HS.y = (-V3.y * 0.5 + 0.5) * H; HS.z = V3.z;
    return HS;
  }
  function placeHandles() {
    if (!MV.ready || !moveOn()) return;
    const f = state.focus, st = stanceOf(f);
    // 몸이 화면에 작게 잡히면(좁은 화면의 전신 보기) 손잡이도 줄인다: 화면에서 1m가 220픽셀보다 짧을 때부터
    const zoom = clamp(H / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) * cam.radius) / 220, 0.55, 1).toFixed(2);
    MV.hz = +zoom;
    if (AX.ready) axSet(MV.cur.C);
    for (const hd of MV.handles) {
      // 디딘 발의 발목·발끝은 바닥에 붙어 있어서 끌 수 없다
      const off = hd.limb === 'leg' && (hd.kind === 'ankle' || hd.kind === 'toe') && (st === 'both' || st === hd.side);
      if (off !== hd.off) { hd.off = off; hd.el.dataset.off = off ? '1' : '0'; }
      if (off) { hd.x = hd.y = -999; continue; }
      const s = handleScreen(hd.kind, hd.side, hd.limb, MV.cur, ROOT.cur);
      hd.x = s.x; hd.y = s.y;
      hd.el.style.transform = 'translate(' + s.x.toFixed(1) + 'px,' + s.y.toFixed(1) + 'px) scale(' + zoom + ')';
      hd.el.style.visibility = s.z > 1 ? 'hidden' : '';
      const far = hd.limb !== f.limb || (hd.limb !== 'axial' && hd.side !== f.side);       // 살펴보는 데가 아닌 손잡이는 작고 옅게
      if (far !== hd.far) { hd.far = far; hd.el.dataset.far = far ? '1' : '0'; }
    }
  }
  function hitHandle(clientX, clientY, touch) {
    const a = canvas.getBoundingClientRect(), x = clientX - a.left, y = clientY - a.top;
    // 손가락은 넉넉하게 잡되, 몸이 작게 잡혀 손잡이가 줄어든 화면에서는 잡히는 범위도 같이 줄인다 (손잡이끼리 붙어서 근육을 누를 틈이 없어진다)
    let best = null, bd = touch ? 32 * Math.max(0.7, MV.hz || 1) : 20;
    for (const hd of MV.handles) {
      if (hd.off) continue;
      const d = Math.hypot(hd.x - x, hd.y - y) + (hd.far ? 6 : 0);          // 겹쳐 보이면 살펴보는 팔다리가 먼저 잡힌다
      if (d < bd) { bd = d; best = hd; }
    }
    return best ? { hd: best, x, y } : null;
  }
  const M4R = new THREE.Matrix4();
  // 끌기 시작: 잡은 손잡이로 무엇을 움직일지 정한다.
  //  · 디딘 다리의 엉덩이: 발목·무릎을 굽혀 엉덩이가 손가락을 따라간다. 상체는 제 기울기를 지킨다.
  //  · 디딘 다리의 무릎: 정강이를 기울인다. 엉덩이는 앞뒤로 제자리에 두고 위아래로만 움직인다.
  //  · 발을 디딘 채의 가슴: 고관절을 접어 상체를 숙인다.
  //  · 그 밖: 손잡이보다 몸쪽에 있는 관절을 움직인다 (고관절·어깨를 잡았으면 무릎·팔꿈치가 손가락을 따라온다).
  // '무게중심 자동 맞춤'이 켜져 있으면, 디딘 채로 움직일 때마다 무게중심이 발 가운데 위에 오도록 고관절(가슴을 끌 때는 발목)을 맞춘다.
  // 두 각도를 함께 움직이는 손잡이라면, 지금 보는 방향에서 각도마다 손잡이가 화면에서 얼마나 움직이는지 재 둔다:
  // 화면에서 거의 보이지 않는 각도(옆에서 볼 때의 외전처럼)는 끌기 시작할 때의 값에 묶어 둔다.
  function grabJoint(g) {
    const f = state.focus, hd = g.hd, kind = hd.kind;
    leaveCycle(f);
    const st = f.stance, B = f.pose;
    let side = hd.side, limb = hd.limb;
    g.st = st; g.fix = null; g.start = {}; g.pen = {}; g.plant = false;
    const chestHinge = kind === 'chest' && st !== 'none';
    if (chestHinge) { side = st === 'both' ? f.side : st; limb = 'leg'; }
    g.side = side; g.limb = limb; g.lead = st === 'both' ? side : (st === 'L' || st === 'R' ? st : 'R');
    const P = g.P = limb === 'axial' ? B.C : B[side], both = st === 'both';
    g.drive = kind; g.dside = hd.side; g.dlimb = hd.limb;
    if (chestHinge) {
      g.plant = true; g.keys = ['hf']; g.show = ['hf', 'af'];
      g.fix = () => { if (both) mirrorLegs(B, side); if (f.auto) balance(B, st, side, 'af', null); if (both) mirrorLegs(B, side); };
    } else if (limb === 'leg' && planted(f, side) && (kind === 'hip' || kind === 'knee')) {
      g.plant = true;
      const rig = MV.rigs[side], Ls = rig.knee.distanceTo(rig.ankle), Lt = rig.hip.distanceTo(rig.knee);
      const lean = P.af - P.kf + P.hf, th0 = (P.af - P.kf) * DEG, hz = Ls * Math.sin(P.af * DEG) + Lt * Math.sin(th0);
      g.show = ['kf', 'af', 'hf'];
      g.keys = kind === 'hip' ? ['af', 'kf'] : ['af'];
      g.fix = () => {
        if (kind === 'knee') {
          // 허벅지의 기울기: 엉덩이가 발목에서 앞뒤로 hz 만큼 떨어진 자리에 그대로 있도록 (깊이 앉아 허벅지가 수평을 넘었으면 그쪽 풀이로)
          let th = Math.asin(clamp((hz - Ls * Math.sin(P.af * DEG)) / Lt, -1, 1));
          if (th0 < -Math.PI / 2) th = -Math.PI - th;
          P.kf = clamp(P.af - th / DEG, POSE_LIMIT.kf[0], POSE_LIMIT.kf[1]);
        }
        P.hf = clamp(lean - P.af + P.kf, POSE_LIMIT.hf[0], POSE_LIMIT.hf[1]);
        if (both) mirrorLegs(B, side);
        if (f.auto) { balance(B, st, side, 'hf', null); if (both) mirrorLegs(B, side); }
      };
    } else {
      g.drive = DRIVE[kind] || kind;
      g.keys = DRIVE_KEYS[g.drive]; g.show = g.keys;
    }
    g.save = g.plant ? ['hf', 'kf', 'af'] : g.keys;
    g.keep = g.save.map(k => P[k]);
    // 따라올 점의 화면 자리 (자세를 바꿀 때마다 뿌리 변환도 다시 낸다)
    g.screen = () => {
      rootFor(B, st, RT2, g.lead);
      M4R.set(RT2[0], RT2[1], RT2[2], RT2[3], RT2[4], RT2[5], RT2[6], RT2[7], RT2[8], RT2[9], RT2[10], RT2[11], 0, 0, 0, 1);
      if (AX.ready) axSet(B.C);
      return handleScreen(g.drive, g.dside, g.dlimb, B, M4R);
    };
    setLimb(f, side, limb);
    // 손가락과 따라올 점 사이의 어긋남을 적어 둔다
    const s0 = g.screen();
    g.ox = g.x - s0.x; g.oy = g.y - s0.y;
    const keys = g.keys;
    for (const k of keys) { g.start[k] = P[k]; g.pen[k] = 0; }
    if (keys.length < 2 || g.plant) return;
    const seen = k => {
      const keep = P[k];
      P[k] = keep + 4; let s = g.screen(); const ax = s.x, ay = s.y;
      P[k] = keep - 4; s = g.screen(); const d = Math.hypot(ax - s.x, ay - s.y) / 8;
      P[k] = keep;
      return d;
    };
    const s1 = seen(keys[0]), s2 = seen(keys[1]);
    if (g.drive === 'knee') { const r = s1 / (s2 + 0.05); g.pen.ha = clamp(r * r, 0.05, 400); }      // 다리: 옆에서 볼 때 저절로 벌어지지 않게
    else {
      const r0 = s2 / (s1 + 0.05), r1 = s1 / (s2 + 0.05);
      g.pen[keys[0]] = clamp(r0 * r0 - 1, 0, 400);                 // 더 잘 보이는 쪽은 묶지 않는다
      g.pen[keys[1]] = clamp(r1 * r1 - 1, 0, 400);
    }
  }
  function markHandle(hd, on) {
    for (const k of MV.handles) k.el.dataset.on = (on && k === hd) ? '1' : '0';
  }
  function poseText(k, v) {
    v = Math.round(v);
    if (!v) return '0°';
    return (v > 0 ? POSE_NAME[k][1] : POSE_NAME[k][2]) + ' ' + Math.abs(v) + '°';
  }
  // 따라올 점이 손가락을 따라가도록 각도를 찾는다. 큰 걸음에서 작은 걸음(0.25°)으로 줄여 가며,
  // 그 점이 화면에서 손가락에 더 가까워지는 쪽으로만 각도를 옮긴다.
  // 묶어 둔 각도(grabJoint)는 끌기 시작할 때의 값에서 멀어질수록 불리하게 친다.
  function dragJoint(g, clientX, clientY) {
    const f = state.focus;
    if (!f || f.type !== 'move') return;
    const P = g.P, keys = g.keys, save = g.save, keep = g.keep;
    const a = canvas.getBoundingClientRect(), tx = clientX - a.left - g.ox, ty = clientY - a.top - g.oy;
    const cost = () => {
      if (g.fix) g.fix();
      const s = g.screen();
      let c = (s.x - tx) * (s.x - tx) + (s.y - ty) * (s.y - ty);
      for (const k of keys) if (g.pen[k]) c += g.pen[k] * (P[k] - g.start[k]) * (P[k] - g.start[k]);
      return c;
    };
    let best = cost();
    for (let i = 0; i < save.length; i++) keep[i] = P[save[i]];
    for (let step = g.plant ? 8 : 16; step >= 0.25; step /= 2) {
      for (let pass = 0, moved = true; moved && pass < 12; pass++) {
        moved = false;
        for (const k of keys) for (const dir of [1, -1]) {
          const was = P[k], v = clamp(was + dir * step, POSE_LIMIT[k][0], POSE_LIMIT[k][1]);
          if (v === was) continue;
          P[k] = v;
          const c = cost();
          if (c < best - 1e-6) { best = c; moved = true; for (let i = 0; i < save.length; i++) keep[i] = P[save[i]]; }
          else for (let i = 0; i < save.length; i++) P[save[i]] = keep[i];
        }
      }
    }
    if (g.st === 'both' && g.limb === 'leg') mirrorLegs(f.pose, g.side);
    setLimb(f, g.side, g.limb);
    MV.snap = true; MV.uiDirty = true; MV.rootDirty = true;
    const who = g.limb === 'axial' ? '' : ((g.st === 'both' && g.limb === 'leg') ? '두 다리 ' : (g.side === 'R' ? '오른쪽 ' : '왼쪽 '));
    tip.textContent = who + g.show.filter((k, i) => !i || Math.round(Math.abs(shownAngle(k, P[k]))) >= 1).map(k => POSE_NAME[k][0] + ' ' + poseText(k, shownAngle(k, P[k]))).join(' · ');
    const b = appEl.getBoundingClientRect();
    tip.style.left = (clientX - b.left) + 'px'; tip.style.top = (clientY - b.top) + 'px';
    tip.hidden = false;
  }
  // 발을 디딘 다리의 각도를 조절 막대로 바꾼 뒤에 딸린 각도를 맞춘다.
  // 무릎을 굽히면 상체가 제 기울기를 지키도록 고관절도 그만큼 굽힌다 (디딘 채로 무릎만 굽히면 상체가 뒤로 눕는다).
  // '무게중심 자동 맞춤'이 켜져 있으면: 고관절을 바꿨을 때는 발목으로(엉덩이가 뒤로 빠진다), 무릎·발목을 바꿨을 때는 고관절로 무게중심을 맞춘다.
  function settle(f, side, k, delta) {
    if (LEG_KEYS.indexOf(k) < 0 || !planted(f, side)) return;
    const P = f.pose[side], both = f.stance === 'both';
    if (k === 'kf') P.hf = clamp(P.hf + delta, POSE_LIMIT.hf[0], POSE_LIMIT.hf[1]);
    if (both) mirrorLegs(f.pose, side);
    if (f.auto && (k === 'hf' || k === 'kf' || k === 'af')) { balance(f.pose, f.stance, side, k === 'hf' ? 'af' : 'hf', null); if (both) mirrorLegs(f.pose, side); }
  }

  // ── 켜고 끄기 ──
  // 팔다리가 움직일 자리까지 들어오게 잡은 상자를 비스듬한 옆에서 본다. what: 'leg' 다리 · 'arm' 팔 · 'axial' 몸통 · 그 밖에는 온몸
  const LEG_ROOM = new THREE.Box3(new THREE.Vector3(-0.22, 0, -0.42), new THREE.Vector3(0.22, 1.05, 0.68));
  const ARM_ROOM = new THREE.Box3(new THREE.Vector3(-0.4, 0.74, -0.42), new THREE.Vector3(0.4, 1.8, 0.58));
  const AX_ROOM = new THREE.Box3(new THREE.Vector3(-0.3, 0.86, -0.34), new THREE.Vector3(0.3, 1.8, 0.44));
  const BODY_ROOM = new THREE.Box3(new THREE.Vector3(-0.34, 0, -0.42), new THREE.Vector3(0.34, 1.78, 0.68));
  const LIFT_ROOM = new THREE.Box3(new THREE.Vector3(-0.5, 0, -0.62), new THREE.Vector3(0.5, 1.78, 0.62));
  function frameMove(side, what) {
    measure();
    const th = what === 'leg' ? 1.25 : (what === 'arm' || what === 'axial' ? 0.9 : (what === 'lift' ? 1.18 : 1.05));
    const room = what === 'leg' ? LEG_ROOM : (what === 'arm' ? ARM_ROOM : (what === 'axial' ? AX_ROOM : (what === 'lift' ? LIFT_ROOM : BODY_ROOM)));
    // 좁은 화면에서는 카드와 조작판 사이가 낮아서, 온몸을 담으려면 평소 한계(9)보다 더 물러나야 한다
    frameBox(room.clone(), { theta: side === 'L' ? th : -th, phi: 1.5, max: 16 });
  }
  const STANCES = [['none', '골반 고정'], ['both', '두 발'], ['R', '오른발'], ['L', '왼발']];
  function newMoveFocus() {
    return { type: 'move', side: 'R', limb: 'leg', pose: zeroBody(), cycle: 'sprint', phase: null, stance: 'both', auto: true, pick: null, pickSide: null, all: false };
  }
  function enterMove() {
    if (moveOn()) return;
    if (!MV.loaded) { statusEl.hidden = false; statusText.textContent = '모형을 다 불러온 뒤에 움직임 모드를 켤 수 있어요'; return; }
    const go = () => {
      statusEl.hidden = true; statusBar.parentNode.hidden = false;
      initMove();
      // 방금 닫은 움직임 모드가 '뒤로'에 남아 있으면 지운다: 새로 켠 카드에 '뒤로: 움직임 모드'가 뜨지 않게
      while (trail.length && trail[trail.length - 1].focus && trail[trail.length - 1].focus.type === 'move') trail.pop();
      if (state.depth === 5) setDepth(1, true);                    // 뼈대만 보던 중이면 근육이 보이는 표층으로
      const f = newMoveFocus();
      if (state.side === 'L') f.side = 'L';                        // 왼쪽 근육만 보는 중이면 왼쪽 다리부터
      setFocus(f);
      if (MV.ready) frameMove(f.side, narrow() ? f.limb : 'body');     // 좁은 화면에서는 온몸이 너무 작아져서 살펴보는 팔다리만 잡는다
    };
    if (MV.ready || MV.failed) { go(); return; }
    statusEl.hidden = false; statusBar.parentNode.hidden = true;
    statusText.textContent = '움직임 모드를 준비하는 중';
    setTimeout(go, 40);
  }
  const moveBtn = $('#moveBtn');
  if (moveBtn) moveBtn.addEventListener('click', () => { if (moveOn()) setFocus(null); else enterMove(); });
  // 바닥 격자는 화면의 글자색을 따른다 (밝은 화면에서는 어두운 선, 어두운 화면에서는 밝은 선)
  function tintFloor() {
    try {
      const c = getComputedStyle(document.documentElement).getPropertyValue('--ink').trim();
      if (c) floor.material.uniforms.uColor.value.set(c);
    } catch (e) { /* 색을 못 읽으면 처음 색 그대로 */ }
    needsRender = true;
  }
  if (window.matchMedia) {
    const mq = matchMedia('(prefers-color-scheme: dark)');
    if (mq.addEventListener) mq.addEventListener('change', tintFloor);
  }
  // 선택이 바뀔 때마다: 움직임 모드 표시를 맞춘다 (자세는 stepPose가 따라간다)
  function syncMove() {
    const on = moveOn();
    appEl.dataset.move = on ? '1' : '0';
    if (moveBtn) moveBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
    floor.visible = on;
    if (!on) { setPlaying(false); MV.ui = null; markHandle(null, false); if (MV.ready) restNow(); }
    else {
      tintFloor();
      if (!MV.ready && MV.loaded) initMove();
      // 사이클을 보던 채로 다시 열었으면 그 자리의 자세·높이를 다시 낸다
      const f = state.focus;
      if (MV.ready && f.phase != null) cyclePose(f, f.phase);
    }
    MV.rootDirty = true;
    needsRender = true;
  }
  function cleanMoveFocus(f) {
    const out = newMoveFocus();
    if (f.side === 'L') out.side = 'L';
    if (f.limb === 'arm' || f.limb === 'axial') out.limb = f.limb;
    for (const [s, keys] of POSE_SETS) for (const k of keys) {
      const v = f.pose && f.pose[s] && +f.pose[s][k];
      if (isFinite(v)) out.pose[s][k] = clamp(v, POSE_LIMIT[k][0], POSE_LIMIT[k][1]);
    }
    if (CYCLES[f.cycle]) out.cycle = f.cycle;
    if (typeof f.phase === 'number' && isFinite(f.phase)) out.phase = clamp(f.phase, 0, 100);
    out.stance = STANCES.some(s => s[0] === f.stance) ? f.stance : 'none';       // 디딤이 없던 때에 저장한 자세는 골반 고정으로 연다
    if (f.auto === false) out.auto = false;
    if (typeof f.pick === 'string' && defs.has(f.pick)) { out.pick = f.pick; if (f.pickSide === 'L' || f.pickSide === 'R' || f.pickSide === 'M') out.pickSide = f.pickSide; }
    return out;
  }
  function setStance(f, key) {
    setPlaying(false);
    f.phase = null;
    f.stance = key;
    if (key !== 'none') {
      const side = key === 'both' ? f.side : key;
      if (key === 'both') mirrorLegs(f.pose, side);
      if (f.auto) { balance(f.pose, key, side, 'af', null); if (key === 'both') mirrorLegs(f.pose, side); }
    }
    MV.rootDirty = true; MV.uiDirty = true;
    needsRender = true;
  }

  // ── 고르기 ──
  function refreshPick() {
    for (const rig of MV.list) for (const u of rig.units) for (const p of u.parts) if (p.pale) paint(p);
    for (const u of AX.units) for (const p of u.parts) if (p.pale) paint(p);
    needsRender = true;
  }
  // 고른 근육인가: 몸통·목을 볼 때는 좌우를 따로 고르고(팔다리 뼈대에 든 목·몸통 근육도 함께), 팔다리를 볼 때는 살펴보는 쪽의 것
  const picked = (f, u) => f.pick === u.def.k && (f.limb === 'axial' ? (u.limb === 'axial' || u.ax) && f.pickSide === u.side : u.limb !== 'axial' && f.side === u.side);
  // 살펴보는 데를 바꾼다. 고른 근육이 거기에 없으면 놓는다.
  function setLimb(f, side, limb) {
    if (!rigOf(side, limb)) limb = 'leg';
    if (f.side === side && f.limb === limb) return false;
    const was = f.limb;
    f.side = side; f.limb = limb;
    if (f.pick && (limb === 'axial' || was === 'axial' || !rigOf(side, limb).units.some(u => u.def.k === f.pick))) f.pick = null;
    if (f.stance === 'both') MV.rootDirty = true;
    refreshPick();
    if (MV.ui) MV.ui.pickKey = null;
    MV.uiDirty = true;
    return true;
  }
  function pickMuscle(key, side, show, limb) {
    const f = state.focus;
    if (!f || f.type !== 'move') return;
    f.pick = key; f.pickSide = side || null;
    if (limb && limb !== f.limb) f.limb = limb;
    if (f.limb !== 'axial' && side && side !== f.side) { f.side = side; if (f.stance === 'both') MV.rootDirty = true; }
    if (key && show) {
      const d = defs.get(key), sd = f.limb === 'axial' ? side : f.side;
      if (d && d.ly > 0 && state.depth !== d.ly) setDepth(d.ly, true);
      refresh();
      const list = d ? d.parts.filter(p => p.side === sd && p.mesh && p.box) : [];
      if (list.length) {
        let v = null;
        try { v = bestView(list); } catch (e) { v = null; }
        if (v) { cam.gTheta = nearestAngle(cam.gTheta, v.theta); cam.gPhi = v.phi; }
      }
    }
    refreshPick();
    if (MV.ui) MV.ui.pickKey = null;
    updateMoveUI();
  }
  function moveClick(hit) {
    const u = hit && MV.unitOf.get(hit.part.id);
    if (u) pickMuscle(u.def.k, u.side, false, u.ax && state.focus.limb === 'axial' ? 'axial' : u.limb);
    else if (state.focus.pick) pickMuscle(null, null, false);
  }

  // ── 카드 ──
  const fmtPct = v => (v > 0 ? '+' : '−') + (Math.abs(v) < 9.95 ? Math.abs(v).toFixed(1) : Math.round(Math.abs(v))) + '%';
  const fmtCm = v => (v > 0 ? '+' : '−') + Math.abs(v * 100).toFixed(1) + 'cm';
  function swatch(pct) {
    const k = Math.pow(Math.min(1, Math.abs(pct) / FULL_PCT), 0.75);
    const a = [203, 196, 189], b = pct > 0 ? [47, 115, 216] : [240, 138, 28];
    return 'rgb(' + a.map((v, i) => Math.round(v + (b[i] - v) * k)).join(',') + ')';
  }
  // 살펴보는 데의 근육마다 한 줄. 몸통·목은 좌우가 따로 움직이므로 한쪽씩 따로 적는다.
  function moveRows(side, limb) {
    const by = new Map(), ax = limb === 'axial';
    // 몸통·목: 척추에 딸린 근육에, 팔다리 뼈대에 들어 있는 목·몸통 근육(흉쇄유돌근·승모근·대요근 등)을 더한다
    const list = ax ? AX.units.concat.apply(AX.units, MV.list.map(rig => rig.units.filter(u => u.ax))) : rigOf(side, limb).units;
    for (const u of list) {
      if (u.flat) continue;
      const id = ax ? u.def.k + ':' + u.side : u.def.k;
      let r = by.get(id);
      if (!r) by.set(id, r = { id, def: u.def, side: ax ? u.side : side, name: u.def.ko + (ax && SIDE[u.side] ? ' · ' + SIDE[u.side] : ''), dL: 0, L0: 0, pct: 0 });
      r.dL += u.dL; r.L0 += u.L0;
    }
    const rows = Array.from(by.values());
    for (const r of rows) r.pct = r.dL / r.L0 * 100;
    return rows;
  }
  // 조절 막대에 올리는 각도: 다리·팔·몸통의 각도와, 어깨 수평 내전·외전(팔을 든 높이는 두고 드는 방향만 돌린다)
  const DOF_GROUPS = { leg: LEG_KEYS, arm: ['ce', 'cp', 'cu', 'sf', 'sa', 'sh', 'sr', 'ef', 'fp', 'wf', 'wd'], axial: AX_KEYS };
  const SH_NAME = ['어깨', '수평 내전', '수평 외전'], SH_LIMIT = [-40, 135];
  const dofName = k => (k === 'sh' ? SH_NAME : POSE_NAME[k]);
  function renderMove(f) {
    const ui = MV.ui = { out: {}, range: {}, lists: [], pickKey: null, cycleKey: null };
    cardEl.append(
      closeBtn(),
      backBtn() || '',
      h('p', { class: 'eyebrow', text: '움직임 모드' }),
      h('h2', { class: 'title', text: '관절을 끌어 보세요' }),
      h('p', { class: 'lead', text: '관절 위의 동그라미를 끌거나 아래 사이클을 재생해 보세요. 처음 자세보다 늘어난 근육은 파랑, 줄어든 근육은 주황이 됩니다.' })
    );
    if (!MV.ready) {
      cardEl.append(h('p', { class: 'lead', text: MV.failed ? '이 모형에서는 움직임 모드를 준비하지 못했어요.' : '모형을 다 불러오면 시작합니다.' }));
      return;
    }
    cardEl.append(h('div', { class: 'mv-legend' }, [h('span', { text: '줄어듦' }), h('i', { 'aria-hidden': 'true' }), h('span', { text: '늘어남' })]));

    // 사이클: 고르면 처음부터 바로 재생하고, 온몸이 보이게 화면도 맞춘다
    const cycles = CYCLE_KEYS.filter(k => !CYCLES[k].lift || MV.arms.R);
    ui.cycle = h('div', { class: 'seg mv-cycsel', role: 'group', 'aria-label': '움직임 사이클' }, cycles.map(k =>
      h('button', { type: 'button', 'data-c': k, on: { click: () => { setCycle(f, k, true); frameMove(f.side, CYCLES[k].lift ? 'lift' : 'body'); updateMoveUI(); needsRender = true; } } }, CYCLES[k].name)));
    ui.play = h('button', { type: 'button', class: 'btn mv-play', 'aria-pressed': 'false', on: { click: () => { if (f.phase == null) cyclePose(f, 0); setPlaying(!MV.playing); needsRender = true; } } }, '재생');
    ui.scrub = h('input', {
      type: 'range', min: 0, max: 100, step: 1, value: f.phase == null ? 0 : Math.round(f.phase), 'aria-label': '사이클에서의 위치',
      on: { input: () => { setPlaying(false); cyclePose(f, +ui.scrub.value); MV.snap = true; } }
    });
    ui.phase = h('span', { class: 'mv-phase' });
    ui.cycName = h('span');
    ui.stops = h('div', { class: 'row' });
    cardEl.append(
      h('p', { class: 'label mv-cyc' }, [ui.cycName, ui.phase]),
      ui.cycle,
      h('div', { class: 'mv-cycle' }, [ui.play, ui.scrub]),
      ui.stops,
      h('p', { class: 'label', text: '다른 자세' }),
      h('div', { class: 'row' }, POSES.map(([name, main, other, stance, C]) => chip(name, () => setPreset(f, main, other, stance, C))))
    );

    // 발 디딤: 누르면 바로 그 방식으로 선다
    ui.stance = h('div', { class: 'seg mv-stance', role: 'group', 'aria-label': '발 디딤' }, STANCES.map(([key, name]) =>
      h('button', { type: 'button', 'data-s': key, on: { click: () => { setStance(f, key); updateMoveUI(); } } }, name)));
    ui.auto = h('input', { type: 'checkbox', on: { change: () => { f.auto = ui.auto.checked; if (f.auto && f.stance !== 'none' && f.phase == null) { const s = f.stance === 'both' ? f.side : f.stance; settle(f, s, 'af', 0); MV.rootDirty = true; } MV.uiDirty = true; needsRender = true; } } });
    ui.autoRow = h('label', { class: 'switch mv-auto' }, [ui.auto, h('span', { text: '무게중심 자동 맞춤' })]);
    ui.hint = h('p', { class: 'mv-hint' });
    cardEl.append(h('p', { class: 'label', text: '발 디딤' }), ui.stance, ui.hint, ui.autoRow);

    const limbs = [['R', 'leg'], ['L', 'leg']].concat(MV.arms.R && MV.arms.L ? [['R', 'arm'], ['L', 'arm']] : []).concat(AX.ready ? [['', 'axial']] : []);
    // 누르면 그 팔다리가 바로 보이게 화면도 그쪽으로 돌린다
    ui.side = h('div', { class: 'seg mv-side', role: 'group', 'aria-label': '살펴볼 곳' }, limbs.map(([sd, lb]) =>
      h('button', { type: 'button', 'data-s': sd + lb, on: { click: () => { const s = sd || f.side; if (setLimb(f, s, lb)) updateMoveUI(); frameMove(s, lb); } } }, limbName(sd, lb))));
    ui.pick = h('div', { class: 'mv-pick', hidden: true });
    ui.listBox = h('div', { class: 'mv-lists', on: { pointerdown: () => { MV.freeze = true; } } });
    cardEl.append(h('p', { class: 'label', text: '길이 변화' }), ui.side, ui.pick, ui.listBox);

    ui.dofLabel = h('p', { class: 'label' });
    cardEl.append(ui.dofLabel);
    ui.dof = {};
    const keys = SIDE_KEYS.concat(AX_KEYS, ['sh']), order = DOF_GROUPS.leg.concat(DOF_GROUPS.arm, DOF_GROUPS.axial);
    for (const k of order) {
      if (keys.indexOf(k) < 0) continue;
      const out = h('output'), off = k === 'sh' ? 0 : shownAngle(k, 0), lim = k === 'sh' ? SH_LIMIT : POSE_LIMIT[k], nm = dofName(k);
      const rng = h('input', {
        type: 'range', min: lim[0] + off, max: lim[1] + off, step: 1, value: off, 'aria-label': nm[0] + ' ' + nm[1] + ' · ' + nm[2],
        on: {
          input: () => {
            setPlaying(false);
            leaveCycle(f);
            const P = AX_KEYS.indexOf(k) >= 0 ? f.pose.C : f.pose[f.side];
            if (k === 'sh') {
              // 든 높이는 그대로, 드는 방향만
              const e = Math.hypot(P.sf, P.sa), a = +rng.value * DEG;
              if (e >= 1) { P.sf = clamp(e * Math.sin(a), POSE_LIMIT.sf[0], POSE_LIMIT.sf[1]); P.sa = clamp(e * Math.cos(a), -75, POSE_LIMIT.sa[1]); }
            } else {
              const was = P[k];
              P[k] = +rng.value - off;
              settle(f, f.side, k, P[k] - was);
            }
            MV.snap = true; MV.uiDirty = true; MV.rootDirty = true;
          }
        }
      });
      ui.out[k] = out; ui.range[k] = rng;
      // 조절 막대를 모두 만들어 두고, 살펴보는 데의 것만 보여 준다 (updateMoveUI)
      ui.dof[k] = h('label', { class: 'mv-dof', hidden: true }, [h('span', { text: nm[0] + ' ' + (k === 'kf' || k === 'ef' ? '굴곡' : nm[1] + '·' + nm[2]) }), out, rng]);
      cardEl.append(ui.dof[k]);
    }
    cardEl.append(
      h('div', { class: 'actions' }, [
        h('button', { type: 'button', class: 'btn', on: { click: () => setPreset(f, {}, {}, null, null) } }, '처음 자세로'),
        h('button', { type: 'button', class: 'btn', on: { click: () => frameMove(f.side, 'body') } }, '전신 보기')
      ]),
      h('p', { class: 'mv-note', text: '모형의 처음 자세에서 잰 근육-힘줄 길이와 견준 근사값입니다. 길이가 달라지는 것만 보여 주며, 그 근육이 힘을 쓰는지는 알 수 없습니다. 스쿼트와 힙 힌지는 바벨과 몸을 합친 무게중심이 발 가운데 위에 오도록, 데드리프트는 바벨이 발 가운데 위에서 정강이와 허벅지를 스치며 오르도록 풀어 낸 자세입니다(바벨 무게는 몸무게의 1배·1.2배·0.6배로 놓았고, 허리는 굽히지 않고 고관절에서만 접습니다). 무게중심은 마디마다의 평균 무게 비율로 어림했습니다. 스프린트와 다른 자세의 각도는 대략적인 값이고, 손가락은 움직이지 않습니다.' })
    );
    setPlaying(MV.playing);
    updateMoveUI();
  }
  // 길이 변화 목록 한 덩어리. 줄(단추)은 한 번 만들어 두고 내용만 바꿔 쓴다.
  // 재생 중에는 순위가 1초에도 여러 번 바뀐다. 그때마다 단추를 새로 만들면, 아이폰은 '누르는 사이에 누를 것이 새로 나타났다'고 보고
  // 그 누름을 가리키기로만 처리해 click을 보내지 않는다 (멈춤 단추가 듣지 않던 까닭).
  function listBlock(ui, slot, title, rows, cut, f) {
    let b = ui.lists[slot];
    if (!b) {
      b = ui.lists[slot] = { head: h('p', { class: 'mv-head' }), ul: h('ul', { class: 'mv-list' }), keys: '', title: '', slots: [] };
      ui.listBox.append(b.head, b.ul);
    }
    const show = rows.slice(0, cut), keys = show.map(r => r.id).join('|'), none = !rows.length, title2 = title + ' ' + rows.length + '개';
    if (b.head.hidden !== none) b.head.hidden = b.ul.hidden = none;
    if (b.title !== title2) b.head.textContent = b.title = title2;
    if (keys !== b.keys && !MV.freeze) {
      b.keys = keys;
      for (let i = 0; i < show.length; i++) {
        let s = b.slots[i];
        if (!s) {
          const sw = h('span', { class: 'mv-sw', 'aria-hidden': 'true' }), name = h('span', { class: 'mv-name' }), cm = h('span', { class: 'mv-cm' }), val = h('span', { class: 'mv-val' });
          s = b.slots[i] = { r: null, sw, name, cm, val, t: ['', '', '', ''] };
          s.btn = h('button', { type: 'button', 'aria-pressed': 'false', on: { click: () => { if (s.r) pickMuscle(s.r.def.k, s.r.side, true); } } }, [sw, name, cm, val]);
          s.li = h('li', null, s.btn);
        }
        if (s.li.parentNode !== b.ul) b.ul.append(s.li);       // 떼어 둔 줄은 늘 맨 뒤쪽이라, 차례로 붙이면 순서가 맞는다
        s.r = show[i];
        if (s.t[0] !== s.r.name) s.name.textContent = s.t[0] = s.r.name;
      }
      for (let i = show.length; i < b.slots.length; i++) { const s = b.slots[i]; if (s.li.parentNode) s.li.remove(); s.r = null; }
    }
    // 값은 보이는 줄에만, 달라졌을 때만 적는다. 목록을 얼려 둔 동안 순위 밖으로 나간 근육은 마지막 값 그대로 둔다
    const byId = new Map();
    for (const r of rows) byId.set(r.id, r);
    for (const s of b.slots) {
      const r = s.r && byId.get(s.r.id);
      if (!r) continue;
      const cm = fmtCm(r.dL), val = fmtPct(r.pct), on = f.pick === r.def.k && (f.limb !== 'axial' || f.pickSide === r.side) ? 'true' : 'false';
      s.sw.style.background = swatch(r.pct);
      if (s.t[1] !== cm) s.cm.textContent = s.t[1] = cm;
      if (s.t[2] !== val) s.val.textContent = s.t[2] = val;
      if (s.t[3] !== on) s.btn.setAttribute('aria-pressed', s.t[3] = on);
    }
  }
  const STANCE_HINT = {
    none: '골반은 제자리에 두고 팔다리만 움직입니다.',
    both: '두 발을 바닥에 디딘 채로 움직입니다. 고관절을 굽히면 상체가 숙여지고 엉덩이가 뒤로 빠집니다. 엉덩이 동그라미를 끌면 앉았다 일어서고, 가슴 동그라미를 끌면 고관절이 접힙니다.',
    L: '왼발을 디딘 채로 움직입니다. 오른다리는 자유롭게 움직입니다.',
    R: '오른발을 디딘 채로 움직입니다. 왼다리는 자유롭게 움직입니다.'
  };
  function updateMoveUI() {
    const f = state.focus, ui = MV.ui;
    if (!ui || !ui.listBox || !f || f.type !== 'move' || !MV.ready) return;
    if (!rigOf(f.side, f.limb)) f.limb = 'leg';                    // 준비하지 못한 데를 보던 채로 다시 열린 경우
    const P = f.limb === 'axial' ? f.pose.C : f.pose[f.side], keys = DOF_GROUPS[f.limb];
    for (const k in ui.dof) {
      const on = keys.indexOf(k) >= 0;
      if (ui.dof[k].hidden === on) ui.dof[k].hidden = !on;
      if (!on) continue;
      if (k === 'sh') {
        const e = Math.hypot(P.sf, P.sa), v = e >= 1 ? Math.round(Math.atan2(P.sf, P.sa) / DEG) : 0;
        ui.range[k].disabled = e < 1;
        if (+ui.range[k].value !== v) ui.range[k].value = v;
        ui.out[k].textContent = e < 1 ? '팔을 든 뒤에' : (v ? (v > 0 ? SH_NAME[1] : SH_NAME[2]) + ' ' + Math.abs(v) + '°' : '0°');
        continue;
      }
      const v = Math.round(shownAngle(k, P[k]));
      if (+ui.range[k].value !== v) ui.range[k].value = v;
      ui.out[k].textContent = poseText(k, v);
    }
    ui.dofLabel.textContent = '각도 직접 맞추기 · ' + (f.limb === 'leg' && f.stance === 'both' ? '두 다리' : limbName(f.side, f.limb));
    for (const b of ui.side.children) b.setAttribute('aria-pressed', b.dataset.s === (f.limb === 'axial' ? 'axial' : f.side + f.limb) ? 'true' : 'false');
    // 사이클
    const cy = CYCLES[f.cycle] || CYCLES.sprint, active = f.phase != null;
    if (ui.cycleKey !== f.cycle) {
      ui.cycleKey = f.cycle;
      ui.cycName.textContent = cy.label;
      ui.stops.textContent = '';
      ui.stops.append.apply(ui.stops, cy.stops.map(([name, t]) => chip(name, () => { setPlaying(false); cyclePose(f, t); })));
    }
    for (const b of ui.cycle.children) b.setAttribute('aria-pressed', b.dataset.c === f.cycle && active ? 'true' : 'false');
    ui.phase.textContent = active ? phaseName(f.cycle, f.phase) + ' · ' + Math.round(f.phase) + '%' : '';
    if (active && document.activeElement !== ui.scrub) ui.scrub.value = Math.round(f.phase);
    // 발 디딤
    const st = stanceOf(f);
    for (const b of ui.stance.children) b.setAttribute('aria-pressed', b.dataset.s === st ? 'true' : 'false');
    const on = st === 'both' || st === 'L' || st === 'R';
    ui.hint.textContent = st === 'run' ? '달리는 자세로 봅니다: 상체를 조금 숙이고, 디딘 발이 바닥에 닿습니다.'
      : STANCE_HINT[st] + (on ? ' 세로선은 무게중심이 떨어지는 자리입니다(앞뒤 방향만 따집니다)' + (ROOT.comOK ? '.' : ' — 지금은 발 위를 벗어나 있습니다.') : '');
    ui.autoRow.hidden = !on || active;
    if (ui.auto.checked !== !!f.auto) ui.auto.checked = !!f.auto;

    const rows = moveRows(f.side, f.limb);
    // 길이(cm)가 많이 달라진 순서: 비율로 줄을 세우면 짧은 심부 근육이 맨 위를 차지한다
    const up = rows.filter(r => r.dL >= 0.002).sort((a, b) => b.dL - a.dL), down = rows.filter(r => r.dL <= -0.002).sort((a, b) => a.dL - b.dL);
    const cut = f.all ? 99 : 5;
    if (!ui.none) {
      ui.none = h('p', { class: 'mv-none', text: '처음 자세와 같습니다. 관절을 움직이면 길이가 달라진 근육이 여기에 나옵니다.' });
      ui.listBox.append(ui.none);
    }
    ui.none.hidden = !!(up.length || down.length);
    listBlock(ui, 0, '늘어난 근육', up, cut, f);
    listBlock(ui, 1, '줄어든 근육', down, cut, f);
    if (!ui.more) {
      ui.more = h('button', { type: 'button', class: 'link mv-more', on: { click: () => { f.all = !f.all; updateMoveUI(); } } });
      ui.listBox.append(ui.more);
    }
    ui.more.hidden = Math.max(up.length, down.length) <= 5;
    ui.more.textContent = f.all ? '많이 변한 것만 보기' : '전체 보기';

    const pk = f.pick + ':' + f.side + ':' + f.pickSide + ':' + f.limb;
    if (ui.pickKey !== pk) {
      ui.pickKey = pk;
      ui.pick.textContent = '';
      ui.pick.hidden = !f.pick;
      ui.pickVal = null;
      if (f.pick) {
        const d = defs.get(f.pick), sd = f.limb === 'axial' ? f.pickSide : f.side;
        ui.pickVal = h('span', { class: 'mv-pick-val' });
        ui.pick.append(
          h('p', { class: 'mv-pick-name' }, [h('b', { text: (sd === 'R' ? '오른쪽 ' : (sd === 'L' ? '왼쪽 ' : '')) + d.ko }), ui.pickVal]),
          h('div', { class: 'row' }, [
            chip('설명 보기', () => selectDef(d.k, sd === 'L' || sd === 'R' ? sd : 'both', { reveal: true })),
            chip('선택 해제', () => pickMuscle(null, null, false))
          ])
        );
      }
    }
    if (ui.pickVal) {
      const r = rows.find(x => x.def.k === f.pick && (f.limb !== 'axial' || x.side === f.pickSide));
      ui.pickVal.textContent = r && Math.abs(r.pct) >= 0.05 ? fmtPct(r.pct) + ' · ' + fmtCm(r.dL) : '지금 자세에서는 길이가 그대로입니다';
    }
  }
  window.addEventListener('pointerup', () => { MV.freeze = false; });
  window.addEventListener('pointercancel', () => { MV.freeze = false; });

  // ── 손가락으로 누른 것이 빠지지 않게 ──
  // 아이폰(사파리·앱 안의 웹 화면)은 손가락이 닿아 있는 사이에 누를 수 있는 것이 화면에 새로 나타나면,
  // 그 누름을 '가리키기'로만 보고 click을 보내지 않는다. 재생 중에는 카드의 목록이 계속 바뀌어서 단추가 듣지 않았다.
  //  ① 손가락이 닿아 있는 동안과 그 뒤 click이 올 때까지는 카드를 고쳐 그리지 않는다 (frame에서 MV.hold를 본다).
  //  ② 그래도 click이 오지 않으면 0.35초 뒤에 대신 눌러 준다. 그 뒤에 늦게 온 click은 한 번 버린다(두 번 눌린 것이 되지 않게).
  // 마우스에는 해당하지 않는다. 모형(캔버스)과 조절 막대는 click을 쓰지 않으므로 뺀다: 끄는 동안 숫자가 따라와야 한다.
  let press = null, late = null, scrollT = -1e9;
  const dropPress = () => { if (press) { clearTimeout(press.timer); press = null; } };
  document.addEventListener('pointerdown', e => {
    if (e.pointerType === 'mouse' || e.target === canvas || !e.target.closest || e.target.closest('input[type="range"]')) return;
    dropPress();
    const now = performance.now(), el = e.target.closest('button, [role="option"]');
    MV.hold = now + 5000;                                   // 뗐다는 신호를 못 받아도 5초 뒤에는 풀린다
    // 넘기던 화면을 손가락으로 멈춰 세운 것은 누름이 아니다
    press = { id: e.pointerId, x: e.clientX, y: e.clientY, t: now, el: el && !el.disabled && now - scrollT > 120 ? el : null, up: false, timer: 0 };
  }, true);
  document.addEventListener('pointerup', e => {
    const p = press;
    if (!p || p.up || p.id !== e.pointerId) return;
    p.up = true;
    const now = performance.now();
    MV.hold = now + 700;
    if (!p.el || Math.hypot(e.clientX - p.x, e.clientY - p.y) > 12 || now - p.t > 1500) { press = null; return; }
    p.timer = setTimeout(() => {
      if (press !== p) return;
      press = null; MV.hold = 0;
      if (!p.el || !p.el.isConnected || p.el.disabled) return;
      late = { el: p.el, until: performance.now() + 1200 };
      p.el.click();
    }, 350);
  }, true);
  document.addEventListener('pointercancel', e => { if (press && !press.up && press.id === e.pointerId) { dropPress(); MV.hold = 0; } }, true);
  // 손가락으로 화면을 넘겼다면 누른 것이 아니다 (scroll은 위로 전해지지 않으므로 잡는 단계에서 듣는다)
  document.addEventListener('scroll', () => { scrollT = performance.now(); if (press) press.el = null; }, true);
  document.addEventListener('click', e => {
    // 위에서 대신 눌러 준 것(브라우저가 보낸 것이 아닌 click)은 그대로 지나간다. 9001은 ?debug=1 로 이 자리를 시험할 때 쓰는 표시다
    if (!e.isTrusted && !(DEBUG && e.detail === 9001)) return;
    if (late) {
      if (performance.now() >= late.until) late = null;
      else if (late.el.contains(e.target)) { late = null; e.stopImmediatePropagation(); e.preventDefault(); return; }
    }
    if (press && !press.up) return;                         // 다른 손가락이 아직 닿아 있다
    dropPress(); MV.hold = 0;
  }, true);


  // ───────────────────────── 그리기 ─────────────────────────
  let lastT = 0;
  function frame(t) {
    requestAnimationFrame(frame);
    const dt = Math.min(0.05, (t - lastT) / 1000 || 0.016);
    lastT = t;
    const moving = stepCamera(dt);
    const posing = stepPose(dt);
    const fading = stepParts(dt);
    if (hoverQueued && !drag) {
      const q = hoverQueued; hoverQueued = null;
      const hit = pickAt(q.x, q.y);
      setHover(hit ? hit.part : null, q.x, q.y);
    }
    if (needsRender || moving || fading || posing) {
      needsRender = false;
      renderer.render(scene, camera);
      placeHandles();
    }
    if (MV.uiDirty && t - MV.uiT > 90 && !(MV.hold > t)) { MV.uiT = t; MV.uiDirty = false; updateMoveUI(); }
  }

  async function start(saved) {
    try {
      await loadCatalog();
    } catch (e) {
      fail('이름표 파일을 불러오지 못했어요. 새로 고침해 주세요.');
      return;
    }
    importState(saved);
    setDepth(state.depth, true);
    sideButtons.forEach(b => b.setAttribute('aria-pressed', b.dataset.side === state.side ? 'true' : 'false'));
    ghostBox.checked = state.ghost; bonesBox.checked = state.bones;
    buildIndex();
    if (qInput.value.trim() && document.activeElement === qInput) renderResults();   // 불러오기 전에 적어 둔 검색어
    buildActUI();
    computeFocus();
    renderCard();
    syncMove();
    measure();
    if (window.ResizeObserver) new ResizeObserver(measure).observe($('#app'));
    window.addEventListener('resize', measure);
    requestAnimationFrame(frame);
    if (hot && hot.snapshot) hot.snapshot(exportState);
    try {
      await loadMeshes();
    } catch (e) {
      fail('모형 파일을 불러오지 못했어요. 새로 고침해 주세요.');
      return;
    }
    MV.loaded = true;
    if (moveOn()) { initMove(); renderCard(); syncMove(); }       // 움직임 모드를 켠 채로 다시 열었을 때
    if (restored.cam) {
      const c = restored.cam;
      cam.gTheta = +c.theta || 0; cam.gPhi = clamp(+c.phi || 1.5, 0.06, Math.PI - 0.06);
      cam.gRadius = clamp(+c.radius || cam.gRadius, 0.16, 16);
      cam.gTarget.fromArray(c.target);
    }
    refresh();
  }

  // 주소 끝에 ?debug=1 을 붙이면 확인용 손잡이를 연다 (화면을 차례로 찍어 볼 때 쓴다)
  if (DEBUG) {
    window.__atlas = {
      THREE, state, cam, defs, sets, parts, partList, joints, renderer, scene, camera,
      setFocus, selectDef, setDepth, setSide, refresh, frameBox, unionBox, frameAll, MV, enterMove, initMove, applyPose, pickAt,
      body, props, floor, ROOT, AX, BAR, CYCLES, LIFT, POSES, POSE_LIMIT, CM, buildLift, cyclePose, setCycle, setStance, setPreset, setPlaying, setLimb, pickMuscle,
      rootFor, comWorld, balance, liftCom, hitHandle, grabJoint, dragJoint, updateMoveUI, frameMove, moveRows, stanceOf,
      solveVars, fitVars, frontGap, legFront, zeroBody, setAngles, chainPoint, R3, RT, toWorld, squatArm, barPoint, liftPose, smooth, W_ARM, DEG,
      placeHandles, stepPose, stepParts, stepCamera, axSet, setHover, paint, pickables,
      // 한 프레임을 바로 넘긴다 (화면이 가려져 있어도 자세·카드가 따라오게)
      tick(dt) { stepCamera(dt || 0.016); MV.snap = true; MV.rootDirty = true; stepPose(dt || 0.016); stepParts(dt || 0.016); renderer.render(scene, camera); placeHandles(); updateMoveUI(); },
      look(theta, phi, radius, target) {
        cam.theta = cam.gTheta = theta; cam.phi = cam.gPhi = phi;
        if (radius) cam.radius = cam.gRadius = radius;
        if (target) { cam.target.fromArray(target); cam.gTarget.fromArray(target); }
        needsRender = true;
      },
      draw() { needsRender = true; }
    };
  }

  if (hot && hot.ready) hot.ready(start); else start((hot && hot.data) || {});
})();
