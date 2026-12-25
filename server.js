/* server.js ― 自前クラウド変数サーバー（Renderデプロイ可能な試作）。
 *
 * Scratch Splatoon X/T 向けの避難先として、TurboWarpクラウド互換の
 * WebSocketプロトコル（handshake / set / create、改行区切りJSON）を
 * 依存なしNodeで実装する。土台はローカル検証用サーバー
 * (ratesbot-analysis/local-verify-2026-12-23/server.js) で、
 * 方針: TurboWarp互換を原則とし、挙動は変えない。制限値はTurboWarp
 * クラウドに合わせる（値100,000文字、部屋あたり変数128個・接続256、
 * ペイロード1MB、送信レート制限なし）。
 * 対策は次の2点だけ:
 *   - 仮想プレイヤー量産防止: 1接続で同時に名乗れるプレイヤーIDは1つだけ
 *   - 他人なりすまし防止: 部屋全体でプレイヤーIDの所有を管理し、別の接続が
 *     所有中のIDのパケットは破棄する。未所有のIDへは所有を切り替えて許可
 *     （旗押し直しでIDが変わる正規ケースを通す）。切断で所有は解放。
 *   ID判定は ☁1〜8 かつ100桁以上の数字列（ゲームパケットらしい値）のとき
 *   だけ行う。それ以外は判定なしで通し、通常のクラウド変数利用は変えない。
 *   判定で破棄しても切断はしない。
 *   - 100msバッファで変数ごとの最新値のみ配信（TurboWarp互換）。
 *     送信者には送り返さない。接続時に現在値を catch-up 送信する。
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
 *   GET /player.js -> ブックマークレット本体（CORS許可、他サイトから読込可）
 *   GET /bookmarklet.txt -> ブックマークレットのローダー文字列
 *   GET /health  -> ok（Renderのヘルスチェック用）
 *   GET /stats   -> 集計のみのJSON
 */
'use strict';
const http = require('http'), crypto = require('crypto'), fs = require('fs'), path = require('path'), zlib = require('zlib');

/* ===== 制限値（READMEの表と合わせること） ===== */
const PORT = Number(process.env.PORT || 10000);
const MAX_FRAME_BYTES = 1024 * 1024; // 1フレーム（断片合計も）の上限 = 1MB
const MAX_ROOMS = 16384;             // 部屋数上限
const MAX_CLIENTS_PER_ROOM = 256;    // 部屋あたり接続上限
const MAX_CLIENTS_TOTAL = 4096;      // 全体接続上限（サーバー保護のみ）
const MAX_VARS_PER_ROOM = 128;       // 部屋あたり変数上限（超過時は最古を追い出す）
const MAX_VALUE_LENGTH = 100000;     // 値の最大文字数
const HANDSHAKE_TIMEOUT_MS = 10000;  // handshake待ち上限
const PACKET_MIN_LENGTH = 100;       // ID判定するパケットらしい値の最小桁数
const EMPTY_ROOM_TTL_MS = 30 * 60 * 1000; // 無人部屋の保持時間
const DELIVERY_INTERVAL_MS = 100;   // 最新値配信の間隔

/* ID所有判定の対象はゲームのパケット用チャンネル ☁1〜8 だけ。 */
const PACKET_VARS = new Set(['☁ 1', '☁ 2', '☁ 3', '☁ 4', '☁ 5', '☁ 6', '☁ 7', '☁ 8']);

/* 集計カウンタ。/stats に出すのはこれと接続数・部屋数だけ。 */
const stats = {
  startedAt: new Date().toISOString(),
  accepted: 0, delivered: 0, coalesced: 0,
  dropped: { value: 0, idOwned: 0, protocol: 0 },
  disconnects: { protocol: 0 },
};
const rooms = new Map(); // roomId -> { vars:Map, clients:Set, dirty:Map, owners:Map(id->client), emptySince }
const allClients = new Set();
let totalClients = 0;
let storedBytes = 0; /* 全部屋の変数値の合計文字数（メモリ保護） */
const MAX_STORED_BYTES = 256 * 1024 * 1024;

