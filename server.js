/* server.js ― 自前クラウド変数サーバー（Renderデプロイ可能な試作）。
 *
 * Scratch Splatoon X/T 向けの避難先として、TurboWarpクラウド互換の
 * WebSocketプロトコル（handshake / set / create、改行区切りJSON）を
 * 依存なしNodeで実装する。土台はローカル検証用サーバー
 * (ratesbot-analysis/local-verify-2026-12-23/server.js) で、
 * 公開運用向けに以下の硬化を足した試作レベル:
 *   - handshake必須、project_id / username の形式・長さ制限
 *   - 変数名ホワイトリスト（ゲームの10変数のみ）
 *   - 値は数字列（マイナス・小数点許容）のみ、最大256桁
 *   - 接続ごとの送信レート制限（超過分は破棄、極端な連打は切断）
 *   - 部屋あたり接続上限、部屋数上限、フレームサイズ上限
 *   - ☁1〜8 のパケットは接続ごとに最初のプレイヤーID（先頭4桁）に固定。
 *     違うIDのパケットは破棄する（なりすまし・仮想プレイヤー量産の防止）。
 *     正規プレイヤーが再接続すれば新しい接続として扱われる。
 *     ※同じ接続のまま旗を押し直してIDが変わった場合は破棄され続けるので、
 *       そのときはページ再読み込みが必要（READMEの未確認・制限事項参照）。
 *   - 100msバッファで変数ごとの最新値のみ配信。送信者には送り返さない。
 *     接続時（handshake時）に現在値を catch-up 送信する。
 *
 * ログ方針（重要）:
 *   ログは起動時と接続数の増減のみ。IPアドレス、ユーザー名、部屋ID、
 *   パケット内容は一切記録しない。/stats も集計値のみで、ユーザー名や
 *   IPは出さない。運営者が参加者を監視できない設計を意図している。
 *
 * 状態はメモリ上のみ。再起動・スリープ復帰で部屋の値は消える
 * （Recordsも含む）。永続化は試作の範囲外。
 *
 * 使い方: node server.js   （PORT環境変数、既定10000、0.0.0.0 bind）
 *   GET /        -> player.html（軽量プレイヤー）
 *   GET /health  -> ok（Renderのヘルスチェック用）
 *   GET /stats   -> 集計のみのJSON
 */
'use strict';
const http = require('http'), crypto = require('crypto'), fs = require('fs'), path = require('path');

/* ===== 制限値（READMEの表と合わせること） ===== */
const PORT = Number(process.env.PORT || 10000);
const MAX_FRAME_BYTES = 16384;      // 1フレーム（断片合計も）の上限
const MAX_ROOMS = 100;              // 部屋数上限
const MAX_CLIENTS_PER_ROOM = 60;    // 部屋あたり接続上限
const MAX_CLIENTS_TOTAL = 300;      // 全体接続上限
const HANDSHAKE_TIMEOUT_MS = 10000; // handshake待ち上限
const RATE_LIMIT_PER_SEC = 20;      // 接続ごとの set/create 受付上限（回/秒）
const RATE_DISCONNECT_PER_SEC = 100;// これを超える連打は切断
const SPECIAL_RATE_PER_SEC = 5;     // Records / LatestVersion の受付上限（回/秒）
const ID_MISMATCH_DISCONNECT = 200; // ID不一致の累計がこれを超えたら切断
const EMPTY_ROOM_TTL_MS = 30 * 60 * 1000; // 無人部屋の保持時間
const DELIVERY_INTERVAL_MS = 100;   // 最新値配信の間隔

/* ゲームが使うクラウド変数はこの10個だけ。それ以外は破棄する。 */
const ALLOWED_VARS = new Set([
  '☁ 1', '☁ 2', '☁ 3', '☁ 4', '☁ 5', '☁ 6', '☁ 7', '☁ 8',
  '☁ LatestVersion', '☁ Records',
]);
const PACKET_VARS = new Set(['☁ 1', '☁ 2', '☁ 3', '☁ 4', '☁ 5', '☁ 6', '☁ 7', '☁ 8']);

/* 集計カウンタ。/stats に出すのはこれと接続数・部屋数だけ。 */
const stats = {
  startedAt: new Date().toISOString(),
  accepted: 0, delivered: 0, coalesced: 0,
  dropped: { whitelist: 0, value: 0, rate: 0, idMismatch: 0, protocol: 0 },
  disconnects: { rate: 0, idMismatch: 0, protocol: 0 },
};
const rooms = new Map(); // roomId -> { vars:Map, clients:Set, dirty:Map, emptySince:number|null }
let totalClients = 0;

