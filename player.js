/* player.js ― ブックマークレット版 軽量TurboWarp風プレイヤー本体。
 *
 * ブックマークレット（bookmarklet.txt のローダー）から読み込まれ、
 * 現在のページをプレイヤーUIに置き換える。直接開いた player.html からも
 * 同じ本体を読み込む。
 *
 * 見た目は TurboWarp のプレイヤーページ（赤いメニューバー、ステージ上の
 * 旗/停止/全画面、高度な設定 風の設定モーダル）を参照して
 * 自前コードで再現したもの。TurboWarp のコード・画像・ロゴは使っていない
 * （ロゴは文字ベースの "SCT" 代替）。
 *
 * 中身は TurboWarp scaffolding 0.4.0（MPL-2.0）を CDN から読み込むだけの
 * 軽量構成。エディタや React 一式は積まない。
 *
 * クラウド接続先は既定で TurboWarp 公式（wss://clouddata.turbowarp.org）。
 * カスタムURLにも切り替えられる。
 * 設定は localStorage に保存するが、保存先は起動したサイト（オリジン）ごと
 * に分かれるため、別のサイトで起動すると設定は引き継がれない。
 */
(function () {
  'use strict';
  if (window.__sctPlayerLoaded) return;
  window.__sctPlayerLoaded = true;

  var DEFAULT_PID = '925098639';
  var CLOUD_TW = 'wss://clouddata.turbowarp.org';
  var SCAFFOLDING_URLS = [
    'https://unpkg.com/@turbowarp/scaffolding@0.4.0/dist/scaffolding-min.js',
    'https://cdn.jsdelivr.net/npm/@turbowarp/scaffolding@0.4.0/dist/scaffolding-min.js'
  ];
  var STORE_KEY = 'sct-player-settings-v1';

  /* ---------- 設定の読み書き ---------- */
  var DEFAULT_SETTINGS = {
    pid: '', username: '', cloud: 'turbowarp', customUrl: '',
    fps: 30, migFps30: false, interpolation: false, turbo: false, hqpen: false, large: false, volume: 100, theme: 'light', accent: '#ff4c4c', showFps: true,
    compiler: true, warpTimer: false, migCompilerOff: false, migCompilerOn2: false, infiniteClones: false, miscLimits: false, fencing: false, migLimitsOff: false, lite: true
  };
  function loadSettings() {
    var s = {};
    for (var dk in DEFAULT_SETTINGS) s[dk] = DEFAULT_SETTINGS[dk];
    try {
      var raw = localStorage.getItem(STORE_KEY);
      if (raw) {
        var parsed = JSON.parse(raw);
        for (var k in s) if (parsed[k] !== undefined) s[k] = parsed[k];
        /* 既定変更の移行: コンパイラ/Warpタイマーは既定オフ（2026-12-25 本人指示）。
           旧既定で保存されたオンを一度だけオフに戻す。以後は本人の切替を尊重。 */
        if (!s.migCompilerOff) { s.compiler = false; s.warpTimer = false; s.migCompilerOff = true; }
        if (!s.migLimitsOff) { s.miscLimits = false; s.fencing = false; s.migLimitsOff = true; }
        /* ステージ自体が30fps動作のため、保存済みFPSを一度だけ30に戻す */
        if (!s.migFps30) { s.fps = 30; s.migFps30 = true; }
        /* 方針変更（2026-12-25）: コンパイラだけ既定オンに戻す。一度だけオンへ移行し、
           以後は本人の切替を尊重。Warpタイマー/フェンシング/その他の制限は既定オフのまま。 */
        if (!s.migCompilerOn2) { s.compiler = true; s.migCompilerOn2 = true; }
      }
    } catch (e) { /* localStorage不可でも続行 */ }
    /* 異常値（手編集・旧版・破損）でUIが壊れないよう寄せる */
    if (typeof s.pid !== 'string' || !/^\d+$/.test(s.pid)) s.pid = '';
    if (typeof s.username !== 'string' || !/^[A-Za-z0-9_-]{1,20}$/.test(s.username)) s.username = '';
    if (s.cloud !== 'custom') s.cloud = 'turbowarp'; /* 旧「独自サーバー」保存値も公式へ移行 */
    if (typeof s.customUrl !== 'string') s.customUrl = '';
    s.fps = Math.min(250, Math.max(1, Number(s.fps) || 30));
    s.volume = Math.min(100, Math.max(0, isFinite(Number(s.volume)) ? Number(s.volume) : 100));
    if (s.theme !== 'dark') s.theme = 'light';
    if (!/^#[0-9a-fA-F]{6}$/.test(s.accent || '')) s.accent = '#ff4c4c';
    return s;
  }
  function saveSettings(s) {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(s)); } catch (e) { /* 保存できなくても続行 */ }
  }
  var settings = loadSettings();
  settings.migCompilerOff = true; settings.migLimitsOff = true; settings.migCompilerOn2 = true; settings.migFps30 = true;

  /* プロジェクトID推測: URLクエリ ?id= / ?pid=、Scratch/TurboWarp風パス */
  function guessPid() {
    try {
      var q = new URLSearchParams(location.search);
      var fromQuery = q.get('id') || q.get('pid') || q.get('project_id');
      if (fromQuery && /^\d+$/.test(fromQuery)) return fromQuery;
      var m = location.pathname.match(/projects\/(\d+)/) || location.pathname.match(/^\/(\d+)\/?$/);
      if (m) return m[1];
    } catch (e) { /* 推測失敗は既定値へ */ }
    return '';
  }
  if (!settings.pid) settings.pid = guessPid() || DEFAULT_PID;
  if (!settings.username) {
    settings.username = 'player' + Math.floor(1000 + Math.random() * 9000);
  }

  /* ---------- UI構築（TurboWarp風レイアウトを自前CSSで再現） ---------- */
  var css = [
    '#sct-root{--sct-accent:#ff4c4c;--sct-bg:#e9f1fc;--sct-panel:#fff;--sct-text:#575e75;--sct-muted:#8a93ad;--sct-border:#d9e2f2;--sct-overlay:rgba(255,255,255,.92);position:fixed;inset:0;z-index:2147483647;background:var(--sct-bg);color:var(--sct-text);' +
    'font-family:"Helvetica Neue",Helvetica,Arial,sans-serif;display:flex;flex-direction:column;overflow:hidden}',
    '#sct-root.sct-dark{--sct-bg:#171a21;--sct-panel:#232733;--sct-text:#d7dce8;--sct-muted:#8b93a7;--sct-border:#363d4f;--sct-overlay:rgba(23,26,33,.92)}',
    '#sct-root *{box-sizing:border-box}',
    /* 赤いメニューバー */
    '#sct-menubar{background:var(--sct-accent);color:#fff;display:flex;align-items:center;gap:4px;',
    'padding:0 12px;height:48px;flex:0 0 auto;box-shadow:0 1px 4px rgba(0,0,0,.2)}',
    '#sct-logo{font-weight:800;font-size:20px;letter-spacing:.5px;margin-right:14px;white-space:nowrap}',
    '#sct-logo small{font-weight:400;font-size:11px;opacity:.85;margin-left:6px}',
    '.sct-menu{background:none;border:0;color:#fff;font-size:14px;padding:8px 10px;border-radius:6px;cursor:pointer}',
    '.sct-menu:hover{background:rgba(255,255,255,.18)}',
    '#sct-title{margin-left:auto;font-size:14px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:40vw}',
    '#sct-seeinside{background:rgba(255,255,255,.2);border:0;color:#fff;font-size:13px;font-weight:600;',
    'padding:7px 14px;border-radius:8px;cursor:pointer;margin-left:12px;white-space:nowrap}',
    '#sct-seeinside:hover{background:rgba(255,255,255,.32)}',
    /* 本体 */
    '#sct-main{flex:1 1 auto;min-height:0;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:10px 12px 12px}',
    /* 小画面: 640px上限。縦が足りない窓では高さ基準で縮め、スクロールさせない */
    '#sct-stagewrap{width:640px;max-width:94vw;width:min(640px,94vw,calc((100vh - 205px)*4/3))}',
    /* 大画面: Fullscreen APIは使わず、ブラウザ表示領域いっぱい（スクロールなし） */
    '#sct-root.sct-large #sct-menubar{display:none}',
    '#sct-root.sct-large #sct-main{padding:0 6px 6px}',
    '#sct-root.sct-large #sct-stagewrap{width:99vw;width:min(99vw,calc((100vh - 52px)*4/3))}',
    '#sct-root.sct-large #sct-inforow{display:none}',
    '#sct-root.sct-large #sct-controls{padding:2px 2px 4px}',
    /* ステージ上部コントロール行（旗・停止・ターボ表示・全画面） */
    '#sct-controls{display:flex;align-items:center;gap:10px;padding:4px 2px 8px}',
    '.sct-ctrl{background:none;border:0;cursor:pointer;padding:4px;border-radius:6px;line-height:0}',
    '.sct-ctrl:hover{background:rgba(87,94,117,.12)}',
    '.sct-ctrl:disabled{opacity:.35;cursor:default}',
    '#sct-turbo-ind{color:#ff8c1a;font-weight:700;font-size:13px;display:none}',
    '#sct-volwrap{display:flex;align-items:center;gap:6px;color:var(--sct-text);font-size:12px}',
    '#sct-volume{width:110px;accent-color:var(--sct-accent);cursor:pointer}',
    '#sct-volval{min-width:38px;font-variant-numeric:tabular-nums}',
    '#sct-cloudbadge{margin-left:auto;font-size:12px;color:var(--sct-text);display:flex;align-items:center;gap:6px;white-space:nowrap}',
    '#sct-clouddot{width:10px;height:10px;border-radius:50%;background:#b8c0d4;display:inline-block}',
    '#sct-clouddot.ok{background:#4cbf56}#sct-clouddot.err{background:#ff4c4c}#sct-clouddot.wait{background:#ffbf00}',
    /* ステージ */
    '#sct-stage{position:relative;width:100%;aspect-ratio:4/3;background:var(--sct-panel);border:1px solid var(--sct-border);',
    'border-radius:10px;overflow:hidden;box-shadow:0 2px 10px rgba(87,94,117,.15)}',
    '#sct-stage canvas{display:block;margin:0 auto;width:100%!important;height:100%!important}',
    '#sct-overlay{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;',
    'gap:14px;background:var(--sct-overlay);text-align:center;padding:20px;z-index:5}',
    '#sct-overlay .big{font-size:18px;font-weight:700;color:var(--sct-text)}',
    '#sct-overlay .sub{font-size:13px;color:var(--sct-muted);max-width:520px;line-height:1.6}',
    '#sct-startbtn{display:flex;align-items:center;gap:8px;background:#4cbf56;color:#fff;border:0;font-size:16px;font-weight:700;',
    'padding:12px 34px;border-radius:10px;cursor:pointer;box-shadow:0 2px 6px rgba(76,191,86,.4)}',
    '#sct-startbtn:hover{background:#43a94c}',
    /* ステージ下の情報行 */
    '#sct-inforow{display:flex;flex-wrap:wrap;gap:8px 18px;align-items:center;padding:10px 2px 0;font-size:13px}',
    '#sct-status{color:#4c97ff;font-weight:600}',
    '#sct-note{color:var(--sct-muted);font-size:12px}',
    /* 設定モーダル（Advanced Settings風） */
    '#sct-modal-bg{position:fixed;inset:0;background:rgba(0,0,0,.45);z-index:2147483647;display:none;',
    'align-items:flex-start;justify-content:center;overflow:auto;padding:36px 12px}',
    '#sct-modal{background:var(--sct-panel);color:var(--sct-text);border-radius:12px;width:min(560px,94vw);box-shadow:0 8px 32px rgba(0,0,0,.3);overflow:hidden}',
    '#sct-modal-head{background:var(--sct-accent);color:#fff;padding:14px 20px;display:flex;align-items:center}',
    '#sct-modal-head .t{font-size:17px;font-weight:700}',
    '#sct-modal-close{margin-left:auto;background:none;border:0;color:#fff;font-size:20px;cursor:pointer;line-height:1}',
    '#sct-modal-body{padding:16px 20px 20px;max-height:72vh;overflow:auto}',
    '.sct-section{font-size:13px;font-weight:800;color:var(--sct-accent);text-transform:uppercase;letter-spacing:.6px;margin:16px 0 8px}',
    '.sct-section:first-child{margin-top:0}',
    '.sct-row{display:flex;align-items:center;gap:10px;padding:7px 0;border-bottom:1px solid var(--sct-border);font-size:14px}',
    '.sct-row label{flex:1 1 auto}',
    '.sct-row .desc{display:block;font-size:12px;color:var(--sct-muted);margin-top:2px}',
    '.sct-row input[type=text],.sct-row input[type=number],.sct-row select{padding:6px 8px;border:1px solid #c3cfe6;',
    'border-radius:6px;font-size:14px;color:var(--sct-text);background:var(--sct-panel)}',
    '.sct-switch{position:relative;width:44px;height:24px;flex:0 0 auto}',
    '.sct-switch input{opacity:0;width:100%;height:100%;position:absolute;margin:0;cursor:pointer;z-index:2}',
    '.sct-switch .track{position:absolute;inset:0;background:#c3cfe6;border-radius:12px;transition:background .15s}',
    '.sct-switch .track:after{content:"";position:absolute;top:3px;left:3px;width:18px;height:18px;border-radius:50%;',
    'background:#fff;transition:left .15s;box-shadow:0 1px 3px rgba(0,0,0,.25)}',
    '.sct-switch input:checked + .track{background:#4cbf56}',
    '.sct-switch input:checked + .track:after{left:23px}',
    '#sct-modal-foot{padding:12px 20px;border-top:1px solid var(--sct-border);display:flex;gap:10px;align-items:center}',
    '#sct-apply{white-space:nowrap;background:#4c97ff;color:#fff;border:0;font-weight:700;font-size:14px;padding:9px 22px;border-radius:8px;cursor:pointer}',
    '#sct-apply:hover{background:#3d84e0}',
    '#sct-modal-note{font-size:12px;color:var(--sct-muted);line-height:1.5}',
    '#sct-fps{font-size:12px;color:var(--sct-muted);font-variant-numeric:tabular-nums;min-width:52px}',
    '#sct-mute{background:none;border:0;cursor:pointer;font-size:15px;padding:2px;line-height:1}',
    '.sct-swatches{display:flex;gap:8px;align-items:center}',
    '.sct-swatch{width:26px;height:26px;border-radius:50%;border:2px solid transparent;cursor:pointer;padding:0}',
    '.sct-swatch.sel{border-color:var(--sct-text)}',
    '#sct-reset{white-space:nowrap;background:none;border:1px solid var(--sct-border);color:var(--sct-text);font-weight:600;font-size:13px;padding:8px 14px;border-radius:8px;cursor:pointer}',
    '#sct-overlay-bg{position:absolute;inset:-24px;background-size:cover;background-position:center;filter:blur(18px);opacity:.55;z-index:0;display:none}',
    '#sct-overlay>*:not(#sct-overlay-bg){position:relative;z-index:1}',
    '#sct-overlay-author{font-size:13px;color:var(--sct-muted);margin-top:-8px}',
    '#sct-info-bg{position:fixed;inset:0;background:rgba(0,0,0,.45);z-index:2147483647;display:none;align-items:flex-start;justify-content:center;overflow:auto;padding:36px 12px}',
    '#sct-info{background:var(--sct-panel);color:var(--sct-text);border-radius:12px;width:min(560px,94vw);box-shadow:0 8px 32px rgba(0,0,0,.3);overflow:hidden}',
    '#sct-info-head{background:var(--sct-accent);color:#fff;padding:14px 20px;display:flex;align-items:center}',
    '#sct-info-head .t{font-size:17px;font-weight:700}',
    '#sct-info-close{margin-left:auto;background:none;border:0;color:#fff;font-size:20px;cursor:pointer;line-height:1}',
    '#sct-info-body{padding:16px 20px 20px;max-height:72vh;overflow:auto;font-size:14px;line-height:1.6}',
    '#sct-info-thumb{width:100%;border-radius:8px;display:none;margin-bottom:12px}',
    '#sct-info-title{font-size:18px;font-weight:700}',
    '#sct-info-author{color:var(--sct-muted);font-size:13px;margin-bottom:8px}',
    '.sct-info-text{white-space:pre-wrap;word-break:break-word;margin:4px 0 12px}',
    '#sct-info-foot{padding:12px 20px;border-top:1px solid var(--sct-border);display:flex;gap:10px;flex-wrap:wrap}',
    '.sct-info-btn{white-space:nowrap;background:#4c97ff;color:#fff;border:0;font-weight:700;font-size:13px;padding:9px 16px;border-radius:8px;cursor:pointer;text-decoration:none}',
    '#sct-set-accent{width:40px;height:28px;border:1px solid var(--sct-border);border-radius:6px;background:none;cursor:pointer;padding:2px}',
    /* グラフィックは開始前・静的部分で凝る（プレイ中常時描画には重い効果を入れない。
       開始後オーバーレイはDOMから外れるので、ぼかし/影/遷移はプレイに影響しない） */
    '#sct-menubar{background:linear-gradient(180deg,color-mix(in srgb,var(--sct-accent) 82%,#fff),var(--sct-accent))}',
    '#sct-modal-head,#sct-info-head{background:linear-gradient(180deg,color-mix(in srgb,var(--sct-accent) 82%,#fff),var(--sct-accent))}',
    '#sct-overlay{background:radial-gradient(ellipse at center,transparent 0%,rgba(0,0,0,.18) 100%),var(--sct-overlay)}',
    '#sct-overlay .big{font-size:22px;letter-spacing:.4px;text-shadow:0 1px 8px rgba(0,0,0,.18)}',
    '#sct-startbtn{background:linear-gradient(180deg,#5fd068,#43a94c);box-shadow:0 4px 14px rgba(76,191,86,.45),inset 0 1px 0 rgba(255,255,255,.35);transition:transform .12s,box-shadow .12s}',
    '#sct-startbtn:hover{background:linear-gradient(180deg,#6bd876,#4cbf56);transform:translateY(-1px) scale(1.03);box-shadow:0 6px 18px rgba(76,191,86,.55),inset 0 1px 0 rgba(255,255,255,.35)}',
    '#sct-startbtn:active{transform:translateY(0) scale(.99)}',
    '#sct-popup-bg{position:fixed;inset:0;background:rgba(0,0,0,.45);z-index:2147483647;display:none;align-items:center;justify-content:center;padding:20px}',
    '#sct-popup{background:var(--sct-panel);color:var(--sct-text);border-radius:12px;width:min(420px,94vw);box-shadow:0 8px 32px rgba(0,0,0,.3);padding:22px;text-align:center}',
    '#sct-popup-msg{font-size:15px;line-height:1.7;margin-bottom:18px}',
    '#sct-popup-ok{background:#4c97ff;color:#fff;border:0;font-weight:700;font-size:14px;padding:9px 34px;border-radius:8px;cursor:pointer}',
    '#sct-popup-ok:hover{background:#3d84e0}',
    '#sct-popup-redirect{background:#4cbf56;color:#fff;border:0;font-weight:700;font-size:14px;padding:9px 22px;border-radius:8px;cursor:pointer;margin-right:10px;display:none}',
    '#sct-popup-redirect:hover{background:#3da84a}'
  ].join('\n');

  function flagSvg() {
    return '<svg width="26" height="26" viewBox="0 0 24 24" aria-label="旗"><path d="M5 21V4" stroke="#45993d" stroke-width="2.4" stroke-linecap="round"/><path d="M5 4c4-2.2 7 2 12 0v8c-5 2-8-2.2-12 0z" fill="#4cbf56"/></svg>';
  }
  function pauseSvg() {
    return '<svg width="24" height="24" viewBox="0 0 24 24" aria-label="一時停止"><rect x="6" y="4" width="4.5" height="16" rx="1" fill="#ff8c1a"/><rect x="13.5" y="4" width="4.5" height="16" rx="1" fill="#ff8c1a"/></svg>';
  }
  function resumeSvg() {
    return '<svg width="24" height="24" viewBox="0 0 24 24" aria-label="再開"><path d="M7 4l13 8-13 8z" fill="#4cbf56"/></svg>';
  }
  function stopSvg() {
    return '<svg width="24" height="24" viewBox="0 0 24 24" aria-label="停止"><path d="M8 3h8l5 5v8l-5 5H8l-5-5V8z" fill="#ec5959"/></svg>';
  }
  function fullscreenSvg() {
    return '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg>';
  }

  var root = document.createElement('div');
  root.id = 'sct-root';
  root.innerHTML =
    '<style>' + css + '</style>' +
    '<div id="sct-menubar">' +
      '<div id="sct-logo">SCT<small>light player</small></div>' +
      '<button class="sct-menu" id="sct-settingsbtn">設定</button>' +
      '<button class="sct-menu" id="sct-infobtn">情報</button>' +
      '<div id="sct-title"></div>' +
      '<button class="sct-menu" id="sct-themebtn" title="ダーク／ライト切替">🌙</button>' +
      '<button id="sct-seeinside">中を見る</button>' +
    '</div>' +
    '<div id="sct-main"><div id="sct-stagewrap">' +
      '<div id="sct-controls">' +
        '<button class="sct-ctrl" id="sct-flag" title="旗をクリック" disabled>' + flagSvg() + '</button>' +
        '<button class="sct-ctrl" id="sct-pause" title="一時停止" disabled>' + pauseSvg() + '</button>' +
        '<button class="sct-ctrl" id="sct-stop" title="停止" disabled>' + stopSvg() + '</button>' +
        '<span id="sct-volwrap" title="音量"><button id="sct-mute" title="ミュート切替">🔊</button>' +
        '<input type="range" id="sct-volume" min="0" max="100" step="1" aria-label="音量">' +
        '<span id="sct-volval"></span></span>' +
        '<span id="sct-turbo-ind">⚡ ターボモード</span>' +
        '<span id="sct-fps" title="表示フレームレート"></span>' +
        '<button class="sct-ctrl" id="sct-shot" title="スクリーンショット保存" style="font-size:16px;line-height:1">📷</button>' +
        '<span id="sct-cloudbadge"><span id="sct-clouddot"></span><span id="sct-cloudtext">クラウド未接続</span></span>' +
        '<button class="sct-ctrl" id="sct-fullscreen" title="大画面（ブラウザ内）／小画面">' + fullscreenSvg() + '</button>' +
      '</div>' +
      '<div id="sct-stage">' +
        '<div id="sct-overlay">' +
          '<div id="sct-overlay-bg"></div>' +
          '<div class="big" id="sct-overlay-title">読み込み準備完了</div>' +
          '<div id="sct-overlay-author"></div>' +
          '<div class="sub" id="sct-overlay-sub"></div>' +
          '<button id="sct-startbtn">' + flagSvg() + ' 開始</button>' +
        '</div>' +
      '</div>' +
      '<div id="sct-inforow">' +
        '<span id="sct-status">待機中</span>' +
        '<span id="sct-note">戻るときはページを再読み込みしてください。</span>' +
      '</div>' +
    '</div></div>' +
    '<div id="sct-modal-bg"><div id="sct-modal">' +
      '<div id="sct-modal-head"><span class="t">高度な設定</span>' +
      '<button id="sct-modal-close" title="閉じる">×</button></div>' +
      '<div id="sct-modal-body">' +
        '<div class="sct-section">おすすめ</div>' +
        '<div class="sct-row"><label>カスタムFPS<span class="desc">プロジェクトの実行速度（既定30）</span></label>' +
          '<input type="number" id="sct-set-fps" min="1" max="250" step="1" style="width:80px"></div>' +
        '<div class="sct-row"><label>補間<span class="desc">フレーム間の動きを滑らかにする</span></label>' +
          '<span class="sct-switch"><input type="checkbox" id="sct-set-interp"><span class="track"></span></span></div>' +
        '<div class="sct-row"><label>ターボモード<span class="desc">画面更新なしでスクリプトを回す</span></label>' +
          '<span class="sct-switch"><input type="checkbox" id="sct-set-turbo"><span class="track"></span></span></div>' +
        '<div class="sct-row"><label>高画質ペン<span class="desc">ペンを画面解像度で描く</span></label>' +
          '<span class="sct-switch"><input type="checkbox" id="sct-set-hqpen"><span class="track"></span></span></div>' +
        '<div class="sct-section">高度な実行設定</div>' +
        '<div class="sct-row"><label>コンパイラ<span class="desc">スクリプトを高速化する</span></label>' +
          '<span class="sct-switch"><input type="checkbox" id="sct-set-compiler"><span class="track"></span></span></div>' +
        '<div class="sct-row"><label>Warpタイマー<span class="desc">「一瞬で実行」の暴走を防ぐ</span></label>' +
          '<span class="sct-switch"><input type="checkbox" id="sct-set-warptimer"><span class="track"></span></span></div>' +
        '<div class="sct-row"><label>無制限クローン<span class="desc">クローン上限300を外す</span></label>' +
          '<span class="sct-switch"><input type="checkbox" id="sct-set-infclones"><span class="track"></span></span></div>' +
        '<div class="sct-row"><label>その他の制限<span class="desc">リスト長などの制限</span></label>' +
          '<span class="sct-switch"><input type="checkbox" id="sct-set-misclimits"><span class="track"></span></span></div>' +
        '<div class="sct-row"><label>フェンシング<span class="desc">スプライトを画面内に留める</span></label>' +
          '<span class="sct-switch"><input type="checkbox" id="sct-set-fencing"><span class="track"></span></span></div>' +
        '<div class="sct-section">見た目</div>' +
        '<div class="sct-row"><label>軽量モード<span class="desc">元ページの描画・内部解像度・FPS更新を抑える（見た目はそのまま）</span></label>' +
          '<span class="sct-switch"><input type="checkbox" id="sct-set-lite"><span class="track"></span></span></div>' +
        '<div class="sct-row"><label>ダークモード<span class="desc">背景と設定画面を暗くする</span></label>' +
          '<span class="sct-switch"><input type="checkbox" id="sct-set-dark"><span class="track"></span></span></div>' +
        '<div class="sct-row"><label>テーマ色<span class="desc">メニューバーと見出しの色。右端は自由な色</span></label>' +
          '<span class="sct-swatches" id="sct-swatches"></span>' +
          '<input type="color" id="sct-set-accent" title="自由な色"></div>' +
        '<div class="sct-row"><label>FPS表示<span class="desc">ステージ上のコントロール行に表示</span></label>' +
          '<span class="sct-switch"><input type="checkbox" id="sct-set-showfps"><span class="track"></span></span></div>' +
        '<div class="sct-section">プロジェクト</div>' +
        '<div class="sct-row"><label>プロジェクトID<span class="desc">Scratchのプロジェクト番号</span></label>' +
          '<input type="text" id="sct-set-pid" inputmode="numeric" style="width:140px"></div>' +
        '<div class="sct-row"><label>ユーザー名<span class="desc">英数字・-・_ のみ20文字以内。自己申告で認証はありません</span></label>' +
          '<input type="text" id="sct-set-username" maxlength="20" style="width:160px"></div>' +
        '<div class="sct-section">クラウド変数</div>' +
        '<div class="sct-row"><label>クラウド接続先<span class="desc">TurboWarp公式が既定</span></label>' +
          '<select id="sct-set-cloud">' +
            '<option value="turbowarp">TurboWarp公式</option>' +
            '<option value="custom">カスタムURL</option>' +
          '</select></div>' +
        '<div class="sct-row" id="sct-custom-row"><label>カスタムURL<span class="desc">wss:// から始まるWebSocket URL</span></label>' +
          '<input type="text" id="sct-set-custom" placeholder="wss://example.com" style="width:220px"></div>' +
      '</div>' +
      '<div id="sct-modal-foot"><button id="sct-apply">適用</button>' +
      '<button id="sct-reset">デフォルトに戻す</button>' +
      '<span id="sct-modal-note"></span></div>' +
    '</div></div>' +
    '<div id="sct-info-bg"><div id="sct-info">' +
      '<div id="sct-info-head"><span class="t">プロジェクト情報</span>' +
      '<button id="sct-info-close" title="閉じる">×</button></div>' +
      '<div id="sct-info-body">' +
        '<img id="sct-info-thumb" alt="">' +
        '<div id="sct-info-title"></div>' +
        '<div id="sct-info-author"></div>' +
        '<div class="sct-section">使い方</div>' +
        '<div class="sct-info-text" id="sct-info-instructions"></div>' +
        '<div class="sct-section">メモとクレジット</div>' +
        '<div class="sct-info-text" id="sct-info-description"></div>' +
      '</div>' +
      '<div id="sct-info-foot">' +
        '<a class="sct-info-btn" id="sct-info-scratch" target="_blank" rel="noopener">Scratchで見る</a>' +
        '<button class="sct-info-btn" id="sct-info-copy">プロジェクトURLをコピー</button>' +
        '<button class="sct-info-btn" id="sct-info-sb3">.sb3をダウンロード</button>' +
      '</div>' +
    '</div></div>' +
    '<div id="sct-popup-bg"><div id="sct-popup">' +
      '<div id="sct-popup-msg"></div>' +
      '<button id="sct-popup-redirect">専用ページで開く</button>' +
      '<button id="sct-popup-ok">OK</button>' +
    '</div></div>';

  /* framesetページ（阿部寛HP等）ではbodyがframesetでレイアウトが崩れるため、
     framesetを通常のbodyに差し替えてから載せる。再読み込みで元に戻る。 */
  var hostWasFrameset = !!(document.body && document.body.tagName === 'FRAMESET');
  if (hostWasFrameset) {
    var newBody = document.createElement('body');
    document.documentElement.replaceChild(newBody, document.body);
  }
  document.documentElement.appendChild(root);
  if (document.body) document.body.style.overflow = 'hidden';
  /* 軽量モード用: 元ページ（body直下）の描画・アニメーションを止める。
     rootはdocumentElement直下なので対象外。トグルOFFで即復帰する。 */
  var hostHideStyle = document.createElement('style');
  hostHideStyle.textContent = 'body>*{display:none!important}body>*,body>* *{animation-play-state:paused!important;transition:none!important}';
  (document.head || document.documentElement).appendChild(hostHideStyle);

  function $(id) { return document.getElementById(id); }
  var statusEl = $('sct-status'), cloudDot = $('sct-clouddot'), cloudText = $('sct-cloudtext');
  var overlay = $('sct-overlay'), overlayTitle = $('sct-overlay-title'), overlaySub = $('sct-overlay-sub');
  var flagBtn = $('sct-flag'), stopBtn = $('sct-stop'), startBtn = $('sct-startbtn'), pauseBtn = $('sct-pause');
  var stageEl = $('sct-stage'), fpsEl = $('sct-fps'), themeBtn = $('sct-themebtn');
  var fpsRaf = 0, fpsFrames = 0, fpsLast = 0;

  $('sct-title').textContent = 'プロジェクト ' + settings.pid;
  overlaySub.textContent = 'プロジェクトID ' + settings.pid + ' / ユーザー名 ' + settings.username + '。設定は上の「設定」から変更できます。';
  $('sct-modal-note').textContent = '再読み込みするのはプロジェクトIDを変えた時だけ。接続先・ユーザー名はクラウド再接続のみ、他は実行中その場で反映されます。設定はこのサイト（' + location.hostname + '）にだけ保存され、別のサイトでは引き継がれません。';
  /* DOM書き込みは値が変わった時だけ（レイアウト/再描画の無駄を避ける） */
  function setStatus(t) { if (statusEl.textContent !== t) statusEl.textContent = t; }
  var lastCloudState = null, lastCloudText = null;
  function setCloud(state, text) {
    if (state !== lastCloudState) { lastCloudState = state; cloudDot.className = state || ''; cloudDot.id = 'sct-clouddot'; }
    if (text !== lastCloudText) { lastCloudText = text; cloudText.textContent = text; }
  }
  function showOverlay(title, sub, showStart) {
    if (!overlay.parentNode) stageEl.appendChild(overlay);
    overlay.style.display = 'flex';
    overlayTitle.textContent = title;
    overlaySub.innerHTML = sub;
    startBtn.style.display = showStart ? '' : 'none';
  }
  /* 開始後はオーバーレイ（ぼかし背景含む）をDOMから外し、描画対象に残さない */
  function hideOverlay() { if (overlay.parentNode) overlay.remove(); }

  /* ---------- 設定モーダル ---------- */
  var modalBg = $('sct-modal-bg');
  function syncModalFromSettings() {
    $('sct-set-fps').value = settings.fps;
    $('sct-set-interp').checked = !!settings.interpolation;
    $('sct-set-turbo').checked = !!settings.turbo;
    $('sct-set-hqpen').checked = !!settings.hqpen;
    $('sct-set-pid').value = settings.pid;
    $('sct-set-username').value = settings.username;
    $('sct-set-cloud').value = settings.cloud;
    $('sct-set-custom').value = settings.customUrl;
    $('sct-set-lite').checked = !!settings.lite;
    $('sct-set-dark').checked = settings.theme === 'dark';
    $('sct-set-accent').value = settings.accent;
    $('sct-set-showfps').checked = !!settings.showFps;
    $('sct-set-compiler').checked = !!settings.compiler;
    $('sct-set-warptimer').checked = !!settings.warpTimer;
    $('sct-set-infclones').checked = !!settings.infiniteClones;
    $('sct-set-misclimits').checked = !!settings.miscLimits;
    $('sct-set-fencing').checked = !!settings.fencing;
    Array.prototype.forEach.call(document.querySelectorAll('.sct-swatch'), function (b) {
      b.classList.toggle('sel', b.getAttribute('data-color') === settings.accent);
    });
    $('sct-custom-row').style.display = settings.cloud === 'custom' ? '' : 'none';
  }
  function openModal() { syncModalFromSettings(); modalBg.style.display = 'flex'; }
  function closeModal() { modalBg.style.display = 'none'; }
  $('sct-modal-close').onclick = closeModal;
  modalBg.addEventListener('click', function (e) { if (e.target === modalBg) closeModal(); });
  $('sct-set-cloud').onchange = function () {
    $('sct-custom-row').style.display = this.value === 'custom' ? '' : 'none';
  };
  function showPopup(msg, redirectUrl) {
    $('sct-popup-msg').textContent = msg;
    var rb = $('sct-popup-redirect'), ok = $('sct-popup-ok');
    if (redirectUrl) {
      rb.style.display = 'inline-block';
      rb.onclick = function () { location.href = redirectUrl; };
      ok.textContent = 'このまま使う';
    } else {
      rb.style.display = 'none';
      ok.textContent = 'OK';
    }
    $('sct-popup-bg').style.display = 'flex';
    (redirectUrl ? rb : ok).focus();
  }
  function closePopup() { $('sct-popup-bg').style.display = 'none'; }
  $('sct-popup-ok').onclick = closePopup;
  /* UI崩れ検知: frameset/互換モードの元ページや、ステージ枠の実寸が
     4:3から大きく外れている場合は、専用ページへの誘導ポップアップを出す。 */
  function detectUiBreakage() {
    if (location.hostname === 'sct-cloud-render.onrender.com') return;
    var reasons = [];
    if (hostWasFrameset) reasons.push('framesetページ');
    if (document.compatMode === 'BackCompat') reasons.push('互換モード');
    try {
      var r = stageEl.getBoundingClientRect();
      if (r.width < 200 || r.height < 150) reasons.push('ステージが小さい');
      else if (Math.abs(r.width / r.height - 4 / 3) > 0.08) reasons.push('ステージ比率異常');
      if (r.bottom > window.innerHeight + 4 || r.right > window.innerWidth + 4) reasons.push('ステージが画面外');
      var rr = root.getBoundingClientRect();
      if (rr.width < window.innerWidth - 4 || rr.height < window.innerHeight - 4) reasons.push('全体が画面を覆っていない');
    } catch (e) { /* 測定失敗は無視 */ }
    if (!reasons.length) return;
    alert('このページでは表示が崩れる可能性があります（' + reasons.join('・') + '）。');
    /* OKの後は上部に小さな案内を出し、選択は本人に任せる（自動では何もしない） */
    var guide = document.createElement('div');
    guide.id = 'sct-guide';
    guide.style.cssText = 'position:fixed;top:8px;left:50%;margin-left:-190px;width:380px;max-width:94vw;box-sizing:border-box;background:#fff;color:#222;border:1px solid #ccc;border-radius:10px;box-shadow:0 4px 18px rgba(0,0,0,.25);padding:10px 12px;font-size:13px;line-height:1.5;text-align:center;z-index:2147483647';
    var msg = document.createElement('div');
    msg.textContent = '表示が崩れるページです。専用ページで開くと正常に表示されます。';
    guide.appendChild(msg);
    var btnRow = document.createElement('div');
    btnRow.style.cssText = 'margin-top:8px';
    var goBtn = document.createElement('button');
    goBtn.textContent = '専用ページで開く';
    goBtn.style.cssText = 'background:#4cbf56;color:#fff;border:0;font-weight:700;font-size:13px;padding:6px 14px;border-radius:7px;cursor:pointer;margin-right:8px';
    goBtn.onclick = function () {
      location.href = 'https://sct-cloud-render.onrender.com/?pid=' + encodeURIComponent(settings.pid);
    };
    var stayBtn = document.createElement('button');
    stayBtn.textContent = 'このまま使う';
    stayBtn.style.cssText = 'background:#eee;color:#222;border:1px solid #ccc;font-size:13px;padding:6px 14px;border-radius:7px;cursor:pointer';
    stayBtn.onclick = function () { guide.remove(); };
    btnRow.appendChild(goBtn);
    btnRow.appendChild(stayBtn);
    guide.appendChild(btnRow);
    root.appendChild(guide);
  }
  setTimeout(detectUiBreakage, 400);
  $('sct-popup-bg').addEventListener('click', function (e) { if (e.target === this) closePopup(); });
  $('sct-settingsbtn').onclick = openModal;
  $('sct-infobtn').onclick = function () { fillInfo(); $('sct-info-bg').style.display = 'flex'; };
  $('sct-info-close').onclick = function () { $('sct-info-bg').style.display = 'none'; };
  $('sct-info-bg').addEventListener('click', function (e) {
    if (e.target === this) this.style.display = 'none';
  });
  $('sct-info-copy').onclick = function () {
    var url = 'https://scratch.mit.edu/projects/' + settings.pid + '/';
    function done() { setStatus('プロジェクトURLをコピーしました'); }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(url).then(done, function () { setStatus(url); });
    } else setStatus(url);
  };
  $('sct-seeinside').onclick = function () {
    window.open('https://scratch.mit.edu/projects/' + encodeURIComponent(settings.pid) + '/editor', '_blank');
  };
  /* 大画面は Fullscreen API を使わず、ブラウザ表示領域いっぱいに広げるだけ。
     Esc でも小画面に戻る。選択は設定として保存する。 */
  function fitStage() {
    /* 互換モードの元ページ（阿部寛HP等）では aspect-ratio / dvh が
       効かずステージ枠が潰れるため、JSでpx指定する */
    var wrap = $('sct-stagewrap');
    if (!wrap) return;
    var vw = window.innerWidth || 960, vh = window.innerHeight || 720;
    var w;
    if (settings.large) w = Math.min(vw * 0.99, (vh - 52) * 4 / 3);
    else w = Math.min(640, vw * 0.94, (vh - 205) * 4 / 3);
    w = Math.max(240, Math.floor(w));
    wrap.style.width = w + 'px';
    stageEl.style.height = Math.floor(w * 3 / 4) + 'px';
  }
  var fitTimer = null;
  window.addEventListener('resize', function () {
    if (fitTimer) clearTimeout(fitTimer);
    fitTimer = setTimeout(fitStage, 120);
  });
  function applyLarge() {
    root.classList.toggle('sct-large', !!settings.large);
    fitStage();
    /* 外枠だけ伸びてcanvasが追従しないと、マウス座標がステージ外まで
       伸びて射程拡張になる。切替後に必ず再レイアウトしてcanvasを
       ステージ枠いっぱいに合わせる。 */
    if (typeof sc !== 'undefined' && sc && typeof sc.relayout === 'function') {
      requestAnimationFrame(function () { try { sc.relayout(); } catch (e) { /* 無視 */ } });
    }
  }
  applyLarge();
  /* 窓リサイズ時の再レイアウトは scaffolding 自身が window resize で行う。
     ここで重ねて呼ぶと canvas 再確保が二重になるので呼ばない。 */
  $('sct-fullscreen').onclick = function () {
    settings.large = !settings.large;
    saveSettings(settings);
    applyLarge();
  };
  /* 音量バー: audioEngine のマスターゲイン（inputNode）を直接絞る。
     エンジン生成前でも値は保存され、開始時に applyRuntimeSettings で反映される。 */
  function applyVolume() {
    var v = Math.min(100, Math.max(0, Number(settings.volume)));
    if (!isFinite(v)) v = 100;
    settings.volume = v;
    if (Number($('sct-volume').value) !== v) $('sct-volume').value = v;
    if ($('sct-volval').textContent !== v + '%') $('sct-volval').textContent = v + '%';
    var muteIcon = v > 0 ? '🔊' : '🔇';
    if ($('sct-mute').textContent !== muteIcon) $('sct-mute').textContent = muteIcon;
    try {
      var ae = sc && sc.vm && sc.vm.runtime && sc.vm.runtime.audioEngine;
      if (ae && ae.inputNode && ae.inputNode.gain) {
        ae.inputNode.gain.setTargetAtTime(v / 100, ae.audioContext.currentTime, 0.02);
      }
    } catch (e) { /* 音声未初期化でも続行 */ }
  }
  $('sct-volume').addEventListener('input', function () {
    settings.volume = Number(this.value);
    saveSettings(settings);
    applyVolume();
  });
  applyVolume();
  /* テーマ: ダーク/ライト＋テーマ色（プリセット＋自由色）。即時反映・保存。 */
  var ACCENTS = ['#ff4c4c', '#4c97ff', '#4cbf56', '#9966ff', '#ff8c1a', '#575e75'];
  function applyTheme() {
    root.classList.toggle('sct-dark', settings.theme === 'dark');
    root.style.setProperty('--sct-accent', settings.accent);
    var icon = settings.theme === 'dark' ? '☀️' : '🌙';
    if (themeBtn.textContent !== icon) themeBtn.textContent = icon;
    fpsEl.style.display = settings.showFps ? '' : 'none';
    applyFpsMeter();
  }
  /* 軽量モード（既定オン）: プレイ中の実負荷だけを削る。元ページ描画停止、
     FPS更新間引き、内部解像度上限（renderer.resize側で適用）。見た目は削らない。 */
  function applyLite() {
    hostHideStyle.disabled = !settings.lite;
    if (settings.lite) {
      /* 元ページの動画/音声も止める（再開はしない。戻るときは再読み込み前提） */
      Array.prototype.forEach.call(document.querySelectorAll('video,audio'), function (m) {
        try { if (!root.contains(m) && !m.paused) m.pause(); } catch (e) { /* 無視 */ }
      });
    }
    if (sc && typeof sc.relayout === 'function') { try { sc.relayout(); } catch (e) { /* 無視 */ } }
  }
  ACCENTS.forEach(function (c) {
    var b = document.createElement('button');
    b.className = 'sct-swatch'; b.style.background = c;
    b.setAttribute('data-color', c); b.title = c;
    b.onclick = function () {
      settings.accent = c; saveSettings(settings); applyTheme(); syncModalFromSettings();
    };
    $('sct-swatches').appendChild(b);
  });
  $('sct-themebtn').onclick = function () {
    settings.theme = settings.theme === 'dark' ? 'light' : 'dark';
    saveSettings(settings); applyTheme();
  };
  $('sct-set-lite').addEventListener('change', function () {
    settings.lite = this.checked;
    saveSettings(settings); applyLite();
  });
  $('sct-set-dark').addEventListener('change', function () {
    settings.theme = this.checked ? 'dark' : 'light';
    saveSettings(settings); applyTheme();
  });
  $('sct-set-accent').addEventListener('input', function () {
    settings.accent = this.value; saveSettings(settings); applyTheme();
  });
  $('sct-set-showfps').addEventListener('change', function () {
    settings.showFps = this.checked; saveSettings(settings); applyTheme();
  });
  applyTheme();
  applyLite();

  /* ミュート切替（直前の音量を覚える） */
  var prevVolume = null;
  $('sct-mute').onclick = function () {
    if (Number(settings.volume) > 0) { prevVolume = Number(settings.volume); settings.volume = 0; }
    else { settings.volume = prevVolume || 100; }
    saveSettings(settings); applyVolume();
    $('sct-mute').textContent = Number(settings.volume) > 0 ? '🔊' : '🔇';
  };

  /* FPS表示: 自前rAFループは回さず、renderer.draw の呼び出し回数を数えて
     1秒ごとに表示する（表示OFF時はタイマーも止める）。
     fpsRaf等はapplyThemeの初回呼び出しで先に使われるため、ここで初期化し直さない */
  fpsRaf = fpsRaf || 0; fpsFrames = fpsFrames || 0; fpsLast = fpsLast || 0;
  function applyFpsMeter() {
    if (settings.showFps && !fpsRaf) {
      fpsFrames = 0; fpsLast = performance.now();
      fpsRaf = setInterval(function () {
        var now = performance.now();
        var text = Math.round(fpsFrames * 1000 / Math.max(1, now - fpsLast)) + ' FPS';
        if (fpsEl.textContent !== text) fpsEl.textContent = text;
        fpsFrames = 0; fpsLast = now;
      }, 1000);
    } else if (!settings.showFps && fpsRaf) {
      clearInterval(fpsRaf);
      fpsRaf = 0;
    }
  }

  /* スクリーンショット: ステージcanvasをPNG保存 */
  $('sct-shot').onclick = function () {
    var canvas = $('sct-stage').querySelector('canvas');
    if (!canvas) { setStatus('まだステージがありません（開始してから押してください）'); return; }
    try {
      var a = document.createElement('a');
      a.href = canvas.toDataURL('image/png');
      a.download = 'sct-' + settings.pid + '-' + Date.now() + '.png';
      a.click();
      setStatus('スクリーンショットを保存しました');
    } catch (e) { setStatus('スクリーンショット保存に失敗: ' + e.message); }
  };
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && $('sct-popup-bg').style.display === 'flex') { closePopup(); return; }
    if (e.key === 'Escape' && modalBg.style.display === 'flex') { closeModal(); return; }
    if (e.key === 'Escape' && $('sct-info-bg').style.display === 'flex') { $('sct-info-bg').style.display = 'none'; return; }
    if (e.key === 'Escape' && settings.large) {
      settings.large = false;
      saveSettings(settings);
      applyLarge();
    }
  });

  /* ---------- プロジェクト情報層 ---------- */
  var projectMeta = null;
  function fillInfo() {
    var m = projectMeta || {};
    $('sct-info-title').textContent = m.title || ('プロジェクト ' + settings.pid);
    $('sct-info-author').textContent = m.author ? ('作者: ' + m.author) : '';
    $('sct-info-instructions').textContent = m.instructions || '（記載なし）';
    $('sct-info-description').textContent = m.description || '（記載なし）';
    var thumb = $('sct-info-thumb');
    if (m.image) { thumb.src = m.image; thumb.style.display = 'block'; }
    else thumb.style.display = 'none';
    $('sct-info-scratch').href = 'https://scratch.mit.edu/projects/' + encodeURIComponent(settings.pid) + '/';
  }
  function applyMeta(meta) {
    if (!meta) return;
    projectMeta = {
      title: meta.title || '',
      author: (meta.author && meta.author.username) || '',
      image: meta.image || '',
      instructions: meta.instructions || '',
      description: meta.description || ''
    };
    if (projectMeta.title) {
      $('sct-title').textContent = projectMeta.title;
      if (startBtn.style.display !== 'none') overlayTitle.textContent = projectMeta.title;
    }
    $('sct-overlay-author').textContent = projectMeta.author ? ('作者: ' + projectMeta.author) : '';
    var bg = $('sct-overlay-bg');
    if (projectMeta.image) {
      bg.style.backgroundImage = 'url("' + projectMeta.image.replace(/"/g, '%22') + '")';
      bg.style.display = 'block';
    } else {
      bg.style.backgroundImage = '';
      bg.style.display = 'none';
    }
  }
  async function fetchMeta(pid) {
    var urls = [
      'https://trampoline.turbowarp.org/api/projects/' + pid,
      'https://api.scratch.mit.edu/projects/' + pid
    ];
    for (var i = 0; i < urls.length; i++) {
      try {
        var res = await fetch(urls[i]);
        if (res.ok) return await res.json();
      } catch (e) { /* 次の候補へ */ }
    }
    return null;
  }
  function refreshMeta(pid) {
    fetchMeta(pid).then(function (meta) {
      if (settings.pid === pid) applyMeta(meta); /* 取得中にIDが変わったら捨てる */
    }).catch(function () {});
  }
  /* 起動直後に情報だけ先取り（失敗しても続行） */
  refreshMeta(settings.pid);

  /* ---------- 一時停止 / 再開 ---------- */
  var paused = false;
  function setPausedUI() {
    pauseBtn.innerHTML = paused ? resumeSvg() : pauseSvg();
    pauseBtn.title = paused ? '再開' : '一時停止';
  }
  function resumeRuntime() {
    if (!paused) return true;
    try {
      var rt = sc.vm.runtime;
      if (rt.ioDevices && rt.ioDevices.clock && rt.ioDevices.clock.resume) rt.ioDevices.clock.resume();
      rt.start();
      paused = false; setPausedUI();
      return true;
    } catch (e) {
      setStatus('再開に失敗: ' + e.message);
      return false;
    }
  }
  /* 公式アドオン互換: Alt+X で一時停止/再開 */
  document.addEventListener('keydown', function (e) {
    if (!e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key !== 'x' && e.key !== 'X') return;
    var t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT')) return;
    e.preventDefault();
    if (!pauseBtn.disabled) pauseBtn.click();
  });
  pauseBtn.onclick = function () {
    if (!sc || !sc.vm || !sc.vm.runtime) { setStatus('まだ開始していません'); return; }
    if (paused) {
      if (resumeRuntime()) setStatus('再開しました');
      return;
    }
    try {
      var rt = sc.vm.runtime;
      if (typeof rt.quit !== 'function') throw new Error('runtime.quit がありません');
      rt.quit();
      if (rt.ioDevices && rt.ioDevices.clock && rt.ioDevices.clock.pause) rt.ioDevices.clock.pause();
      paused = true; setPausedUI();
      setStatus('一時停止中');
    } catch (e) {
      setStatus('一時停止に失敗: ' + e.message);
    }
  };

  /* ---------- .sb3 ダウンロード ---------- */
  $('sct-info-sb3').onclick = async function () {
    if (!sc || !sc.vm || typeof sc.vm.saveProjectSb3 !== 'function') {
      setStatus('.sb3保存は開始してから使えます');
      return;
    }
    var btn = this;
    btn.disabled = true;
    setStatus('.sb3を生成中…');
    try {
      var blob = await sc.vm.saveProjectSb3();
      var name = ((projectMeta && projectMeta.title) || settings.pid).replace(/[\\/:*?"<>|]/g, '_').trim() || settings.pid;
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = name + '.sb3';
      a.click();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 5000);
      setStatus('.sb3を保存しました');
    } catch (e) {
      setStatus('.sb3保存に失敗: ' + e.message);
    } finally {
      btn.disabled = false;
    }
  };

  /* ---------- scaffolding 読み込み（unpkg → jsDelivr） ---------- */
  function loadScript(url, timeoutMs) {
    return new Promise(function (resolve, reject) {
      var done = false;
      var script = document.createElement('script');
      var timer = setTimeout(function () {
        if (!done) { done = true; script.remove(); reject(new Error('timeout')); }
      }, timeoutMs);
      script.onload = function () { if (!done) { done = true; clearTimeout(timer); resolve(); } };
      script.onerror = function () { if (!done) { done = true; clearTimeout(timer); reject(new Error('load error')); } };
      script.src = url;
      (document.head || document.documentElement).appendChild(script);
    });
  }
  async function loadScaffolding() {
    if (typeof window.Scaffolding !== 'undefined') return;
    var errors = [];
    for (var i = 0; i < SCAFFOLDING_URLS.length; i++) {
      try {
        await loadScript(SCAFFOLDING_URLS[i], 15000);
        if (typeof window.Scaffolding !== 'undefined') return;
        errors.push(SCAFFOLDING_URLS[i] + ': 読み込めたがScaffoldingが無い');
      } catch (e) {
        errors.push(SCAFFOLDING_URLS[i] + ': ' + e.message);
      }
    }
    throw new Error('エンジン読み込み失敗\n' + errors.join('\n'));
  }

  /* ---------- プロジェクト取得（player.html と同じ方式） ---------- */
  async function fetchProject(pid) {
    var token = null, title = '';
    var metaUrls = [
      'https://trampoline.turbowarp.org/api/projects/' + pid,
      'https://api.scratch.mit.edu/projects/' + pid
    ];
    for (var i = 0; i < metaUrls.length && !token; i++) {
      try {
        var metaRes = await fetch(metaUrls[i]);
        if (metaRes.ok) {
          var meta = await metaRes.json();
          token = meta.project_token || null;
          if (meta.title) title = meta.title;
          applyMeta(meta);
        }
      } catch (e) { /* 次の候補へ */ }
    }
    if (!token) throw new Error('project_tokenを取得できませんでした（非公開・存在しない・通信ブロックの可能性）');
    var url = 'https://projects.scratch.mit.edu/' + pid + '?token=' + encodeURIComponent(token);
    var projectRes = await fetch(url);
    if (!projectRes.ok) throw new Error('プロジェクト取得失敗 HTTP ' + projectRes.status);
    var data = await projectRes.arrayBuffer();
    var head = new TextDecoder().decode(data.slice(0, 16)).trimStart();
    if (head.charAt(0) === '<') throw new Error('プロジェクトの代わりにXML/HTMLが返りました（token期限切れ・取得拒否の可能性）');
    return { data: data, title: title };
  }

  function cloudUrl() {
    if (settings.cloud === 'custom') return settings.customUrl.trim();
    return CLOUD_TW;
  }

  /* ---------- 実行 ---------- */
  var sc = null, running = false, projectLoaded = false, currentCloud = null;
  var pendingRestart = false; /* 読み込み中にIDが変わったら完了後に読み直す */

  var lastRuntimeKey = null;
  function applyRuntimeSettings() {
    $('sct-turbo-ind').style.display = settings.turbo ? '' : 'none';
    if (!sc) return;
    /* 同じ値の再適用はしない（setCompilerOptionsは全キャッシュ破棄＝
       再コンパイルのヒッチになるため、変わった時だけ呼ぶ） */
    var key = [settings.fps, settings.interpolation, settings.turbo, settings.compiler,
      settings.warpTimer, settings.infiniteClones, settings.miscLimits, settings.fencing,
      settings.hqpen].join('|');
    if (key === lastRuntimeKey) { applyVolume(); return; }
    lastRuntimeKey = key;
    try { sc.vm.setFramerate(Number(settings.fps) || 30); } catch (e) { /* 未対応でも続行 */ }
    try { sc.vm.setInterpolation(!!settings.interpolation); } catch (e) { /* 同上 */ }
    try { sc.vm.setTurboMode(!!settings.turbo); } catch (e) { /* 同上 */ }
    try { sc.vm.setCompilerOptions({ enabled: !!settings.compiler, warpTimer: !!settings.warpTimer }); } catch (e) { /* 同上 */ }
    try {
      sc.vm.setRuntimeOptions({
        maxClones: settings.infiniteClones ? Infinity : 300,
        miscLimits: !!settings.miscLimits,
        fencing: !!settings.fencing
      });
    } catch (e) { /* 同上 */ }
    try {
      if (sc.renderer && sc.renderer.setUseHighQualityRender) {
        sc.renderer.setUseHighQualityRender(!!settings.hqpen);
      }
    } catch (e) { /* 同上 */ }
    applyVolume();
  }

  async function start() {
    if (running) return;
    if (!/^\d+$/.test(settings.pid)) { setStatus('プロジェクトIDが不正です'); openModal(); return; }
    if (!/^[A-Za-z0-9_-]{1,20}$/.test(settings.username)) {
      setStatus('ユーザー名は英数字・-・_ のみ、20文字以内で入れてください');
      openModal(); return;
    }
    if (settings.cloud === 'custom' && !/^wss?:\/\//.test(settings.customUrl.trim())) {
      setStatus('カスタムURLは wss:// から始めてください');
      openModal(); return;
    }
    running = true;
    startBtn.disabled = true;
    try {
      showOverlay('エンジン読み込み中…', 'TurboWarp scaffolding をCDNから読み込んでいます。', false);
      setStatus('エンジン読み込み中…');
      await loadScaffolding();

      showOverlay('プロジェクト取得中…', 'プロジェクトID ' + settings.pid + ' を取得しています。', false);
      setStatus('プロジェクト取得中…');
      var proj = await fetchProject(settings.pid);
      if (proj.title) $('sct-title').textContent = proj.title;

      if (sc) {
        try { sc.vm.stopAll(); } catch (e) { /* 無視 */ }
        /* 旧VMのフレームループを止める（止めないと再読み込みのたびに
           空回りするランタイムが積み重なってラグになる） */
        try { sc.vm.quit(); } catch (e) { /* 無視 */ }
        lastRuntimeKey = null;
        var old = $('sct-stage').querySelectorAll(':scope > *:not(#sct-overlay)');
        Array.prototype.forEach.call(old, function (el) { el.remove(); });
      }
      sc = new window.Scaffolding.Scaffolding();
      sc.width = 480; sc.height = 360; sc.resizeMode = 'preserve-ratio';
      sc.editableLists = false; sc.shouldConnectPeripherals = false;
      sc.setup();
      /* 軽量モードの内部解像度上限: renderer.resizeは表示サイズ×DPRで
         canvasを作るため、大画面×高DPRでは巨大canvasになり塗り面積で
         ラグる。軽量時は canvas幅960px・実効DPR1.25 を上限に縮小して
         渡す（見た目はCSSで引き伸ばし）。同じ寸法の再指定は素通ししない。
         変数モニター用overlayの寸法は元の表示サイズに戻してずれを防ぐ。 */
      if (sc.renderer && typeof sc.renderer.resize === 'function') {
        var origResize = sc.renderer.resize.bind(sc.renderer);
        var lastResizeKey = null;
        sc.renderer.resize = function (w, h) {
          var tw = w, th = h;
          if (settings.lite) {
            var dpr = window.devicePixelRatio || 1;
            var scale = Math.min(1, 960 / Math.max(1, w * dpr), 1.25 / dpr);
            tw = Math.max(1, Math.round(w * scale));
            th = Math.max(1, Math.round(h * scale));
          }
          var rkey = tw + 'x' + th + '|' + (settings.lite ? 1 : 0);
          if (rkey === lastResizeKey) return;
          lastResizeKey = rkey;
          origResize(tw, th);
          if (settings.lite && (tw !== w || th !== h)) {
            try {
              var oc = sc.renderer.overlayContainer;
              if (oc) { oc.style.width = w + 'px'; oc.style.height = h + 'px'; }
            } catch (e) { /* 無視 */ }
          }
        };
      }
      /* FPS計測用に draw 回数を数える（自前rAFは回さない） */
      if (sc.renderer && typeof sc.renderer.draw === 'function' && !sc.renderer.__sctDrawCounted) {
        var origDraw = sc.renderer.draw.bind(sc.renderer);
        sc.renderer.__sctDrawCounted = true;
        sc.renderer.draw = function () { fpsFrames++; return origDraw(); };
      }
      sc.appendTo(stageEl);
      var AT = sc.storage.AssetType;
      sc.storage.addWebStore([AT.ImageVector, AT.ImageBitmap, AT.Sound],
        function (a) { return 'https://assets.scratch.mit.edu/internalapi/asset/' + a.assetId + '.' + a.dataFormat + '/get/'; });
      sc.setUsername(settings.username);

      var cloud = new window.Scaffolding.CloudVariables.WebSocketProvider(cloudUrl(), settings.pid);
      var origOpen = cloud.onopen.bind(cloud);
      var origClose = cloud.onclose.bind(cloud);
      var origError = cloud.onerror.bind(cloud);
      setCloud('wait', 'クラウド接続中…');
      cloud.onopen = function () { setCloud('ok', 'クラウド接続OK'); origOpen(); };
      cloud.onerror = function (e) { setCloud('err', 'クラウド接続エラー'); origError(e); };
      cloud.onclose = function (e) {
        setCloud('err', 'クラウド切断 code=' + (e ? e.code : '?'));
        origClose(e);
      };
      currentCloud = cloud;
      sc.addCloudProvider(cloud);

      /* コンパイラ/FPS等はプロジェクト読み込み前に適用する（公式と同じ順序。
         読み込み後だと初回スレッドが旧設定でコンパイルされ得る） */
      applyRuntimeSettings();
      showOverlay('読み込み中…', 'プロジェクトを展開しています。', false);
      setStatus('読み込み中…');
      await sc.loadProject(proj.data);
      projectLoaded = true;
      applyRuntimeSettings();
      sc.start();
      hideOverlay();
      flagBtn.disabled = false;
      stopBtn.disabled = false;
      pauseBtn.disabled = false;
      paused = false; setPausedUI();
      flagBtn.onclick = function (e) {
        /* 公式アドオン互換: Ctrl/Cmd+旗クリックでミュート切替 */
        if (e && (e.ctrlKey || e.metaKey)) { $('sct-mute').click(); return; }
        resumeRuntime(); sc.vm.greenFlag(); applyVolume();
      };
      stopBtn.onclick = function () { resumeRuntime(); sc.vm.stopAll(); };
      setStatus('開始（クラウド接続待ち）');
    } catch (e) {
      projectLoaded = false;
      /* 失敗したVMのボタンが有効なまま残らないようにする */
      flagBtn.disabled = true; stopBtn.disabled = true; pauseBtn.disabled = true;
      paused = false; setPausedUI();
      var msg = e && e.message ? e.message : String(e);
      showOverlay('読み込みに失敗しました',
        msg.replace(/\n/g, '<br>') +
        '<br><br>このサイトのセキュリティ設定（CSP）で外部読み込みが止められている可能性があります。' +
        'その場合は別のページ（緩いサイト）を開いて、そこでブックマークを押してください。', true);
      setStatus('失敗: ' + msg.split('\n')[0]);
      setCloud('err', 'クラウド未接続');
    } finally {
      running = false;
      startBtn.disabled = false;
      if (pendingRestart) { pendingRestart = false; start(); }
    }
  }

  /* クラウドだけ再接続（プロジェクト再読み込みなし）。
     scaffoldingのWebSocketProviderは cloudHosts 差し替え＋closeAndReconnect() で
     再接続でき、ユーザー名は manager.getUsername() 経由でhandshakeに乗る。 */
  function reconnectCloud() {
    if (!sc || !currentCloud || typeof currentCloud.closeAndReconnect !== 'function') {
      setStatus('クラウド設定は次回開始時に反映されます');
      return;
    }
    try {
      sc.setUsername(settings.username);
      currentCloud.cloudHosts = [cloudUrl()];
      currentCloud.attemptedConnections = 0;
      setCloud('wait', 'クラウド再接続中…');
      currentCloud.closeAndReconnect();
      setStatus('クラウドだけ再接続しました（プロジェクトはそのまま）');
    } catch (e) {
      setStatus('クラウド再接続に失敗: ' + e.message + '（次回開始時に反映されます）');
    }
  }

  startBtn.onclick = start;
  $('sct-apply').onclick = function () {
    var newPid = $('sct-set-pid').value.trim();
    var newUsername = $('sct-set-username').value.trim();
    var newCloud = $('sct-set-cloud').value;
    var newCustom = $('sct-set-custom').value.trim();
    if (!/^\d+$/.test(newPid)) { setStatus('プロジェクトIDが不正です'); return; }
    if (!/^[A-Za-z0-9_-]{1,20}$/.test(newUsername)) {
      setStatus('ユーザー名は英数字・-・_ のみ、20文字以内で入れてください'); return;
    }
    if (newCloud === 'custom' && !/^wss?:\/\//.test(newCustom)) {
      setStatus('カスタムURLは wss:// から始めてください'); return;
    }
    var pidChanged = newPid !== settings.pid;
    /* TurboWarp公式互換: 実行中はユーザー名を変更できない */
    var usernameLocked = projectLoaded && !pidChanged && newUsername !== settings.username;
    if (usernameLocked) newUsername = settings.username;
    var cloudChanged = newCloud !== settings.cloud || newCustom !== settings.customUrl ||
      newUsername !== settings.username;
    settings.fps = Math.min(250, Math.max(1, Number($('sct-set-fps').value) || 30));
    settings.interpolation = $('sct-set-interp').checked;
    settings.turbo = $('sct-set-turbo').checked;
    settings.hqpen = $('sct-set-hqpen').checked;
    settings.pid = newPid;
    settings.username = newUsername;
    settings.cloud = newCloud;
    settings.customUrl = newCustom;
    settings.compiler = $('sct-set-compiler').checked;
    settings.warpTimer = $('sct-set-warptimer').checked;
    settings.infiniteClones = $('sct-set-infclones').checked;
    settings.miscLimits = $('sct-set-misclimits').checked;
    settings.fencing = $('sct-set-fencing').checked;
    settings.lite = $('sct-set-lite').checked;
    saveSettings(settings);
    applyLite();
    applyRuntimeSettings();
    closeModal();
    if (pidChanged) {
      /* 再読み込みはプロジェクトID変更時だけ */
      $('sct-title').textContent = 'プロジェクト ' + settings.pid;
      projectMeta = null;
      refreshMeta(settings.pid);
      if (running) {
        pendingRestart = true;
        setStatus('読み込み完了後に新しいプロジェクトIDで読み直します');
      } else if (projectLoaded || sc) {
        projectLoaded = false;
        start();
      } else {
        overlayTitle.textContent = '読み込み準備完了';
        overlaySub.textContent = 'プロジェクトID ' + settings.pid + ' / ユーザー名 ' + settings.username + '。設定は上の「設定」から変更できます。';
        setStatus('プロジェクトIDを変更しました（開始ボタンで読み込み）');
      }
      return;
    }
    if (!projectLoaded) {
      overlaySub.textContent = 'プロジェクトID ' + settings.pid + ' / ユーザー名 ' + settings.username + '。設定は上の「設定」から変更できます。';
      setStatus('設定を保存しました（開始時に反映されます）');
      return;
    }
    if (cloudChanged) reconnectCloud();
    else setStatus('設定を反映しました（再読み込みなし）');
    if (usernameLocked) {
      $('sct-set-username').value = settings.username;
      showPopup('ユーザー名をプロジェクトの実行中に変えることはできません。');
    }
  };
  $('sct-reset').onclick = function () {
    var pid = settings.pid, username = settings.username;
    var prevCloud = settings.cloud, prevCustom = settings.customUrl;
    for (var k in DEFAULT_SETTINGS) settings[k] = DEFAULT_SETTINGS[k];
    settings.pid = pid; settings.username = username;
    settings.migCompilerOff = true; settings.migLimitsOff = true; settings.migCompilerOn2 = true; settings.migFps30 = true;
    saveSettings(settings);
    applyTheme(); applyLarge(); applyVolume(); applyRuntimeSettings(); applyLite();
    syncModalFromSettings();
    if (projectLoaded && (settings.cloud !== prevCloud || settings.customUrl !== prevCustom)) {
      reconnectCloud();
    } else {
      setStatus('設定をデフォルトに戻しました（プロジェクトIDとユーザー名は保持）');
    }
  };
})();
