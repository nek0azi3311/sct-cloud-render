/* test.js ― server.js のローカル検証。
 *
 * Node標準の global WebSocket クライアント（Node 22+）でサーバーを
 * 起動して接続し、以下を確認する:
 *   1. GET /health
 *   2. handshake -> set -> 他クライアントが受信（送信者には返らない）
 *   3. ホワイトリスト外の変数・10,000文字の値が通る（TurboWarp互換）
 *   4. レート制限なし: 連打が全部受付される
 *   5. 他人の所有IDパケットは破棄される
 *   6. 未所有IDへの切替（旗押し直し相当）が通る
 *   7. 短い値・通常変数はID判定なしで通る
 *   8. 切断後にIDが解放され、別接続がそのIDを使える
 *   9. catch-up: 後から入ったクライアントに現在値が届く
 *  10. /stats にユーザー名が含まれない *
 * 使い方: node test.js   （全PASSで終了コード0）
 */
'use strict';
const { spawn } = require('child_process');
const path = require('path');

if (typeof WebSocket === 'undefined') {
  console.error('FAIL global WebSocket がありません（Node 22+ が必要）');
  process.exit(1);
}

let pass = 0, fail = 0;
function check(name, ok, detail) {
  if (ok) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, detail || ''); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

function connect(port, room, user) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket('ws://127.0.0.1:' + port);
    const client = { ws, messages: [], closed: false };
    ws.onmessage = e => {
      for (const line of String(e.data).split('\n')) {
        if (!line.trim()) continue;
        try { client.messages.push(JSON.parse(line)); } catch { /* 無視 */ }
      }
    };
    ws.onclose = () => { client.closed = true; };
    ws.onerror = () => {};
    ws.onopen = () => {
      ws.send(JSON.stringify({ method: 'handshake', project_id: room, user }) + '\n');
      resolve(client);
    };
    setTimeout(() => reject(new Error('connect timeout')), 5000);
  });
}
function sendSet(client, name, value) {
  client.ws.send(JSON.stringify({ method: 'set', name, value }) + '\n');
}
async function waitFor(fn, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fn()) return true;
    await sleep(25);
  }
  return fn();
}