/* ===== WebSocket フレーム送信 ===== */
function sendFrame(sock, op, payload) {
  if (sock.destroyed) return;
  let h;
  if (payload.length < 126) h = Buffer.from([0x80 | op, payload.length]);
  else if (payload.length < 65536) { h = Buffer.alloc(4); h[0] = 0x80 | op; h[1] = 126; h.writeUInt16BE(payload.length, 2); }
  else { h = Buffer.alloc(10); h[0] = 0x80 | op; h[1] = 127; h.writeBigUInt64BE(BigInt(payload.length), 2); }
  sock.write(Buffer.concat([h, payload]));
}
function sendJson(sock, obj) { sendFrame(sock, 1, Buffer.from(JSON.stringify(obj))); }
function closeWith(sock, code) {
  const p = Buffer.alloc(2); p.writeUInt16BE(code, 0);
  sendFrame(sock, 8, p);
  sock.end();
}

/* ===== 検証ヘルパー ===== */
function validProjectId(v) {
  return (typeof v === 'string' || typeof v === 'number') && /^[A-Za-z0-9_-]{1,64}$/.test(String(v));
}
function validUsername(v) {
  // 制御文字なし、1〜32文字。表示名は自己申告（認証は無い）。
  return typeof v === 'string' && v.trim().length >= 1 && v.length <= 32 && !/[\u0000-\u001f\u007f]/.test(v);
}
function validValue(v) {
  if (typeof v !== 'string' && typeof v !== 'number') return null;
  const s = String(v);
  if (s.length > 256) return null;
  if (!/^-?\d+(\.\d+)?$/.test(s)) return null;
  return s;
}

/* ===== HTTP ===== */
let playerHtml = '<!doctype html><title>sct-cloud</title><p>player.html missing</p>';
try { playerHtml = fs.readFileSync(path.join(__dirname, 'player.html'), 'utf8'); } catch { /* 起動は続行 */ }

const srv = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok\n');
  } else if (url === '/stats') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({
      startedAt: stats.startedAt,
      uptimeSec: Math.floor(process.uptime()),
      rooms: rooms.size,
      clients: totalClients,
      accepted: stats.accepted,
      delivered: stats.delivered,
      coalesced: stats.coalesced,
      dropped: stats.dropped,
      disconnects: stats.disconnects,
    }));
  } else if (url === '/' || url === '/player.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(playerHtml);
  } else {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found\n');
  }
});

