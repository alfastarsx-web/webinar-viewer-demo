/* Vebinar viewer — toza vanilla JS. Backend: /api, WebSocket: socket.io. */
(function () {
  'use strict';

  var API = '/api';
  var MAX = 300;
  var app = document.getElementById('app');

  var state = {
    mode: 'connecting', // connecting | demo | online | reconnecting
    screen: 'loading', // loading | waiting | live | ended | error
    demo: false,
    error: null,
    sessionToken: null,
    webinar: null,
    viewerName: 'Siz',
    messages: [],
    pinned: null,
    viewers: null,
    ctas: [],
    slides: [],
    blocked: false,
    ctaDone: {},
  };

  var socket = null;
  var heartbeatTimer = null;
  var demoTimers = [];
  var atBottom = true;
  var newCount = 0;

  // ---------- Utils ----------
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#039;');
  }
  function fmtCount(n) { return Number(n || 0).toLocaleString('ru-RU'); }
  function qs(name) { return new URLSearchParams(location.search).get(name); }
  function $(sel) { return app.querySelector(sel); }

  async function api(path, opts) {
    opts = opts || {};
    var headers = { 'Content-Type': 'application/json' };
    if (state.sessionToken) headers['x-viewer-token'] = state.sessionToken;
    Object.assign(headers, opts.headers || {});
    var res = await fetch(API + path, Object.assign({}, opts, { headers: headers }));
    if (!res.ok) { var b = await res.json().catch(function () { return {}; }); throw new Error(b.message || res.statusText); }
    return res.json();
  }

  // ---------- Entry ----------
  function readEntry() {
    var id = null;
    var m = location.pathname.match(/\/w\/([^/]+)/);
    if (m) id = decodeURIComponent(m[1]);
    if (!id) id = qs('w');
    return { webinarId: id, token: qs('token') };
  }
  function stripToken() {
    var u = new URL(location.href);
    if (u.searchParams.has('token')) { u.searchParams.delete('token'); history.replaceState({}, '', u.toString()); }
  }

  async function init() {
    var entry = readEntry();
    if (!entry.token) return startDemo();
    try {
      var device = /android/i.test(navigator.userAgent) ? 'android' : /iphone|ipad|ios/i.test(navigator.userAgent) ? 'ios' : 'unknown';
      var ex = await api('/auth/webview', { method: 'POST', body: JSON.stringify({ token: entry.token, deviceType: device }) });
      state.sessionToken = ex.sessionToken;
      state.viewerName = ex.viewer && ex.viewer.name || 'Siz';
      stripToken();
      var results = await Promise.all([
        api('/webinars/' + ex.webinarId),
        api('/webinars/' + ex.webinarId + '/messages').catch(function () { return { items: [], pinned: null }; }),
        api('/webinars/' + ex.webinarId + '/cta').catch(function () { return []; }),
        api('/webinars/' + ex.webinarId + '/slides').catch(function () { return { pages: [] }; }),
      ]);
      state.webinar = results[0];
      state.messages = results[1].items || [];
      state.pinned = results[1].pinned || null;
      state.ctas = results[2] || [];
      state.slides = (results[3] && results[3].pages) || [];
      state.mode = 'connecting';
      connect(ex.webinarId);
      applyScreen();
      render();
    } catch (e) {
      state.screen = 'error'; state.error = e.message; render();
    }
  }

  function applyScreen() {
    var w = state.webinar;
    if (!w) { state.screen = 'loading'; return; }
    if (w.status === 'ended') state.screen = 'ended';
    else if (w.status === 'live') state.screen = 'live';
    else state.screen = 'waiting';
  }

  // ---------- Socket ----------
  function connect(webinarId) {
    if (socket) socket.disconnect();
    socket = io('/', { path: '/socket.io', transports: ['websocket'], auth: { role: 'viewer', token: state.sessionToken, webinarId: webinarId }, reconnection: true, reconnectionDelay: 1000, reconnectionDelayMax: 30000 });
    socket.on('connect', function () { state.mode = 'online'; updateStatus(); });
    socket.io.on('reconnect_attempt', function () { state.mode = 'reconnecting'; render(); });
    socket.on('disconnect', function () { state.mode = 'reconnecting'; if (heartbeatTimer) clearInterval(heartbeatTimer); render(); });
    socket.on('chat:message', function (m) { onMessage(m); });
    socket.on('chat:delete', function (d) { state.messages = state.messages.filter(function (m) { return m.id !== d.messageId; }); if (state.screen === 'live') renderChatList(); });
    socket.on('chat:pin', function (d) { state.pinned = d.message; if (state.screen === 'live') renderPinned(); });
    socket.on('chat:mode', function (d) { if (state.webinar) { state.webinar.chatMode = d.mode; state.webinar.chatSlowSeconds = d.slowSeconds; renderInput(); } });
    socket.on('chat:rejected', function (r) { showReject(r); });
    socket.on('viewers:update', function (v) { state.viewers = v; updateViewers(); });
    socket.on('view:mode', function (d) { if (state.webinar) { state.webinar.viewMode = d.mode; renderContent(); } });
    socket.on('webinar:status', function (d) { if (state.webinar) { state.webinar.status = d.status; applyScreen(); render(); } });
    socket.on('slide:change', function (d) { onSlide(d); });
    socket.on('cta:update', function (d) { state.ctas = d.activeCtas || []; renderCta(); });
    socket.on('user:blocked', function () { state.blocked = true; renderInput(); });
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(function () { if (socket && socket.connected) socket.emit('heartbeat'); }, 20000);
    window.addEventListener('pagehide', function () { if (socket) socket.disconnect(); });
  }

  function onMessage(m) {
    state.messages.push(m);
    if (state.messages.length > 200) state.messages = state.messages.slice(-200);
    if (state.screen === 'live') {
      appendMessage(m);
    }
  }
  function onSlide(d) {
    if (!state.webinar) return;
    state.webinar.currentSlideIndex = d.slideIndex;
    if (d.imageUrl && !state.slides.some(function (p) { return p.pageNumber === d.slideIndex + 1; })) {
      state.slides.push({ pageNumber: d.slideIndex + 1, imageUrl: d.imageUrl });
    }
    renderContent();
  }

  // ---------- Actions ----------
  function sendMessage(text) {
    text = (text || '').trim();
    if (!text) return;
    if (state.demo) {
      onMessage({ id: 'me' + Date.now(), userId: 'me', userName: state.viewerName, text: text, isModerator: false, createdAt: new Date().toISOString() });
      return;
    }
    if (socket) socket.emit('chat:send', { text: text });
  }

  async function clickCta(cta) {
    if (state.ctaDone[cta.id]) return;
    if (cta.type === 'form') { return openForm(cta); }
    var res;
    if (state.demo) res = { ok: true, type: cta.type, message: 'Arizangiz qabul qilindi (demo)' };
    else res = await api('/webinars/' + state.webinar.id + '/cta/' + cta.id + '/click', { method: 'POST', body: JSON.stringify({}) }).catch(function (e) { return { ok: false, message: e.message }; });
    if (res.type === 'link' && res.targetUrl) window.open(res.targetUrl, '_blank', 'noopener');
    if (res.type === 'deeplink' && res.deeplinkPath) {
      if (window.ReactNativeWebView) window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'deeplink', path: res.deeplinkPath }));
      else location.href = res.deeplinkPath;
    }
    state.ctaDone[cta.id] = res.alreadyClicked ? '✓ Yuborilgan' : (res.message || '✓ Yuborildi');
    renderCta();
  }

  // ---------- Demo ----------
  var NAMES = ['Muhayyo', 'Akmal', 'Sobir', 'Shomurod', 'Diyora', 'Jasur', 'Malika', 'Bekzod', 'Nilufar', 'Aziz', 'Kamola', 'Rustam', 'Gulnora', 'Otabek', 'Sevara'];
  var MSGS = ['Assalomu alaykum ☺️', 'Ovoz keliyaptimi?', 'Zo‘r dars, rahmat!', 'Savol bor edi 🙋', 'B2 gacha qancha vaqt ketadi?', 'Grammatikani qanday mustahkamlaymiz?', 'Materiallar beriladimi?', 'Juda foydali 🔥', 'Toshkentdan salom!', 'Chegirma bugun tugaydimi?', 'Rahmat ustoz 🙏', 'Keyingi vebinar qachon?'];
  function rand(a) { return a[Math.floor(Math.random() * a.length)]; }

  function startDemo() {
    state.demo = true; state.mode = 'demo'; state.screen = 'live'; state.viewerName = 'Siz';
    state.webinar = {
      id: 'demo', title: 'Ingliz tilini 0 dan B2 gacha: real yo‘l xaritasi',
      speakerName: 'Sardor Xudoyberdiyev', speakerTitle: 'MyTeacher asoschisi',
      youtubeVideoId: 'dQw4w9WgXcQ', status: 'live', viewMode: 'video', currentSlideIndex: 0,
      chatMode: 'open', chatSlowSeconds: 30, videoControlMode: 'strict', accessOpen: true,
    };
    state.ctas = [{ id: 'c1', title: 'Kursga yoziling — 50% chegirma 🎁', type: 'lead' }];
    var now = Date.now();
    state.messages = [];
    for (var i = 0; i < 8; i++) state.messages.push({ id: 's' + i, userId: 'u' + i, userName: rand(NAMES), text: rand(MSGS), isModerator: false, createdAt: new Date(now - (8 - i) * 9000).toISOString() });
    state.messages.push({ id: 'smod', userId: 'mod', userName: 'Sardor', text: 'Savollaringizni yozing — efir oxirida javob beraman 👇', isModerator: true, createdAt: new Date(now - 5000).toISOString() });
    var total = 1247;
    render();
    state.viewers = { real: 42, extra: total - 42, total: total, names: NAMES.slice(0, 5) }; updateViewers();
    demoTimers.push(setInterval(function () { onMessage({ id: 'd' + Date.now(), userId: 'u' + Math.random(), userName: rand(NAMES), text: rand(MSGS), isModerator: Math.random() < 0.12, createdAt: new Date().toISOString() }); }, 3500));
    demoTimers.push(setInterval(function () {
      total += Math.floor(Math.random() * 9) - 3; total = Math.max(800, total);
      var names = NAMES.slice().sort(function () { return Math.random() - 0.5; }).slice(0, 5);
      state.viewers = { real: 45, extra: total - 45, total: total, names: names }; updateViewers();
    }, 4000));
  }

  // ---------- Render (top-level) ----------
  function render() {
    if (state.mode === 'reconnecting' && state.screen === 'live') { /* keep layout, just banner */ }
    if (state.screen === 'loading') return renderSkeleton();
    if (state.screen === 'error') return renderError();
    if (state.screen === 'ended') return renderEnded();
    if (state.screen === 'waiting') return renderWaiting();
    return renderLive();
  }

  function renderSkeleton() {
    app.innerHTML = '<div class="statusbar glass-bar"><div class="status-left"><span class="dot"></span><span class="status-title muted">Yuklanmoqda…</span></div></div>' +
      '<div class="content-wrap"><div class="content"></div></div><div class="center"><p class="muted">Yuklanmoqda…</p></div>';
  }
  function renderError() {
    app.innerHTML = '<div class="center"><div style="font-size:40px">⚠️</div><h1>Vebinarni ochib bo‘lmadi</h1><p>' + esc(state.error || '') + '</p><button class="btn-primary" id="retry">Qayta urinish</button></div>';
    $('#retry').onclick = function () { location.reload(); };
  }
  function renderEnded() {
    app.innerHTML = statusbarHtml() + '<div class="center"><div style="font-size:40px">✅</div><h1>Vebinar yakunlandi</h1><p>' + esc(state.webinar ? state.webinar.title : '') + '</p><p>Kelganingiz uchun rahmat! 🙏</p></div>';
    wireStatus();
  }
  function renderWaiting() {
    var w = state.webinar;
    app.innerHTML = statusbarHtml() +
      '<div class="center"><div class="glass-soft" style="border-radius:999px;padding:4px 12px;font-size:12px" class="muted">Efir hali boshlanmadi</div>' +
      '<h1 style="margin-top:12px">' + esc(w.title) + '</h1>' + (w.speakerName ? '<p>' + esc(w.speakerName) + '</p>' : '') +
      '<div class="countdown" id="cd"></div><p style="margin-top:20px">Efir tez orada boshlanadi</p></div>';
    wireStatus();
    if (w.scheduledAt) startCountdown(new Date(w.scheduledAt).getTime());
  }
  function startCountdown(target) {
    function tick() {
      var box = $('#cd'); if (!box) return;
      var left = Math.max(0, target - Date.now()); var s = Math.floor(left / 1000);
      var d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
      function T(v, l) { return '<div class="tbox"><div class="v">' + String(v).padStart(2, '0') + '</div><div class="l">' + l + '</div></div>'; }
      box.innerHTML = (d > 0 ? T(d, 'kun') : '') + T(h, 'soat') + T(m, 'daq') + T(ss, 'son');
    }
    tick(); if (window._cd) clearInterval(window._cd); window._cd = setInterval(tick, 1000);
  }

  function statusbarHtml() {
    var w = state.webinar; var live = w && w.status === 'live';
    var label = live ? 'JONLI EFIR' : (w && w.status === 'ended') ? 'YAKUNLANDI' : 'TEZ ORADA';
    var modeTag = state.mode === 'reconnecting' ? '<span class="muted" style="font-size:11px">• ulanmoqda…</span>' : state.mode === 'demo' ? '<span class="primary-text" style="font-size:11px">• demo</span>' : '';
    var total = state.viewers ? state.viewers.total : 0;
    return '<div class="statusbar glass-bar"><div class="status-left"><span class="dot ' + (live ? 'live' : '') + '"></span><span class="status-title">' + label + '</span>' + modeTag + '</div>' +
      '<div class="status-count"><svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="12" r="7" opacity="0.5"/><circle cx="12" cy="12" r="3"/></svg><b id="vc">' + fmtCount(total) + '</b> kishi</div></div>';
  }
  function wireStatus() {}

  // ---------- Live layout ----------
  function renderLive() {
    var w = state.webinar;
    app.innerHTML =
      statusbarHtml() +
      (state.mode === 'reconnecting' ? '<div class="reconnect">Ulanish yo‘qoldi. Qayta ulanmoqda…</div>' : '') +
      '<div class="content-wrap"><div class="content" id="content"></div></div>' +
      '<div class="title-block"><h1>' + esc(w.title) + '</h1>' +
        (w.speakerName ? '<p class="speaker">Spiker: <b>' + esc(w.speakerName) + '</b>' + (w.speakerTitle ? ', ' + esc(w.speakerTitle) : '') + '</p>' : '') +
        '<p class="viewers-line" id="vline"></p></div>' +
      '<div class="cta-block" id="cta"></div>' +
      '<div class="chat"><div class="chat-head">💬 Jonli chat</div><div id="pinnedWrap"></div>' +
        '<div class="chat-scroll"><div class="chat-list" id="chatList"></div></div>' +
        '<div class="inputbar" id="inputbar"></div></div>';
    renderContent(); renderCta(); renderPinned(); renderChatList(); renderInput(); updateViewers();
    var list = $('#chatList');
    list.addEventListener('scroll', function () {
      var dist = list.scrollHeight - list.scrollTop - list.clientHeight;
      atBottom = dist < 60; if (atBottom) { newCount = 0; hideNewBtn(); }
    });
    scrollBottom();
  }

  function renderContent() {
    var c = $('#content'); if (!c) return;
    var w = state.webinar; var mode = w.viewMode;
    var vid = w.youtubeVideoId;
    var slideImg = null; var found = state.slides.filter(function (p) { return p.pageNumber === w.currentSlideIndex + 1; })[0];
    if (found) slideImg = found.imageUrl;
    var showSlide = mode === 'slide' || mode === 'split';
    var html = '';
    if (showSlide) {
      html += '<div class="slide-layer" style="' + (mode === 'split' ? 'bottom:33%' : '') + '">' +
        (slideImg ? '<img src="' + esc(slideImg) + '" alt="">' : '<span class="muted">Slayd tez orada</span>') +
        (state.slides.length ? '<div class="slide-num">' + (w.currentSlideIndex + 1) + ' / ' + state.slides.length + '</div>' : '') + '</div>';
    }
    var videoCls = mode === 'video' ? '' : mode === 'split' ? 'video-pip' : 'video-hidden';
    if (vid) {
      var origin = encodeURIComponent(location.origin);
      var controls = w.videoControlMode === 'free' ? 1 : 0;
      var src = 'https://www.youtube-nocookie.com/embed/' + vid + '?playsinline=1&rel=0&modestbranding=1&controls=' + controls + '&enablejsapi=1&origin=' + origin + '&iv_load_policy=3&fs=0';
      html += '<div class="' + videoCls + '" style="position:absolute;inset:' + (mode === 'video' ? '0' : 'auto') + '">' +
        '<iframe src="' + src + '" title="Vebinar" allow="autoplay; encrypted-media; picture-in-picture" frameborder="0"></iframe>' +
        (w.videoControlMode === 'strict' ? '<div class="video-overlay"></div>' : '') + '</div>';
    } else if (!showSlide) {
      html = '<div class="content-placeholder">Video hali ulanmagan</div>';
    }
    c.innerHTML = html;
  }

  function renderCta() {
    var box = $('#cta'); if (!box) return;
    box.innerHTML = '';
    state.ctas.forEach(function (cta) {
      var done = state.ctaDone[cta.id];
      var b = document.createElement('button');
      b.className = 'cta-btn' + (done ? ' done' : '');
      b.innerHTML = (done ? '' : '<span class="cta-deplete"></span>') + '<span class="cta-label">' + esc(done || cta.title) + '</span>';
      if (!done) b.onclick = function () { clickCta(cta); };
      box.appendChild(b);
    });
  }

  function renderPinned() {
    var wrap = $('#pinnedWrap'); if (!wrap) return;
    if (!state.pinned) { wrap.innerHTML = ''; return; }
    wrap.innerHTML = '<div class="pinned glass"><span>📌</span><div style="min-width:0"><div class="who">' + esc(state.pinned.userName) + '</div><div class="txt">' + esc(state.pinned.text) + '</div></div></div>';
  }

  function msgHtml(m) {
    if (m.system) return '<div class="msg system">' + esc(m.text) + '</div>';
    if (m.isAnnouncement) return '<div class="msg announce"><div class="a-head">📢 E’LON</div><div class="text">' + esc(m.text) + '</div></div>';
    var self = m.userName === state.viewerName || m.userId === 'me';
    var cls = m.isModerator ? 'mod' : self ? 'self' : 'other';
    return '<div class="msg"><span class="name ' + cls + '">' + esc(m.userName) + (m.isModerator ? '<span class="badge-mod">Moderator</span>' : '') + ':</span><span class="text">' + esc(m.text) + '</span></div>';
  }
  function renderChatList() {
    var list = $('#chatList'); if (!list) return;
    list.innerHTML = state.messages.map(msgHtml).join('');
    scrollBottom();
  }
  function appendMessage(m) {
    var list = $('#chatList'); if (!list) return;
    list.insertAdjacentHTML('beforeend', msgHtml(m));
    if (atBottom) scrollBottom(); else { newCount++; showNewBtn(); }
  }
  function scrollBottom() { var l = $('#chatList'); if (l) { l.scrollTop = l.scrollHeight; atBottom = true; newCount = 0; hideNewBtn(); } }
  function showNewBtn() {
    var scroll = app.querySelector('.chat-scroll'); if (!scroll) return;
    var btn = scroll.querySelector('.new-msgs');
    if (!btn) { btn = document.createElement('button'); btn.className = 'new-msgs'; btn.onclick = scrollBottom; scroll.appendChild(btn); }
    btn.textContent = '↓ Yangi xabarlar (' + newCount + ')';
  }
  function hideNewBtn() { var b = app.querySelector('.new-msgs'); if (b) b.remove(); }

  function updateViewers() {
    var vc = $('#vc'); if (vc && state.viewers) vc.textContent = fmtCount(state.viewers.total);
    var vl = $('#vline');
    if (vl && state.viewers) {
      var names = (state.viewers.names || []).slice();
      if (state.viewerName && names.indexOf(state.viewerName) === -1) names.unshift('Siz');
      var list = names.slice(0, 4);
      var rest = Math.max(0, state.viewers.total - list.length);
      vl.innerHTML = '👀 ' + esc(list.join(', ')) + (rest > 0 ? ' va yana ' + fmtCount(rest) + ' kishi kuzatmoqda' : ' kuzatmoqda');
    }
  }
  function updateStatus() { var sb = app.querySelector('.statusbar'); if (sb) { sb.outerHTML = statusbarHtml(); updateViewers(); } }

  function renderInput() {
    var bar = $('#inputbar'); if (!bar) return;
    var w = state.webinar;
    var disabled = state.blocked || w.chatMode === 'disabled' || w.chatMode === 'readonly';
    if (w.chatMode === 'disabled') { bar.innerHTML = ''; return; }
    var hint = state.blocked ? 'Siz moderator tomonidan cheklangansiz' : w.chatMode === 'readonly' ? 'Chat faqat o‘qish uchun' : w.chatMode === 'slow' ? 'Sekin rejim' : '';
    bar.innerHTML = '<div id="reject"></div>' + (hint ? '<div class="input-hint">' + esc(hint) + '</div>' : '') +
      '<div class="input-row"><div class="input-field glass-soft"><input id="msgInput" maxlength="' + MAX + '" placeholder="' + (disabled ? '—' : 'Xabar yozing…') + '"' + (disabled ? ' disabled' : '') + '></div>' +
      '<button class="send-btn" id="sendBtn"' + (disabled ? ' disabled' : '') + '><svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M3 20l18-8L3 4v6l12 2-12 2z"/></svg></button></div>';
    var input = $('#msgInput'); var btn = $('#sendBtn');
    if (input) {
      input.addEventListener('keydown', function (e) { if (e.key === 'Enter') doSend(); });
      input.addEventListener('input', function () { btn.disabled = disabled || !input.value.trim(); });
      btn.disabled = true;
    }
    if (btn) btn.onclick = doSend;
    function doSend() { if (disabled) return; var t = input.value.trim(); if (!t) return; sendMessage(t); input.value = ''; btn.disabled = true; }
  }

  function showReject(r) {
    var box = $('#reject'); if (!box) return;
    var txt = r.reason === 'too_fast' ? 'Biroz kuting…' + (r.retryAfterSeconds ? ' (' + r.retryAfterSeconds + 's)' : '')
      : r.reason === 'duplicate' ? 'Bir xil xabar takrorlanmasin'
      : r.reason === 'blocked' ? 'Siz moderator tomonidan cheklangansiz'
      : r.reason === 'readonly' ? 'Chat hozircha faqat o‘qish uchun'
      : r.reason === 'hidden' ? 'Xabar qoidalarga zid — yashirildi' : 'Xabar yuborilmadi';
    box.innerHTML = '<div class="input-reject">' + esc(txt) + '</div>';
    setTimeout(function () { if (box) box.innerHTML = ''; }, 3000);
  }

  // ---------- CTA form modal ----------
  function openForm(cta) {
    var fields = (cta.formSchema && cta.formSchema.length) ? cta.formSchema : [{ name: 'comment', label: 'Izoh' }, { name: 'city', label: 'Shahar' }];
    var overlay = document.createElement('div');
    overlay.style.cssText = 'position:fixed;inset:0;z-index:50;display:flex;align-items:flex-end;justify-content:center;background:rgba(0,0,0,0.4)';
    overlay.innerHTML = '<div class="glass" style="width:100%;max-width:440px;border-radius:24px 24px 0 0;padding:20px 20px 32px" id="fm">' +
      '<h3 style="margin-bottom:12px;font-size:16px">' + esc(cta.title) + '</h3>' +
      fields.map(function (f) { return '<label style="display:block;margin-bottom:10px"><span style="font-size:12px;color:#64748b">' + esc(f.label) + '</span><input data-n="' + esc(f.name) + '" class="glass-soft" style="width:100%;border-radius:12px;padding:10px 12px;font-size:15px;outline:none;margin-top:4px"></label>'; }).join('') +
      '<button class="btn-primary" id="fmSubmit" style="width:100%;margin-top:8px">Yuborish</button></div>';
    overlay.onclick = function (e) { if (e.target === overlay) overlay.remove(); };
    document.body.appendChild(overlay);
    overlay.querySelector('#fmSubmit').onclick = async function () {
      var data = {}; overlay.querySelectorAll('input[data-n]').forEach(function (i) { data[i.getAttribute('data-n')] = i.value; });
      var res;
      if (state.demo) res = { message: 'Arizangiz qabul qilindi (demo)' };
      else res = await api('/webinars/' + state.webinar.id + '/cta/' + cta.id + '/click', { method: 'POST', body: JSON.stringify({ formData: data }) }).catch(function (e) { return { message: e.message }; });
      state.ctaDone[cta.id] = res.message || '✓ Yuborildi'; renderCta(); overlay.remove();
    };
  }

  init();
})();
