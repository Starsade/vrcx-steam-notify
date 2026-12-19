/* ============================================================
 * FriendOnlineNotify — VRCX 好友进入游戏提醒
 * ------------------------------------------------------------
 * 仿 Steam 风格：仅当好友「真正进入 VRChat」时提醒（仅在网页上线不算）；
 * 可选的下线提示：在线 → 离线 / 网页时也弹一条（设置面板里单独开关）。
 * 触发条件收紧为：上一状态是「离线」或「网页/客户端在线」，现在变成「游戏中」；
 * 已经在游戏里的好友换世界不会提醒。
 * 提醒优先交给独立的置顶浮层 VRCXFriendOverlay.exe（覆盖在屏幕最前面，
 * 不抢焦点、不出现在任务栏/Alt+Tab）；浮层没运行时退回窗口内提示。
 * 右下角铃铛（或 Alt+Shift+F）打开设置面板，可切换提醒范围、提示音音量、
 * 提醒显示时长（2.5–15 秒）：
 *   全部好友 / 仅勾选的好友 / 勾选的好友除外。
 * 1.6.0：提醒卡片视觉与动效升级（HUD 切角、角括号、扫描光带、描边状态标签、
 *       文字错峰入场），窗口内提示与置顶浮层两套实现保持一致；升级后不重启 VRCX。
 * 1.6.1：状态标签旁加 N 卡即时重放式旋转指示环（双箭头圆环 + 中心点）。
 *
 * 安装：本文件放在 %APPDATA%\VRCX\custom.js，重启 VRCX 生效
 *       （VRCX 启动时会读取该文件并注入主界面）。
 *       浮层程序在 %APPDATA%\VRCX\fon-overlay\VRCXFriendOverlay.exe，随开机启动。
 * 卸载：删除该文件 + 删除浮层目录与 HKCU\...\Run\VRCXFriendOverlay 并重启 VRCX。
 * 设置：保存在 localStorage（Chromium profile 内），升级 VRCX 不丢失；
 *       localStorage 不可用时退回 VRCXStorage。
 * 日志：所有输出前缀 [FriendOnlineNotify]，可在 VRCX 日志目录查看。
 * 更新：浮层兼做更新器 —— 清单优先取 raw.githubusercontent（缓存几分钟），
 *       每 3 分钟轮询一次；配置了推送频道时，发版瞬间所有客户端会被立刻唤醒。
 * ============================================================ */
