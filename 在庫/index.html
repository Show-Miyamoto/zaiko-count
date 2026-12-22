<!DOCTYPE html>
<html>
<head>
  <base target="_top">
  <meta charset="utf-8">
  <style>
    body { font-family: sans-serif; margin: 16px; max-width: 480px; color: #222; }
    h1 { font-size: 20px; margin: 0 0 8px; }
    h2 { font-size: 16px; margin: 16px 0 4px; border-top: 1px solid #eee; padding-top: 12px; }
    label { display: block; font-size: 13px; color: #555; margin-top: 8px; }
    .card { border: 1px solid #ccc; border-radius: 8px; padding: 12px 16px; margin: 12px 0; }
    .name { font-size: 20px; font-weight: bold; }
    .sub { font-size: 13px; color: #555; }
    .qty { font-size: 40px; font-weight: bold; }
    input { font-size: 18px; padding: 8px; width: 100%; box-sizing: border-box; }
    .row { display: flex; gap: 8px; margin-top: 8px; }
    button { flex: 1; font-size: 18px; padding: 12px; border: none; border-radius: 6px; color: #fff; }
    .in { background: #1a73e8; } .out { background: #d93025; }
    .adjust { background: #e37400; } .search { background: #555; flex: 0 0 90px; }
    button:disabled { opacity: .5; }
    #msg { margin-top: 12px; font-weight: bold; min-height: 1.5em; }
    .ok { color: #188038; } .err { color: #d93025; }
  </style>
</head>
<body>
  <h1>在庫照合</h1>

  <!-- QRから渡されたID（テンプレートで自動エスケープされる） -->
  <input type="hidden" id="initId" value="<?= id ?>">

  <div class="card">
    <label for="operator">担当者名（この端末に保存されます）</label>
    <input id="operator" maxlength="50" placeholder="例: 山田">

    <label for="idInput">商品ID</label>
    <div class="row">
      <input id="idInput" placeholder="例: A001" autocapitalize="characters">
      <button class="search" onclick="load()">照合</button>
    </div>
  </div>

  <div id="item" class="card" hidden>
    <div class="name" id="name"></div>
    <div class="sub">ID: <span id="itemId"></span>　場所: <span id="place"></span></div>
    <div class="sub">最終更新: <span id="updated"></span></div>
    <label>在庫数</label>
    <div class="qty" id="qty"></div>

    <label for="memo">メモ（任意）</label>
    <input id="memo" maxlength="200" placeholder="例: 〇〇社へ出荷">

    <h2>入庫・出庫</h2>
    <label for="amount">数量</label>
    <input id="amount" type="number" min="1" step="1" value="1" inputmode="numeric">
    <div class="row">
      <button class="in" onclick="move('入庫')">入庫</button>
      <button class="out" onclick="move('出庫')">出庫</button>
    </div>

    <h2>棚卸し調整</h2>
    <label for="actual">実際に数えた在庫数</label>
    <input id="actual" type="number" min="0" step="1" inputmode="numeric">
    <div class="row">
      <button class="adjust" onclick="adjust()">実在庫数に合わせる</button>
    </div>
  </div>

  <div id="msg"></div>

  <script>
    const $ = (id) => document.getElementById(id);
    let current = null; // 表示中の商品

    // 担当者名は端末のブラウザに保存（使えない環境では保存しない）
    const store = {
      get(k) { try { return localStorage.getItem(k) || ''; } catch (e) { return ''; } },
      set(k, v) { try { localStorage.setItem(k, v); } catch (e) {} },
    };
    $('operator').value = store.get('operator');
    $('operator').addEventListener('change', () => store.set('operator', $('operator').value.trim()));

    // google.script.run を Promise で扱う
    function call(fn, ...args) {
      return new Promise((resolve, reject) => {
        google.script.run.withSuccessHandler(resolve).withFailureHandler(reject)[fn](...args);
      });
    }

    function setMsg(text, ok) {
      $('msg').textContent = text;
      $('msg').className = ok ? 'ok' : 'err';
    }

    function setBusy(busy) {
      document.querySelectorAll('button').forEach((b) => (b.disabled = busy));
    }

    function render(item) {
      current = item;
      if (!item) {
        $('item').hidden = true;
        return;
      }
      $('name').textContent = item.name;
      $('itemId').textContent = item.id;
      $('place').textContent = item.place || '-';
      $('updated').textContent = item.updated || '-';
      $('qty').textContent = item.qty;
      $('actual').value = '';
      $('item').hidden = false;
    }

    function operator() {
      const v = $('operator').value.trim();
      if (!v) throw new Error('担当者名を入力してください');
      store.set('operator', v);
      return v;
    }

    async function run(task) {
      setBusy(true);
      try {
        await task();
      } catch (e) {
        setMsg(e.message || String(e), false);
      } finally {
        setBusy(false);
      }
    }

    function load() {
      const id = $('idInput').value.trim();
      if (!id) return;
      setMsg('', true);
      run(async () => {
        const item = await call('getItem', id);
        render(item);
        if (!item) setMsg('該当する商品がありません: ' + id, false);
      });
    }

    function move(op) {
      run(async () => {
        const n = Number($('amount').value);
        if (!Number.isInteger(n) || n <= 0) throw new Error('数量は1以上の整数で入力してください');
        const who = operator();
        if (!confirm(`${current.name}\n${op}：${n} 個でよろしいですか？`)) return;
        const fn = op === '入庫' ? 'stockIn' : 'stockOut';
        const item = await call(fn, current.id, n, who, $('memo').value);
        render(item);
        $('memo').value = '';
        setMsg(`${op}しました（${n}個） 在庫 ${item.qty}`, true);
      });
    }

    function adjust() {
      run(async () => {
        const raw = $('actual').value;
        const n = Number(raw);
        if (raw === '' || !Number.isInteger(n) || n < 0) throw new Error('実在庫数は0以上の整数で入力してください');
        const who = operator();
        const diff = n - current.qty;
        const sign = diff > 0 ? '+' : '';
        if (!confirm(`${current.name}\n在庫数を ${current.qty} → ${n}（${sign}${diff}）に調整します。よろしいですか？`)) return;
        const item = await call('adjustStock', current.id, n, who, $('memo').value);
        render(item);
        $('memo').value = '';
        setMsg(`棚卸し調整しました（${sign}${diff}） 在庫 ${item.qty}`, true);
      });
    }

    $('idInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') load(); });

    // QRから開いた場合は自動で照合
    const initId = $('initId').value;
    if (initId) { $('idInput').value = initId; load(); }
  </script>
</body>
</html>
