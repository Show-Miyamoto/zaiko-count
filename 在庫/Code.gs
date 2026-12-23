/**
 * 在庫管理アプリ（スプレッドシートにバインドした Apps Script）
 *
 *   スマホの標準カメラでQRを読む → …/exec?id=A001 → Webアプリ（Index.html）
 *     → 照合・入庫・出庫・棚卸し調整 → 「履歴」に追記し、「在庫」の在庫数を書き換える
 *
 * 守る前提：「在庫」シートの在庫数は、常に「履歴」シートの変動数の合計と一致する。
 *   在庫数を変える処理は、ロックの中で「最新の在庫数を読む → 履歴に追記 → 在庫数を書き換える」の順に行う。
 *
 * 権限（appsscript.json）は次の3つだけ。外部へデータを送る処理（UrlFetchApp など）はない。
 *   - このスプレッドシートの読み書き（spreadsheets.currentonly）
 *   - メニューとダイアログの表示（script.container.ui）
 *   - 操作した人のメールアドレスの取得（userinfo.email）
 *
 * 外から呼べる関数（名前が _ で終わらないもの）は、次の12個だけにする。テストで固定している。
 *   Webアプリ：doGet、getItem、stockIn、stockOut、adjustStock（組織内のアカウントだけ）
 *   メニュー：onOpen、setupSheets、registerItem、applyAdjustments、openQrPrint、checkStock、recalculateStock
 *            （オーナー本人だけ。Webアプリ経由で呼ばれても拒否する）
 */

// ───────────────────────── 定数 ─────────────────────────

const ZK_SHEET = {
  STOCK: '在庫',
  HISTORY: '履歴',
  VIEW: '在庫一覧',
  ADJUST: '在庫調整',
  CONFIG: '設定',
  ERRORS: 'エラーログ',
};

const ZK_HEAD = {
  [ZK_SHEET.STOCK]: ['ID', '品名', '在庫数', '保管場所', '最終更新'],
  [ZK_SHEET.HISTORY]: ['日時', '商品ID', '品名', '種別', '変動数', '変動後の在庫数', 'アカウント', '入力元', 'メモ'],
  [ZK_SHEET.ADJUST]: ['商品ID', '品名（自動表示）', '操作', '数量／実在庫数', 'メモ', '結果'],
  [ZK_SHEET.ERRORS]: ['日時', '種別', '操作', '商品ID', 'アカウント', '画面に出した内容', '詳細'],
};

/** 「在庫」シートの列 */
const ZK_COL = { ID: 1, NAME: 2, QTY: 3, PLACE: 4, UPDATED: 5 };

/** 列の書式。text は書式なしテキスト（先頭の0が消えたり日付に変わったりしない） */
const ZK_FORMATS = {
  [ZK_SHEET.STOCK]: { text: [1, 2, 4], int: [3], date: [5] },
  [ZK_SHEET.HISTORY]: { text: [2, 3, 4, 7, 8, 9], signed: [5], int: [6], date: [1] },
  [ZK_SHEET.ADJUST]: { text: [1, 3, 5, 6], int: [4] },
  [ZK_SHEET.ERRORS]: { text: [2, 3, 4, 5, 6, 7], date: [1] },
};

/** 履歴の「種別」 */
const ZK_OP = { INIT: '初期登録', IN: '入庫', OUT: '出庫', ADJUST: '棚卸し調整' };

/** 履歴の「入力元」 */
const ZK_SOURCE = { PHONE: 'スマホ', SHEET: '在庫調整シート', REGISTER: '商品登録' };

/** エラーの種別（エラーログの「種別」） */
const ZK_KIND = { INPUT: '入力', BUSY: '混雑', AUTH: '権限', SYSTEM: 'システム' };

/** 1回の数量・実在庫数・初期在庫数の上限。入庫で在庫数がこれを超えることもできない */
const ZK_MAX_QTY = 99;
const ZK_MAX_MEMO = 200;
const ZK_MAX_TEXT = 100; // 品名・保管場所
const ZK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const ZK_URL_PATTERN = /^https:\/\/script\.google\.com\/(?:a\/macros\/[A-Za-z0-9.-]+\/|macros\/)s\/[A-Za-z0-9_-]+\/exec$/;
const ZK_LOCK_MS = 10000;
const ZK_QR_SIZE_MM = 20;
const ZK_DONE = '反映済み';
const ZK_NG = '要修正：';

/**
 * 利用者とオーナーに見せるエラーメッセージ。ここ以外に書かない。
 * 管理者マニュアルの「エラーメッセージ一覧」と一字一句そろえる（{...} は「〇」と書く）。テストで確かめている。
 */
