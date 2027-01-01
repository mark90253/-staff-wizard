'use strict';
// 網頁版連線：以 PeerJS（WebRTC 直連）提供和 Claude 房間功能相同的介面，遊戲的 net 程式不用改。
// 主機用房間代碼當作 PeerJS 編號，隊友直接連到該編號；配對後資料由兩台裝置直接互傳。
// join(name, host) 回傳 { emit, on, presence, peers, onPeers, leave }。
(() => {
  const PRE = 'staffwizard-td-',
    MAXC = 4, // 同時最多幾條連線；第二位隊友由遊戲告知房間已滿
    WAIT = 15000,
    KEEP = 75000; // 斷線後保留對方身分多久，期間可以重新接上
  const fail = (code) => Object.assign(new Error(code), { code });
  function open(id) {
    return new Promise((ok, no) => {
      const p = id ? new Peer(id) : new Peer(),
        tm = setTimeout(() => end(fail('none')), WAIT),
        end = (e) => {
          clearTimeout(tm);
          p.off('error', er);
          if (!e) return ok(p);
          p.destroy();
          no(e);
        },
        er = (e) => end(fail(e.type === 'unavailable-id' ? 'taken' : e.type === 'browser-incompatible' ? 'old' : 'none'));
      p.on('error', er);
      p.once('open', () => end());
    });
  }
  async function join(name, host) {
    // tk：這台裝置在房間裡的固定身分。直連斷掉重接時編號會變，靠它認出是同一位
    const tk = 'g' + Math.random().toString(36).slice(2, 10),
      HID = PRE + name;
    let peer;
    try {
      peer = await open(host ? HID : '');
    } catch (e) {
      if (e.code !== 'taken') throw e;
      // 代碼已有人使用：回報房內已有主機，遊戲會自動換一個代碼
      return { emit() {}, on() {}, presence() {}, onPeers() {}, leave: async () => {}, peers: () => [{ peer: 'x', sameTab: false, presence: { ro: 'h' } }] };
    }
    const T = () => performance.now(),
      C = new Map(), // 身分 → { c 連線, info 對方狀態, pn 狀態序號, en 敵人快照序號, t 最後收到資料的時刻 }
      H = {},
      cbs = [];
    let me = { peer: host ? HID : tk, sameTab: true, presence: {} },
      n = 0,
      dead = false,
      busy = 0, // 正在重新直連
      hid = 0;
    const peers = () => [me, ...[...C.values()].filter((q) => q.info).map((q) => q.info)],
      tell = () => {
        if (!dead) for (const f of cbs) f({ peers: peers() });
      },
      send = (q, m) => {
        if (q.c.open)
          try {
            q.c.send(m);
          } catch (e) {}
      },
      all = (m) => C.forEach((q) => send(q, m)),
      gone = (key) => C.delete(key) && tell();
    // key＝對方的固定身分；已經認識的就只換線，狀態與序號照舊
    function add(c, key) {
      let q = C.get(key);
      const old = q && q.c;
      if (q) q.c = c;
      else C.set(key, (q = { c, info: null, pn: 0, en: 0, t: T(), t0: T() }));
      c.on('data', (m) => {
        if (dead || !m || typeof m !== 'object' || q.c !== c || C.get(key) !== q) return;
        q.t = T();
        if (m.k === 'x') return void gone(key); // 對方關閉頁面
        if (m.k === 'p') {
          // 不保證順序：只採用較新的
          if (!(m.n > q.pn) || !m.d || typeof m.d !== 'object') return;
          q.pn = m.n;
          q.info = {
            peer: key,
            sameTab: false,
            kind: 'user',
            presence: m.d,
            get stale() {
              return T() - q.t > 5000;
            },
          };
          tell();
        } else if (m.k === 'e' && Object.prototype.hasOwnProperty.call(H, m.t)) {
          if (m.t === 'ev') {
            if (!(m.n > q.en)) return;
            q.en = m.n;
          }
          for (const f of H[m.t]) f({ peer: key, sameTab: false, data: m.d });
        }
      });
      const down = () => {
        if (q.c === c) q.down = 1; // 先保留，等重新接上；KEEP 之後才移除
      };
      c.on('close', down);
      c.on('error', down);
      const hi = () => {
        q.down = 0;
        send(q, { k: 'p', n: ++n, d: me.presence });
      };
      if (c.open) hi();
      else c.on('open', hi);
      if (old && old !== c)
        try {
          old.close();
        } catch (e) {}
      return q;
    }
    // 配對服務：直連建立後就不再需要，但重新直連時要靠它，所以斷了就補上
    function wire(p) {
      if (host)
        p.on('connection', (c) => {
          const key = (c.metadata && typeof c.metadata.tk === 'string' && c.metadata.tk) || c.peer;
          if (!C.has(key) && C.size >= MAXC) return c.on('open', () => c.close());
          // 等新的線真的通了才換，避免換到接不起來的線
          if (C.has(key) && !c.open) c.on('open', () => !dead && add(c, key));
          else add(c, key);
        });
      p.on('error', () => {});
    }
    wire(peer);
    let sigT = 0;
    function signal() {
      if (dead || T() - sigT < 2000) return;
      if (peer.destroyed) {
        sigT = T();
        peer = host ? new Peer(HID) : new Peer();
        wire(peer);
      } else if (peer.disconnected) {
        sigT = T();
        try {
          peer.reconnect();
        } catch (e) {}
      }
    }
    // 隊友：直連斷掉或 2 秒沒有資料，就重新直連主機
    function redial() {
      const q = C.get(HID);
      if (!q || busy > T() || !(q.down || T() - q.t > 2000) || peer.destroyed || peer.disconnected || !peer.open) return;
      busy = T() + 5000;
      const c = peer.connect(HID, { reliable: false, serialization: 'json', metadata: { tk } });
      if (!c) return;
      c.on('open', () => {
        if (dead) return c.close();
        busy = 0;
        q.t = T();
        add(c, HID);
      });
      setTimeout(() => {
        if (q.c !== c)
          try {
            c.close();
          } catch (e) {}
      }, 5000);
    }
    let ok = host ? 1 : 0; // 第一次直連成功後才開始自動重連
    const tm = setInterval(() => {
      if (dead) return;
      signal();
      for (const [key, q] of C) if (T() - q.t > (q.info ? KEEP : WAIT)) gone(key);
      if (!host && ok) redial();
    }, 500);
    // 從背景回來：手機常默默切斷配對服務，主動重新登記
    const vis = () => {
      if (document.hidden) hid = T();
      else if (hid && T() - hid > 3000 && !dead && !peer.destroyed && !peer.disconnected) {
        sigT = 0;
        try {
          peer.disconnect();
        } catch (e) {}
        signal();
      }
    };
    document.addEventListener('visibilitychange', vis);
    const bye = () => {
      all({ k: 'x' });
      peer.destroy();
    };
    addEventListener('pagehide', bye);
    const leave = async () => {
      if (dead) return;
      all({ k: 'x' });
      dead = true;
      clearInterval(tm);
      removeEventListener('pagehide', bye);
      document.removeEventListener('visibilitychange', vis);
      setTimeout(() => peer.destroy(), 150);
    };
    if (!host) {
      const r = await new Promise((done_) => {
        const c = peer.connect(HID, { reliable: false, serialization: 'json', metadata: { tk } }),
          w = setTimeout(() => done_('p2p'), WAIT),
          done = (v) => {
            clearTimeout(w);
            done_(v);
          };
        peer.on('error', (e) => done(e.type === 'peer-unavailable' ? 'nobody' : 'p2p'));
        if (!c) return done('p2p');
        c.on('open', () => done(''));
        c.on('error', () => done('p2p'));
        add(c, HID);
      });
      if (r === 'p2p') {
        await leave();
        throw fail('p2p');
      }
      ok = r ? 0 : 1;
      // nobody：找不到主機，照常回傳空房間，由遊戲顯示提示
    }
    return {
      emit(t, d) {
        all({ k: 'e', t, n: ++n, d });
      },
      on(t, f) {
        (H[t] = H[t] || []).push(f);
      },
      presence(o) {
        me = { ...me, presence: { ...me.presence, ...o } };
        all({ k: 'p', n: ++n, d: me.presence });
      },
      peers,
      onPeers(f) {
        cbs.push(f);
        f({ peers: peers() });
      },
      leave,
    };
  }
  const room = { join };
  // 只有房間功能；其餘回傳 null，存檔自動改存於此裝置
  window.claude = { use: async (k) => (k === 'room' && window.Peer ? room : null) };
})();
