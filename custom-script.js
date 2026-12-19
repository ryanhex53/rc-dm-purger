/*
 * Rocket.Chat /direct/ 房间:从后台(桌面最小化/失焦、手机切后台)切回后,对账一次被删除的消息
 *
 * 配套 rc-dm-purger 使用:purger 通过 chat.delete 删除的消息会广播 notify.deleteMessage,
 * 但该事件即发即弃、重连不回放;客户端在后台/断线时错过它,被删的消息会一直留在页面上,
 * 直到整页刷新。本脚本在用户切回前台时,把当前 /direct/ 房间页面上已渲染的消息与服务端最新消息对账,
 * 本地有、服务端没有的,复用客户端原有的删除处理原地移除。
 * 不整页刷新、不丢滚动位置;无残留时只有一次 loadHistory 调用。注入的事件只在本地生效,不会发给服务器。
 *
 * 安装:管理 → 设置 → Layout → Custom Scripts → Custom Script for Logged In Users,
 *      把本文件全部内容粘贴进去保存;客户端整页刷新一次后生效(脚本在页面加载时注入)。
 *      若该设置里已有其它脚本,把下面的 IIFE 追加在后面即可(服务端会把它们包进同一个处理函数)。
 * 前提:Message_ShowDeletedStatus 关闭(开启时删除是消息更新事件,本脚本不处理)。
 * 实测:Rocket.Chat 8.5.5,桌面 Chrome、Android Chrome 159(legacy DDP 传输,即 SDK_DDP_Transport_Enabled 关闭)。
 * 依赖客户端内部结构(Meteor.connection._stream 的帧派发、消息 DOM 的 data-mid/data-own),升级后可能失效;
 * 失效时的表现是"无操作",不会误删服务端数据。
 */