const ZK_MSG = {
  // スマホの画面に出るもの
  AUTH: 'このアプリを使う権限がありません。会社のアカウントでログインしているか確かめてください。解決しないときは管理者に連絡してください。',
  BUSY: '処理が混み合っています。数秒待ってから、もう一度押してください。',
  SYSTEM: 'エラーが発生しました。時刻と商品IDを控えて、管理者に連絡してください。',
  NETWORK: '通信できなかったか、処理が途中で止まりました。電波の良い場所で「照合」を押して在庫数を確かめてから、必要なら操作し直してください。',
  BAD_ID: '商品IDが正しくありません。半角の英数字と「-」「_」で、32文字以内で入力してください（1文字目は英数字）。',
  NOT_FOUND: '商品ID「{id}」は登録されていません。IDを確かめてください。',
  BAD_QTY: '数量は1から99までの整数で入力してください。',
  BAD_ACTUAL: '実在庫数は0から99までの整数で入力してください。',
  BAD_MEMO: 'メモは200文字以内で入力してください。',
  SHORTAGE: '在庫が足りません（現在 {qty} 個）。数量を確かめてください。実際の数と合わないときは「棚卸し調整」で直してください。',
  OVER_MAX: '入庫すると在庫数が99を超えます（現在 {qty} 個）。数量を確かめてください。',
  // オーナーに出るもの（メニューと「在庫調整」シート）
  OWNER_ONLY: 'この操作は、スプレッドシートのオーナーだけが行えます。',
  SYSTEM_OWNER: 'エラーが発生しました。「エラーログ」シートの最後の行に、詳しい内容を記録しました。',
  NO_SHEET: '「{sheet}」シートがありません。メニューの「在庫管理 → 初期セットアップ（初回のみ）」を実行してください。',
  BAD_STOCK: '「在庫」シートの商品ID「{id}」の在庫数が正しくありません（{value}）。「在庫管理 → 履歴と在庫数を照合」で確かめてください。',
  DUP_ID: '「在庫」シートに商品ID「{id}」が複数あります。重複している行を直してください。',
  DUP_REGISTER: '商品ID「{id}」はすでに登録されています。別のIDにしてください。',
  BAD_NAME: '品名は1文字以上、100文字以内で入力してください。',
  BAD_PLACE: '保管場所は100文字以内で入力してください。',
  BAD_INITIAL: '初期在庫数は0から99までの整数で入力してください。',
  BAD_OP: '操作は「入庫」「出庫」「棚卸し調整」から選んでください。',
  ADJUST_ERRORS: '{count} 行に問題があったため、何も反映しませんでした。「在庫調整」シートの「結果」列を見て直し、もう一度「在庫調整を反映」を実行してください。',
  BAD_URL: '「設定」シートのB1に、WebアプリのURLを貼り付けてください。「https://script.google.com/」で始まり「/exec」で終わるURLです。',
  NO_ITEMS: '商品が登録されていません。「在庫管理 → 商品を登録」で登録してください。',
  QR_SKIPPED: '次の商品IDは形式が正しくないため、QRコードを作れませんでした。「在庫」シートのIDを直してください：{ids}',
};

/** スマホの画面に渡すメッセージ（画面側でも同じ文言を使うため） */
const ZK_PHONE_MSG = ['NETWORK', 'BAD_ID', 'BAD_QTY', 'BAD_ACTUAL'];

const ZK_SAMPLES = [
  { id: 'A001', name: 'ボールペン（黒）', place: '棚A-1', qty: 50 },
  { id: 'A002', name: 'A4コピー用紙', place: '棚B-2', qty: 30 },
  { id: 'A003', name: 'ホッチキス針', place: '棚A-3', qty: 15 },
];

// ───────────────────────── Webアプリ ─────────────────────────

/** QRから開かれる画面。組織外のアカウントには画面を出さない */
function doGet(e) {
  const email = zkActiveEmail_();
  try {
    zkRequireMember_();
  } catch (err) {
    const info = zkClassify_(err, false);
    zkLogError_(info.kind, '画面を開く', zkParamId_(e), email, info.shown, info.detail);
    return zkMessagePage_(info.shown);
  }
  try {
    const t = HtmlService.createTemplateFromFile('Index');
    t.id = zkParamId_(e);
    t.email = email;
    const msg = {};
    ZK_PHONE_MSG.forEach(k => { msg[k] = ZK_MSG[k]; });
    t.msg = JSON.stringify(msg);
    t.max = ZK_MAX_QTY;
    return t.evaluate()
      .setTitle('在庫照合')
      .addMetaTag('viewport', 'width=device-width, initial-scale=1');
  } catch (err) {
    const info = zkClassify_(err, false);
    zkLogError_(info.kind, '画面を開く', zkParamId_(e), email, info.shown, info.detail);
    return zkMessagePage_(info.shown);
  }
}

/** 商品を探す。@return {{ok: true, item: Object} | {ok: false, kind: string, message: string}} */
function getItem(id) {
  return zkApi_('照合', id, () => {
    const key = zkCheckId_(id);
    const item = zkFindItem_(zkReadStock_(), key);
    zkStockQty_(item);
    return { item: zkItemView_(item) };
  });
}

function stockIn(id, quantity, memo) {
  return zkPhoneMove_(ZK_OP.IN, id, quantity, memo);
}

function stockOut(id, quantity, memo) {
  return zkPhoneMove_(ZK_OP.OUT, id, quantity, memo);
}

/** @param {number} actual 実際に数えた在庫数。差分を「棚卸し調整」として履歴に残す */
function adjustStock(id, actual, memo) {
  return zkPhoneMove_(ZK_OP.ADJUST, id, actual, memo);
}

function zkPhoneMove_(op, rawId, rawValue, rawMemo) {
  return zkApi_(op, rawId, email => {
    const id = zkCheckId_(rawId);
    const value = zkCheckValue_(op, rawValue);
    const memo = zkCheckMemo_(rawMemo);
    return zkLocked_(() => {
      const stock = zkReadStock_();
      const plan = zkPlanMoves_(stock, [{ id, op, value, memo }]);
      if (plan.errors.length) throw plan.errors[0].error;
      const now = new Date();
      zkCommitPlans_(stock, plan.plans, email, ZK_SOURCE.PHONE, now);
      const p = plan.plans[0];
      return {
        item: zkItemView_(Object.assign({}, p.item, { qty: p.after, updated: now })),
        change: p.after - p.before,
      };
    });
  });
}

/** 画面から呼ぶ関数の共通処理：アカウントの確認、エラーの受け止めと記録 */
function zkApi_(op, rawId, fn) {
  let email = '';
  try {
    email = zkRequireMember_();
    return Object.assign({ ok: true }, fn(email));
  } catch (e) {
    const info = zkClassify_(e, false);
    zkLogError_(info.kind, op, rawId, email || zkActiveEmail_(), info.shown, info.detail);
    const res = { ok: false, kind: info.kind, message: info.shown };
    if (e && e.zkItem) res.item = e.zkItem;
    return res;
  }
}