/* ===== WebSocket フレーム送信 ===== */
function sendFrame(sock, op, payload) {
  if (sock.destroyed) return;
  if (sock.writableLength > 8 * 1024 * 1024) { sock.destroy(); return; }
  let h;
  if (payload.length < 126) h = Buffer.from([0x80 | op, payload.length]);
  else if (payload.length < 65536) { h = Buffer.alloc(4); h[0] = 0x80 | op; h[1] = 126; h.writeUInt16BE(payload.length, 2); }
  else { h = Buffer.alloc(10); h[0] = 0x80 | op; h[1] = 127; h.writeBigUInt64BE(BigInt(payload.length), 2); }
  sock.write(Buffer.concat([h, payload]));
}
function sendJson(sock, obj) { sendFrame(sock, 1, Buffer.from(JSON.stringify(obj))); }
function closeWith(sock, code, c) {
  if (c) {
    if (c.closing) return;
    c.closing = true; /* 以後の受信データは処理しない */
  }
  const p = Buffer.alloc(2); p.writeUInt16BE(code, 0);
  sendFrame(sock, 8, p);
  sock.end();
  /* 相手がFINを返さなくてもスロット・所有IDを解放できるよう強制終了 */
  setTimeout(() => { try { sock.destroy(); } catch { /* 無視 */ } }, 5000).unref();
}

/* ===== 検証ヘルパー ===== */
function validProjectId(v) {
  // 制御文字なし・空でないことだけ見る（TurboWarpは部屋名として扱う）。
  return (typeof v === 'string' || typeof v === 'number')
    && String(v).length >= 1 && String(v).length <= 256
    && !/[\u0000-\u001f\u007f]/.test(String(v));
}
function validUsername(v) {
  // 制御文字なしだけ見る。表示名は自己申告（認証は無い）。
  return typeof v === 'string' && v.length <= 256 && !/[\u0000-\u001f\u007f]/.test(v);
}
function validValue(v) {
  if (typeof v !== 'string' && typeof v !== 'number') return null;
  const s = String(v);
  if (s.length > MAX_VALUE_LENGTH) return null;
  return s;
}

/* ===== HTTP ===== */
let playerHtml = '<!doctype html><title>sct-cloud</title><p>player.html missing</p>';
try { playerHtml = fs.readFileSync(path.join(__dirname, 'player.html'), 'utf8'); } catch { /* 起動は続行 */ }
let playerJs = '/* player.js missing */';
try { playerJs = fs.readFileSync(path.join(__dirname, 'player.js'), 'utf8'); } catch { /* 起動は続行 */ }
let bookmarkletTxt = '';
try { bookmarkletTxt = fs.readFileSync(path.join(__dirname, 'bookmarklet.txt'), 'utf8'); } catch { /* 起動は続行 */ }

/* 静的ファイルは起動時にgzip圧縮しておき、ETag＋5分キャッシュで配る。
   帯域対策（player.js約60KB→約15KB、再訪時は304でほぼ0）。 */
