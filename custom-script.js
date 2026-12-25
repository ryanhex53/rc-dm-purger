/*
 * Rocket.Chat /direct/ 房间:从后台(桌面最小化/失焦、手机切后台/冻结、bfcache)切回或断线重连后,
 * 对账一次被删除的消息。
 *
 * 配套 rc-dm-purger 使用:purger 通过 chat.delete 删除的消息会广播 notify.deleteMessage,
 * 但该事件即发即弃、重连不回放;客户端在后台/断线时错过它,被删的消息会一直留在页面上,
 * 直到整页刷新。本脚本在用户切回前台或 DDP 重连后,把当前 /direct/ 房间页面上已渲染的消息
 * 与服务端最新消息对账,本地有、服务端没有的,复用客户端原有的删除处理原地移除。
 * 不整页刷新、不丢滚动位置;无残留时只有一次 loadHistory 调用。注入的事件只在本地生效,不会发给服务器。
 *
 * 安装:管理 → 设置 → Layout → Custom Scripts → Custom Script for Logged In Users,
 *      把本文件全部内容粘贴进去保存;客户端整页刷新一次后生效(脚本在页面加载时注入)。
 *      若该设置里已有其它脚本,把本文件内容追加在后面即可(顶部前导分号可避免前段缺分号导致的语法错误)。
 * 前提:Message_ShowDeletedStatus 关闭(开启时删除是消息更新事件,本脚本不处理)。
 * 实测:Rocket.Chat 8.5.5,桌面 Chrome、Android Chrome 159(legacy DDP 传输,即 SDK_DDP_Transport_Enabled 关闭)。
 * 依赖客户端内部结构(Meteor.connection._stream 的帧派发、消息 DOM 的 data-mid/data-own/data-timestamp、
 * 房间容器 data-qa-rc-room),升级后可能失效;失效时的表现是"无操作",不会误删服务端数据。
 */