(function () {
  if (window.__rcDirectRoomReconcile) return; // 防止重复注册
  window.__rcDirectRoomReconcile = true;

  var AWAY_THRESHOLD_MS = 30 * 1000;  // 离开(隐藏或失焦)满多久才检查
  var MIN_INTERVAL_MS = 30 * 1000;    // 两次检查的最小间隔
  var MIN_HISTORY = 50;               // 至少拉取条数
  var MAX_HISTORY = 200;              // 最多拉取条数(只对账最新 N 条)
  var CONNECT_TIMEOUT_MS = 60 * 1000; // 切回后等待重连的最长时间
  var DEBUG = false;                  // true:控制台 + 页面左下角小徽标显示对账过程(手机排查用)

  function log() {
    if (!DEBUG) return;
    var line = '[direct-reconcile] ' + Array.prototype.slice.call(arguments).join(' ');
    console.log(line);
    var badge = document.getElementById('rc-reconcile-debug');
    if (!badge) {
      badge = document.createElement('div');
      badge.id = 'rc-reconcile-debug';
      badge.style.cssText = 'position:fixed;left:8px;bottom:8px;z-index:99999;max-width:70vw;padding:6px 8px;background:rgba(0,0,0,.8);color:#fff;font:12px/1.4 monospace;border-radius:6px;pointer-events:none;white-space:pre-wrap;word-break:break-all';
      document.body.appendChild(badge);
    }
    badge.textContent = line;
    clearTimeout(badge.__hide);
    badge.__hide = setTimeout(function () { badge.remove(); }, 20000);
  }

  var awaySince = null;
  var lastCheckAt = 0;
  var debounce = null;

  function getRid() {
    var m = location.pathname.match(/\/direct\/([^/?#]+)/);
    return m ? m[1] : null;
  }

  // SDK 原生传输(SDK_DDP_Transport_Enabled / ?sdk_transport=on)下流事件不走 Meteor.connection._stream,无法注入
  function isSdkTransportOn() {
    try {
      var q = new URLSearchParams(location.search).get('sdk_transport');
      if (q === 'on') return true;
      if (q === 'off') return false;
      if (localStorage.getItem('rc-config-sdk_transport') === 'on') return true;
      var meta = document.querySelector('meta[name="rc-sdk-transport-enabled"]');
      return !!meta && meta.getAttribute('content') === 'on';
    } catch (e) {
      return false;
    }
  }

  // 当前 Meteor 构建的 Stream 不是 EventEmitter:on() 把回调登记到 eventCallbacks,
  // socket 收帧时执行 forEachCallback('message', fn => fn(cb)),且只在 connected 时派发。
  function dispatchFrame(frame) {
    var stream = Meteor.connection && Meteor.connection._stream;
    if (!stream) return false;
    if (stream.currentStatus && stream.currentStatus.connected === false) return false;
    if (typeof stream.forEachCallback === 'function') {
      var delivered = false;
      stream.forEachCallback('message', function (cb) { cb(frame); delivered = true; });
      return delivered;
    }
    if (typeof stream.emit === 'function') { stream.emit('message', frame); return true; }
    return false;
  }

  function canInject() {
    var stream = Meteor.connection && Meteor.connection._stream;
    return !isSdkTransportOn() && !!stream && (typeof stream.forEachCallback === 'function' || typeof stream.emit === 'function');
  }

  // 页面上已渲染的普通消息 id(按时间顺序);排除发送中的临时消息(服务端没有,但不是被删)
  function renderedIds() {
    var box = document.querySelector('.messages-box');
    if (!box) return [];
    var nodes = box.querySelectorAll('[data-mid][data-own]');
    var ids = [];
    for (var i = 0; i < nodes.length; i++) {
      if (nodes[i].getAttribute('aria-busy') === 'true') continue;
      var id = nodes[i].getAttribute('data-mid');
      if (id) ids.push(id);
    }
    return ids;
  }

  function waitForConnected(cb) {
    if (Meteor.status().connected) return cb();
    log('等待重连...');
    var waited = 0;
    var timer = setInterval(function () {
      waited += 1000;
      if (Meteor.status().connected) { clearInterval(timer); cb(); }
      else if (waited >= CONNECT_TIMEOUT_MS) { clearInterval(timer); log('等待重连超时,放弃'); }
    }, 1000);
  }

  // 注入一帧与服务端 notify.deleteMessage 等价的 DDP 消息,触发 LegacyRoomManager 里原有的删除处理
  function injectDelete(rid, id) {
    var key = rid + '/deleteMessage';
    var ok = false;
    try {
      ok = dispatchFrame(JSON.stringify({ msg: 'changed', collection: 'stream-notify-room', id: key, fields: { eventName: key, args: [{ _id: id }] } }));
    } catch (e) { log('注入失败', id, e); }
    if (!ok) log('注入未送达', id);
  }

  function reconcile() {
    var rid = getRid();
    var ids = renderedIds();
    if (!rid || !ids.length) return;
    var limit = Math.min(Math.max(ids.length, MIN_HISTORY), MAX_HISTORY);
    // 参数与客户端 RoomHistoryManager.getMore 一致:(rid, end, limit, ls, showThreadMessages)
    // showThreadMessages 固定 true:返回超集,避免把主频道里的线程回复误判为已删除
    Meteor.call('loadHistory', rid, undefined, limit, undefined, true, function (err, res) {
      if (err || !res || !Array.isArray(res.messages)) { log('loadHistory 失败', err && err.message); return; }
      var onServer = {};
      for (var i = 0; i < res.messages.length; i++) onServer[res.messages[i]._id] = true;

      // 返回条数 < limit => 这就是房间的全部可见消息,页面上任何不在返回里的都是残留;
      // 否则只对账"服务端最早一条在页面中出现的位置"之后的消息,之前的视为窗口外的更早历史,不动
      var complete = res.messages.length < limit;
      var start = 0;
      if (!complete) {
        start = -1;
        for (var j = 0; j < ids.length; j++) { if (onServer[ids[j]]) { start = j; break; } }
        if (start < 0) { log('窗口与页面不重叠,放弃'); return; }
      }

      var stale = [];
      for (var k = start; k < ids.length; k++) { if (!onServer[ids[k]]) stale.push(ids[k]); }
      log('对账完成:页面', ids.length, '条,服务端', res.messages.length, '条' + (complete ? '(全量)' : ''), ',残留', stale.length, '条');
      if (!stale.length) return;
      if (!canInject()) { location.reload(); return; } // 无法注入时退化为整页刷新(仅在有残留时)
      for (var s = 0; s < stale.length; s++) injectDelete(rid, stale[s]);
    });
  }

  function maybeReconcile() {
    if (document.visibilityState === 'hidden' || awaySince === null) return;
    var away = Date.now() - awaySince;
    awaySince = null;
    if (away < AWAY_THRESHOLD_MS) { log('离开', Math.round(away / 1000) + 's,不足阈值,跳过'); return; }
    if (Date.now() - lastCheckAt < MIN_INTERVAL_MS) return;
    lastCheckAt = Date.now();
    log('离开', Math.round(away / 1000) + 's 后切回,开始对账');
    clearTimeout(debounce); // visibilitychange(visible) 与 focus 常同时触发,去抖合并为一次
    debounce = setTimeout(function () { waitForConnected(reconcile); }, 500);
  }

  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'hidden') awaySince = Date.now(); // 以真正隐藏的时刻为准(blur 可能更早触发)
    else maybeReconcile();
  });
  window.addEventListener('blur', function () { if (awaySince === null) awaySince = Date.now(); }); // 覆盖"窗口可见但失焦"的桌面场景
  window.addEventListener('focus', maybeReconcile);
  window.addEventListener('pageshow', function (e) { // bfcache 恢复可能收不到 visibilitychange
    if (e.persisted) { awaySince = Date.now() - AWAY_THRESHOLD_MS; maybeReconcile(); }
  });
})();