function makeStatic(body) {
  const buf = Buffer.from(body, 'utf8');
  return { buf, gz: zlib.gzipSync(buf, { level: 9 }),
           etag: '"' + crypto.createHash('sha1').update(buf).digest('hex').slice(0, 16) + '"' };
}
const staticPlayerJs = makeStatic(playerJs);
const staticBookmarklet = makeStatic(bookmarkletTxt);
const staticPlayerHtml = makeStatic(playerHtml);
function serveStatic(req, res, st, contentType, cors) {
  const headers = { 'Content-Type': contentType, 'ETag': st.etag,
                    'Cache-Control': 'public, max-age=300, must-revalidate', 'Vary': 'Accept-Encoding' };
  if (cors) headers['Access-Control-Allow-Origin'] = '*';
  const acceptGzip0 = /(?:^|,)\s*gzip\s*(?:;\s*q\s*=\s*([0-9.]+))?/.test(req.headers['accept-encoding'] || '')
    && !/(?:^|,)\s*gzip\s*;\s*q\s*=\s*0(?:\.0+)?\s*(?:,|$)/.test(req.headers['accept-encoding'] || '');
  if (acceptGzip0) headers['ETag'] = st.etag.replace(/"$/, '-gz"');
  const inm = req.headers['if-none-match'];
  if (inm && inm.split(',').some(t => { t = t.trim().replace(/^W\//, ''); return t === '*' || t === headers['ETag']; })) {
    res.writeHead(304, headers); res.end(); return;
  }
  const acceptGzip = /(?:^|,)\s*gzip\s*(?:;\s*q\s*=\s*([0-9.]+))?/.test(req.headers['accept-encoding'] || '')
    && !/(?:^|,)\s*gzip\s*;\s*q\s*=\s*0(?:\.0+)?\s*(?:,|$)/.test(req.headers['accept-encoding'] || '');
  const headOnly = req.method === 'HEAD';
  if (acceptGzip) {
    headers['Content-Encoding'] = 'gzip'; headers['Content-Length'] = st.gz.length;
    res.writeHead(200, headers); res.end(headOnly ? undefined : st.gz);
  } else {
    headers['Content-Length'] = st.buf.length;
    res.writeHead(200, headers); res.end(headOnly ? undefined : st.buf);
  }
}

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
  } else if (url === '/player.js') {
    // ブックマークレット本体。他サイトのページから <script> で読み込めるようCORS許可。
    serveStatic(req, res, staticPlayerJs, 'application/javascript; charset=utf-8', true);
  } else if (url === '/bookmarklet.txt') {
    serveStatic(req, res, staticBookmarklet, 'text/plain; charset=utf-8', true);
  } else if (url === '/' || url === '/player.html') {
    serveStatic(req, res, staticPlayerHtml, 'text/html; charset=utf-8', false);
  } else {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found\n');
  }
});

/* ===== WebSocket 接続処理 ===== */
srv.on('upgrade', (req, sock, head) => {
  const key = req.headers['sec-websocket-key'];
  if (!key || totalClients >= MAX_CLIENTS_TOTAL) { sock.destroy(); return; }
  const accept = crypto.createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  sock.setNoDelay(true);

  totalClients++;
  const c = { sock, room: null, user: null, ownedId: null, closed: false, closing: false, lastSeen: Date.now(), lastIdAt: 0 };
  allClients.add(c);
  console.log('clients', totalClients);

  const handshakeTimer = setTimeout(() => {
    if (!c.room) { stats.disconnects.protocol++; closeWith(sock, 4002, c); }
  }, HANDSHAKE_TIMEOUT_MS);

  let buf = Buffer.alloc(0), frag = [], fragBytes = 0;

  function cleanup() {
    if (c.closed) return;
    c.closed = true;
    allClients.delete(c);
    clearTimeout(handshakeTimer);
    totalClients--;
    if (c.room && rooms.has(c.room)) {
      const r = rooms.get(c.room);
      // 切断でプレイヤーIDの所有を解放する
      if (c.ownedId !== null && r.owners.get(c.ownedId) === c) r.owners.delete(c.ownedId);
      c.ownedId = null;
      r.clients.delete(c);
      if (r.clients.size === 0) r.emptySince = Date.now();
    }
    c.room = null;
    console.log('clients', totalClients);
  }

  function handleHandshake(o) {
    if (c.room) { stats.dropped.protocol++; return; } // 二重handshakeは無視
    if (!validProjectId(o.project_id) || !validUsername(o.user)) {
      stats.disconnects.protocol++; closeWith(sock, 4002, c); return;
    }
    const roomId = String(o.project_id);
    let r = rooms.get(roomId);
    if (!r) {
      if (rooms.size >= MAX_ROOMS) { stats.disconnects.protocol++; closeWith(sock, 4003, c); return; }
      r = { vars: new Map(), clients: new Set(), dirty: new Map(), owners: new Map(), emptySince: null };
      rooms.set(roomId, r);
    }
    if (r.clients.size >= MAX_CLIENTS_PER_ROOM) {
      stats.disconnects.protocol++; closeWith(sock, 4003, c); return;
    }
    c.room = roomId; c.user = o.user;
    r.clients.add(c);
    r.emptySince = null;
    clearTimeout(handshakeTimer);
    // catch-up: 現在値を全部送る（Records / LatestVersion 含む）
    for (const [name, value] of r.vars) sendJson(sock, { method: 'set', name, value });
  }

  function handleSet(o) {
    if (!c.room) { // handshake前の書き込みはプロトコル違反として切断
      stats.disconnects.protocol++; closeWith(sock, 4002, c); return;
    }
    if (typeof o.name !== 'string' || o.name.length === 0 || o.name.length > 256) {
      stats.dropped.value++; return;
    }
    const value = validValue(o.value);
    if (value === null) { stats.dropped.value++; return; }

    const r = rooms.get(c.room);
    if (!r) return;

    // ID所有判定: ☁1〜8 かつ100桁以上の数字列（ゲームパケット）のときだけ。
    if (PACKET_VARS.has(o.name) && value.length >= PACKET_MIN_LENGTH && /^\d+$/.test(value)) {
      const id = value.slice(0, 4);
      const owner = r.owners.get(id);
      if (owner && owner !== c) {
        // 他の接続が所有中のID = なりすましとして破棄（切断はしない）
        stats.dropped.idOwned++;
        return;
      }
      if (c.ownedId !== id) {
        // ID切替は3秒に1回まで（1接続で複数IDを回転させる量産防止）
        if (c.ownedId !== null && Date.now() - c.lastIdAt < 3000) {
          stats.dropped.idOwned++;
          return;
        }
        c.lastIdAt = Date.now();
        // 未所有IDへの切替を許可（旗押し直し等）。古い所有は解放する。
        // これにより1接続が同時に名乗れるIDは常に1つだけになる。
        if (c.ownedId !== null && r.owners.get(c.ownedId) === c) r.owners.delete(c.ownedId);
        r.owners.set(id, c);
        c.ownedId = id;
      }
    }

    const prevLen = r.vars.has(o.name) ? r.vars.get(o.name).length : 0;
    if (storedBytes - prevLen + value.length > MAX_STORED_BYTES) {
      stats.dropped.value++;
      return;
    }
    if (!r.vars.has(o.name)) {
      // 変数上限超過時は最古（作成順）の変数を追い出す（TurboWarp方式）
      while (r.vars.size >= MAX_VARS_PER_ROOM) {
        const oldest = r.vars.keys().next().value;
        storedBytes -= r.vars.get(oldest).length;
        r.vars.delete(oldest);
        r.dirty.delete(oldest);
      }
    }
    storedBytes += value.length - prevLen;
    r.vars.delete(o.name); /* LRU: 更新した変数を最新扱いにして追い出し対象から外す */
    r.vars.set(o.name, value);
    if (r.dirty.has(o.name)) stats.coalesced++;
    r.dirty.set(o.name, { value, from: c });
    stats.accepted++;
  }

  function handleDelete(o) {
    if (!c.room || typeof o.name !== 'string') return;
    const r = rooms.get(c.room);
    if (!r) return;
    if (r.vars.has(o.name)) storedBytes -= r.vars.get(o.name).length;
    r.vars.delete(o.name);
    r.dirty.delete(o.name);
  }

  function handleMessage(text) {
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let o;
      try { o = JSON.parse(line); } catch { stats.dropped.protocol++; continue; }
      if (!o || typeof o !== 'object') { stats.dropped.protocol++; continue; }
      if (o.method === 'handshake') handleHandshake(o);
      else if (o.method === 'set' || o.method === 'create') handleSet(o);
      else if (o.method === 'delete') handleDelete(o);
      else stats.dropped.protocol++;
      if (c.closed || c.closing) return;
    }
  }

  sock.on('data', d => {
    if (c.closed || c.closing) return;
    c.lastSeen = Date.now();
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 2) {
      const fin = !!(buf[0] & 0x80), op = buf[0] & 15, masked = !!(buf[1] & 0x80);
      if (buf[0] & 0x70) { stats.disconnects.protocol++; closeWith(sock, 4002, c); return; } // RSV未交渉
      let len = buf[1] & 127, off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
      if (len > MAX_FRAME_BYTES) { stats.disconnects.protocol++; closeWith(sock, 4009, c); return; }
      const maskOff = off; if (masked) off += 4;
      if (buf.length < off + len) return;
      const p = Buffer.from(buf.subarray(off, off + len));
      const mask = masked ? Buffer.from(buf.subarray(maskOff, maskOff + 4)) : null;
      buf = buf.subarray(off + len);
      if (!masked) { // クライアント→サーバーのフレームはマスク必須（RFC 6455）
        stats.disconnects.protocol++; closeWith(sock, 4002, c); return;
      }
      for (let i = 0; i < p.length; i++) p[i] ^= mask[i % 4];
      if (op >= 8 && (!fin || p.length > 125)) { // 制御フレームは断片化不可・125バイト以下
        stats.disconnects.protocol++; closeWith(sock, 4002, c); return;
      }
      if ((op === 1 || op === 2) && frag.length) { // 断片化途中の新規データフレーム
        stats.disconnects.protocol++; closeWith(sock, 4002, c); return;
      }
      if (op === 0 && !frag.length) { // 継続フレーム単独
        stats.disconnects.protocol++; closeWith(sock, 4002, c); return;
      }
      if (op === 9) { sendFrame(sock, 10, p); continue; }       // ping -> pong
      if (op === 10) continue;                                    // pong
      if (op === 8) { sendFrame(sock, 8, p.subarray(0, 2)); sock.end(); cleanup(); return; }
      if (op === 1 || op === 2 || op === 0) {
        fragBytes += p.length;
        if (fragBytes > MAX_FRAME_BYTES) { stats.disconnects.protocol++; closeWith(sock, 4009, c); return; }
        frag.push(p);
        if (!fin) continue;
        const text = Buffer.concat(frag).toString('utf8');
        frag = []; fragBytes = 0;
        handleMessage(text);
        if (c.closed) return;
      } else {
        stats.disconnects.protocol++; closeWith(sock, 4002, c); return;
      }
    }
  });
  sock.on('close', cleanup);
  sock.on('error', cleanup);
  if (head && head.length) sock.emit('data', head);
});