function zkParamId_(e) {
  const v = e && e.parameter && e.parameter.id;
  return typeof v === 'string' ? v.slice(0, 64) : '';
}

/** 利用者向けの一文だけを表示するページ（内部情報は入れない） */
function zkMessagePage_(message) {
  return HtmlService
    .createHtmlOutput('<p style="font:16px sans-serif;margin:16px;line-height:1.6">' + zkHtmlEscape_(message) + '</p>')
    .setTitle('在庫照合')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

function zkHtmlEscape_(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

// ───────────────────────── メニュー ─────────────────────────

/** メニューを作る。データには触らない（Webアプリ経由で呼ばれても何も起きない） */
function onOpen() {
  try {
    SpreadsheetApp.getUi()
      .createMenu('在庫管理')
      .addItem('初期セットアップ（初回のみ）', 'setupSheets')
      .addSeparator()
      .addItem('商品を登録', 'registerItem')
      .addItem('在庫調整を反映', 'applyAdjustments')
      .addItem('QRコードを印刷', 'openQrPrint')
      .addSeparator()
      .addItem('履歴と在庫数を照合', 'checkStock')
      .addItem('履歴から在庫数を再計算', 'recalculateStock')
      .addToUi();
  } catch (e) {
    console.warn('[在庫管理] メニューを作れませんでした: ' + (e && e.message ? e.message : e));
  }
}

/** 足りないシートを作り、書式・入力規則・保護を設定し直す。何度実行してもデータは消えない */
function setupSheets() {
  zkMenu_('初期セットアップ', email => {
    const created = zkLocked_(() => zkSetup_(email));
    zkAlert_(created.length
      ? `次のシートを作りました：${created.join('、')}\n\n次に、Webアプリとしてデプロイし、表示されたURLを「設定」シートのB1に貼り付けてください。`
      : 'シートはすべてそろっています。書式・入力規則・保護を設定し直しました。');
  });
}

/** 商品を1件登録する。初期在庫は「初期登録」として履歴に残す */
function registerItem() {
  zkMenu_('商品を登録', email => {
    const ask = (step, text) => zkPrompt_(`商品を登録（${step}/4）`, text);
    const rawId = ask(1, '商品IDを入力してください。\n半角の英数字と「-」「_」で、32文字以内です（例：A004）。');
    if (rawId === null) return;
    const id = zkCheckId_(rawId);
    if (zkReadStock_().byKey.has(id.toUpperCase())) throw zkError_(ZK_KIND.INPUT, zkMsg_('DUP_REGISTER', { id }));
    const rawName = ask(2, '品名を入力してください（100文字まで）。');
    if (rawName === null) return;
    const name = zkCheckText_(rawName, true, ZK_MSG.BAD_NAME);
    const rawPlace = ask(3, '保管場所を入力してください（100文字まで。空欄でもかまいません）。');
    if (rawPlace === null) return;
    const place = zkCheckText_(rawPlace, false, ZK_MSG.BAD_PLACE);
    const rawQty = ask(4, '今ある数（初期在庫数）を入力してください。0から99までです。');
    if (rawQty === null) return;
    const qty = zkCheckCount_(rawQty, 0, ZK_MSG.BAD_INITIAL);
    const summary = `ID：${id}\n品名：${name}\n保管場所：${place || '（なし）'}\n初期在庫数：${qty}`;
    if (!zkConfirm_('商品を登録', `次の内容で登録します。よろしいですか？\n\n${summary}`)) return;
    zkLocked_(() => zkRegister_([{ id, name, place, qty }], email));
    zkAlert_(`登録しました。\n\n${summary}\n\nQRコードは「在庫管理 → QRコードを印刷」から印刷できます。`);
  });
}

/**
 * 「在庫調整」シートの未反映の行を、まとめて反映する。
 * 1行でも問題があれば何も反映せず、問題のある行の「結果」列に理由を書く。
 */
function applyAdjustments() {
  zkMenu_('在庫調整を反映', email => {
    const sheet = zkSheet_(ZK_SHEET.ADJUST);
    const entries = zkReadAdjustments_(sheet);
    if (!entries.length) {
      zkAlert_('反映する行がありません。「在庫調整」シートで、商品ID・操作・数量を入力してください。');
      return;
    }
    const results = new Map();
    const moves = [];
    entries.forEach(en => {
      try {
        moves.push(zkCheckAdjustEntry_(en));
      } catch (e) {
        if (!e || !e.zkKind) throw e;
        results.set(en.row, ZK_NG + e.message);
      }
    });
    if (results.size) {
      zkWriteResults_(sheet, entries, results);
      throw zkError_(ZK_KIND.INPUT, zkMsg_('ADJUST_ERRORS', { count: results.size }));
    }
    const lines = moves.slice(0, 15).map(m => `${m.row}行目：${m.id}　${m.op}　${m.value}`);
    if (moves.length > 15) lines.push(`ほか ${moves.length - 15} 行`);
    if (!zkConfirm_('在庫調整を反映', `${moves.length} 行を反映します。よろしいですか？\n\n${lines.join('\n')}`)) return;

    zkLocked_(() => {
      const stock = zkReadStock_();
      const plan = zkPlanMoves_(stock, moves);
      if (plan.errors.length) {
        plan.errors.forEach(x => results.set(moves[x.index].row, ZK_NG + x.error.message));
        zkWriteResults_(sheet, entries, results);
        throw zkError_(ZK_KIND.INPUT, zkMsg_('ADJUST_ERRORS', { count: plan.errors.length }));
      }
      const now = new Date();
      zkCommitPlans_(stock, plan.plans, email, ZK_SOURCE.SHEET, now);
      const mark = `${ZK_DONE}（${zkFormatTime_(now)}）`;
      moves.forEach(m => results.set(m.row, mark));
      zkWriteResults_(sheet, entries, results);
    });
    zkAlert_(`${moves.length} 行を反映しました。「結果」列に「${ZK_DONE}」と記録しました。`);
  });
}

/** 商品ごとのQRコードを並べた印刷用の画面を開く。QRコードはこのスクリプトの中で作る */
function openQrPrint() {
  zkMenu_('QRコードを印刷', () => {
    const url = zkWebAppUrl_();
    const items = [...zkReadStock_().byKey.values()];
    if (!items.length) throw zkError_(ZK_KIND.INPUT, ZK_MSG.NO_ITEMS);
    // 形式の正しくないIDは、QRを読んでも照合できないので作らない（画面で知らせる）
    const labels = items.filter(it => ZK_ID_PATTERN.test(it.id)).map(it => {
      const qr = zkQrEncode_(url + '?id=' + encodeURIComponent(it.id));
      return { id: it.id, name: it.name, size: qr.size, hex: zkQrToHex_(qr.modules) };
    });
    const t = HtmlService.createTemplateFromFile('QrPrint');
    const skipped = items.filter(it => !ZK_ID_PATTERN.test(it.id)).map(it => zkClip_(it.id, 40));
    t.labels = JSON.stringify(labels);
    t.warning = skipped.length ? zkMsg_('QR_SKIPPED', { ids: skipped.join('、') }) : '';
    t.sizeMm = ZK_QR_SIZE_MM;
    SpreadsheetApp.getUi().showModalDialog(t.evaluate().setWidth(900).setHeight(650), 'QRコードを印刷');
  });
}

/** 在庫数と履歴の合計を比べて報告する。何も変更しない */
function checkStock() {
  zkMenu_('履歴と在庫数を照合', () => {
    const r = zkCompare_();
    if (!r.fixes.length && !r.problems.length) {
      zkAlert_(`在庫数と履歴は一致しています（${r.count} 件）。`);
      return;
    }
    const lines = r.fixes.map(zkFixLine_).concat(r.problems);
    zkAlert_(`${lines.length} 件の問題があります。何も変更していません。\n\n${zkList_(lines)}` +
      (r.fixes.length ? '\n\n履歴が正しい場合は「在庫管理 → 履歴から在庫数を再計算」で直せます。' : ''));
  });
}

/** 在庫数を、履歴の合計に合わせて書き直す */
function recalculateStock() {
  zkMenu_('履歴から在庫数を再計算', () => {
    const preview = zkCompare_();
    if (!preview.fixes.length) {
      zkAlert_(preview.problems.length
        ? `在庫数は履歴の合計と一致していますが、ほかに問題があります。\n\n${zkList_(preview.problems)}`
        : `在庫数と履歴は一致しています（${preview.count} 件）。直すものはありません。`);
      return;
    }
    if (!zkConfirm_('履歴から在庫数を再計算',
      `${preview.fixes.length} 件の在庫数を、履歴の合計に書き換えます。よろしいですか？\n\n${zkList_(preview.fixes.map(zkFixLine_))}`)) return;
    const done = zkLocked_(() => {
      const r = zkCompare_(); // 確認のあいだに変わっていてもよいよう、ロックの中で計算し直す
      const now = new Date();
      const sheet = zkSheet_(ZK_SHEET.STOCK);
      r.fixes.forEach(f => {
        sheet.getRange(f.item.row, ZK_COL.QTY).setValue(f.expected);
        sheet.getRange(f.item.row, ZK_COL.UPDATED).setValue(now);
      });
      return r;
    });
    const odd = done.fixes.filter(f => f.expected < 0 || f.expected > ZK_MAX_QTY)
      .map(f => `${f.item.id}：${f.expected}`);
    zkAlert_(`${done.fixes.length} 件の在庫数を書き換えました。` +
      (odd.length ? `\n\n次の商品は在庫数が0〜${ZK_MAX_QTY}の範囲外です。実際に数えて「棚卸し調整」で直してください。\n${zkList_(odd)}` : '') +
      (done.problems.length ? `\n\nほかに、自動では直せない問題があります。\n${zkList_(done.problems)}` : ''));
  });
}

/** メニュー用の関数の共通処理：オーナー本人かを確かめ、エラーは記録してダイアログで知らせる */
function zkMenu_(op, fn) {
  try {
    fn(zkRequireOwner_());
  } catch (e) {
    const info = zkClassify_(e, true);
    zkLogError_(info.kind, op, '', zkActiveEmail_(), info.shown, info.detail);
    zkAlert_(info.shown);
  }
}

function zkPrompt_(title, text) {
  const ui = SpreadsheetApp.getUi();
  const r = ui.prompt(title, text, ui.ButtonSet.OK_CANCEL);
  return r.getSelectedButton() === ui.Button.OK ? r.getResponseText() : null;
}

function zkConfirm_(title, text) {
  const ui = SpreadsheetApp.getUi();
  return ui.alert(title, text, ui.ButtonSet.YES_NO) === ui.Button.YES;
}

/** ダイアログで知らせる。画面がない場面（Webアプリ経由など）では何もしない */
function zkAlert_(text) {
  try {
    const ui = SpreadsheetApp.getUi();
    ui.alert('在庫管理', text, ui.ButtonSet.OK);
  } catch (e) {
    console.warn('ダイアログを表示できませんでした: ' + text);
  }
}

function zkList_(lines) {
  const max = 20;
  return lines.slice(0, max).join('\n') + (lines.length > max ? `\nほか ${lines.length - max} 件` : '');
}

function zkFixLine_(f) {
  const now = f.item.qty === '' ? '空欄' : String(f.item.qty);
  return `${f.item.id} ${f.item.name}：在庫数 ${now} → 履歴の合計 ${f.expected}`;
}

// ───────────────────────── 初期セットアップと商品登録 ─────────────────────────

function zkSetup_(email) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const created = [];
  const ensure = name => {
    let s = ss.getSheetByName(name);
    if (!s) {
      s = ss.insertSheet(name);
      created.push(name);
      const head = ZK_HEAD[name];
      if (head) {
        s.getRange(1, 1, 1, head.length).setValues([head]).setFontWeight('bold');
        s.setFrozenRows(1);
      }
    }
    return s;
  };
  const stock = ensure(ZK_SHEET.STOCK);
  const history = ensure(ZK_SHEET.HISTORY);
  const view = ensure(ZK_SHEET.VIEW);
  const adjust = ensure(ZK_SHEET.ADJUST);
  const config = ensure(ZK_SHEET.CONFIG);
  const errors = ensure(ZK_SHEET.ERRORS);
  [stock, history, adjust, errors].forEach(s => zkFormatRows_(s, s.getName(), 2, s.getMaxRows() - 1));

  // 設定：B1 のURLには触らない
  config.getRange(1, 2).setNumberFormat('@');
  config.getRange(1, 1).setValue('WebアプリのURL');
  config.getRange(2, 1).setValue('説明');
  config.getRange(2, 2).setValue('B1 に、デプロイしたWebアプリのURL（/exec で終わるもの）を貼り付けます。QRコードはこのURLから作ります。');

  // 在庫一覧：閲覧用。在庫シートをそのまま表示する
  view.getRange(1, 1).setFormula(`=QUERY('${ZK_SHEET.STOCK}'!A1:E, "select A, B, C, D, E where A is not null order by A", 1)`);
  view.getRange(2, 5, view.getMaxRows() - 1, 1).setNumberFormat('yyyy/MM/dd HH:mm');

  // 在庫調整：商品IDを選ぶと品名が出る。数式は見出しのセル（B1）に入れ、データの行を削除しても消えないようにする。
  // B列に何か入っていると数式が広がれずエラーになるので、B2以降は空にする（表示専用の列なので失うものはない）
  adjust.getRange(2, 2, adjust.getMaxRows() - 1, 1).clearContent();
  adjust.getRange(1, 2).setFormula(`={"${ZK_HEAD[ZK_SHEET.ADJUST][1]}"; ARRAYFORMULA(IF(A2:A="", "", ` +
    `IFERROR(VLOOKUP(A2:A, '${ZK_SHEET.STOCK}'!A2:B, 2, FALSE), "（登録されていないID）")))}`);

  [[stock, 80, 220, 70, 120, 140], [history, 140, 80, 200, 90, 60, 90, 200, 110, 240],
    [adjust, 90, 200, 100, 110, 240, 260], [errors, 140, 70, 110, 90, 200, 320, 420], [config, 120, 600]]
    .forEach(([s, ...widths]) => widths.forEach((w, i) => s.setColumnWidth(i + 1, w)));

  [stock, history, adjust, config, errors].forEach(s => zkProtect_(s, false));
  zkProtect_(view, true);

  if (created.includes(ZK_SHEET.STOCK) && history.getLastRow() < 2) {
    zkRegister_(ZK_SAMPLES.map(x => Object.assign({}, x)), email);
  }
  return created;
}

/** シートを保護する。warningOnly でなければオーナー以外は編集できない */
function zkProtect_(sheet, warningOnly) {
  const existing = sheet.getProtections(SpreadsheetApp.ProtectionType.SHEET);
  const p = existing.length ? existing[0] : sheet.protect();
  p.setDescription('在庫管理アプリ：' + (warningOnly ? '編集すると警告が出ます' : 'オーナーだけが編集できます'));
  if (warningOnly) {
    p.setWarningOnly(true);
    return;
  }
  p.setWarningOnly(false);
  p.addEditor(Session.getEffectiveUser());
  p.removeEditors(p.getEditors());
  if (p.canDomainEdit()) p.setDomainEdit(false);
}

/** 商品を登録する（ロックの中で呼ぶ）。履歴を先に書く */
function zkRegister_(items, email) {
  const stock = zkReadStock_();
  items.forEach(it => {
    if (stock.byKey.has(it.id.toUpperCase())) throw zkError_(ZK_KIND.INPUT, zkMsg_('DUP_REGISTER', { id: it.id }));
  });
  const now = new Date();
  zkAppend_(ZK_SHEET.HISTORY, items.map(it => [now, it.id, it.name, ZK_OP.INIT, it.qty, it.qty, email, ZK_SOURCE.REGISTER, '']));
  zkAppend_(ZK_SHEET.STOCK, items.map(it => [it.id, it.name, it.qty, it.place, now]));
}

// ───────────────────────── 在庫数の変更（中心の処理） ─────────────────────────

/**
 * 在庫数の変更を計算する。シートには書かない。
 * 同じ商品が複数あれば順番に積み重ねる。問題のある変更は errors に入れる（ほかの変更の計算は続ける）。
 * @param {{sheet: Object, byKey: Map, dup: Set}} stock zkReadStock_ の戻り値
 * @param {{id: string, op: string, value: number, memo: string}[]} moves value は入庫・出庫なら数量、棚卸し調整なら実在庫数
 */
function zkPlanMoves_(stock, moves) {
  const running = new Map();
  const plans = [];
  const errors = [];
  moves.forEach((m, index) => {
    try {
      const item = zkFindItem_(stock, m.id);
      const key = item.id.toUpperCase();
      const before = running.has(key) ? running.get(key) : zkStockQty_(item);
      const view = () => zkItemView_(Object.assign({}, item, { qty: before }));
      let after;
      if (m.op === ZK_OP.IN) {
        after = before + m.value;
        if (after > ZK_MAX_QTY) throw zkError_(ZK_KIND.INPUT, zkMsg_('OVER_MAX', { qty: before }), '', view());
      } else if (m.op === ZK_OP.OUT) {
        after = before - m.value;
        if (after < 0) throw zkError_(ZK_KIND.INPUT, zkMsg_('SHORTAGE', { qty: before }), '', view());
      } else if (m.op === ZK_OP.ADJUST) {
        after = m.value;
      } else {
        throw zkError_(ZK_KIND.INPUT, ZK_MSG.BAD_OP);
      }
      running.set(key, after);
      plans.push({ index, item, key, op: m.op, before, after, memo: m.memo });
    } catch (e) {
      if (!e || !e.zkKind) throw e;
      errors.push({ index, error: e });
    }
  });
  return { plans, errors };
}

/** 計算した変更を書く（ロックの中で呼ぶ）。履歴に追記してから在庫数を書き換える */
function zkCommitPlans_(stock, plans, email, source, now) {
  if (!plans.length) return;
  zkAppend_(ZK_SHEET.HISTORY, plans.map(p =>
    [now, p.item.id, p.item.name, p.op, p.after - p.before, p.after, email, source, p.memo]));
  const last = new Map();
  plans.forEach(p => last.set(p.key, p));
  last.forEach(p => {
    stock.sheet.getRange(p.item.row, ZK_COL.QTY).setValue(p.after);
    stock.sheet.getRange(p.item.row, ZK_COL.UPDATED).setValue(now);
  });
}

/** 「在庫」シートを読む。IDは大文字・小文字を区別しない */
function zkReadStock_() {
  const sheet = zkSheet_(ZK_SHEET.STOCK);
  const last = sheet.getLastRow();
  const rows = last < 2 ? [] : sheet.getRange(2, 1, last - 1, 5).getValues();
  const byKey = new Map();
  const dup = new Set();
  rows.forEach((r, i) => {
    const id = zkNormId_(r[ZK_COL.ID - 1]);
    if (!id) return;
    const key = id.toUpperCase();
    if (byKey.has(key)) {
      dup.add(key);
      return;
    }
    byKey.set(key, {
      row: i + 2,
      id,
      name: String(r[ZK_COL.NAME - 1]),
      qty: r[ZK_COL.QTY - 1],
      place: String(r[ZK_COL.PLACE - 1]),
      updated: r[ZK_COL.UPDATED - 1],
    });
  });
  return { sheet, byKey, dup };
}

function zkFindItem_(stock, id) {
  const key = id.toUpperCase();
  if (stock.dup.has(key)) throw zkError_(ZK_KIND.SYSTEM, zkMsg_('DUP_ID', { id }));
  const item = stock.byKey.get(key);
  if (!item) throw zkError_(ZK_KIND.INPUT, zkMsg_('NOT_FOUND', { id }));
  return item;
}

/** シートの在庫数を確かめる。0以上の整数でなければ、利用者には直せない問題として扱う */
function zkStockQty_(item) {
  const q = item.qty;
  if (typeof q !== 'number' || !Number.isInteger(q) || q < 0) {
    throw zkError_(ZK_KIND.SYSTEM, zkMsg_('BAD_STOCK', { id: item.id, value: q === '' ? '空欄' : zkClip_(String(q), 20) }));
  }
  return q;
}

/** 画面に返す商品の形。日付は文字列にする（google.script.run は Date を返せない） */
function zkItemView_(item) {
  const u = item.updated;
  return {
    id: item.id,
    name: item.name,
    qty: item.qty,
    place: item.place,
    updated: u instanceof Date ? zkFormatTime_(u) : String(u === undefined || u === null ? '' : u),
  };
}

/** 在庫数と履歴の合計を比べる */
function zkCompare_() {
  const stock = zkReadStock_();
  const sums = new Map();
  const ids = new Map();
  const problems = [];
  zkRows_(ZK_SHEET.HISTORY, 6).forEach((r, i) => {
    const id = zkNormId_(r[1]);
    if (!id) return;
    const delta = r[4];
    if (typeof delta !== 'number' || !Number.isInteger(delta)) {
      problems.push(`「${ZK_SHEET.HISTORY}」シートの${i + 2}行目：変動数が整数ではありません（${zkClip_(String(delta), 20) || '空欄'}）`);
      return;
    }
    const key = id.toUpperCase();
    sums.set(key, (sums.get(key) || 0) + delta);
    if (!ids.has(key)) ids.set(key, id);
  });
  stock.dup.forEach(key => problems.push(`商品ID「${stock.byKey.get(key).id}」が「${ZK_SHEET.STOCK}」シートに複数あります`));
  const fixes = [];
  stock.byKey.forEach((item, key) => {
    if (stock.dup.has(key)) return;
    const expected = sums.get(key) || 0;
    if (item.qty !== expected) fixes.push({ item, expected });
  });
  sums.forEach((sum, key) => {
    if (!stock.byKey.has(key)) problems.push(`商品ID「${ids.get(key)}」は履歴にありますが、「${ZK_SHEET.STOCK}」シートにありません（履歴の合計 ${sum}）`);
  });
  return { count: stock.byKey.size, fixes, problems };
}

// ───────────────────────── 在庫調整シート ─────────────────────────

/** 未反映の行を読む（「結果」が「反映済み」で始まる行と、空の行は除く） */
function zkReadAdjustments_(sheet) {
  const last = sheet.getLastRow();
  if (last < 2) return [];
  return sheet.getRange(2, 1, last - 1, 6).getValues()
    .map((r, i) => ({ row: i + 2, id: r[0], op: r[2], value: r[3], memo: r[4], result: String(r[5]) }))
    .filter(en => [en.id, en.op, en.value, en.memo].some(v => String(v).trim() !== '') && !en.result.startsWith(ZK_DONE));
}

function zkCheckAdjustEntry_(en) {
  const id = zkCheckId_(en.id);
  const op = String(en.op).trim();
  if (![ZK_OP.IN, ZK_OP.OUT, ZK_OP.ADJUST].includes(op)) throw zkError_(ZK_KIND.INPUT, ZK_MSG.BAD_OP);
  const value = zkCheckValue_(op, en.value);
  const memo = zkCheckMemo_(String(en.memo));
  return { row: en.row, id, op, value, memo };
}

/** 「結果」列を書く。今回読んだ行のうち、結果がない行は空欄に戻す */
function zkWriteResults_(sheet, entries, results) {
  const last = sheet.getLastRow();
  const range = sheet.getRange(2, 6, last - 1, 1);
  const values = range.getValues();
  entries.forEach(en => { values[en.row - 2][0] = results.get(en.row) || ''; });
  range.setValues(values.map(r => r.map(zkSafe_)));
}

/** 在庫調整シートの入力規則（プルダウン） */
function zkAdjustValidation_(sheet, start, count) {
  const stockIds = zkSheet_(ZK_SHEET.STOCK).getRange('A2:A');
  sheet.getRange(start, 1, count, 1).setDataValidation(SpreadsheetApp.newDataValidation()
    .requireValueInRange(stockIds, true).setAllowInvalid(false)
    .setHelpText('「在庫」シートにある商品IDを選んでください').build());
  sheet.getRange(start, 3, count, 1).setDataValidation(SpreadsheetApp.newDataValidation()
    .requireValueInList([ZK_OP.IN, ZK_OP.OUT, ZK_OP.ADJUST], true).setAllowInvalid(false)
    .setHelpText('入庫・出庫・棚卸し調整から選んでください').build());
  sheet.getRange(start, 4, count, 1).setDataValidation(SpreadsheetApp.newDataValidation()
    .requireNumberBetween(0, ZK_MAX_QTY).setAllowInvalid(false)
    .setHelpText(`入庫・出庫は数量（1〜${ZK_MAX_QTY}）、棚卸し調整は実際に数えた数（0〜${ZK_MAX_QTY}）`).build());
}

// ───────────────────────── アカウントの確認 ─────────────────────────

function zkActiveEmail_() {
  try {
    return String(Session.getActiveUser().getEmail() || '').trim().toLowerCase();
  } catch (e) {
    return '';
  }
}

function zkEffectiveEmail_() {
  try {
    return String(Session.getEffectiveUser().getEmail() || '').trim().toLowerCase();
  } catch (e) {
    return '';
  }
}

/**
 * 組織内のアカウントかを確かめる。組織のドメインは、Webアプリを実行しているオーナーのメールアドレスから取る。
 * デプロイ設定を誤って広げてしまった場合の備え。
 */
function zkRequireMember_() {
  const email = zkActiveEmail_();
  const domain = zkEffectiveEmail_().split('@')[1] || '';
  if (!email || !domain || email.split('@')[1] !== domain) {
    throw zkError_(ZK_KIND.AUTH, ZK_MSG.AUTH, `アカウント: ${email || '（取得できません）'}`);
  }
  return email;
}

/**
 * オーナー本人かを確かめる。Webアプリ経由で呼ばれると、実行ユーザー（オーナー）と操作している人が別になるので拒否する。
 * スプレッドシートのオーナーが分かる場合は、その人とも一致する必要がある。
 */
function zkRequireOwner_() {
  const email = zkActiveEmail_();
  const runner = zkEffectiveEmail_();
  let owner = '';
  try {
    const u = SpreadsheetApp.getActiveSpreadsheet().getOwner();
    owner = u ? String(u.getEmail() || '').trim().toLowerCase() : '';
  } catch (e) {
    owner = ''; // 共有ドライブなどで分からないときは、実行ユーザーとの一致だけで判断する
  }
  if (!email || email !== runner || (owner && owner !== email)) {
    throw zkError_(ZK_KIND.AUTH, ZK_MSG.OWNER_ONLY, `アカウント: ${email || '（取得できません）'}`);
  }
  return email;
}

// ───────────────────────── 入力の確認 ─────────────────────────

/** 商品ID。全角は半角に直し、前後の空白は除く */
function zkCheckId_(v) {
  if (typeof v !== 'string' && typeof v !== 'number') {
    throw zkError_(ZK_KIND.INPUT, ZK_MSG.BAD_ID, `値の種類: ${v === null ? 'null' : typeof v}`);
  }
  const id = zkNormId_(v);
  if (!ZK_ID_PATTERN.test(id)) throw zkError_(ZK_KIND.INPUT, ZK_MSG.BAD_ID, `入力された値: ${zkClip_(id, 60)}`);
  return id;
}

function zkNormId_(v) {
  return String(v === null || v === undefined ? '' : v).normalize('NFKC').trim();
}

/** 入庫・出庫は1〜99、棚卸し調整は0〜99 */
function zkCheckValue_(op, v) {
  return op === ZK_OP.ADJUST ? zkCheckCount_(v, 0, ZK_MSG.BAD_ACTUAL) : zkCheckCount_(v, 1, ZK_MSG.BAD_QTY);
}

/** min〜99 の整数。数値か、数字だけの文字列を受け付ける */
function zkCheckCount_(v, min, message) {
  let n = v;
  if (typeof v === 'string') {
    const s = v.normalize('NFKC').trim();
    n = /^\d{1,3}$/.test(s) ? Number(s) : NaN;
  }
  if (typeof n !== 'number' || !Number.isInteger(n) || n < min || n > ZK_MAX_QTY) {
    throw zkError_(ZK_KIND.INPUT, message, `入力された値: ${typeof v === 'string' || typeof v === 'number' ? zkClip_(String(v), 30) : typeof v}`);
  }
  return n;
}

function zkCheckMemo_(v) {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string') throw zkError_(ZK_KIND.INPUT, ZK_MSG.BAD_MEMO, `値の種類: ${typeof v}`);
  const s = zkCleanText_(v);
  if (s.length > ZK_MAX_MEMO) throw zkError_(ZK_KIND.INPUT, ZK_MSG.BAD_MEMO, `${s.length}文字`);
  return s;
}

function zkCheckText_(v, required, message) {
  const s = zkCleanText_(String(v === null || v === undefined ? '' : v));
  if ((required && !s) || s.length > ZK_MAX_TEXT) throw zkError_(ZK_KIND.INPUT, message, `${s.length}文字`);
  return s;
}

/** 制御文字と、表示を偽装できる方向制御文字・見えない文字を取り除く */
function zkCleanText_(s) {
  return s.replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '').trim();
}