/* ===== WebSocket 接続処理 ===== */
srv.on('upgrade', (req, sock) => {
  const key = req.headers['sec-websocket-key'];
  if (!key || totalClients >= MAX_CLIENTS_TOTAL) { sock.destroy(); return; }
  const accept = crypto.createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  sock.setNoDelay(true);

  totalClients++;
  const c = {
    sock, room: null, user: null, pinnedId: null, idMismatch: 0,
    windowStart: Date.now(), windowCount: 0, specialWindowStart: Date.now(), specialCount: 0,
    closed: false,
  };
  console.log('clients', totalClients);

  const handshakeTimer = setTimeout(() => {
    if (!c.room) { stats.disconnects.protocol++; closeWith(sock, 4002); }
  }, HANDSHAKE_TIMEOUT_MS);

  let buf = Buffer.alloc(0), frag = [], fragBytes = 0;

  function cleanup() {
    if (c.closed) return;
    c.closed = true;
    clearTimeout(handshakeTimer);
    totalClients--;
    if (c.room && rooms.has(c.room)) {
      const r = rooms.get(c.room);
      r.clients.delete(c);
      if (r.clients.size === 0) r.emptySince = Date.now();
    }
    console.log('clients', totalClients);
  }

  function handleHandshake(o) {
    if (c.room) { stats.dropped.protocol++; return; } // 二重handshakeは無視
    if (!validProjectId(o.project_id) || !validUsername(o.user)) {
      stats.disconnects.protocol++; closeWith(sock, 4002); return;
    }
    const roomId = String(o.project_id);
    let r = rooms.get(roomId);
    if (!r) {
      if (rooms.size >= MAX_ROOMS) { stats.disconnects.protocol++; closeWith(sock, 4003); return; }
      r = { vars: new Map(), clients: new Set(), dirty: new Map(), emptySince: null };
      rooms.set(roomId, r);
    }
    if (r.clients.size >= MAX_CLIENTS_PER_ROOM) {
      stats.disconnects.protocol++; closeWith(sock, 4003); return;
    }
    c.room = roomId; c.user = o.user.trim();
    r.clients.add(c);
    r.emptySince = null;
    clearTimeout(handshakeTimer);
    // catch-up: 現在値を全部送る（Records / LatestVersion 含む）
    for (const [name, value] of r.vars) sendJson(sock, { method: 'set', name, value });
  }

  function handleSet(o) {
    if (!c.room) { // handshake前の書き込みはプロトコル違反として切断
      stats.disconnects.protocol++; closeWith(sock, 4002); return;
    }
    // レート制限（1秒ウィンドウ）。受付上限超は破棄、極端な連打は切断。
    const now = Date.now();
    if (now - c.windowStart >= 1000) { c.windowStart = now; c.windowCount = 0; }
    c.windowCount++;
    if (c.windowCount > RATE_DISCONNECT_PER_SEC) {
      stats.disconnects.rate++; closeWith(sock, 4008); return;
    }
    if (c.windowCount > RATE_LIMIT_PER_SEC) { stats.dropped.rate++; return; }

    if (!ALLOWED_VARS.has(o.name)) { stats.dropped.whitelist++; return; }
    const value = validValue(o.value);
    if (value === null) { stats.dropped.value++; return; }

    if (PACKET_VARS.has(o.name)) {
      // パケット先頭4桁 = プレイヤーID。接続ごとに最初に来たIDへ固定する。
      const id = value.slice(0, 4);
      if (!/^\d{4}$/.test(id)) { stats.dropped.value++; return; }
      if (c.pinnedId === null) c.pinnedId = id;
      else if (c.pinnedId !== id) {
        stats.dropped.idMismatch++;
        if (++c.idMismatch > ID_MISMATCH_DISCONNECT) {
          stats.disconnects.idMismatch++; closeWith(sock, 4008);
        }
        return;
      }
    } else {
      // Records / LatestVersion はゲーム仕様上だれでも書けてしまう。
      // せめて連打だけは強めに制限する。
      if (now - c.specialWindowStart >= 1000) { c.specialWindowStart = now; c.specialCount = 0; }
      if (++c.specialCount > SPECIAL_RATE_PER_SEC) { stats.dropped.rate++; return; }
    }

    const r = rooms.get(c.room);
    if (!r) return;
    r.vars.set(o.name, value);
    if (r.dirty.has(o.name)) stats.coalesced++;
    r.dirty.set(o.name, { value, from: c });
    stats.accepted++;
  }

  function handleMessage(text) {
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let o;
      try { o = JSON.parse(line); } catch { stats.dropped.protocol++; continue; }
      if (!o || typeof o !== 'object') { stats.dropped.protocol++; continue; }
      if (o.method === 'handshake') handleHandshake(o);
      else if (o.method === 'set' || o.method === 'create') handleSet(o);
      else stats.dropped.protocol++; // delete / rename 等は受け付けない
      if (c.closed) return;
    }
  }

  sock.on('data', d => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 2) {
      const fin = !!(buf[0] & 0x80), op = buf[0] & 15, masked = !!(buf[1] & 0x80);
      let len = buf[1] & 127, off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
      if (len > MAX_FRAME_BYTES) { stats.disconnects.protocol++; closeWith(sock, 4009); return; }
      const maskOff = off; if (masked) off += 4;
      if (buf.length < off + len) return;
      const p = Buffer.from(buf.subarray(off, off + len));
      const mask = masked ? Buffer.from(buf.subarray(maskOff, maskOff + 4)) : null;
      buf = buf.subarray(off + len);
      if (!masked) { // クライアント→サーバーのフレームはマスク必須（RFC 6455）
        stats.disconnects.protocol++; closeWith(sock, 4002); return;
      }
      for (let i = 0; i < p.length; i++) p[i] ^= mask[i % 4];
      if (op === 9) { sendFrame(sock, 10, p); continue; }       // ping -> pong
      if (op === 10) continue;                                    // pong
      if (op === 8) { sendFrame(sock, 8, p.subarray(0, 2)); sock.end(); continue; }
      if (op === 1 || op === 2 || op === 0) {
        fragBytes += p.length;
        if (fragBytes > MAX_FRAME_BYTES) { stats.disconnects.protocol++; closeWith(sock, 4009); return; }
        frag.push(p);
        if (!fin) continue;
        const text = Buffer.concat(frag).toString('utf8');
        frag = []; fragBytes = 0;
        handleMessage(text);
        if (c.closed) return;
      } else {
        stats.disconnects.protocol++; closeWith(sock, 4002); return;
      }
    }
  });
  sock.on('close', cleanup);
  sock.on('error', cleanup);
});

/* 100msごとに、変数ごとの最新値を「最後に書いた本人以外」へ配信する。 */
setInterval(() => {
  const now = Date.now();
  for (const [roomId, r] of rooms) {
    if (r.dirty.size) {
      const items = [...r.dirty.entries()];
      r.dirty.clear();
      for (const [name, d] of items) {
        for (const x of r.clients) {
          if (x !== d.from && !x.closed) { sendJson(x.sock, { method: 'set', name, value: d.value }); stats.delivered++; }
        }
      }
    }
    // 無人部屋は一定時間で破棄（部屋数上限の占有防止。Recordsも消える）
    if (r.clients.size === 0 && r.emptySince !== null && now - r.emptySince > EMPTY_ROOM_TTL_MS) {
      rooms.delete(roomId);
    }
  }
}, DELIVERY_INTERVAL_MS);

srv.listen(PORT, '0.0.0.0', () => {
  console.log('sct-cloud listening port', srv.address().port);
});

process.on('SIGTERM', () => srv.close(() => process.exit(0)));