async function main() {
  const server = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
    env: { ...process.env, PORT: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let port = null;
  server.stdout.on('data', d => {
    const m = String(d).match(/listening port (\d+)/);
    if (m) port = Number(m[1]);
  });
  server.stderr.on('data', d => process.stderr.write('[server] ' + d));
  try {
    const up = await waitFor(() => port !== null, 5000);
    if (!up) throw new Error('server did not start');

    // 1. /health
    const health = await (await fetch('http://127.0.0.1:' + port + '/health')).text();
    check('GET /health', health.trim() === 'ok', JSON.stringify(health));

    // 1b. /player.js がCORS許可付きで配信される（ブックマークレット本体）
    const playerJsRes = await fetch('http://127.0.0.1:' + port + '/player.js');
    const playerJsText = await playerJsRes.text();
    check('GET /player.js が200で本体を返す',
      playerJsRes.status === 200 && playerJsText.includes('__sctPlayerLoaded'));
    check('/player.js にCORS許可ヘッダーがある',
      playerJsRes.headers.get('access-control-allow-origin') === '*');
    const bookmarkletText = await (await fetch('http://127.0.0.1:' + port + '/bookmarklet.txt')).text();
    check('GET /bookmarklet.txt がjavascript:ローダーを返す',
      bookmarkletText.startsWith('javascript:') && bookmarkletText.includes('player.js'));
    // 1c. HEADは本文なし、ETag再検証は304、独自サーバー選択肢は無い
    const headRes = await fetch('http://127.0.0.1:' + port + '/player.js', { method: 'HEAD' });
    check('HEAD /player.js は本文を返さない',
      headRes.status === 200 && (await headRes.text()) === '' && Number(headRes.headers.get('content-length')) > 0);
    const etag = playerJsRes.headers.get('etag');
    const notModified = await fetch('http://127.0.0.1:' + port + '/player.js',
      { headers: { 'If-None-Match': etag } });
    check('ETag一致で304が返る', !!etag && notModified.status === 304);
    check('player.jsに独自サーバー選択肢が無い', !playerJsText.includes('value="own"'));

    const room = 'test-room-1';
    const a = await connect(port, room, 'alice-test');
    const b = await connect(port, room, 'bob-test');
    await sleep(150);

    // 2. handshake -> set -> 他クライアント受信（ID 1234 のパケット風213桁）
    const packet1 = '1234' + '0'.repeat(209);
    sendSet(a, '☁ 1', packet1);
    const gotB = await waitFor(
      () => b.messages.some(m => m.name === '☁ 1' && m.value === packet1), 2000);
    check('set が他クライアントに届く', gotB);
    check('送信者には送り返されない',
      !a.messages.some(m => m.name === '☁ 1' && m.value === packet1));

    // 3. ホワイトリスト外変数・10,000文字の値が通る
    const longValue = 'x'.repeat(10000);
    sendSet(a, '☁ evil', longValue);
    const gotLong = await waitFor(
      () => b.messages.some(m => m.name === '☁ evil' && m.value === longValue), 2000);
    check('ホワイトリスト外変数・10,000文字の値が通る', gotLong);

    // 4. レート制限なし: 60回連打が全部受付される（acceptedカウンタで確認）
    const statsBefore = await (await fetch('http://127.0.0.1:' + port + '/stats')).json();
    for (let i = 0; i < 60; i++) {
      sendSet(a, '☁ 4', '1234' + String(i).padStart(4, '0') + '0'.repeat(205));
    }
    await sleep(400);
    const statsAfter = await (await fetch('http://127.0.0.1:' + port + '/stats')).json();
    check('レート制限なしで連打60回が全部受付される',
      statsAfter.accepted - statsBefore.accepted >= 60,
      'delta=' + (statsAfter.accepted - statsBefore.accepted));
    check('連打でも切断されない', !a.closed);

    // 5. 他人の所有ID（1234はaが所有）パケットをbが送ると破棄される
    const impersonate = '1234' + '9'.repeat(209);
    sendSet(b, '☁ 2', impersonate);
    await sleep(350);
    check('他人の所有IDパケットは破棄される',
      !a.messages.some(m => m.value === impersonate));

    // 6. 未所有IDへの切替が通る（b: 9999 -> 8888 と旗押し直し相当）
    const packet9999 = '9999' + '1'.repeat(209);
    sendSet(b, '☁ 2', packet9999);
    const got9999 = await waitFor(
      () => a.messages.some(m => m.value === packet9999), 2000);
    check('未所有IDのパケットは通る', got9999);
    const packet8888 = '8888' + '2'.repeat(209);
    await sleep(3100); // ID切替クールダウン（3秒）明け
    sendSet(b, '☁ 2', packet8888);
    const got8888 = await waitFor(
      () => a.messages.some(m => m.value === packet8888), 2000);
    check('未所有IDへの切替が通る', got8888);
    // 切替後は9999を手放しているので、aが9999を使える（1接続1ID）
    const packet9999byA = '9999' + '3'.repeat(209);
    // aは1234を所有中。9999へ切り替えると1234は解放される点に注意し、
    // ここでは確認用に別接続cを使う
    const c = await connect(port, room, 'carol-test');
    await sleep(150);
    sendSet(c, '☁ 3', packet9999byA);
    const got9999c = await waitFor(
      () => a.messages.some(m => m.value === packet9999byA), 2000);
    check('手放されたIDは別接続が使える（1接続1ID）', got9999c);

    // 7. 短い値・通常変数はID判定なしで通る
    sendSet(b, '☁ 1', '12345');
    const gotShort = await waitFor(
      () => a.messages.some(m => m.name === '☁ 1' && m.value === '12345'), 2000);
    check('短い値はID判定なしで通る', gotShort);
    sendSet(b, '☁ Records', 'hello-records');
    const gotRecords = await waitFor(
      () => a.messages.some(m => m.name === '☁ Records' && m.value === 'hello-records'), 2000);
    check('Records等の通常変数は判定なしで通る', gotRecords);

    // 8. 切断後にIDが解放される（a切断 -> bが1234を使える）
    a.ws.close();
    await sleep(400);
    const packet1234byB = '1234' + '7'.repeat(209);
    await sleep(3100); // ID切替クールダウン明け
    sendSet(b, '☁ 5', packet1234byB);
    const got1234 = await waitFor(
      () => c.messages.some(m => m.value === packet1234byB), 2000);
    check('切断後に解放されたIDを別接続が使える', got1234);

    // 9. catch-up: 後から入ったクライアントに現在値が届く
    const d = await connect(port, room, 'dave-test');
    const gotCatchUp = await waitFor(
      () => d.messages.some(m => m.name === '☁ evil' && m.value === longValue), 2000);
    check('catch-up で現在値が届く', gotCatchUp);

    // 10. /stats にユーザー名が含まれない
    const statsText = JSON.stringify(statsAfter);
    check('/stats にユーザー名が含まれない',
      !statsText.includes('alice-test') && !statsText.includes('bob-test'));

    for (const client of [a, b, c, d]) { try { client.ws.close(); } catch { /* 無視 */ } }
  } finally {
    server.kill('SIGTERM');
  }
  console.log('---');
  console.log('PASS ' + pass + ' / FAIL ' + fail);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch(e => {
  console.error('FAIL test harness:', e && e.message ? e.message : e);
  process.exit(1);
});