(function () {
  'use strict';

  if (window.__friendOnlineNotify) return;
  window.__friendOnlineNotify = true;

  var VERSION = '1.6.1';
  var KEY_CONFIG = 'FriendOnlineNotify_config';
  var KEY_LOADED = 'FriendOnlineNotify_loaded';
  var KEY_STATUS = 'FriendOnlineNotify_status';
  var STYLE_ID = 'fon-style';
  var TICK_MS = 1000;
  var OVERLAY_URL = 'http://127.0.0.1:45872';
  // VRCX 自己会把「在线 → 离线/网页」压 170 秒再确认（pendingOfflineDelay=17e4）。
  // 我们不等它，看到 pendingOffline 就认为已经离开游戏，但先等这么久再弹，
  // 避免好友只是掉线重连时误报。
  var OFFLINE_SETTLE_MS = 8000;

  var DEFAULTS = {
    enabled: true,
    mode: 'all',          // all | include | exclude
    include: [],
    exclude: [],
    overlay: true,        // 屏幕置顶浮层（Steam 式）
    sound: true,
    volume: 55,           // 0-100
    offline: false,       // 下线提示：在线 → 离线 / 网页
    showWorld: true,
    duration: 6500,
    cooldownSec: 180
  };

  var S = {
    cfg: null,
    cfgLoaded: false,
    prev: new Map(),        // userId -> { inWorld, state, eff, loc }
    pend: new Map(),        // userId -> { at, kind, loc } 待确认的下线
    lastNotified: new Map(),// userId -> ms
    queue: [],
    onScreen: [],
    modal: null,
    modalOpen: false,
    rows: new Map(),        // userId -> { badge, world }
    search: '',
    saveTimer: null,
    tickTimer: null,
    friendTick: null,
    missingTicks: 0,
    segButtons: null
  };

  function log() {
    try {
      var a = Array.prototype.slice.call(arguments);
      a.unshift('[FriendOnlineNotify]');
      console.log.apply(console, a);
    } catch (e) { /* ignore */ }
  }

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  /* ---------------- storage ---------------- */

  function nativeStorage() {
    try {
      return typeof VRCXStorage !== 'undefined' && VRCXStorage &&
        typeof VRCXStorage.Get === 'function';
    } catch (e) { return false; }
  }

  var lastStoreSource = '';

  async function storeGet(key) {
    lastStoreSource = '';
    try {
      var ls = localStorage.getItem(key);
      if (ls !== null && ls !== '') { lastStoreSource = 'localStorage'; return ls; }
    } catch (e) { /* ignore */ }
    if (nativeStorage()) {
      try {
        var v = await VRCXStorage.Get(key);
        if (v !== undefined && v !== null && v !== '') {
          lastStoreSource = 'VRCXStorage';
          return String(v);
        }
      } catch (e2) { log('VRCXStorage.Get failed', e2); }
    }
    return null;
  }

  async function storeSet(key, value) {
    var s = String(value);
    try {
      localStorage.setItem(key, s);
      lastStoreSource = 'localStorage';
      return;
    } catch (e) { /* ignore */ }
    // localStorage 不可用时退回到 VRCXStorage（进程内缓存，重启会丢）
    if (nativeStorage()) {
      try { await VRCXStorage.Set(key, s); } catch (e2) { log('VRCXStorage.Set failed', e2); }
    }
  }

  /* ---------------- config ---------------- */

  function normalizeConfig(raw) {
    var c = Object.assign({}, DEFAULTS);
    if (raw && typeof raw === 'object') {
      if (typeof raw.enabled === 'boolean') c.enabled = raw.enabled;
      if (raw.mode === 'all' || raw.mode === 'include' || raw.mode === 'exclude') c.mode = raw.mode;
      if (Array.isArray(raw.include)) c.include = raw.include.filter(function (x) { return typeof x === 'string'; });
      if (Array.isArray(raw.exclude)) c.exclude = raw.exclude.filter(function (x) { return typeof x === 'string'; });
      if (typeof raw.overlay === 'boolean') c.overlay = raw.overlay;
      if (typeof raw.sound === 'boolean') c.sound = raw.sound;
      if (typeof raw.volume === 'number' && isFinite(raw.volume)) {
        c.volume = Math.min(100, Math.max(0, Math.round(raw.volume)));
      }
      if (typeof raw.showWorld === 'boolean') c.showWorld = raw.showWorld;
      if (typeof raw.offline === 'boolean') c.offline = raw.offline;
      if (typeof raw.duration === 'number' && isFinite(raw.duration)) {
        c.duration = Math.min(15000, Math.max(2500, raw.duration));
      }
      if (typeof raw.cooldownSec === 'number' && isFinite(raw.cooldownSec)) {
        c.cooldownSec = Math.min(3600, Math.max(0, raw.cooldownSec));
      }
    }
    return c;
  }

  async function loadConfig() {
    var raw = null;
    var text = await storeGet(KEY_CONFIG);
    var had = !!text;
    if (text) {
      try { raw = JSON.parse(text); } catch (e) { log('config parse failed', e); }
    }
    S.cfg = normalizeConfig(raw);
    S.cfgLoaded = true;
    log('config ' + (had ? 'loaded from ' + (lastStoreSource || 'unknown') : 'defaults'));
    return had;
  }

  function saveConfig(immediate) {
    if (!S.cfg) return Promise.resolve();
    var payload = JSON.stringify(S.cfg);
    if (immediate) {
      if (S.saveTimer) { clearTimeout(S.saveTimer); S.saveTimer = null; }
      return storeSet(KEY_CONFIG, payload);
    }
    if (S.saveTimer) clearTimeout(S.saveTimer);
    S.saveTimer = setTimeout(function () {
      S.saveTimer = null;
      storeSet(KEY_CONFIG, payload);
    }, 250);
    return Promise.resolve();
  }

  /* ---------------- pinia access ---------------- */

  function vueApp() {
    try {
      var root = document.getElementById('root') || document.getElementById('app');
      return (root && root.__vue_app__) || null;
    } catch (e) { return null; }
  }

  // 真正的 Pinia 实例挂在 Vue 应用的 globalProperties 上；
  // window.$pinia 在本版本里只是 VRCX 自己暴露的 store 门面（无 _s / state）
  function pinia() {
    try {
      var app = vueApp();
      var p = app && app.config && app.config.globalProperties && app.config.globalProperties.$pinia;
      if (p && p._s) return p;
    } catch (e) { /* ignore */ }
    try {
      var w = window.$pinia;
      if (w && w._s) return w;
    } catch (e2) { /* ignore */ }
    return null;
  }

  function getFriendStore() {
    var p = pinia();
    if (p) {
      try {
        if (p._s && typeof p._s.get === 'function') {
          var s = p._s.get('Friend');
          if (s && s.friends) return s;
        }
      } catch (e) { /* ignore */ }
      try {
        var st = p.state && p.state.value;
        var f = st && (st.Friend || st.friend);
        if (f && f.friends) return f;
      } catch (e2) { /* ignore */ }
    }
    try {
      var w = window.$pinia;
      if (w && w.friend && w.friend.friends) return w.friend;
    } catch (e3) { /* ignore */ }
    return null;
  }

  function getCurrentUser() {
    var p = pinia();
    try {
      var st = p && p.state && p.state.value;
      var u = st && (st.User || st.user);
      if (u && u.currentUser) return u.currentUser;
    } catch (e) { /* ignore */ }
    try {
      var w = window.$pinia;
      if (w && w.user && w.user.currentUser) return w.user.currentUser;
    } catch (e2) { /* ignore */ }
    return null;
  }

  function getWorldName(worldId) {
    if (!worldId) return '';
    var p = pinia();
    try {
      var st = p && p.state && p.state.value;
      var w = st && (st.World || st.world);
      var map = w && (w.cachedWorlds || w.worlds);
      if (map && typeof map.get === 'function') {
        var entry = map.get(worldId);
        if (entry && entry.name) return entry.name;
      }
    } catch (e) { /* ignore */ }
    try {
      var w2 = window.$pinia && window.$pinia.world;
      var map2 = w2 && (w2.cachedWorlds || w2.worlds);
      if (map2 && typeof map2.get === 'function') {
        var e2 = map2.get(worldId);
        if (e2 && e2.name) return e2.name;
      }
    } catch (e3) { /* ignore */ }
    return '';
  }

  function worldIdFromLocation(loc) {
    var m = /^(wrld_[0-9a-fA-F-]+)/.exec(String(loc || ''));
    return m ? m[1] : '';
  }

  /* ---------------- presence ---------------- */

  function computePresence(entry) {
    var ref = (entry && entry.ref) || {};
    var loc = String(ref.location || (ref.$location && ref.$location.tag) || '');
    var st = String((entry && entry.state) || ref.state || 'offline');
    // state === 'online' 表示好友客户端在游戏中；私有实例的 location 是 "private"，
    // 不以 wrld_ 开头，所以不能只靠 location 判断。state === 'active' 仅网页在线。
    var inWorld = st === 'online';
    return {
      state: st,
      loc: loc,
      inWorld: inWorld,
      worldId: inWorld ? worldIdFromLocation(loc) : '',
      platform: String(ref.platform || '')
    };
  }

  function isWanted(userId) {
    if (!S.cfg || !S.cfg.enabled) return false;
    if (S.cfg.mode === 'include') return S.cfg.include.indexOf(userId) !== -1;
    if (S.cfg.mode === 'exclude') return S.cfg.exclude.indexOf(userId) === -1;
    return true;
  }

  // VRCX 在「在线 → 离线/网页」时不会立刻改 state，而是把它塞进 pendingOfflineMap，
  // 并给 entry.pendingOffline 打标，170 秒后才真正落地。这里读 pending 的目标状态，
  // 让下线提示能马上出现。
  function pendingTarget(store, id) {
    try {
      var m = store && store.pendingOfflineMap;
      if (!m || typeof m.get !== 'function') return '';
      var v = m.get(id);
      if (!v) return '';
      var s = String(v.newState || '');
      return (s === 'offline' || s === 'active') ? s : '';
    } catch (e) { return ''; }
  }

  function cooldownLeft(userId) {
    var last = S.lastNotified.get(userId) || 0;
    var ms = (S.cfg ? S.cfg.cooldownSec : 0) * 1000;
    return Math.max(0, last + ms - Date.now());
  }

  function tick() {
    if (!S.cfgLoaded) return;
    var store = getFriendStore();
    if (!store) {
      S.missingTicks++;
      if (S.missingTicks === 20) log('Friend store not available yet (waiting for login?)');
      return;
    }
    S.missingTicks = 0;
    var friends = store.friends;
    if (!friends || typeof friends.forEach !== 'function') return;

    var seen = 0;
    var now = Date.now();
    friends.forEach(function (entry, key) {
      if (!entry) return;
      seen++;
      var id = entry.id || key;
      if (!id) return;
      var cur = computePresence(entry);
      var pend = pendingTarget(store, id);
      // eff = 实际生效的状态：有 pendingOffline 就先用它的目标状态
      var eff = pend || cur.state;
      var prev = S.prev.get(id);
      S.prev.set(id, { inWorld: cur.inWorld, state: cur.state, eff: eff, loc: cur.loc });

      // VRCX 的好友状态只有三档：
      //   'offline' 离线 / 'active' 活跃中（只在网页或客户端挂着）/ 'online' 在线（真进了游戏世界）
      // 上线 = 离线 或 活跃中 → 在线。在线 → 在线（换世界）不算上线，不提醒。
      if (!prev) return;                       // 第一次见到：只建立基线

      // 上线：上一次「真的」不在游戏里（prev.state）而且也没在 pending 下线（prev.eff）。
      // 后者是为了避免「pending 下线被取消」时误报一次上线。
      if (prev.state !== 'online' && prev.eff !== 'online' && eff === 'online') {
        if (cooldownLeft(id) > 0) return;
        S.lastNotified.set(id, now);
        if (!isWanted(id)) return;
        fireNotify(entry, cur);
        return;
      }

      // 下线：在线 → 离线 / 活跃中（网页）。等 OFFLINE_SETTLE_MS 再确认，
      // 好友只是掉线秒回来就不报。
      if (prev.eff === 'online' && eff !== 'online') {
        if (!S.cfg.offline) return;
        if (cooldownLeft(id) > 0) return;
        if (!isWanted(id)) return;
        if (!S.pend.has(id)) S.pend.set(id, { at: now, kind: eff, loc: cur.loc });
        return;
      }

      if (eff === 'online') S.pend.delete(id);  // 又回到游戏里：撤销待确认
    });

    // 处理待确认的下线
    if (S.pend.size) {
      S.pend.forEach(function (item, id) {
        if (now - item.at < OFFLINE_SETTLE_MS) return;
        S.pend.delete(id);
        var live = friends.get(id);
        if (!live) return;
        var st = computePresence(live);
        var eff2 = pendingTarget(store, id) || st.state;
        if (eff2 === 'online') return;           // 又回来了
        if (cooldownLeft(id) > 0) return;
        if (!isWanted(id)) return;
        S.lastNotified.set(id, Date.now());
        fireOffline(live, st, eff2);
      });
    }

    if (seen === 0 && S.prev.size > 0) {
      // 退登或数据未就绪：保留基线，避免重新登录后刷屏
      return;
    }

    if (S.modalOpen) updateStats();
    writeStatus(seen);
  }

  var lastStatusWrite = 0;
  function writeStatus(count) {
    var now = Date.now();
    if (now - lastStatusWrite < 30000) return;
    lastStatusWrite = now;
    try {
      storeSet(KEY_STATUS, JSON.stringify({
        version: VERSION,
        at: new Date(now).toISOString(),
        friendCount: count,
        inGame: countInGame(),
        mode: S.cfg && S.cfg.mode
      }));
    } catch (e) { /* ignore */ }
  }

  function countInGame() {
    var n = 0;
    S.prev.forEach(function (v) { if (v.inWorld) n++; });
    return n;
  }

  /* ---------------- notification ---------------- */

  var audioCtx = null;

  function chimeVolume() {
    var v = S.cfg && typeof S.cfg.volume === 'number' ? S.cfg.volume : 55;
    return Math.min(1, Math.max(0, v / 100));
  }

  function playChime() {
    try {
      var v = chimeVolume();
      if (v <= 0) return;
      var AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!audioCtx) audioCtx = new AC();
      if (audioCtx.state === 'suspended') audioCtx.resume().catch(function () {});
      var scale = Math.pow(v, 1.4);
      var t0 = audioCtx.currentTime + 0.02;
      chimeNote(987.77, t0, 0.20, 0.22 * scale);
      chimeNote(783.99, t0 + 0.10, 0.42, 0.17 * scale);
    } catch (e) { log('chime failed', e); }
  }

  function chimeNote(freq, at, dur, vol) {
    var o = audioCtx.createOscillator();
    var g = audioCtx.createGain();
    o.type = 'triangle';
    o.frequency.setValueAtTime(freq, at);
    g.gain.setValueAtTime(0.0001, at);
    g.gain.exponentialRampToValueAtTime(vol, at + 0.012);
    g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
    o.connect(g);
    g.connect(audioCtx.destination);
    o.start(at);
    o.stop(at + dur + 0.02);
  }

  function friendDisplayName(entry) {
    var ref = (entry && entry.ref) || {};
    return ref.displayName || entry.name || entry.$nickName || entry.id || '好友';
  }

  // 好友 presence 里的 ref 只有在线状态字段，头像要么在 cachedUsers 里，
  // 要么在 ref 上（老版本）。两边都找一遍。
  function cachedUser(id) {
    if (!id) return null;
    try {
      var p = pinia();
      var st = p && p.state && p.state.value;
      var u = st && (st.User || st.user);
      var map = u && (u.cachedUsers || u.cachedUserMap);
      if (map && typeof map.get === 'function') {
        var e = map.get(id);
        if (e && e.value) e = e.value;
        if (e) return e;
      }
    } catch (err) { /* ignore */ }
    return null;
  }

  // VRCX 的 user 对象里头像字段是这些（按 VRChat 网页端的优先级）：
  //   profilePicOverride          用户自己传的封面图，优先级最高
  //   iconUrl                     currentAvatarImageUrl 的别名（部分版本只给这个）
  //   currentAvatarImageUrl       当前模型的大图（公开可下载，/1/256 是 256 尺寸）
  //   currentAvatarThumbnailImageUrl   缩略图，经常是空字符串
  //   userIcon / image            老版本字段，基本已废
  // 这些 URL 是公开的（实测不带登录态也能 200），所以直接把 URL 交给浮层下载。
  function friendAvatar(entry) {
    var ref = (entry && entry.ref) || {};
    var direct = ref.profilePicOverride || ref.iconUrl || ref.currentAvatarImageUrl ||
      ref.currentAvatarThumbnailImageUrl || ref.profilePicOverrideThumbnail ||
      ref.userIcon || ref.image || '';
    if (direct) return direct;
    var u = cachedUser(entry && entry.id);
    if (u) {
      return u.profilePicOverride || u.iconUrl || u.currentAvatarImageUrl ||
        u.currentAvatarThumbnailImageUrl || u.profilePicOverrideThumbnail ||
        u.userIcon || u.image || '';
    }
    return '';
  }

  /* ---------------- overlay client ---------------- */
  //
  // 提醒由独立小程序 VRCXFriendOverlay.exe 画在屏幕最前面（Steam 那种卡片），
  // 它在本机 127.0.0.1:45872 上收 JSON。这里用 no-cors 的 fetch 发请求：
  // 页面是 file:// 也能送出去，我们只关心"有没有送到"，不看响应内容。

  // 头像：直接把 VRChat 的图片 URL 交给浮层下载（公开地址，实测无需登录态），
  // 下载失败时浮层会退回「首字母 + 好友颜色」的占位块。

  function overlaySend(path, body, timeoutMs) {
    return new Promise(function (resolve) {
      var done = false;
      function finish(v) {
        if (done) return;
        done = true;
        resolve(v);
      }
      var timer = setTimeout(function () { finish(false); }, timeoutMs || 1600);
      try {
        if (typeof fetch !== 'function') { clearTimeout(timer); finish(false); return; }
        var opts = { method: body === null ? 'GET' : 'POST', mode: 'no-cors', cache: 'no-store' };
        if (body !== null) opts.body = body;
        fetch(OVERLAY_URL + path, opts).then(function () {
          clearTimeout(timer);
          finish(true);
        }, function () {
          clearTimeout(timer);
          finish(false);
        });
      } catch (e) {
        clearTimeout(timer);
        finish(false);
      }
    });
  }

  function overlayPing() {
    return overlaySend('/ping', null, 1200);
  }

  function overlayNotify(info) {
    var payload = {
      name: info.name,
      world: info.world || info.sub || '',
      app: 'VRChat',
      label: info.label || '正在游玩',
      duration: (S.cfg && S.cfg.duration) || 6500
    };
    if (info.icon) payload.icon = info.icon;
    if (info.color) payload.color = info.color;
    if (info.avatar) payload.avatar = info.avatar;
    if (info.kind) payload.kind = info.kind;
    return overlaySend('/notify', JSON.stringify(payload), 2500);
  }

  function deliver(info) {
    if (S.cfg && S.cfg.overlay) {
      overlayNotify(info).then(function (ok) {
        if (!ok) pushToast(info);   // 浮层没在跑 → 退回窗口内提示
      });
    } else {
      pushToast(info);
    }
  }

  function fireNotify(entry, presence) {
    var name = friendDisplayName(entry);
    var world = '';
    if (S.cfg && S.cfg.showWorld) world = getWorldName(presence.worldId);
    log('notify', name, presence.loc);

    if (S.cfg.sound) playChime();
    deliver({
      name: name,
      avatar: friendAvatar(entry),
      color: (entry && entry.ref && entry.ref.$userColour) || '',
      world: world
    });
  }

  function fireOffline(entry, presence, kind) {
    var name = friendDisplayName(entry);
    var sub = kind === 'active' ? '退回网页在线' : '离开了 VRChat';
    log('offline', name, kind, presence.loc || '');
    if (S.cfg.sound) playChime();
    deliver({
      name: name,
      avatar: friendAvatar(entry),
      color: (entry && entry.ref && entry.ref.$userColour) || '',
      label: '已下线',
      sub: sub,
      world: '',
      kind: 'offline'
    });
  }

  /* ---------------- toast UI ---------------- */

  function ensureToastRoot() {
    var root = document.getElementById('fon-toasts');
    if (!root) {
      root = el('div', 'fon-toasts');
      root.id = 'fon-toasts';
      document.body.appendChild(root);
    }
    return root;
  }

  function pushToast(info) {
    S.queue.push(info);
    drainQueue();
  }

  function drainQueue() {
    while (S.onScreen.length < 3 && S.queue.length) {
      showToast(S.queue.shift());
    }
  }

  function showToast(info) {
    var root = ensureToastRoot();
    var duration = (S.cfg && S.cfg.duration) || DEFAULTS.duration;

    var card = el('div', 'fon-toast');
    card.style.setProperty('--fon-dur', duration + 'ms');
    if (info.kind === 'offline') card.classList.add('is-offline');

    var avWrap = el('div', 'fon-av-wrap');
    if (info.icon === 'bell') {
      avWrap.classList.add('is-icon');
      avWrap.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="#8fd0ff" stroke-width="1.6" ' +
        'stroke-linecap="round" stroke-linejoin="round"><path d="M18 8a6 6 0 1 0-12 0c0 7-3 8-3 8h18s-3-1-3-8"/>' +
        '<path d="M13.7 21a2 2 0 0 1-3.4 0"/></svg>';
    } else if (info.avatar) {
      var img = el('img', 'fon-av');
      img.src = info.avatar;
      img.alt = '';
      img.addEventListener('error', function () { img.style.display = 'none'; });
      avWrap.appendChild(img);
    } else {
      avWrap.appendChild(el('div', 'fon-av fon-av-fallback', (info.name || '?').slice(0, 1).toUpperCase()));
    }
    // 与浮层一致：用好友配色给字母头像块轻微染色
    if (info.color && /^#[0-9a-fA-F]{6}$/.test(info.color)) {
      var cr = parseInt(info.color.slice(1, 3), 16);
      var cg = parseInt(info.color.slice(3, 5), 16);
      var cb = parseInt(info.color.slice(5, 7), 16);
      avWrap.style.background = 'rgb(' + Math.round(cr * 0.32 + 0x27 * 0.68) + ',' +
        Math.round(cg * 0.32 + 0x2D * 0.68) + ',' + Math.round(cb * 0.32 + 0x35 * 0.68) + ')';
    }

    var body = el('div', 'fon-txt');
    var l1 = el('div', 'fon-line1');
    l1.appendChild(el('span', 'fon-fname', info.name));
    l1.appendChild(el('span', 'fon-now', info.label || '正在游玩')); // 描边状态标签
    // N 卡即时重放式状态指示：双箭头圆环 + 中心点，持续旋转
    var spin = el('span', 'fon-spin');
    spin.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" ' +
      'd="M12 6v3l4-4-4-4v3c-4.42 0-8 3.58-8 8 0 1.57.46 3.03 1.24 4.26L6.7 14.8c-.45-.83-.7-1.79-.7-2.8 ' +
      '0-3.31 2.69-6 6-6zm6.76 1.74L17.3 9.2c.44.84.7 1.79.7 2.8 0 3.31-2.69 6-6 6v-3l-4 4 4 4v-3c4.42 0 8-3.58 ' +
      '8-8 0-1.57-.46-3.03-1.24-4.26z"/><circle cx="12" cy="12" r="1.9" fill="currentColor"/></svg>';
    l1.appendChild(spin);
    var sub = info.sub != null ? info.sub : (info.world || 'VRChat');
    var l2 = el('div', 'fon-world', sub);
    l2.title = sub;
    body.appendChild(l1);
    body.appendChild(l2);
    if (info.app !== null) body.appendChild(el('div', 'fon-app', info.app || 'VRChat'));

    var close = el('button', 'fon-x', '\u00d7');
    close.type = 'button';
    close.title = '关闭';
    close.addEventListener('click', function (e) {
      e.stopPropagation();
      dismiss(card);
    });

    card.appendChild(avWrap);
    card.appendChild(body);
    card.appendChild(close);
    card.appendChild(el('div', 'fon-bar'));

    // HUD 细线：左上 / 右下角括号 + 两条切角斜线（与浮层同款构图）
    var frame = el('div', 'fon-frame');
    frame.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" width="336" height="84" viewBox="0 0 336 84" ' +
      'preserveAspectRatio="none" fill="none"><path d="M7 24 V7 H24 M312 77 H329 V60 M324 1 L335 12 ' +
      'M1 72 L12 83" stroke="currentColor" stroke-width="1.1" stroke-opacity=".85"/></svg>';
    card.appendChild(frame);

    card.addEventListener('click', function () {
      dismiss(card);
      try {
        if (window.AppApi && typeof AppApi.FocusWindow === 'function') AppApi.FocusWindow();
      } catch (e) { /* ignore */ }
    });

    root.appendChild(card);
    S.onScreen.push(card);
    // 强制一次回流再添加进场类：避免依赖 rAF（窗口最小化时 rAF 会被暂停，
    // 导致恢复后卡片停在 translateX(120%) 的隐形状态）
    void card.offsetWidth;
    card.classList.add('is-in');

    var timer = null;
    var startAt = Date.now();
    var remain = duration;
    function arm(ms) {
      timer = setTimeout(function () { dismiss(card); }, ms);
    }
    card.addEventListener('mouseenter', function () {
      if (timer) { clearTimeout(timer); timer = null; }
      remain -= (Date.now() - startAt);
      if (remain < 1200) remain = 1200;
      card.classList.add('is-paused');
    });
    card.addEventListener('mouseleave', function () {
      card.classList.remove('is-paused');
      startAt = Date.now();
      if (!timer) arm(remain);
    });
    arm(duration);
    card.__fonTimer = function () { if (timer) clearTimeout(timer); };
  }

  function dismiss(card) {
    if (!card || card.__fonDismissed) return;
    card.__fonDismissed = true;
    if (card.__fonTimer) card.__fonTimer();
    card.classList.remove('is-in');
    card.classList.add('is-out');
    var idx = S.onScreen.indexOf(card);
    if (idx !== -1) S.onScreen.splice(idx, 1);
    setTimeout(function () {
      if (card.parentNode) card.parentNode.removeChild(card);
      drainQueue();
    }, 260);
  }

  /* ---------------- settings modal ---------------- */

  function buildLauncher() {
    if (document.getElementById('fon-launcher')) return;
    var btn = el('button', 'fon-launcher');
    btn.id = 'fon-launcher';
    btn.type = 'button';
    btn.title = '好友上线提醒设置（Alt+Shift+F）';
    btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" ' +
      'stroke-linecap="round" stroke-linejoin="round"><path d="M18 8a6 6 0 1 0-12 0c0 7-3 8-3 8h18s-3-1-3-8"/>' +
      '<path d="M13.7 21a2 2 0 0 1-3.4 0"/></svg>';
    btn.addEventListener('click', function () { openSettings(); });
    document.body.appendChild(btn);
  }

  function openSettings() {
    if (!S.cfgLoaded) return;
    if (!S.modal) buildModal();
    S.modal.style.display = 'flex';
    S.modalOpen = true;
    rebuildFriendList();
    updateStats();
    checkOverlay();
    setTimeout(function () {
      var s = document.getElementById('fon-search');
      if (s) s.focus();
    }, 30);
  }

  function closeSettings() {
    if (S.modal) S.modal.style.display = 'none';
    S.modalOpen = false;
  }

  function buildModal() {
    var wrap = el('div', 'fon-modal');
    wrap.id = 'fon-modal';
    wrap.style.display = 'none';

    var panel = el('div', 'fon-panel');

    var head = el('div', 'fon-head');
    var titleWrap = el('div', 'fon-head-txt');
    titleWrap.appendChild(el('div', 'fon-title', '好友上线提醒'));
    titleWrap.appendChild(el('div', 'fon-sub', '好友真正进入 VRChat 世界时提醒（仅在网页上线不算）；打开「下线提示」后离开游戏也会提醒'));
    var closeBtn = el('button', 'fon-close', '\u00d7');
    closeBtn.type = 'button';
    closeBtn.addEventListener('click', closeSettings);
    head.appendChild(titleWrap);
    head.appendChild(closeBtn);

    var body = el('div', 'fon-body');

    /* 总开关 */
    var master = el('div', 'fon-row fon-row-master');
    var masterTxt = el('div', 'fon-row-txt');
    masterTxt.appendChild(el('div', 'fon-row-title', '启用提醒'));
    masterTxt.appendChild(el('div', 'fon-row-desc', '关闭后不再弹出任何好友上线/下线提示'));
    master.appendChild(masterTxt);
    var masterSwitch = makeSwitch('fon-master', function (val) {
      S.cfg.enabled = val;
      saveConfig();
      applyEnabledState();
    });
    master.appendChild(masterSwitch.root);
    body.appendChild(master);

    /* 四个选项 */
    var opts = el('div', 'fon-opts');
    opts.appendChild(makeOptRow('屏幕浮层', '浮在所有窗口最前面', 'overlay', function (val) {
      if (val) checkOverlay();
    }));
    opts.appendChild(makeOptRow('提示音', 'Steam 风格双音提示', 'sound', function () {
      paintVolume();
    }));
    opts.appendChild(makeOptRow('下线提示', '离开游戏或退回网页时也提醒', 'offline'));
    opts.appendChild(makeOptRow('显示世界名', '在提示中显示好友所在世界', 'showWorld'));
    body.appendChild(opts);

    /* 提示音音量 */
    var volRow = el('div', 'fon-row fon-row-vol');
    var volTxt = el('div', 'fon-row-txt');
    volTxt.appendChild(el('div', 'fon-row-title', '提示音音量'));
    var volDesc = el('div', 'fon-row-desc', '');
    volDesc.id = 'fon-vol-desc';
    volTxt.appendChild(volDesc);
    volRow.appendChild(volTxt);
    var vol = el('input', 'fon-range');
    vol.type = 'range';
    vol.id = 'fon-volume';
    vol.min = '0';
    vol.max = '100';
    vol.step = '5';
    vol.value = String(S.cfg.volume);
    vol.addEventListener('input', function () {
      S.cfg.volume = parseInt(vol.value, 10) || 0;
      paintVolume();
      saveConfig();
    });
    vol.addEventListener('change', function () {
      if (S.cfg.sound) playChime();
    });
    volRow.appendChild(vol);
    body.appendChild(volRow);

    /* 显示时长 */
    var durRow = el('div', 'fon-row fon-row-dur');
    var durTxt = el('div', 'fon-row-txt');
    durTxt.appendChild(el('div', 'fon-row-title', '提醒显示时长'));
    var durDesc = el('div', 'fon-row-desc', '');
    durDesc.id = 'fon-dur-desc';
    durTxt.appendChild(durDesc);
    durRow.appendChild(durTxt);
    var dur = el('input', 'fon-range');
    dur.type = 'range';
    dur.id = 'fon-duration';
    dur.min = '2500';
    dur.max = '15000';
    dur.step = '500';
    dur.value = String(S.cfg.duration);
    dur.addEventListener('input', function () {
      S.cfg.duration = parseInt(dur.value, 10) || 6500;
      paintDuration();
      saveConfig();
    });
    dur.addEventListener('change', function () {
      if (S.cfg.sound) playChime();
    });
    durRow.appendChild(dur);
    body.appendChild(durRow);

    /* 浮层连接状态 */
    var ovRow = el('div', 'fon-overlay-row');
    var ovDot = el('span', 'fon-dot');
    ovDot.id = 'fon-overlay-dot';
    var ovText = el('span', 'fon-overlay-text', '正在检测屏幕浮层…');
    ovText.id = 'fon-overlay-state';
    var ovBtn = el('button', 'fon-mini-btn', '重新检测');
    ovBtn.type = 'button';
    ovBtn.addEventListener('click', function () { checkOverlay(); });
    ovRow.appendChild(ovDot);
    ovRow.appendChild(ovText);
    ovRow.appendChild(ovBtn);
    body.appendChild(ovRow);

    /* 提醒范围 */
    var modeBox = el('div', 'fon-section');
    var modeHead = el('div', 'fon-sec-head');
    modeHead.appendChild(el('span', 'fon-sec-title', '提醒范围'));
    var modeHint = el('span', 'fon-sec-hint', '');
    modeHint.id = 'fon-mode-hint';
    modeHead.appendChild(modeHint);
    modeBox.appendChild(modeHead);

    var seg = el('div', 'fon-seg');
    var modes = [
      { id: 'all', label: '全部好友' },
      { id: 'include', label: '仅勾选的好友' },
      { id: 'exclude', label: '勾选的好友除外' }
    ];
    var segButtons = {};
    modes.forEach(function (m) {
      var b = el('button', 'fon-seg-btn', m.label);
      b.type = 'button';
      b.dataset.mode = m.id;
      b.addEventListener('click', function () {
        S.cfg.mode = m.id;
        saveConfig();
        syncModeUI();
        rebuildFriendList();
      });
      seg.appendChild(b);
      segButtons[m.id] = b;
    });
    modeBox.appendChild(seg);
    body.appendChild(modeBox);

    /* 好友列表 */
    var listBox = el('div', 'fon-section fon-friends');
    var listHead = el('div', 'fon-sec-head');
    listHead.appendChild(el('span', 'fon-sec-title', '好友'));
    var stats = el('span', 'fon-sec-hint');
    stats.id = 'fon-stats';
    listHead.appendChild(stats);
    listBox.appendChild(listHead);

    var searchWrap = el('div', 'fon-search-wrap');
    var search = el('input', 'fon-search');
    search.id = 'fon-search';
    search.type = 'text';
    search.placeholder = '搜索好友昵称…';
    search.addEventListener('input', function () {
      S.search = search.value.trim().toLowerCase();
      rebuildFriendList();
    });
    searchWrap.appendChild(search);
    var clearBtn = el('button', 'fon-clear', '\u00d7');
    clearBtn.type = 'button';
    clearBtn.title = '清空搜索';
    clearBtn.addEventListener('click', function () {
      search.value = '';
      S.search = '';
      rebuildFriendList();
      search.focus();
    });
    searchWrap.appendChild(clearBtn);
    listBox.appendChild(searchWrap);

    var list = el('div', 'fon-list');
    list.id = 'fon-list';
    listBox.appendChild(list);
    body.appendChild(listBox);

    var foot = el('div', 'fon-foot');
    foot.appendChild(el('div', 'fon-foot-note', '设置会自动保存'));
    var testBtn = el('button', 'fon-btn', '测试上线');
    testBtn.type = 'button';
    testBtn.addEventListener('click', function () { testNotify('online'); });
    var testOffBtn = el('button', 'fon-btn', '测试下线');
    testOffBtn.type = 'button';
    testOffBtn.addEventListener('click', function () { testNotify('offline'); });
    var doneBtn = el('button', 'fon-btn fon-btn-primary', '完成');
    doneBtn.type = 'button';
    doneBtn.addEventListener('click', closeSettings);
    foot.appendChild(testBtn);
    foot.appendChild(testOffBtn);
    foot.appendChild(doneBtn);

    panel.appendChild(head);
    panel.appendChild(body);
    panel.appendChild(foot);
    wrap.appendChild(panel);

    wrap.addEventListener('mousedown', function (e) {
      if (e.target === wrap) closeSettings();
    });

    document.body.appendChild(wrap);
    S.modal = wrap;
    S.segButtons = segButtons;
    syncModeUI();

    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && S.modalOpen) closeSettings();
      if (e.altKey && e.shiftKey && (e.key === 'F' || e.key === 'f')) {
        e.preventDefault();
        if (S.modalOpen) closeSettings(); else openSettings();
      }
    });
  }

  function makeSwitch(id, onChange) {
    var wrap = el('label', 'fon-switch');
    var input = el('input');
    input.type = 'checkbox';
    input.id = id;
    var track = el('span', 'fon-switch-track');
    track.appendChild(el('span', 'fon-switch-knob'));
    wrap.appendChild(input);
    wrap.appendChild(track);
    input.addEventListener('change', function () { onChange(input.checked); });
    return { root: wrap, input: input };
  }

  function makeOptRow(title, desc, key, onChange) {
    var row = el('div', 'fon-opt');
    var txt = el('div', 'fon-row-txt');
    txt.appendChild(el('div', 'fon-row-title', title));
    txt.appendChild(el('div', 'fon-row-desc', desc));
    row.appendChild(txt);
    var sw = makeSwitch('fon-opt-' + key, function (val) {
      S.cfg[key] = val;
      saveConfig();
      if (typeof onChange === 'function') onChange(val);
    });
    sw.input.checked = !!S.cfg[key];
    row.appendChild(sw.root);
    return row;
  }

  function paintVolume() {
    var vol = document.getElementById('fon-volume');
    var desc = document.getElementById('fon-vol-desc');
    if (!vol) return;
    var v = Math.min(100, Math.max(0, S.cfg.volume | 0));
    vol.value = String(v);
    vol.style.setProperty('--vol', v + '%');
    vol.disabled = !S.cfg.sound;
    if (desc) {
      desc.textContent = !S.cfg.sound
        ? '提示音已关闭，打开上面的「提示音」后可调音量'
        : v === 0
          ? '静音（0%），拖动可调大'
          : v + '% · 松手试听';
    }
  }

  function paintDuration() {
    var dur = document.getElementById('fon-duration');
    var desc = document.getElementById('fon-dur-desc');
    if (!dur) return;
    var ms = Math.min(15000, Math.max(2500, S.cfg.duration | 0));
    dur.value = String(ms);
    dur.style.setProperty('--vol', ((ms - 2500) / 12500 * 100) + '%');
    if (desc) {
      var sec = ms / 1000;
      desc.textContent = (sec % 1 === 0 ? sec.toFixed(0) : sec.toFixed(1)) +
        ' 秒后自动消失（鼠标移上去会暂停）';
    }
  }

  function checkOverlay() {
    var dot = document.getElementById('fon-overlay-dot');
    var text = document.getElementById('fon-overlay-state');
    if (dot) dot.className = 'fon-dot is-checking';
    if (text) text.textContent = '正在检测屏幕浮层…';
    return overlayPing().then(function (ok) {
      if (dot) dot.className = 'fon-dot' + (ok ? '' : ' is-off');
      if (text) {
        text.textContent = ok
          ? '屏幕浮层已连接，提醒会显示在所有窗口最前面'
          : '浮层没有运行：提醒只能显示在 VRCX 窗口内';
      }
      return ok;
    });
  }

  function applyEnabledState() {
    var master = document.getElementById('fon-master');
    if (master) master.checked = !!S.cfg.enabled;
    if (S.modal) S.modal.classList.toggle('is-disabled', !S.cfg.enabled);
  }

  function syncModeUI() {
    if (!S.segButtons) return;
    Object.keys(S.segButtons).forEach(function (k) {
      S.segButtons[k].classList.toggle('is-active', S.cfg.mode === k);
    });
    var hint = document.getElementById('fon-mode-hint');
    if (hint) {
      hint.textContent = S.cfg.mode === 'include'
        ? '只提醒下面被勾选的好友'
        : S.cfg.mode === 'exclude'
          ? '被勾选的好友不会提醒'
          : '所有好友进入游戏都会提醒';
    }
    var master = document.getElementById('fon-master');
    if (master) master.checked = !!S.cfg.enabled;
    ['overlay', 'sound', 'showWorld'].forEach(function (k) {
      var e = document.getElementById('fon-opt-' + k);
      if (e) e.checked = !!S.cfg[k];
    });
    paintVolume();
    paintDuration();
    if (S.modal) S.modal.classList.toggle('is-disabled', !S.cfg.enabled);
  }

  function friendsArray(store) {
    var out = [];
    if (!store || !store.friends) return out;
    store.friends.forEach(function (entry, key) {
      if (!entry) return;
      out.push({ id: entry.id || key, entry: entry });
    });
    return out;
  }

  function stateRank(state) {
    if (state === 'online') return 0;
    if (state === 'active') return 1;
    return 2;
  }

  function rebuildFriendList() {
    var list = document.getElementById('fon-list');
    if (!list) return;
    S.rows.clear();
    list.innerHTML = '';
    var items = friendsArray(getFriendStore());
    var q = S.search;

    items.sort(function (a, b) {
      var ra = stateRank(computePresence(a.entry).state);
      var rb = stateRank(computePresence(b.entry).state);
      if (ra !== rb) return ra - rb;
      return friendDisplayName(a.entry).localeCompare(friendDisplayName(b.entry), 'zh-CN');
    });

    var shown = 0;
    items.forEach(function (item) {
      var name = friendDisplayName(item.entry);
      if (q && name.toLowerCase().indexOf(q) === -1 && item.id.toLowerCase().indexOf(q) === -1) return;
      shown++;
      list.appendChild(buildRow(item));
    });

    if (!shown) {
      list.appendChild(el('div', 'fon-empty', items.length ? '没有匹配的好友' : '好友列表尚未加载'));
    }
    updateStats(items.length);
  }

  function buildRow(item) {
    var id = item.id;
    var entry = item.entry;
    var name = friendDisplayName(entry);
    var presence = computePresence(entry);
    var row = el('div', 'fon-friend');

    var box = el('input', 'fon-check');
    box.type = 'checkbox';
    if (S.cfg.mode === 'all') {
      box.checked = true;
      box.disabled = true;
    } else {
      box.checked = (S.cfg.mode === 'include' ? S.cfg.include : S.cfg.exclude).indexOf(id) !== -1;
    }
    box.addEventListener('change', function () {
      if (S.cfg.mode === 'all') return;
      var arr = S.cfg.mode === 'include' ? S.cfg.include : S.cfg.exclude;
      var i = arr.indexOf(id);
      if (box.checked && i === -1) arr.push(id);
      if (!box.checked && i !== -1) arr.splice(i, 1);
      saveConfig();
      updateStats();
    });
    row.appendChild(box);

    var av = el('div', 'fon-row-av');
    var avatar = friendAvatar(entry);
    if (avatar) {
      var img = el('img');
      img.src = avatar;
      img.alt = '';
      img.addEventListener('error', function () { img.style.display = 'none'; });
      av.appendChild(img);
    } else {
      av.textContent = name.slice(0, 1).toUpperCase();
    }
    row.appendChild(av);

    var txt = el('div', 'fon-row-main');
    txt.appendChild(el('div', 'fon-row-name', name));
    var meta = el('div', 'fon-row-meta');
    var worldLabel = presence.inWorld && S.cfg.showWorld ? getWorldName(presence.worldId) : '';
    var worldEl = el('span', 'fon-row-world',
      worldLabel || (presence.state === 'active' ? '网页在线' : ''));
    meta.appendChild(worldEl);
    txt.appendChild(meta);
    row.appendChild(txt);

    var badge = el('span', 'fon-badge');
    applyBadge(badge, presence);
    row.appendChild(badge);

    S.rows.set(id, { badge: badge, world: worldEl });

    row.addEventListener('click', function (e) {
      if (e.target === box || S.cfg.mode === 'all') return;
      box.checked = !box.checked;
      box.dispatchEvent(new Event('change'));
    });
    return row;
  }

  function applyBadge(badgeEl, presence) {
    badgeEl.classList.remove('is-game', 'is-web', 'is-off');
    if (presence.inWorld) {
      badgeEl.classList.add('is-game');
      badgeEl.textContent = '游戏中';
    } else if (presence.state === 'active') {
      badgeEl.classList.add('is-web');
      badgeEl.textContent = '网页';
    } else {
      badgeEl.classList.add('is-off');
      badgeEl.textContent = '离线';
    }
  }

  var updateStatsBusy = false;
  function updateStats(total) {
    var stats = document.getElementById('fon-stats');
    if (!stats || updateStatsBusy) return;
    updateStatsBusy = true;
    try {
      var items = friendsArray(getFriendStore());
      var count = typeof total === 'number' ? total : items.length;
      var inGame = 0;
      var active = 0;
      var byId = new Map();
      items.forEach(function (it) {
        byId.set(it.id, it);
        var p = computePresence(it.entry);
        if (p.inWorld) inGame++;
        else if (p.state === 'active') active++;
      });
      stats.textContent = '共 ' + count + ' 位 · 游戏 ' + inGame + ' · 网页 ' + active;

      S.rows.forEach(function (refs, id) {
        var item = byId.get(id);
        if (!item) return;
        var p = computePresence(item.entry);
        applyBadge(refs.badge, p);
        var w = p.inWorld && S.cfg.showWorld ? getWorldName(p.worldId) : '';
        refs.world.textContent = w || (p.state === 'active' ? '网页在线' : '');
      });
    } finally {
      updateStatsBusy = false;
    }
  }

  function testNotify(kind) {
    var cu = getCurrentUser();
    var items = friendsArray(getFriendStore());
    var name = (cu && (cu.displayName || cu.username)) || '测试好友';
    var avatar = (cu && (cu.image || cu.currentAvatarThumbnailImageUrl)) ||
      (items[0] && friendAvatar(items[0].entry)) || '';
    var world = 'The Great Pug';
    var first = items[0];
    if (first) {
      var p = computePresence(first.entry);
      var w = p.inWorld ? getWorldName(p.worldId) : '';
      if (w) world = w;
    }
    if (S.cfg.sound) playChime();
    if (kind === 'offline') {
      deliver({
        name: name + '（测试）',
        avatar: avatar,
        label: '已下线',
        sub: '离开了 VRChat',
        world: '',
        kind: 'offline'
      });
      return;
    }
    deliver({ name: name + '（测试）', avatar: avatar, world: S.cfg.showWorld ? world : '' });
  }

  /* ---------------- styles ---------------- */

  function injectStyles() {
    if (document.getElementById(STYLE_ID)) return;
    var css = [
      '#fon-launcher{position:fixed;right:20px;bottom:48px;width:38px;height:38px;border-radius:50%;z-index:2147482000;',
      'display:flex;align-items:center;justify-content:center;cursor:pointer;padding:0;border:1px solid rgba(255,255,255,.12);',
      'background:rgba(26,31,39,.82);color:#cfd8e3;backdrop-filter:blur(8px);box-shadow:0 6px 18px rgba(0,0,0,.45);',
      'opacity:.55;transition:opacity .18s,transform .18s,background .18s;}',
      '#fon-launcher:hover{opacity:1;transform:translateY(-1px) scale(1.04);background:rgba(38,46,58,.95);color:#fff;}',
      '#fon-launcher svg{width:20px;height:20px;}',

      '.fon-toasts{position:fixed;right:18px;bottom:96px;z-index:2147482100;display:flex;flex-direction:column;gap:10px;align-items:flex-end;pointer-events:none;}',
      '.fon-toast{--fon-dur:6500ms;--fon-a1:#6ad976;--fon-a2:#2e9a50;pointer-events:auto;position:relative;box-sizing:border-box;display:flex;align-items:center;',
      'width:336px;height:84px;padding:12px 14px 13px 13px;background:linear-gradient(180deg,#1c2128,#14171c);border:1px solid rgba(255,255,255,.16);',
      'clip-path:polygon(0 0,calc(100% - 12px) 0,100% 12px,100% 100%,12px 100%,0 calc(100% - 12px));overflow:hidden;cursor:pointer;',
      'transform:translateX(56px);opacity:0;transition:transform .46s cubic-bezier(.16,1,.3,1),opacity .15s linear;',
      'font-family:system-ui,"Segoe UI","Microsoft YaHei",sans-serif;}',
      '.fon-toast.is-in{transform:translateX(0);opacity:1;}',
      '.fon-toast.is-out{transform:translateX(40px);opacity:0;transition:transform .18s cubic-bezier(.5,0,.9,.4),opacity .16s linear;}',
      '.fon-toast::before{content:"";position:absolute;left:0;top:0;bottom:0;width:3px;background:linear-gradient(180deg,var(--fon-a1),var(--fon-a2));}',
      '.fon-toast.is-offline{--fon-a1:#9aa6b8;--fon-a2:#5e6a7b;}',
      '.fon-toast .fon-av-wrap{position:relative;z-index:1;flex:0 0 auto;width:46px;height:46px;margin-right:10px;border-radius:2px;overflow:hidden;',
      'border:1px solid rgba(255,255,255,.22);background:#272d35;}',
      '.fon-toast .fon-av{width:100%;height:100%;object-fit:cover;display:block;}',
      '.fon-toast .fon-av-fallback{display:flex;align-items:center;justify-content:center;font-size:19px;color:#e0e8f0;font-weight:600;}',
      '.fon-toast .fon-av-wrap.is-icon{display:flex;align-items:center;justify-content:center;background:linear-gradient(180deg,#243244,#1b2433);}',
      '.fon-toast .fon-av-wrap.is-icon svg{width:24px;height:24px;}',
      '.fon-txt{position:relative;z-index:1;min-width:0;flex:1 1 auto;padding-right:14px;}',
      '.fon-line1{display:flex;align-items:center;min-width:0;}',
      '.fon-fname{color:#f2f6fa;font-size:13.5px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:150px;}',
      '.fon-now{color:#b6ecba;font-size:9.5px;line-height:1;border:1px solid rgba(106,217,118,.69);border-radius:2px;padding:2px 5px;margin-left:6px;white-space:nowrap;}',
      '.fon-toast.is-offline .fon-now{color:#c3ccd9;border-color:rgba(154,166,184,.7);}',
      '.fon-spin{display:inline-block;flex:0 0 auto;width:13px;height:13px;margin-left:7px;vertical-align:middle;color:var(--fon-a1);}',
      '.fon-spin svg{display:block;width:100%;height:100%;animation:fon-spin 1.9s linear infinite;}',
      '.fon-toast.is-offline .fon-spin{color:#9aa6b8;}',
      '.fon-world{color:#b4c0ce;font-size:12px;margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}',
      '.fon-app{color:#7c8a9b;font-size:10px;margin-top:2px;letter-spacing:.02em;}',
      '.fon-line1,.fon-world,.fon-app{opacity:0;transform:translateX(14px);animation:fon-rise .42s cubic-bezier(.16,1,.3,1) both;}',
      '.fon-world{animation-delay:.05s;}',
      '.fon-app{animation-delay:.11s;}',
      '.fon-x{position:absolute;z-index:2;top:6px;right:8px;width:20px;height:20px;line-height:18px;text-align:center;border:0;border-radius:3px;',
      'background:transparent;color:#8493a2;font-size:14px;cursor:pointer;padding:0;}',
      '.fon-x:hover{color:#e0e8f0;background:rgba(255,255,255,.08);}',
      '.fon-frame{position:absolute;inset:0;z-index:1;pointer-events:none;color:var(--fon-a1);}',
      '.fon-frame svg{display:block;}',
      '.fon-bar{position:absolute;z-index:1;left:0;bottom:0;height:2px;width:100%;background:linear-gradient(90deg,var(--fon-a1),var(--fon-a2));',
      'transform-origin:left center;animation:fon-bar var(--fon-dur) linear forwards;}',
      '.fon-toast.is-paused .fon-bar{animation-play-state:paused;}',
      '.fon-toast::after{content:"";position:absolute;z-index:1;top:-10px;bottom:-10px;left:0;width:130px;pointer-events:none;opacity:0;',
      'background:linear-gradient(90deg,rgba(255,255,255,0),rgba(255,255,255,.22),rgba(255,255,255,0));',
      'transform:translateX(-160px) skewX(-18deg);animation:fon-sweep .82s cubic-bezier(.22,.8,.3,1) .22s 1 both;}',
      '@keyframes fon-bar{from{transform:scaleX(1);}to{transform:scaleX(0);}}',
      '@keyframes fon-spin{to{transform:rotate(360deg);}}',
      '@keyframes fon-rise{from{opacity:0;transform:translateX(14px);}to{opacity:1;transform:translateX(0);}}',
      '@keyframes fon-sweep{0%{opacity:0;transform:translateX(-160px) skewX(-18deg);}15%{opacity:1;}80%{opacity:1;}',
      '100%{opacity:0;transform:translateX(360px) skewX(-18deg);}}',

      '.fon-modal{position:fixed;inset:0;display:flex;align-items:center;justify-content:center;z-index:2147482200;',
      'background:rgba(6,9,13,.62);backdrop-filter:blur(3px);font-family:system-ui,"Segoe UI","Microsoft YaHei",sans-serif;color:#e7ecf3;}',
      '.fon-panel{width:min(700px,92vw);height:min(820px,90vh);max-height:90vh;display:flex;flex-direction:column;border-radius:12px;overflow:hidden;',
      'background:#161a21;border:1px solid rgba(255,255,255,.1);box-shadow:0 30px 80px rgba(0,0,0,.65);}',
      '.fon-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:18px 20px 14px;border-bottom:1px solid rgba(255,255,255,.08);}',
      '.fon-title{font-size:16.5px;font-weight:650;letter-spacing:.01em;}',
      '.fon-sub{font-size:12px;color:#8b95a5;margin-top:4px;line-height:1.5;}',
      '.fon-close{border:0;background:transparent;color:#7b8798;font-size:22px;line-height:1;cursor:pointer;padding:0 2px;border-radius:4px;}',
      '.fon-close:hover{color:#fff;background:rgba(255,255,255,.08);}',
      '.fon-body{padding:6px 20px 10px;display:flex;flex-direction:column;min-height:0;overflow-y:auto;overflow-x:hidden;}',
      '.fon-body::-webkit-scrollbar{width:10px;}',
      '.fon-body::-webkit-scrollbar-thumb{background:#2c3340;border-radius:6px;border:2px solid #161a21;}',
      '.fon-row{display:flex;align-items:center;justify-content:space-between;gap:14px;padding:13px 0;}',
      '.fon-row-master{border-bottom:1px solid rgba(255,255,255,.08);}',
      '.fon-row-txt{min-width:0;}',
      '.fon-row-title{font-size:13.5px;font-weight:600;}',
      '.fon-row-desc{font-size:11.5px;color:#8b95a5;margin-top:3px;line-height:1.45;}',
      '.fon-opts{display:grid;grid-template-columns:1fr 1fr;gap:10px;padding:14px 0;border-bottom:1px solid rgba(255,255,255,.08);}',
      '.fon-opt{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;padding:10px;border:1px solid rgba(255,255,255,.08);border-radius:8px;background:#1d222b;}',
      '.fon-opt .fon-row-desc{max-width:132px;}',
      '.fon-opt .fon-row-title{white-space:nowrap;}',
      '.fon-switch{position:relative;display:inline-flex;flex:0 0 auto;cursor:pointer;}',
      '.fon-switch input{position:absolute;opacity:0;width:0;height:0;}',
      '.fon-switch-track{width:38px;height:22px;border-radius:11px;background:#333c4a;transition:background .18s;display:inline-block;position:relative;}',
      '.fon-switch-knob{position:absolute;top:2px;left:2px;width:18px;height:18px;border-radius:50%;background:#c9d3df;transition:transform .18s,background .18s;}',
      '.fon-switch input:checked + .fon-switch-track{background:#2f7fd6;}',
      '.fon-switch input:checked + .fon-switch-track .fon-switch-knob{transform:translateX(16px);background:#fff;}',
      '.fon-row-vol,.fon-row-dur{border-bottom:1px solid rgba(255,255,255,.08);}',
      '.fon-range{-webkit-appearance:none;appearance:none;width:180px;height:20px;background:transparent;cursor:pointer;--vol:55%;}',
      '.fon-range:disabled{opacity:.38;cursor:default;}',
      '.fon-range::-webkit-slider-runnable-track{height:4px;border-radius:2px;',
      'background:linear-gradient(90deg,#3c85d8 0%,#3c85d8 var(--vol),#39424f var(--vol),#39424f 100%);}',
      '.fon-range::-webkit-slider-thumb{-webkit-appearance:none;appearance:none;width:13px;height:13px;border-radius:50%;',
      'background:#e8eef6;border:0;margin-top:-4.5px;box-shadow:0 1px 4px rgba(0,0,0,.6);}',
      '.fon-range::-webkit-slider-thumb:hover{background:#fff;}',
      '.fon-overlay-row{display:flex;align-items:center;gap:8px;padding:12px 0 14px;font-size:11.5px;color:#8b95a5;',
      'border-bottom:1px solid rgba(255,255,255,.08);}',
      '.fon-dot{flex:0 0 auto;width:7px;height:7px;border-radius:50%;background:#5bbd63;box-shadow:0 0 0 3px rgba(91,189,99,.14);}',
      '.fon-dot.is-off{background:#7a8494;box-shadow:0 0 0 3px rgba(122,132,148,.12);}',
      '.fon-dot.is-checking{background:#c9a227;box-shadow:0 0 0 3px rgba(201,162,39,.14);}',
      '.fon-overlay-text{flex:1 1 auto;min-width:0;line-height:1.4;}',
      '.fon-mini-btn{flex:0 0 auto;border:1px solid rgba(255,255,255,.12);background:#222833;color:#cfd8e3;font-size:11px;',
      'padding:4px 9px;border-radius:6px;cursor:pointer;font-family:inherit;transition:background .15s,color .15s;}',
      '.fon-mini-btn:hover{background:#2c3543;color:#fff;}',
      '.fon-section{padding:14px 0 4px;border-bottom:1px solid rgba(255,255,255,.08);}',
      '.fon-sec-head{display:flex;align-items:baseline;justify-content:space-between;gap:10px;margin-bottom:10px;}',
      '.fon-sec-title{font-size:13px;font-weight:650;letter-spacing:.02em;}',
      '.fon-sec-hint{font-size:11.5px;color:#8b95a5;}',
      '.fon-seg{display:inline-flex;background:#1a1f27;border:1px solid rgba(255,255,255,.08);border-radius:8px;padding:3px;gap:2px;margin-bottom:6px;}',
      '.fon-seg-btn{border:0;background:transparent;color:#98a4b4;font-size:12.5px;padding:6px 12px;border-radius:6px;cursor:pointer;',
      'transition:background .15s,color .15s;font-family:inherit;}',
      '.fon-seg-btn:hover{color:#fff;}',
      '.fon-seg-btn.is-active{background:#2c3a4d;color:#fff;box-shadow:0 1px 0 rgba(255,255,255,.06) inset;}',
      '.fon-friends{border-bottom:none;display:flex;flex-direction:column;flex:1 1 auto;min-height:0;}',
      '.fon-search-wrap{position:relative;margin-bottom:8px;}',
      '.fon-search{width:100%;box-sizing:border-box;background:#12161d;border:1px solid rgba(255,255,255,.08);border-radius:7px;color:#e7ecf3;',
      'font-size:12.5px;padding:8px 30px 8px 10px;outline:none;font-family:inherit;}',
      '.fon-search:focus{border-color:#3f6d9e;box-shadow:0 0 0 2px rgba(63,109,158,.18);}',
      '.fon-clear{position:absolute;right:4px;top:50%;transform:translateY(-50%);border:0;background:transparent;color:#6b7787;font-size:16px;cursor:pointer;padding:2px 6px;border-radius:4px;}',
      '.fon-clear:hover{color:#fff;background:rgba(255,255,255,.08);}',
      '.fon-list{flex:1 1 auto;overflow-y:auto;max-height:none;min-height:150px;border:1px solid rgba(255,255,255,.08);border-radius:8px;background:#12161d;padding:4px;}',
      '.fon-list::-webkit-scrollbar{width:10px;}',
      '.fon-list::-webkit-scrollbar-thumb{background:#2c3340;border-radius:6px;border:2px solid #12161d;}',
      '.fon-friend{display:flex;align-items:center;gap:9px;padding:5px 8px;border-radius:6px;cursor:pointer;transition:background .12s;}',
      '.fon-friend:hover{background:rgba(255,255,255,.05);}',
      '.fon-check{width:15px;height:15px;accent-color:#3b82d6;cursor:pointer;flex:0 0 auto;}',
      '.fon-check:disabled{cursor:default;opacity:.45;}',
      '.fon-row-av{width:26px;height:26px;border-radius:50%;overflow:hidden;background:#2b3340;flex:0 0 auto;display:flex;align-items:center;justify-content:center;font-size:12px;color:#9fb0c4;}',
      '.fon-row-av img{width:26px;height:26px;object-fit:cover;display:block;}',
      '.fon-row-main{min-width:0;flex:1 1 auto;}',
      '.fon-row-name{font-size:12.5px;color:#e3e9f1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}',
      '.fon-row-meta{font-size:11px;color:#78849a;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-height:0;}',
      '.fon-row-world:empty{display:none;}',
      '.fon-badge{flex:0 0 auto;font-size:10.5px;padding:2px 7px;border-radius:10px;border:1px solid transparent;letter-spacing:.02em;}',
      '.fon-badge.is-game{color:#9fe0a4;background:rgba(95,184,101,.14);border-color:rgba(95,184,101,.35);}',
      '.fon-badge.is-web{color:#9cc6ef;background:rgba(74,144,217,.14);border-color:rgba(74,144,217,.32);}',
      '.fon-badge.is-off{color:#8a94a3;background:rgba(255,255,255,.04);border-color:rgba(255,255,255,.07);}',
      '.fon-empty{color:#6f7b8c;font-size:12px;padding:26px 10px;text-align:center;}',
      '.fon-foot{display:flex;align-items:center;gap:10px;padding:12px 20px;border-top:1px solid rgba(255,255,255,.08);background:#141821;}',
      '.fon-foot-note{font-size:11px;color:#68758a;margin-right:auto;}',
      '.fon-btn{border:1px solid rgba(255,255,255,.08);background:#232b36;color:#d6dee8;font-size:12.5px;padding:7px 14px;border-radius:7px;cursor:pointer;font-family:inherit;transition:background .15s,border-color .15s;}',
      '.fon-btn:hover{background:#2c3745;border-color:rgba(255,255,255,.16);}',
      '.fon-btn-primary{background:#2f7fd6;border-color:#3b8ce0;color:#fff;}',
      '.fon-btn-primary:hover{background:#3b8ce0;}',
      '.fon-modal.is-disabled .fon-body,.fon-modal.is-disabled .fon-foot-note{opacity:.55;}',
      '@media (max-width:560px){.fon-opts{grid-template-columns:1fr;}.fon-toast{width:min(330px,86vw);}}'
    ].join('\n');
    var style = el('style');
    style.id = STYLE_ID;
    style.textContent = css;
    document.head.appendChild(style);
  }

  /* ---------------- boot ---------------- */

  async function boot() {
    injectStyles();
    buildLauncher();
    var hadConfig = await loadConfig();
    log('v' + VERSION + ' ready');



    storeSet(KEY_LOADED, JSON.stringify({
      version: VERSION,
      at: new Date().toISOString(),
      vrcx: (function () {
        try { return AppApi.GetVersion ? String(AppApi.GetVersion()) : ''; } catch (e) { return ''; }
      })()
    }));

    S.tickTimer = setInterval(function () {
      try { tick(); } catch (e) { log('tick error', e); }
    }, TICK_MS);

    S.friendTick = setInterval(function () {
      if (!S.modalOpen) return;
      try { updateStats(); } catch (e) { /* ignore */ }
    }, 2000);

    setTimeout(function () {
      try { tick(); } catch (e) { /* ignore */ }
    }, 800);


    setTimeout(function () {
      overlayPing().then(function (ok) {
        log('overlay ' + (ok ? 'reachable' : 'not running'));
      });
    }, 1500);

    if (!hadConfig) {
      setTimeout(function () {
        pushToast({
          name: '好友上线提醒已启用',
          label: '插件已就绪',
          sub: '点击右下角铃铛可设置提醒范围',
          app: null,
          avatar: '',
          icon: 'bell'
        });
      }, 2600);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
