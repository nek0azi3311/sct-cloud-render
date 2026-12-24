/* test.js ― server.js のローカル検証。
 *
 * Node標準の global WebSocket クライアント（Node 22+）でサーバーを
 * 起動して接続し、以下を確認する:
 *   1. GET /health
 *   2. handshake -> set -> 他クライアントが受信（送信者には返らない）
 *   3. ホワイトリスト外の変数は破棄される
 *   4. ID固定: 違うプレイヤーIDのパケットは破棄される
 *   5. 数字列でない値は破棄される
 *   6. レート制限: 秒20回超の送信は破棄される（/stats のカウンタで確認）
 *   7. catch-up: 後から入ったクライアントに現在値が届く
 *   8. /stats にユーザー名が含まれない
 *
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

    // 3. ホワイトリスト外変数は破棄
    const beforeWhitelist = b.messages.length;
    sendSet(a, '☁ evil', '12345');
    await sleep(350);
    check('ホワイトリスト外の変数は破棄',
      !b.messages.slice(beforeWhitelist).some(m => m.name === '☁ evil'));

    // 4. ID固定: 違うID（9999）のパケットは破棄
    const packetOtherId = '9999' + '1'.repeat(209);
    sendSet(a, '☁ 2', packetOtherId);
    await sleep(350);
    check('違うプレイヤーIDのパケットは破棄',
      !b.messages.some(m => m.value === packetOtherId));

    // 同じIDなら別チャンネルでも通る
    const packet2 = '1234' + '2'.repeat(209);
    sendSet(a, '☁ 2', packet2);
    const gotB2 = await waitFor(
      () => b.messages.some(m => m.name === '☁ 2' && m.value === packet2), 2000);
    check('同じIDのパケットは通る', gotB2);

    // 5. 数字列でない値は破棄
    sendSet(a, '☁ 3', 'hello');
    await sleep(350);
    check('数字列でない値は破棄', !b.messages.some(m => m.name === '☁ 3'));

    // 6. レート制限: 新しい接続から60回連打 -> 破棄カウンタが増える
    const statsBefore = await (await fetch('http://127.0.0.1:' + port + '/stats')).json();
    const c = await connect(port, room, 'carol-test');
    await sleep(150);
    for (let i = 0; i < 60; i++) {
      sendSet(c, '☁ 4', '5555' + String(i).padStart(4, '0') + '0'.repeat(205));
    }
    await sleep(400);
    const statsAfter = await (await fetch('http://127.0.0.1:' + port + '/stats')).json();
    check('レート制限で超過分が破棄される',
      statsAfter.dropped.rate > statsBefore.dropped.rate,
      'before=' + statsBefore.dropped.rate + ' after=' + statsAfter.dropped.rate);
    check('連打でも切断はされない（60回 < 切断閾値100回/秒）', !c.closed);

    // 7. catch-up: 後から入ったクライアントに現在値が届く
    const d = await connect(port, room, 'dave-test');
    const gotCatchUp = await waitFor(
      () => d.messages.some(m => m.name === '☁ 1' && m.value === packet1), 2000);
    check('catch-up で現在値が届く', gotCatchUp);

    // 8. /stats にユーザー名が含まれない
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