function zkWebAppUrl_() {
  const v = String(zkSheet_(ZK_SHEET.CONFIG).getRange(1, 2).getValue() || '').trim();
  if (!ZK_URL_PATTERN.test(v)) throw zkError_(ZK_KIND.INPUT, ZK_MSG.BAD_URL, `B1の値: ${zkClip_(v, 100) || '空欄'}`);
  return v;
}

// ───────────────────────── エラー ─────────────────────────

/**
 * 想定内のエラーを作る。
 * @param {string} kind ZK_KIND のどれか
 * @param {string} message 利用者に見せる文（システムの場合、スマホではかわりに ZK_MSG.SYSTEM を見せる）
 * @param {string} [detail] エラーログにだけ残す内容
 * @param {Object} [item] スマホの画面に最新の在庫数を出すための商品
 */
function zkError_(kind, message, detail, item) {
  const e = new Error(message);
  e.zkKind = kind;
  e.zkDetail = detail || '';
  if (item) e.zkItem = item;
  return e;
}

/** エラーを、記録する種別・画面に出す文・詳細に分ける。想定外のエラーの中身は画面に出さない */
function zkClassify_(e, forOwner) {
  if (e && e.zkKind) {
    const hide = e.zkKind === ZK_KIND.SYSTEM && !forOwner;
    return {
      kind: e.zkKind,
      shown: hide ? ZK_MSG.SYSTEM : e.message,
      detail: [hide ? e.message : '', e.zkDetail].filter(String).join(' / '),
    };
  }
  const name = e && e.name ? e.name : 'Error';
  const message = e && e.message ? e.message : String(e);
  const stack = e && e.stack ? String(e.stack).split('\n').slice(1, 6).join('\n') : '';
  return {
    kind: ZK_KIND.SYSTEM,
    shown: forOwner ? ZK_MSG.SYSTEM_OWNER : ZK_MSG.SYSTEM,
    detail: zkClip_(`${name}: ${message}${stack ? '\n' + stack : ''}`, 2000),
  };
}