;(function () {
  'use strict';

  if (window.__rcDirectRoomReconcile) return; // 防止重复注册

  var AWAY_THRESHOLD_MS = 30 * 1000;       // 离开(隐藏/失焦/冻结)满多久才标记需对账
  var DISCONNECT_THRESHOLD_MS = 3 * 1000;  // DDP 断线满多久重连后才标记需对账
  var MIN_INTERVAL_MS = 30 * 1000;         // 同一房间两次成功对账的最小间隔
  var RETRY_COOLDOWN_MS = 10 * 1000;       // 同一房间失败/超时后的重试冷却,避免请求风暴
  var MIN_HISTORY = 50;                    // 至少拉取条数
  var MAX_HISTORY = 200;                   // 最多拉取条数(只对账最新 N 条)
  var HISTORY_BUFFER = 20;                 // 额外多拉取条数,降低新消息插入造成窗口错位的概率
  var CONNECT_TIMEOUT_MS = 60 * 1000;      // 切回后等待重连与登录就绪的最长时间
  var RPC_TIMEOUT_MS = 20 * 1000;          // loadHistory 单次调用超时
  var RELOAD_COOLDOWN_MS = 60 * 1000;      // 降级 reload 冷却,防止死循环
  var MIN_VALID_TS_MS = 946684800000;      // 2000-01-01T00:00:00Z,过滤无效时间戳
  var DEBUG = false;                       // true:控制台 + 页面左下角小徽标显示对账过程(手机排查用)

  var awaySince = null;
  var disconnectedSince = null;
  var hasConnectedOnce = false;
  var staleMark = 0;                       // 最近一次可能漏收删除事件的时间戳
  var reconciledAt = Object.create(null);  // rid -> 上次 loadHistory 成功时间戳
  var lastAttemptAt = Object.create(null); // rid -> 上次发起 RPC 时间戳
  var debounceTimer = null;
  var waitCancel = null;
  var inFlightTimer = null;
  var runSeq = 0;
  var destroyed = false;
  var lastPathname = location.pathname;
  var monitorComp = null;
  var cleanups = [];

  function formatArg(arg) {
    if (arg instanceof Error) return arg.message || String(arg);
    if (arg && typeof arg === 'object') {
      try {
        return JSON.stringify(arg);
      } catch (e) {
        return String(arg);
      }
    }
    return String(arg);
  }

  function log() {
    if (!DEBUG) return;
    var parts = [];
    for (var i = 0; i < arguments.length; i++) parts.push(formatArg(arguments[i]));
    var line = '[direct-reconcile] ' + parts.join(' ');
    if (typeof console !== 'undefined' && typeof console.log === 'function') console.log(line);
    if (typeof document === 'undefined' || !document.body) return;
    var badge = document.getElementById('rc-reconcile-debug');
    if (!badge) {
      badge = document.createElement('div');
      badge.id = 'rc-reconcile-debug';
      badge.style.cssText = 'position:fixed;left:8px;bottom:8px;z-index:99999;max-width:70vw;padding:6px 8px;background:rgba(0,0,0,.8);color:#fff;font:12px/1.4 monospace;border-radius:6px;pointer-events:none;white-space:pre-wrap;word-break:break-all';
      document.body.appendChild(badge);
    }
    badge.textContent = line;
    clearTimeout(badge.__hide);
    badge.__hide = setTimeout(function () {
      if (badge.parentNode) badge.parentNode.removeChild(badge);
    }, 20000);
  }

  function getDirectRouteParam() {
    var path = location.pathname || '';
    if (/\/(?:channel|group|live|omnichannel)\/direct\//.test(path)) return null;
    var m = path.match(/(?:^|\/)direct\/([^/?#]+)/);
    if (!m) return null;
    try {
      return decodeURIComponent(m[1]);
    } catch (e) {
      return m[1];
    }
  }

  function isInsideContextualBar(el) {
    if (typeof el.closest === 'function') {
      return !!el.closest('aside, [data-qa-type="contextual-bar"]');
    }
    var cur = el.parentNode;
    while (cur && cur.nodeType === 1) {
      if (cur.tagName === 'ASIDE') return true;
      if (typeof cur.getAttribute === 'function' && cur.getAttribute('data-qa-type') === 'contextual-bar') return true;
      cur = cur.parentNode;
    }
    return false;
  }

  function getMainMessagesBox() {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return null;
    var boxes = document.querySelectorAll('.messages-box');
    if (!boxes || !boxes.length) return null;
    for (var i = 0; i < boxes.length; i++) {
      if (!isInsideContextualBar(boxes[i])) return boxes[i];
    }
    return boxes[0];
  }

  function getRid(box) {
    var param = getDirectRouteParam();
    if (!param) return null;
    var roomEl = null;
    if (box && typeof box.closest === 'function') {
      roomEl = box.closest('[data-qa-rc-room]');
    }
    if (!roomEl && typeof document.querySelector === 'function') {
      roomEl = document.querySelector('[data-qa-rc-room]');
    }
    if (roomEl && typeof roomEl.getAttribute === 'function') {
      var qaRid = roomEl.getAttribute('data-qa-rc-room');
      if (qaRid) return qaRid;
    }
    return param;
  }

  function parseTimestampMs(raw) {
    if (raw === null || raw === undefined) return null;
    var ms = NaN;
    if (raw instanceof Date) {
      ms = raw.getTime();
    } else if (typeof raw === 'number') {
      ms = raw;
    } else if (typeof raw === 'object') {
      if (typeof raw.$date === 'number') ms = raw.$date;
      else if (typeof raw.$date === 'string') return parseTimestampMs(raw.$date);
    } else if (typeof raw === 'string') {
      var s = raw.trim();
      if (!s) return null;
      if (/^\d{12,16}$/.test(s)) ms = parseInt(s, 10);
      else ms = Date.parse(s);
    }
    return typeof ms === 'number' && isFinite(ms) && ms > MIN_VALID_TS_MS ? ms : null;
  }

  // 页面上已渲染的普通消息(按 DOM 顺序);去重并排除发送中/临时消息
  function renderedMessages(box) {
    box = box || getMainMessagesBox();
    if (!box) return [];
    var nodes = box.querySelectorAll('[data-mid][data-own]');
    var items = [];
    var seen = Object.create(null);
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i];
      if (node.getAttribute('aria-busy') === 'true' || node.getAttribute('data-temp') === 'true') continue;
      var id = node.getAttribute('data-mid');
      if (!id || seen[id]) continue;
      seen[id] = true;
      // 只读取消息节点自身的 data-timestamp,不回退到子元素 <time>,避免引用/线程回复时间戳误导
      items.push({ id: id, ts: parseTimestampMs(node.getAttribute('data-timestamp')) });
    }
    return items;
  }

  function getMeteorStatus() {
    try {
      if (typeof Meteor !== 'undefined' && typeof Meteor.status === 'function') {
        return Meteor.status();
      }
    } catch (e) {}
    return null;
  }

  function isMeteorConnected() {
    var st = getMeteorStatus();
    return !!(st && st.connected);
  }

  function isMeteorReady() {
    if (!isMeteorConnected()) return false;
    try {
      if (typeof Meteor.loggingIn === 'function' && Meteor.loggingIn()) return false;
      if (typeof Meteor.userId === 'function' && !Meteor.userId()) return false;
    } catch (e) {
      return false;
    }
    return true;
  }

  function nudgeReconnect() {
    var st = getMeteorStatus();
    if (!st || st.status !== 'waiting') return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    if (typeof Meteor !== 'undefined' && typeof Meteor.reconnect === 'function') {
      try { Meteor.reconnect(); } catch (e) {}
    }
  }

  function waitForReady(seq, cb) {
    if (waitCancel) {
      waitCancel();
      waitCancel = null;
    }
    if (seq !== runSeq || destroyed) return;
    if (isMeteorReady()) {
      cb();
      return;
    }

    nudgeReconnect();
    log('等待重连与登录就绪...');

    var done = false;
    var startedAt = Date.now();
    var comp = null;
    var pollTimer = null;
    var timeoutTimer = null;

    function finish(ready) {
      if (done) return;
      done = true;
      if (waitCancel === cancel) waitCancel = null;
      if (timeoutTimer !== null) { clearTimeout(timeoutTimer); timeoutTimer = null; }
      if (pollTimer !== null) { clearTimeout(pollTimer); pollTimer = null; }
      if (comp) {
        try { comp.stop(); } catch (e) {}
        comp = null;
      }
      if (ready && seq === runSeq && !destroyed) {
        // 延迟到下一个宏任务,避免在 Tracker.autorun 计算栈内重入执行业务/RPC
        setTimeout(function () {
          if (seq === runSeq && !destroyed) cb();
        }, 0);
      }
    }

    function cancel() {
      finish(false);
    }

    waitCancel = cancel;
    timeoutTimer = setTimeout(function () {
      log('等待重连与登录就绪超时,放弃');
      finish(false);
    }, CONNECT_TIMEOUT_MS);

    if (typeof Tracker !== 'undefined' && typeof Tracker.autorun === 'function') {
      comp = Tracker.autorun(function (c) {
        if (done || seq !== runSeq || destroyed) {
          c.stop();
          return;
        }
        if (isMeteorReady()) {
          finish(true);
        }
      });
    } else {
      var poll = function () {
        if (done || seq !== runSeq || destroyed) return;
        if (isMeteorReady()) {
          finish(true);
          return;
        }
        if (Date.now() - startedAt >= CONNECT_TIMEOUT_MS) {
          log('等待重连与登录就绪超时,放弃');
          finish(false);
          return;
        }
        pollTimer = setTimeout(poll, 500);
      };
      pollTimer = setTimeout(poll, 500);
    }
  }

  // SDK 原生传输(SDK_DDP_Transport_Enabled / ?sdk_transport=on)下流事件不走 Meteor.connection._stream,无法注入
  function isSdkTransportOn() {
    try {
      if (typeof URLSearchParams === 'function') {
        var q = new URLSearchParams(location.search).get('sdk_transport');
        if (q === 'on') return true;
        if (q === 'off') return false;
      }
      if (typeof localStorage !== 'undefined' && localStorage.getItem('rc-config-sdk_transport') === 'on') return true;
      var meta = typeof document.querySelector === 'function' ? document.querySelector('meta[name="rc-sdk-transport-enabled"]') : null;
      return !!meta && meta.getAttribute('content') === 'on';
    } catch (e) {
      return false;
    }
  }

  function getStream() {
    return (typeof Meteor !== 'undefined' && Meteor.connection && Meteor.connection._stream) || null;
  }

  function canInject() {
    var stream = getStream();
    return !isSdkTransportOn() && !!stream && (typeof stream.forEachCallback === 'function' || typeof stream.emit === 'function');
  }

  // 当前 Meteor 构建的 Stream 不是 EventEmitter:on() 把回调登记到 eventCallbacks,
  // socket 收帧时执行 forEachCallback('message', fn => fn(cb)),且只在 connected 时派发。
  function dispatchFrame(frame) {
    var stream = getStream();
    if (!stream) return false;
    if (stream.currentStatus && stream.currentStatus.connected === false) return false;
    if (typeof stream.forEachCallback === 'function') {
      var delivered = false;
      stream.forEachCallback('message', function (cb) {
        try {
          cb(frame);
          delivered = true;
        } catch (e) {
          log('帧回调异常', e);
        }
      });
      return delivered;
    }
    if (typeof stream.emit === 'function') {
      stream.emit('message', frame);
      return true;
    }
    return false;
  }

  // 注入一帧与服务端 notify.deleteMessage 等价的 DDP 消息,触发 LegacyRoomManager 里原有的删除处理
  function injectDelete(rid, id) {
    var key = rid + '/deleteMessage';
    var ok = false;
    try {
      ok = dispatchFrame(JSON.stringify({
        msg: 'changed',
        collection: 'stream-notify-room',
        id: key,
        fields: { eventName: key, args: [{ _id: id }] }
      }));
    } catch (e) {
      log('注入失败', id, e);
    }
    if (!ok) log('注入未送达', id);
    return ok;
  }

  function safeReload(rid) {
    if (getRid(getMainMessagesBox()) !== rid) {
      log('房间已切换,取消降级刷新');
      return;
    }
    var storageKey = 'rc_reconcile_reload_' + rid;
    var now = Date.now();
    try {
      if (typeof sessionStorage !== 'undefined') {
        var last = parseInt(sessionStorage.getItem(storageKey) || '0', 10);
        if (last && now - last < RELOAD_COOLDOWN_MS) {
          log('降级刷新冷却中,放弃刷新', rid);
          return;
        }
        sessionStorage.setItem(storageKey, String(now));
      }
    } catch (e) {}
    log('无法注入删除事件,降级为整页刷新', rid);
    location.reload();
  }

  function cancelPending() {
    runSeq++;
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (inFlightTimer !== null) {
      clearTimeout(inFlightTimer);
      inFlightTimer = null;
    }
    if (waitCancel) {
      var cancel = waitCancel;
      waitCancel = null;
      cancel();
    }
  }

  function reconcile(seq, opts) {
    if (seq !== runSeq || destroyed || document.visibilityState === 'hidden') return;
    opts = opts || {};
    var box = getMainMessagesBox();
    var rid = getRid(box);
    var items = renderedMessages(box);
    if (!rid || !items.length) return;

    var now = Date.now();
    var lastOk = reconciledAt[rid] || 0;
    if (!opts.force) {
      if (opts.onlyIfStale && lastOk >= staleMark) return;
      if (lastOk >= staleMark && now - lastOk < MIN_INTERVAL_MS) return;
      if (now - (lastAttemptAt[rid] || 0) < RETRY_COOLDOWN_MS) return;
    }
    if (typeof Meteor === 'undefined' || typeof Meteor.call !== 'function') return;

    lastAttemptAt[rid] = now;
    var limit = Math.min(Math.max(items.length + HISTORY_BUFFER, MIN_HISTORY), MAX_HISTORY);
    var settled = false;

    inFlightTimer = setTimeout(function () {
      if (settled || seq !== runSeq || destroyed) return;
      settled = true;
      inFlightTimer = null;
      runSeq++; // 让迟到的回调失效
      log('loadHistory 超时,放弃', rid);
    }, RPC_TIMEOUT_MS);

    try {
      // 参数与客户端 RoomHistoryManager.getMore 一致:(rid, end, limit, ls, showThreadMessages)
      // showThreadMessages 固定 true:返回超集,避免把主频道里的线程回复误判为已删除
      Meteor.call('loadHistory', rid, undefined, limit, undefined, true, function (err, res) {
        if (settled || seq !== runSeq || destroyed) return;
        settled = true;
        if (inFlightTimer !== null) {
          clearTimeout(inFlightTimer);
          inFlightTimer = null;
        }
        if (err || !res || !Array.isArray(res.messages)) {
          log('loadHistory 失败', err && err.message ? err.message : err);
          return;
        }

        reconciledAt[rid] = Date.now();
        var onServer = Object.create(null);
        var minServerTs = Infinity;
        for (var i = 0; i < res.messages.length; i++) {
          var m = res.messages[i];
          if (!m || typeof m._id !== 'string') continue;
          onServer[m._id] = true;
          var mts = parseTimestampMs(m.ts);
          if (mts !== null && mts < minServerTs) minServerTs = mts;
        }

        // 返回条数 < limit => 这就是房间的全部可见消息,页面上任何不在返回里的都是残留;
        // 否则定位"首条在服务端存在 或 自身时间戳严格晚于服务端窗口最早时间"的消息,
        // 之前视为窗口外的更早历史(或翻页查看的旧消息),不动。
        var complete = res.messages.length < limit;
        var start = 0;
        if (!complete) {
          start = -1;
          for (var j = 0; j < items.length; j++) {
            var item = items[j];
            if (onServer[item.id] || (isFinite(minServerTs) && item.ts !== null && item.ts > minServerTs)) {
              start = j;
              break;
            }
          }
          if (start < 0) {
            log('窗口与页面不重叠,放弃');
            return;
          }
        }

        var stale = [];
        for (var k = start; k < items.length; k++) {
          if (!onServer[items[k].id]) stale.push(items[k].id);
        }
        log('对账完成:页面', items.length, '条,服务端', res.messages.length, '条' + (complete ? '(全量)' : ''), ',残留', stale.length, '条');
        if (!stale.length) return;
        if (!canInject()) {
          safeReload(rid);
          return;
        }
        var injected = 0;
        for (var s = 0; s < stale.length; s++) {
          if (injectDelete(rid, stale[s])) injected++;
        }
        if (injected < stale.length) {
          log('部分注入未送达:', injected + '/' + stale.length);
        }
      });
    } catch (e) {
      settled = true;
      if (inFlightTimer !== null) {
        clearTimeout(inFlightTimer);
        inFlightTimer = null;
      }
      log('loadHistory 调用异常', e);
    }
  }

  function scheduleReconcile(reason, opts) {
    if (destroyed || document.visibilityState === 'hidden') return;
    if (!getDirectRouteParam()) return;
    cancelPending();
    var seq = runSeq;
    var delay = (opts && typeof opts.delay === 'number') ? opts.delay : 500;
    log('计划对账:', reason, delay + 'ms');
    debounceTimer = setTimeout(function () {
      debounceTimer = null;
      if (seq !== runSeq || destroyed || document.visibilityState === 'hidden' || !getDirectRouteParam()) return;
      waitForReady(seq, function () {
        reconcile(seq, opts);
      });
    }, delay);
  }

  function markAway() {
    if (awaySince === null) awaySince = Date.now(); // 保留最早的离开时刻(如 blur 先于 visibilitychange:hidden)
  }

  function handleReturn(reason, forceAway) {
    if (destroyed || document.visibilityState === 'hidden') return;
    if (forceAway) {
      awaySince = null;
      staleMark = Math.max(staleMark, Date.now());
      log('强制对账:', reason);
      scheduleReconcile(reason, { delay: 300, force: true });
      return;
    }
    if (awaySince !== null) {
      var away = Date.now() - awaySince;
      awaySince = null;
      if (away >= AWAY_THRESHOLD_MS) {
        staleMark = Math.max(staleMark, Date.now());
        log('离开', Math.round(away / 1000) + 's 后切回,开始对账');
        scheduleReconcile(reason, { delay: 500 });
        return;
      }
      log('离开', Math.round(away / 1000) + 's,不足阈值,跳过');
    }
    // 补偿被快速切回/再次隐藏打断的待对账状态,但不打断已在等待或飞行中的对账
    if (staleMark > 0 && getDirectRouteParam() && debounceTimer === null && !waitCancel && inFlightTimer === null) {
      var rid = getRid(getMainMessagesBox());
      if (rid && (reconciledAt[rid] || 0) < staleMark) {
        scheduleReconcile('pending-stale', { delay: 500, onlyIfStale: true });
      }
    }
  }

  function handleStatusTick() {
    var st = getMeteorStatus();
    var connected = !!(st && st.connected);
    var ready = isMeteorReady();
    if (connected) hasConnectedOnce = true;
    if (!connected && hasConnectedOnce && disconnectedSince === null) {
      disconnectedSince = Date.now();
    }
    if (ready && disconnectedSince !== null) {
      var down = Date.now() - disconnectedSince;
      disconnectedSince = null;
      if (down >= DISCONNECT_THRESHOLD_MS) {
        staleMark = Math.max(staleMark, Date.now());
        log('断线', Math.round(down / 1000) + 's 后重连,标记需对账');
        if (document.visibilityState !== 'hidden' && getDirectRouteParam()) {
          scheduleReconcile('reconnect', { delay: 300 });
        }
      }
    }
  }

  function addListener(target, type, fn) {
    if (!target || typeof target.addEventListener !== 'function') return;
    target.addEventListener(type, fn);
    cleanups.push(function () {
      if (typeof target.removeEventListener === 'function') {
        target.removeEventListener(type, fn);
      }
    });
  }

  function onRouteChange() {
    if (destroyed) return;
    if (location.pathname === lastPathname) return;
    lastPathname = location.pathname;
    cancelPending();
    if (staleMark > 0 && getDirectRouteParam()) {
      scheduleReconcile('route', { delay: 400, onlyIfStale: true });
    }
  }

  function wrapHistoryMethod(methodName) {
    if (typeof history === 'undefined' || !history || typeof history[methodName] !== 'function') return;
    var orig = history[methodName];
    var wrapped = function () {
      var ret = orig.apply(this, arguments);
      try { onRouteChange(); } catch (e) {}
      return ret;
    };
    try {
      history[methodName] = wrapped;
      cleanups.push(function () {
        if (history[methodName] === wrapped) history[methodName] = orig;
      });
    } catch (e) {}
  }

  function startConnectionMonitor() {
    if (typeof Tracker !== 'undefined' && typeof Tracker.autorun === 'function') {
      monitorComp = Tracker.autorun(function () {
        if (destroyed) return;
        handleStatusTick();
      });
    }
    addListener(window, 'offline', function () {
      if (hasConnectedOnce && disconnectedSince === null) disconnectedSince = Date.now();
    });
    addListener(window, 'online', function () {
      nudgeReconnect();
      if (document.visibilityState === 'hidden' || !getDirectRouteParam()) return;
      if (disconnectedSince !== null) {
        if (isMeteorReady()) handleStatusTick();
        else scheduleReconcile('online', { delay: 500 });
      } else if (staleMark > 0 && debounceTimer === null && !waitCancel && inFlightTimer === null) {
        scheduleReconcile('online-stale', { delay: 500, onlyIfStale: true });
      }
    });
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    cancelPending();
    if (monitorComp) {
      try { monitorComp.stop(); } catch (e) {}
      monitorComp = null;
    }
    for (var i = cleanups.length - 1; i >= 0; i--) {
      try { cleanups[i](); } catch (e) {}
    }
    cleanups = [];
    try {
      delete window.__rcDirectRoomReconcile;
    } catch (e) {
      window.__rcDirectRoomReconcile = undefined;
    }
  }

  addListener(document, 'visibilitychange', function () {
    if (document.visibilityState === 'hidden') {
      markAway();
      cancelPending();
    } else {
      handleReturn('visibility', false);
    }
  });
  addListener(document, 'freeze', function () {
    markAway();
    cancelPending();
  });
  addListener(document, 'resume', function () {
    handleReturn('resume', false);
  });
  addListener(window, 'blur', markAway);
  addListener(window, 'focus', function () {
    handleReturn('focus', false);
  });
  addListener(window, 'pageshow', function (e) { // bfcache 恢复可能收不到 visibilitychange
    if (e && e.persisted) handleReturn('bfcache', true);
  });
  addListener(window, 'popstate', onRouteChange);
  wrapHistoryMethod('pushState');
  wrapHistoryMethod('replaceState');
  startConnectionMonitor();

  window.__rcDirectRoomReconcile = {
    version: 2,
    reconcile: function () {
      staleMark = Math.max(staleMark, Date.now());
      scheduleReconcile('manual', { delay: 0, force: true });
    },
    destroy: destroy
  };
})();
