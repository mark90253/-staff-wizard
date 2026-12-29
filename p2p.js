'use strict';
// 網頁版連線：以 PeerJS（WebRTC 直連）提供和 Claude 房間功能相同的介面，遊戲的 net 程式不用改。
// 主機用房間代碼當作 PeerJS 編號，隊友直接連到該編號；配對後資料由兩台裝置直接互傳。
// join(name, host) 回傳 { emit, on, presence, peers, onPeers, leave }。
(() => {
  const PRE = 'staffwizard-td-',
    MAXC = 4, // 同時最多幾條連線；第二位隊友由遊戲告知房間已滿
    WAIT = 15000;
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
    let peer;
    try {
      peer = await open(host ? PRE + name : '');
    } catch (e) {
      if (e.code !== 'taken') throw e;
      // 代碼已有人使用：回報房內已有主機，遊戲會自動換一個代碼
      return { emit() {}, on() {}, presence() {}, onPeers() {}, leave: async () => {}, peers: () => [{ peer: 'x', sameTab: false, presence: { ro: 'h' } }] };
    }
    const C = new Map(), // 編號 → { c 連線, info 對方狀態, pn 狀態序號, en 各主題序號 }
      H = {},
      cbs = [];
    let me = { peer: peer.id, sameTab: true, presence: {} },
      n = 0,
      dead = false;
    const peers = () => [me, ...[...C.values()].filter((q) => q.info).map((q) => q.info)],
      tell = () => {
        if (!dead) for (const f of cbs) f({ peers: peers() });
      },
      send = (q, m) => {
        if (q.c.open) q.c.send(m);
      },
      all = (m) => C.forEach((q) => send(q, m));
    function add(c) {
      const q = { c, info: null, pn: 0, en: 0 },
        drop = () => {
          if (C.get(c.peer) !== q) return;
          C.delete(c.peer);
          tell();
        };
      C.set(c.peer, q);
      c.on('data', (m) => {
        if (dead || !m || typeof m !== 'object' || C.get(c.peer) !== q) return;
        if (m.k === 'p') {
          // 不保證順序：只採用較新的
          if (!(m.n > q.pn) || !m.d || typeof m.d !== 'object') return;
          q.pn = m.n;
          q.info = { peer: c.peer, sameTab: false, kind: 'user', presence: m.d };
          tell();
        } else if (m.k === 'e' && Object.prototype.hasOwnProperty.call(H, m.t)) {
          if (m.t === 'ev') {
            if (!(m.n > q.en)) return;
            q.en = m.n;
          }
          for (const f of H[m.t]) f({ peer: c.peer, sameTab: false, data: m.d });
        }
      });
      c.on('close', drop);
      c.on('error', drop);
      c.on('iceStateChanged', (s) => (s === 'failed' || s === 'closed') && drop());
      const hi = () => send(q, { k: 'p', n: ++n, d: me.presence });
      if (c.open) hi();
      else c.on('open', hi);
    }
    if (host)
      peer.on('connection', (c) => {
        if (C.size >= MAXC) return c.on('open', () => c.close());
        add(c);
      });
    // 配對服務斷線不影響已建立的直連；重新登記，讓隊友仍能找到房間
    peer.on('disconnected', () => {
      if (!dead && !peer.destroyed) setTimeout(() => !dead && !peer.destroyed && peer.disconnected && peer.reconnect(), 1500);
    });
    peer.on('error', () => {});
    const bye = () => peer.destroy();
    addEventListener('pagehide', bye);
    const leave = async () => {
      dead = true;
      removeEventListener('pagehide', bye);
      peer.destroy();
    };
    if (!host) {
      const r = await new Promise((ok) => {
        const c = peer.connect(PRE + name, { reliable: false, serialization: 'json' }),
          tm = setTimeout(() => ok('p2p'), WAIT);
        const done = (v) => {
          clearTimeout(tm);
          ok(v);
        };
        peer.on('error', (e) => done(e.type === 'peer-unavailable' ? 'nobody' : 'p2p'));
        if (!c) return done('p2p');
        c.on('open', () => done(''));
        c.on('error', () => done('p2p'));
        add(c);
      });
      if (r === 'p2p') {
        await leave();
        throw fail('p2p');
      }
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
