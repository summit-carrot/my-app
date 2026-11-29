/* ============================================================================
   클라우드 동기화 (GitHub 비공개 Gist)
   - 업무 도구(/my-app/)와 오늘 할 일(/my-app/todo/)이 같은 Secret Gist 하나를 공유
   - gist 파일: my-app-sync-data.json
     { todo:{data,categories,updatedAt}, prospects:{data,updatedAt}, gifticons:{data,updatedAt} }
   - 앱별로 자기가 맡은 섹션만 갱신하고 나머지 섹션은 원격 값을 그대로 보존한다.
   ========================================================================== */
(function () {
  'use strict';
  if (window.CloudSync) return;

  var API = 'https://api.github.com';
  var FILE = 'my-app-sync-data.json';
  var CRED_KEY = 'my-app.sync.v1';
  var TOKEN_URL = 'https://github.com/settings/tokens/new?scopes=gist&description=my-app-sync';

  var KEYS = {
    todo: { data: 'daily-checklist.v1', cat: 'daily-checklist.categories.v1' },
    prospects: { data: 'boksan_prospects_v1' },
    gifticons: { data: 'gifticon.manager.v1' }
  };
  var LABEL = { todo: '오늘 할 일', prospects: '비거래처 영업', gifticons: '기프티콘' };
  var ALL = ['todo', 'prospects', 'gifticons'];

  var cfg = { own: [] };
  var cred = null;
  var busy = false;
  var pushTimer = null;
  var applying = false;
  var inited = false;
  var lastAuto = 0;
  var els = {};

  /* ---------------------------------------------------------------- 유틸 */
  function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) {
    try {
      if (v === null) localStorage.removeItem(k);
      else localStorage.setItem(k, v);
      return true;
    } catch (e) { return false; }
  }
  function parse(v) { if (!v) return null; try { return JSON.parse(v); } catch (e) { return null; } }
  function nowIso() { return new Date().toISOString(); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function stampText(iso) {
    if (!iso) return '기록 없음';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '기록 없음';
    var p = function (n) { return (n < 10 ? '0' : '') + n; };
    return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  /* -------------------------------------------------------------- 저장소 */
  function readCred() {
    var c = parse(lsGet(CRED_KEY));
    if (!c || typeof c !== 'object') c = {};
    return {
      token: typeof c.token === 'string' ? c.token : '',
      gistId: typeof c.gistId === 'string' ? c.gistId : '',
      lastSyncAt: typeof c.lastSyncAt === 'string' ? c.lastSyncAt : '',
      local: (c.local && typeof c.local === 'object') ? c.local : {},
      remote: (c.remote && typeof c.remote === 'object') ? c.remote : {}
    };
  }
  function writeCred() { lsSet(CRED_KEY, JSON.stringify(cred)); }

  /* ------------------------------------------------------- 섹션 읽기/쓰기 */
  function collect(name) {
    var k = KEYS[name];
    if (!k) return null;
    var data = parse(lsGet(k.data));
    if (!data || typeof data !== 'object') return null;
    var out = { data: data, categories: null };
    if (name === 'todo') {
      var cats = k.cat ? parse(lsGet(k.cat)) : null;
      if (!Array.isArray(cats) && Array.isArray(data.categories)) cats = data.categories;
      cats = (Array.isArray(cats) ? cats : []).filter(function (c) {
        return c && typeof c === 'object' && c.id && c.name;
      }).map(function (c) {
        return { id: String(c.id), name: String(c.name).slice(0, 14), color: typeof c.color === 'string' ? c.color : '#64748b' };
      });
      /* 이 앱만 아는 고정 카테고리(예: 업무 도구의 '블루빈브로우')를 쓰는 할 일이 있으면
         목록에도 넣어, 다른 앱이 그 할 일의 카테고리를 잃지 않게 한다 */
      var labelsFn = cfg.catLabels || window.__SYNC_CAT_LABELS__;
      if (typeof labelsFn === 'function') {
        var labels = labelsFn() || {};
        var known = {};
        cats.forEach(function (c) { known[c.id] = true; });
        var used = {};
        Object.keys(data.tasks || {}).forEach(function (day) {
          (Array.isArray(data.tasks[day]) ? data.tasks[day] : []).forEach(function (t) {
            if (t && t.cat) used[t.cat] = true;
          });
        });
        (Array.isArray(data.routines) ? data.routines : []).forEach(function (r) {
          ((r && r.items) || []).forEach(function (it) { if (it && it.cat) used[it.cat] = true; });
        });
        var pal = ['#3b6ef6', '#0b8079', '#7a5af0', '#64748b', '#e05263', '#d98324', '#1fae7b', '#d6559c'];
        Object.keys(used).forEach(function (id) {
          if (known[id] || !labels[id]) return;
          cats.push({ id: id, name: String(labels[id]).slice(0, 14), color: pal[cats.length % pal.length] });
          known[id] = true;
        });
      }
      if (cats.length) out.categories = cats;
    }
    return out;
  }

  function hasContent(name, sec) {
    if (!sec || !sec.data || typeof sec.data !== 'object') return false;
    var d = sec.data;
    if (name === 'todo') {
      if (d.tasks && typeof d.tasks === 'object') {
        var ks = Object.keys(d.tasks);
        for (var i = 0; i < ks.length; i++) {
          if (Array.isArray(d.tasks[ks[i]]) && d.tasks[ks[i]].length) return true;
        }
      }
      return Array.isArray(d.routines) && d.routines.length > 0;
    }
    if (name === 'prospects') return !!(d.items && typeof d.items === 'object' && Object.keys(d.items).length);
    if (name === 'gifticons') return !!(Array.isArray(d.items) && d.items.length);
    return false;
  }

  /* 로컬 데이터 자체가 들고 있는 시각 (마커가 없을 때 초기값으로만 사용) */
  function dataStamp(name, sec) {
    if (!sec || !sec.data) return '';
    var d = sec.data;
    if (name === 'prospects') return typeof d.updatedAt === 'string' ? d.updatedAt : '';
    if (name === 'gifticons') {
      var max = 0;
      (Array.isArray(d.items) ? d.items : []).forEach(function (it) {
        if (it && typeof it.updatedAt === 'number' && it.updatedAt > max) max = it.updatedAt;
      });
      return max ? new Date(max).toISOString() : '';
    }
    return '';
  }

  function applyRemote(name, sec) {
    var k = KEYS[name];
    if (!k || !sec || !sec.data) return false;
    applying = true;
    try {
      var data = sec.data;
      if (name === 'todo') {
        if (Array.isArray(sec.categories)) data.categories = sec.categories;
      }
      if (!lsSet(k.data, JSON.stringify(data))) return false;
      if (name === 'todo' && Array.isArray(sec.categories) && k.cat) {
        lsSet(k.cat, JSON.stringify(sec.categories));
      }
      var fn = window.__SYNC_RELOAD__ && window.__SYNC_RELOAD__[name];
      if (typeof fn === 'function') {
        try { fn(); } catch (e) { console.error('[sync] reload ' + name, e); }
      }
      return true;
    } catch (e) {
      console.error('[sync] apply ' + name, e);
      return false;
    } finally {
      setTimeout(function () { applying = false; }, 0);
    }
  }

  /* ------------------------------------------------------------ GitHub API */
  async function gh(method, path, body) {
    var res = await fetch(API + path, {
      method: method,
      headers: {
        'Authorization': 'token ' + cred.token,
        'Accept': 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'Content-Type': 'application/json'
      },
      body: body ? JSON.stringify(body) : undefined,
      cache: 'no-store'
    });
    var data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    if (!res.ok) {
      var err = new Error((data && data.message) || ('HTTP ' + res.status));
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  function filesPayload(obj) {
    var f = {};
    f[FILE] = { content: JSON.stringify(obj) };
    return f;
  }

  async function readRemote(gistId) {
    var g = await gh('GET', '/gists/' + gistId);
    var f = g && g.files && g.files[FILE];
    if (!f) return {};
    var text = f.content;
    if (f.truncated || !text) {
      if (!f.raw_url) return {};
      var r = await fetch(f.raw_url, {
        headers: { 'Authorization': 'token ' + cred.token },
        cache: 'no-store'
      });
      if (!r.ok) throw new Error('원격 파일을 읽지 못했습니다 (HTTP ' + r.status + ')');
      text = await r.text();
    }
    var obj = parse(text);
    return (obj && typeof obj === 'object') ? obj : {};
  }

  async function findOrCreateGist() {
    var list = await gh('GET', '/gists?per_page=100');
    if (Array.isArray(list)) {
      for (var i = 0; i < list.length; i++) {
        var files = list[i] && list[i].files;
        if (files && files[FILE]) return list[i].id;
      }
    }
    var payload = { app: 'my-app-sync', version: 1, updatedAt: nowIso() };
    cfg.own.forEach(function (name) {
      var c = collect(name);
      if (!c || !hasContent(name, c)) return;
      var sec = { data: c.data, updatedAt: cred.local[name] || nowIso() };
      if (c.categories) sec.categories = c.categories;
      payload[name] = sec;
    });
    var g = await gh('POST', '/gists', {
      description: 'my-app-sync — 업무 도구/오늘 할 일 자동 동기화',
      public: false,
      files: filesPayload(payload)
    });
    if (!g || !g.id) throw new Error('Gist를 만들지 못했습니다');
    return g.id;
  }

  async function loadRemote() {
    if (!cred.gistId) {
      cred.gistId = await findOrCreateGist();
      writeCred();
    }
    try {
      return await readRemote(cred.gistId);
    } catch (e) {
      if (e.status === 404) {
        cred.gistId = await findOrCreateGist();
        writeCred();
        return await readRemote(cred.gistId);
      }
      throw e;
    }
  }

  /* --------------------------------------------------------------- 동기화 */
  function errorText(e) {
    if (!e) return '알 수 없는 오류';
    if (e.status === 401) return '토큰이 올바르지 않아요. 새 토큰을 넣어 주세요.';
    if (e.status === 403) return '권한이 없어요. 토큰에 gist 권한이 있는지 확인해 주세요.';
    if (e.status === 404) return 'Gist를 찾지 못했어요.';
    if (e.status === 422) return 'GitHub가 요청을 거절했어요. 잠시 뒤 다시 시도해 주세요.';
    if (e.message && /Failed to fetch|NetworkError|load failed/i.test(e.message)) {
      return '네트워크에 연결하지 못했어요.';
    }
    return e.message || '동기화하지 못했어요.';
  }

  function initialMarkers() {
    var changed = false;
    cfg.own.forEach(function (name) {
      if (cred.local[name]) return;
      var c = collect(name);
      if (!c || !hasContent(name, c)) return;
      var st = dataStamp(name, c);
      if (st) { cred.local[name] = st; changed = true; }
    });
    if (changed) writeCred();
  }

  async function doSync(opts) {
    if (!cred || !cred.token) { setStatus('none'); return false; }
    busy = true;
    setStatus('busy');
    if (!opts.silent) msg('동기화 중…');
    var pulled = 0, pushed = 0, failed = null;
    try {
      initialMarkers();
      var remote = await loadRemote();
      var needPush = {};
      var pullNames = [];

      cfg.own.forEach(function (name) {
        var rsec = remote[name];
        var lc = collect(name);
        var localHas = hasContent(name, lc);
        var remoteHas = hasContent(name, rsec);
        var lt = cred.local[name] || '';
        var rt = (rsec && typeof rsec.updatedAt === 'string') ? rsec.updatedAt : '';
        if (remoteHas && (!localHas || !lt || rt > lt)) {
          pullNames.push(name);
        } else if (localHas && (!remoteHas || lt > rt)) {
          needPush[name] = true;
        }
      });

      pullNames.forEach(function (name) {
        var rsec = remote[name];
        if (applyRemote(name, rsec)) {
          cred.local[name] = (rsec && rsec.updatedAt) || nowIso();
          pulled++;
        }
      });
      if (pullNames.length) writeCred();

      if (Object.keys(needPush).length) {
        var latest = await loadRemote();           /* 최신 원격 위에 내 섹션만 덮어쓴다 */
        cfg.own.forEach(function (name) {
          if (!needPush[name]) return;
          var c = collect(name);
          if (!c) return;
          var sec = { data: c.data, updatedAt: cred.local[name] || nowIso() };
          if (c.categories) sec.categories = c.categories;
          latest[name] = sec;
          pushed++;
        });
        latest.app = 'my-app-sync';
        latest.version = 1;
        latest.updatedAt = nowIso();
        await gh('PATCH', '/gists/' + cred.gistId, { files: filesPayload(latest) });
      }

      cred.lastSyncAt = nowIso();
      writeCred();
      setStatus('ok');
      var parts = [];
      if (pulled) parts.push('가져옴 ' + pulled + '개');
      if (pushed) parts.push('보냄 ' + pushed + '개');
      msg(parts.length ? '동기화 완료 · ' + parts.join(' · ') : '이미 최신 상태예요');
      return true;
    } catch (e) {
      failed = e;
      setStatus('error');
      msg(errorText(e));
      if (e && e.status === 401) { /* 토큰 문제는 그대로 두고 사용자가 고친다 */ }
      return false;
    } finally {
      busy = false;
      renderModal();
    }
  }

  /* 모든 동기화는 큐에 넣어 순서대로 실행한다 */
  var chain = Promise.resolve();
  function syncNow(opts) {
    opts = opts || {};
    var next = chain.then(function () { return doSync(opts); });
    chain = next.catch(function () {});
    return next;
  }

  /* 로컬 변경 → 마커 갱신 → 1.5초 디바운스 자동 푸시 */
  function touch(name) {
    if (applying) return;
    if (ALL.indexOf(name) < 0) return;
    if (!cred) cred = readCred();
    cred.local[name] = nowIso();
    writeCred();
    renderModal();
    if (!cred.token) return;
    if (pushTimer) clearTimeout(pushTimer);
    pushTimer = setTimeout(function () {
      pushTimer = null;
      syncNow({ silent: true });
    }, 1500);  }

  function autoSync() {
    if (!cred || !cred.token) return;
    var t = Date.now();
    if (t - lastAuto < 8000) return;
    lastAuto = t;
    syncNow({ silent: true });
  }

  /* ------------------------------------------------------------------ UI */
  var CSS = [
    '.cs-btn{position:relative;display:inline-grid;place-items:center;width:34px;height:34px;padding:0;',
    'border-radius:10px;border:1px solid rgba(128,138,155,.45);background:transparent;color:inherit;',
    'font-size:16px;line-height:1;cursor:pointer;vertical-align:middle}',
    '.cs-btn:active{transform:scale(.94)}',
    '.cs-btn svg{width:19px;height:19px;display:block;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}',
    '.cs-btn .cs-dot{position:absolute;right:3px;bottom:3px;width:8px;height:8px;border-radius:50%;',
    'background:#9aa4b2;box-shadow:0 0 0 2px rgba(255,255,255,.85)}',
    '@media (prefers-color-scheme: dark){.cs-btn .cs-dot{box-shadow:0 0 0 2px rgba(10,17,32,.85)}}',
    '.cs-btn[data-state="ok"] .cs-dot{background:#22a06b}',
    '.cs-btn[data-state="busy"] .cs-dot{background:#3b82f6;animation:csPulse 1s infinite}',
    '.cs-btn[data-state="error"] .cs-dot{background:#e5484d}',
    '@keyframes csPulse{0%,100%{opacity:1}50%{opacity:.25}}',
    '.cs-overlay{position:fixed;inset:0;z-index:99990;display:flex;align-items:flex-end;justify-content:center;',
    'font-family:-apple-system,BlinkMacSystemFont,"Apple SD Gothic Neo","Malgun Gothic",system-ui,sans-serif}',
    '.cs-overlay[hidden]{display:none !important}',
    '.cs-bg{position:absolute;inset:0;background:rgba(8,12,20,.5)}',
    '.cs-sheet{position:relative;width:100%;max-width:520px;max-height:88vh;overflow:auto;',
    'background:#fff;color:#161a22;border-radius:18px 18px 0 0;padding:18px 18px calc(18px + env(safe-area-inset-bottom));',
    'box-shadow:0 -8px 40px rgba(8,12,20,.28);-webkit-overflow-scrolling:touch}',
    '@media (prefers-color-scheme: dark){.cs-sheet{background:#161b23;color:#e9edf4}}',
    '@media (min-width:640px){.cs-overlay{align-items:center}.cs-sheet{border-radius:18px}}',
    '.cs-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;margin-bottom:6px}',
    '.cs-head h2{margin:0;font-size:17px;font-weight:800;letter-spacing:-.01em}',
    '.cs-x{border:0;background:transparent;font-size:18px;line-height:1;padding:4px 6px;cursor:pointer;color:inherit;opacity:.6}',
    '.cs-desc{margin:2px 0 14px;font-size:12.5px;line-height:1.5;color:#6a7385}',
    '@media (prefers-color-scheme: dark){.cs-desc{color:#98a2b3}}',
    '.cs-label{display:block;font-size:12px;font-weight:700;margin:0 0 6px;color:#6a7385}',
    '@media (prefers-color-scheme: dark){.cs-label{color:#98a2b3}}',
    '.cs-tokenrow{display:flex;gap:6px;align-items:stretch}',
    '.cs-tokenrow input{flex:1;min-width:0;height:44px;border-radius:10px;border:1px solid #d8dee8;background:#f7f9fc;',
    'color:inherit;padding:0 12px;font-size:16px;font-family:inherit}',
    '@media (prefers-color-scheme: dark){.cs-tokenrow input{border-color:#2c3440;background:#1b212b}}',
    '.cs-eye{height:44px;padding:0 12px;border-radius:10px;border:1px solid #d8dee8;background:transparent;',
    'color:inherit;font-size:12.5px;font-weight:700;cursor:pointer;white-space:nowrap}',
    '@media (prefers-color-scheme: dark){.cs-eye{border-color:#2c3440}}',
    '.cs-link{display:inline-block;margin:10px 0 14px;font-size:12.5px;font-weight:700;color:#2563eb;text-decoration:none}',
    '@media (prefers-color-scheme: dark){.cs-link{color:#7ea6ff}}',
    '.cs-btn-main{display:block;width:100%;height:46px;border-radius:12px;border:0;background:#2563eb;color:#fff;',
    'font-size:15px;font-weight:800;cursor:pointer}',
    '@media (prefers-color-scheme: dark){.cs-btn-main{background:#3b6ef6}}',
    '.cs-btn-main[disabled]{opacity:.55}',
    '.cs-btn-2{display:block;width:100%;height:46px;border-radius:12px;border:1px solid #d8dee8;background:transparent;',
    'color:inherit;font-size:14.5px;font-weight:700;cursor:pointer;margin-top:8px}',
    '@media (prefers-color-scheme: dark){.cs-btn-2{border-color:#2c3440}}',
    '.cs-btn-2.danger{color:#e5484d;border-color:rgba(229,72,77,.4)}',
    '.cs-kv{margin:0 0 12px;padding:12px;border-radius:12px;background:#f5f7fb;font-size:12.5px;line-height:1.7}',
    '@media (prefers-color-scheme: dark){.cs-kv{background:#1b212b}}',
    '.cs-kv div{display:flex;justify-content:space-between;gap:10px}',
    '.cs-kv dt{color:#6a7385;font-weight:700}',
    '@media (prefers-color-scheme: dark){.cs-kv dt{color:#98a2b3}}',
    '.cs-kv dd{margin:0;font-variant-numeric:tabular-nums;word-break:break-all;text-align:right}',
    '.cs-secs{list-style:none;margin:0 0 12px;padding:0;font-size:12.5px}',
    '.cs-secs li{display:flex;justify-content:space-between;gap:10px;padding:6px 2px;border-bottom:1px solid rgba(128,138,155,.16)}',
    '.cs-secs li:last-child{border-bottom:0}',
    '.cs-secs .n{font-weight:700}',
    '.cs-secs .t{color:#6a7385;font-variant-numeric:tabular-nums}',
    '@media (prefers-color-scheme: dark){.cs-secs .t{color:#98a2b3}}',
    '.cs-msg{min-height:18px;margin:12px 0 0;font-size:12.5px;font-weight:700;color:#6a7385}',
    '.cs-msg[data-kind="ok"]{color:#1a9c68}',
    '.cs-msg[data-kind="err"]{color:#e5484d}',
    '@media (prefers-color-scheme: dark){.cs-msg{color:#98a2b3}.cs-msg[data-kind="ok"]{color:#35c795}}'
  ].join('');

  function injectCss() {
    if (document.getElementById('cs-style')) return;
    var s = document.createElement('style');
    s.id = 'cs-style';
    s.textContent = CSS;
    document.head.appendChild(s);
  }

  function buildModal() {
    var ov = document.createElement('div');
    ov.className = 'cs-overlay';
    ov.hidden = true;
    ov.innerHTML = [
      '<div class="cs-bg" data-cs-close="1"></div>',
      '<div class="cs-sheet" role="dialog" aria-modal="true" aria-labelledby="csTitle">',
      '  <div class="cs-head"><h2 id="csTitle">클라우드 동기화 (GitHub)</h2>',
      '    <button type="button" class="cs-x" data-cs-close="1" aria-label="닫기">✕</button></div>',
      '  <p class="cs-desc">이 기기의 기록을 내 GitHub 비공개 Gist에 보관하고, 다른 기기에서 같은 토큰으로 이어서 씁니다. 토큰은 이 브라우저에만 저장되고 GitHub 외에는 전송되지 않습니다.</p>',
      '  <div data-cs-when="off">',
      '    <label class="cs-label" for="csToken">GitHub Personal Access Token</label>',
      '    <div class="cs-tokenrow">',
      '      <input id="csToken" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="ghp_... 또는 github_pat_...">',
      '      <button type="button" class="cs-eye" data-cs-eye aria-pressed="false">보기</button>',
      '    </div>',
      '    <a class="cs-link" href="' + TOKEN_URL + '" target="_blank" rel="noopener noreferrer">토큰 바로 발급 ↗ (gist 권한만 체크되어 열립니다)</a>',
      '    <button type="button" class="cs-btn-main" data-cs-connect>연결 &amp; 동기화</button>',
      '  </div>',
      '  <div data-cs-when="on" hidden>',
      '    <dl class="cs-kv">',
      '      <div><dt>마지막 동기화</dt><dd data-cs-last>-</dd></div>',
      '      <div><dt>연결된 Gist</dt><dd data-cs-gist>-</dd></div>',
      '    </dl>',
      '    <ul class="cs-secs" data-cs-secs></ul>',
      '    <button type="button" class="cs-btn-main" data-cs-sync>지금 동기화</button>',
      '    <button type="button" class="cs-btn-2 danger" data-cs-off>연결 해제 (토큰 삭제)</button>',
      '  </div>',
      '  <p class="cs-msg" data-cs-msg role="status" aria-live="polite"></p>',
      '</div>'
    ].join('\n');
    document.body.appendChild(ov);

    els.overlay = ov;
    els.whenOff = ov.querySelector('[data-cs-when="off"]');
    els.whenOn = ov.querySelector('[data-cs-when="on"]');
    els.token = ov.querySelector('#csToken');
    els.eye = ov.querySelector('[data-cs-eye]');
    els.connect = ov.querySelector('[data-cs-connect]');
    els.sync = ov.querySelector('[data-cs-sync]');
    els.off = ov.querySelector('[data-cs-off]');
    els.msg = ov.querySelector('[data-cs-msg]');
    els.last = ov.querySelector('[data-cs-last]');
    els.gist = ov.querySelector('[data-cs-gist]');
    els.secs = ov.querySelector('[data-cs-secs]');

    ov.addEventListener('click', function (e) {
      var t = e.target.closest ? e.target.closest('[data-cs-close]') : null;
      if (t) closeModal();
    });
    els.eye.addEventListener('click', function () {
      var show = els.token.type === 'password';
      els.token.type = show ? 'text' : 'password';
      els.eye.textContent = show ? '숨기기' : '보기';
      els.eye.setAttribute('aria-pressed', show ? 'true' : 'false');
    });
    els.connect.addEventListener('click', connect);
    els.sync.addEventListener('click', function () {
      if (busy) return;
      syncNow({});
    });
    els.off.addEventListener('click', disconnect);
    els.token.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); connect(); }
    });
  }

  function msg(text, kind) {
    if (!els.msg) return;
    els.msg.textContent = text || '';
    els.msg.setAttribute('data-kind', kind || '');
  }

  function setStatus(state) {
    var btns = document.querySelectorAll('[data-cs-open]');
    for (var i = 0; i < btns.length; i++) {
      btns[i].setAttribute('data-state', state);
      var label = { ok: '동기화됨', busy: '동기화 중', error: '동기화 오류', none: '클라우드 미연결' }[state] || '클라우드 동기화';
      btns[i].setAttribute('aria-label', label);
      btns[i].setAttribute('title', label);
    }
    updateOpenButton();
  }

  function updateOpenButton() {
    var btns = document.querySelectorAll('[data-cs-open]');
    for (var i = 0; i < btns.length; i++) {
      if (btns[i].getAttribute('data-state')) continue;
      btns[i].setAttribute('data-state', (cred && cred.token) ? 'ok' : 'none');
    }
  }

  function renderModal() {
    if (!els.overlay) return;
    var on = !!(cred && cred.token);
    els.whenOff.hidden = on;
    els.whenOn.hidden = !on;
    if (on) {
      els.last.textContent = cred.lastSyncAt ? stampText(cred.lastSyncAt) : '아직 없음';
      els.gist.textContent = cred.gistId ? cred.gistId : '찾는 중';
      var html = '';
      cfg.own.forEach(function (name) {
        html += '<li><span class="n">' + esc(LABEL[name] || name) + '</span><span class="t">' +
          esc(stampText(cred.local[name])) + '</span></li>';
      });
      els.secs.innerHTML = html;
    } else if (!els.token.value && cred && cred.token) {
      els.token.value = cred.token;
    }
    updateOpenButton();
  }

  function openModal() {
    if (!els.overlay) return;
    els.overlay.hidden = false;
    if (cred && cred.token && els.token) els.token.value = cred.token;
    msg('');
    renderModal();
    if (cred && cred.token) syncNow({ silent: true });
  }
  function closeModal() {
    if (!els.overlay) return;
    els.overlay.hidden = true;
    if (els.token) els.token.type = 'password';
    if (els.eye) { els.eye.textContent = '보기'; els.eye.setAttribute('aria-pressed', 'false'); }
  }

  async function connect() {
    if (busy) return;
    var token = (els.token.value || '').trim();
    if (!token) { msg('토큰을 넣어 주세요.', 'err'); els.token.focus(); return; }
    if (!/^[A-Za-z0-9_]{20,}$/.test(token)) {
      msg('토큰 형식이 아니에요. GitHub에서 발급한 토큰을 그대로 붙여넣어 주세요.', 'err');
      return;
    }
    cred = readCred();
    cred.token = token;
    cred.gistId = '';
    writeCred();
    els.connect.disabled = true;
    var ok = await syncNow({});
    els.connect.disabled = false;
    if (!ok && !cred.gistId) {
      /* 연결 실패 → 토큰 되돌리기 */
      var c2 = readCred();
      c2.token = '';
      cred = c2;
      writeCred();
      setStatus('none');
    }
    renderModal();
  }

  function disconnect() {
    if (!window.confirm('이 기기에서 동기화 토큰을 지웁니다.\nGitHub의 Gist는 그대로 남습니다. 계속할까요?')) return;
    cred = { token: '', gistId: '', lastSyncAt: '', local: {}, remote: {} };
    writeCred();
    setStatus('none');
    if (els.token) { els.token.value = ''; els.token.type = 'password'; }
    msg('연결을 해제했어요.');
    renderModal();
  }

  /* --------------------------------------------------------------- 시작 */
  function wireButtons() {
    var btns = document.querySelectorAll('[data-cs-open]');
    for (var i = 0; i < btns.length; i++) {
      if (btns[i].__csBound) continue;
      btns[i].__csBound = true;
      btns[i].addEventListener('click', function (e) {
        e.preventDefault();
        openModal();
      });
    }
    if (btns.length && !document.querySelector('[data-cs-dot]')) {
      for (var j = 0; j < btns.length; j++) {
        var dot = document.createElement('span');
        dot.className = 'cs-dot';
        dot.setAttribute('data-cs-dot', '1');
        dot.setAttribute('aria-hidden', 'true');
        btns[j].appendChild(dot);
      }
    }
  }

  function init(config) {
    config = config || {};
    cfg.own = (Array.isArray(config.own) && config.own.length) ? config.own.filter(function (n) { return ALL.indexOf(n) >= 0; }) : ['todo'];
    cred = readCred();
    injectCss();
    if (!inited) {
      inited = true;
      buildModal();
      document.addEventListener('visibilitychange', function () {
        if (document.visibilityState === 'visible') autoSync();
      });
      window.addEventListener('focus', autoSync);
      window.addEventListener('online', function () { syncNow({ silent: true }); });
      window.addEventListener('storage', function (e) {
        if (e.key !== CRED_KEY) return;
        cred = readCred();
        updateOpenButton();
        renderModal();
      });
    }
    wireButtons();
    setStatus(cred.token ? 'ok' : 'none');
    renderModal();
    if (cred.token) setTimeout(function () { syncNow({ silent: true }); }, 400);
  }

  window.CloudSync = {
    init: init,
    touch: touch,
    syncNow: syncNow,
    open: openModal,
    status: function () { return { connected: !!(cred && cred.token), gistId: cred ? cred.gistId : '', lastSyncAt: cred ? cred.lastSyncAt : '' }; },
    _internal: function () { return { cred: cred, cfg: cfg }; }
  };
})();