/** 「エラーログ」シートに1行追記する。記録に失敗しても、元の処理や画面への返事は壊さない */
function zkLogError_(kind, op, rawId, email, shown, detail) {
  const id = typeof rawId === 'string' || typeof rawId === 'number' ? zkClip_(zkCleanText_(String(rawId)), 60) : '';
  const line = `[在庫管理][${kind}] ${op} ID=${id} ${email || '-'}: ${shown}${detail ? ' / ' + detail : ''}`;
  if (kind === ZK_KIND.SYSTEM || kind === ZK_KIND.AUTH) console.error(line);
  else console.warn(line);
  try {
    const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(ZK_SHEET.ERRORS);
    if (!sheet) return; // 初期セットアップ前
    sheet.appendRow([new Date(), kind, op, id, email || '', shown, zkClip_(String(detail || ''), 2000)].map(zkSafe_));
  } catch (e) {
    console.error('[在庫管理] エラーログに書き込めませんでした: ' + (e && e.message ? e.message : e));
  }
}

function zkMsg_(key, vars) {
  return ZK_MSG[key].replace(/\{(\w+)\}/g, (all, k) => String(vars[k]));
}

function zkClip_(s, max) {
  return s.length > max ? s.slice(0, max) + '…' : s;
}

// ───────────────────────── シート操作の共通処理 ─────────────────────────