/* 100msごとに、変数ごとの最新値を「最後に書いた本人以外」へ配信する。 */
setInterval(() => {
  const now = Date.now();
  for (const c of allClients) {
    if (!c.closing && now - c.lastSeen > 120000) { try { c.sock.destroy(); } catch { /* 無視 */ } }
  }
  for (const [roomId, r] of rooms) {
    if (r.dirty.size) {
      const items = [...r.dirty.entries()];
      r.dirty.clear();
      for (const [name, d] of items) {
        const payload = Buffer.from(JSON.stringify({ method: 'set', name, value: d.value }));
        for (const x of r.clients) {
          if (x !== d.from && !x.closed) { sendFrame(x.sock, 1, payload); stats.delivered++; }
        }
      }
    }
    // 無人部屋は一定時間で破棄（部屋数上限の占有防止。Recordsも消える）
    if (r.clients.size === 0 && r.emptySince !== null && now - r.emptySince > EMPTY_ROOM_TTL_MS) {
      for (const v of r.vars.values()) storedBytes -= v.length;
      rooms.delete(roomId);
    }
  }
}, DELIVERY_INTERVAL_MS);

srv.listen(PORT, '0.0.0.0', () => {
  console.log('sct-cloud listening port', srv.address().port);
});

process.on('SIGTERM', () => {
  srv.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
});