function zkSheet_(name) {
  const s = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(name);
  if (!s) throw zkError_(ZK_KIND.SYSTEM, zkMsg_('NO_SHEET', { sheet: name }));
  return s;
}

function zkRows_(name, cols) {
  const s = zkSheet_(name);
  const last = s.getLastRow();
  return last < 2 ? [] : s.getRange(2, 1, last - 1, cols).getValues();
}

/** シートの末尾に行を足す（ロックの中で呼ぶ）。足りない行は増やし、増やした行にも書式をつける */
function zkAppend_(name, rows) {
  if (!rows.length) return;
  const s = zkSheet_(name);
  const start = s.getLastRow() + 1;
  const short = start + rows.length - 1 - s.getMaxRows();
  if (short > 0) s.insertRowsAfter(s.getMaxRows(), short);
  zkFormatRows_(s, name, start, rows.length);
  s.getRange(start, 1, rows.length, rows[0].length).setValues(rows.map(r => r.map(zkSafe_)));
}

function zkFormatRows_(sheet, name, start, count) {
  if (count < 1) return;
  const f = ZK_FORMATS[name] || {};
  const fmt = (cols, format) => (cols || []).forEach(c => sheet.getRange(start, c, count, 1).setNumberFormat(format));
  fmt(f.text, '@');
  fmt(f.int, '0');
  fmt(f.signed, '+0;-0;0');
  fmt(f.date, 'yyyy/MM/dd HH:mm:ss');
  if (name === ZK_SHEET.ADJUST) zkAdjustValidation_(sheet, start, count);
}

/**
 * 文字列が数式として実行されるのを防ぐ。
 * = + - @（全角も）、空白、' で始まる文字列は、先頭に ' を付けて文字列として書き込む
 */
function zkSafe_(v) {
  return typeof v === 'string' && /^[=+\-@'＝＋－＠\s]/.test(v) ? "'" + v : v;
}

function zkLocked_(fn) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(ZK_LOCK_MS)) throw zkError_(ZK_KIND.BUSY, ZK_MSG.BUSY);
  try {
    const result = fn();
    SpreadsheetApp.flush();
    return result;
  } finally {
    lock.releaseLock();
  }
}

function zkFormatTime_(d) {
  return Utilities.formatDate(d, SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone(), 'yyyy/MM/dd HH:mm');
}
