/**
 * 在庫管理アプリの自動テスト（Node.js 18 以上。追加のインストールは不要）
 *
 *   node 在庫/test/zaiko.test.js                              # 全部
 *   node --test-name-pattern="権限" 在庫/test/zaiko.test.js    # 名前に「権限」を含むテストだけ
 *
 * Code.gs と QrCode.gs をそのまま読み込み、スプレッドシート・Session・LockService・HtmlService を模した環境で動かす。
 * 画面（Index.html、QrPrint.html）は、テンプレートを展開したHTMLから簡易的なDOMを作り、スクリプトをそのまま動かす。
 * 画面からの呼び出しは、google.script.run と同じく引数と戻り値をJSONで受け渡す。
 * 模擬環境は安全側に厳しくしてある：
 *   - = + - @ で始まる文字列は、セルの書式に関係なく数式として扱う（' が付いていれば文字列）
 *   - 書式なしテキストでないセルでは、数字だけの文字列を数値に変える（先頭の0が消える）
 *   - 末尾に追加した行は、上の行の書式を引き継がない
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const DIR = path.join(__dirname, '..');
const read = name => fs.readFileSync(path.join(DIR, name), 'utf8');
const CODE = read('Code.gs');
const QR = read('QrCode.gs');
const INDEX = read('Index.html');
const PRINT = read('QrPrint.html');
const MANIFEST = JSON.parse(read('appsscript.json'));
const plain = v => JSON.parse(JSON.stringify(v)); // vm の中で作られた値を比較できる形にする
const isDate = v => Object.prototype.toString.call(v) === '[object Date]';

const OWNER = 'owner@example.com';
const MEMBER = 'staff@example.com';
const OUTSIDER = 'someone@example.net';
const WEBAPP_URL = 'https://script.google.com/a/macros/example.com/s/AKfycbTEST_deployment-id_0123456789/exec';
const SHEETS = ['在庫', '履歴', '在庫一覧', '在庫調整', '設定', 'エラーログ'];
const PUBLIC_FUNCTIONS = ['adjustStock', 'applyAdjustments', 'checkStock', 'doGet', 'getItem', 'onOpen', 'openQrPrint',
  'recalculateStock', 'registerItem', 'setupSheets', 'stockIn', 'stockOut'];
const MENU_FUNCTIONS = ['setupSheets', 'registerItem', 'applyAdjustments', 'openQrPrint', 'checkStock', 'recalculateStock'];

const escapeHtml = s => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const unescapeHtml = s => s.replace(/&(amp|lt|gt|quot|#39);/g, (a, k) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[k]);

// ───────────── スプレッドシートの模擬 ─────────────

const DANGEROUS = /^\s*[=+\-@＝＋－＠]/;

function parseInput(v, format) {
  if (typeof v !== 'string') return { value: v === null || v === undefined ? '' : v };
  if (v.startsWith("'")) return { value: v.slice(1) };
  if (DANGEROUS.test(v) && !/^[+-]?\d+(\.\d+)?$/.test(v)) return { value: '#ERROR!', formula: v };
  if (format !== '@' && /^-?\d+(\.\d+)?$/.test(v)) return { value: Number(v) };
  return { value: v };
}

function colNumber(letters) {
  return letters.split('').reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);
}

class MockRange {
  constructor(sheet, row, col, nr, nc, a1) {
    if (nr < 1 || nc < 1) throw new Error('行数と列数は1以上にしてください');
    if (row < 1 || col < 1 || row + nr - 1 > sheet.maxRows || col + nc - 1 > sheet.maxCols) {
      throw new Error(`範囲がシートの外です: ${sheet.name} R${row}C${col} ${nr}x${nc}（最大 ${sheet.maxRows} 行）`);
    }
    Object.assign(this, { sheet, row, col, nr, nc, a1 });
  }
  each(fn) {
    for (let i = 0; i < this.nr; i++) for (let j = 0; j < this.nc; j++) fn(this.sheet.cell(this.row + i, this.col + j), i, j);
    return this;
  }
  setValues(values) {
    this.sheet.ss.maybeFail(this.sheet.name, 'setValues');
    if (values.length !== this.nr || values.some(r => r.length !== this.nc)) throw new Error('データの行数または列数が範囲と一致しません');
    return this.each((c, i, j) => { Object.assign(c, { formula: null, intended: false }, parseInput(values[i][j], c.format)); });
  }
  setValue(v) {
    this.sheet.ss.maybeFail(this.sheet.name, 'setValue');
    return this.each(c => { Object.assign(c, { formula: null, intended: false }, parseInput(v, c.format)); });
  }
  getValues() {
    this.sheet.ss.maybeFail(this.sheet.name, 'getValues');
    const out = [];
    for (let i = 0; i < this.nr; i++) {
      out.push([]);
      for (let j = 0; j < this.nc; j++) {
        const c = this.sheet.peek(this.row + i, this.col + j);
        out[i].push(c ? c.value : '');
      }
    }
    return out;
  }
  getValue() { return this.getValues()[0][0]; }
  clearContent() { return this.each(c => { Object.assign(c, { value: '', formula: null, intended: false }); }); }
  setFormula(f) { return this.each(c => { Object.assign(c, { value: '', formula: f, intended: true }); }); }
  setNumberFormat(f) { return this.each(c => { c.format = f; }); }
  setFontWeight() { return this; }
  setDataValidation(rule) { return this.each(c => { c.validation = rule; }); }
}

class MockProtection {
  constructor() {
    Object.assign(this, { description: '', warningOnly: false, editors: [OWNER, 'old-editor@example.com'], domainEdit: true });
  }
  setDescription(d) { this.description = d; return this; }
  setWarningOnly(b) { this.warningOnly = b; return this; }
  addEditor(u) { const e = u.getEmail(); if (!this.editors.includes(e)) this.editors.push(e); return this; }
  // オーナーは外せない（Google の動きと同じ）
  removeEditors(users) { const rm = users.map(u => u.getEmail()); this.editors = this.editors.filter(e => e === OWNER || !rm.includes(e)); return this; }
  getEditors() { return this.editors.map(e => ({ getEmail: () => e })); }
  canDomainEdit() { return this.domainEdit; }
  setDomainEdit(b) { this.domainEdit = b; return this; }
}

class MockSheet {
  constructor(ss, name) {
    Object.assign(this, { ss, name, maxRows: 1000, maxCols: 26, rows: [], protections: [], widths: {} });
  }
  cell(r, c) {
    this.rows[r] = this.rows[r] || [];
    return (this.rows[r][c] = this.rows[r][c] || { value: '', formula: null, intended: false, format: '', validation: null });
  }
  peek(r, c) { return this.rows[r] && this.rows[r][c]; }
  getRange(a, b, nr = 1, nc = 1) {
    this.ss.maybeFail(this.name, 'getRange');
    if (typeof a === 'string') {
      const m = a.match(/^([A-Z]+)(\d*)(?::([A-Z]+)(\d*))?$/);
      const c1 = colNumber(m[1]);
      const r1 = m[2] ? Number(m[2]) : 1;
      const c2 = m[3] ? colNumber(m[3]) : c1;
      const r2 = m[3] ? (m[4] ? Number(m[4]) : this.maxRows) : (m[2] ? r1 : this.maxRows);
      return new MockRange(this, r1, c1, r2 - r1 + 1, c2 - c1 + 1, a);
    }
    return new MockRange(this, a, b, nr, nc);
  }
  getMaxRows() { return this.maxRows; }
  filled(c) { return c && (c.value !== '' || c.formula); }
  getLastRow() {
    let last = 0;
    this.rows.forEach((row, r) => { if (row && row.some(c => this.filled(c))) last = r; });
    return last;
  }
  insertRowsAfter(after, n) {
    assert.equal(after, this.maxRows, '末尾以外への行の挿入は想定していません');
    this.maxRows += n; // 追加した行には書式を付けない（最悪の場合）
  }
  appendRow(values) {
    this.ss.maybeFail(this.name, 'appendRow');
    const r = this.getLastRow() + 1;
    if (r > this.maxRows) this.maxRows = r;
    values.forEach((v, j) => { const c = this.cell(r, j + 1); Object.assign(c, { formula: null, intended: false }, parseInput(v, c.format)); });
    return this;
  }
  setFrozenRows() { return this; }
  setColumnWidth(col, w) { this.widths[col] = w; return this; }
  protect() { const p = new MockProtection(); this.protections.push(p); return p; }
  getProtections(type) { assert.equal(type, 'SHEET'); return [...this.protections]; }
  getName() { return this.name; }
  /** 2行目以降の値 */
  data(cols) {
    const last = this.getLastRow();
    return last < 2 ? [] : this.getRange(2, 1, last - 1, cols).getValues();
  }
}

class MockSpreadsheet {
  constructor(env) { Object.assign(this, { env, sheets: [], failOn: null }); }
  getSheetByName(name) { return this.sheets.find(s => s.name === name) || null; }
  insertSheet(name) {
    if (this.getSheetByName(name)) throw new Error(`「${name}」という名前のシートはすでにあります`);
    const s = new MockSheet(this, name);
    this.sheets.push(s);
    return s;
  }
  getSpreadsheetTimeZone() { return 'Asia/Tokyo'; }
  getOwner() {
    if (this.env.ownerUnknown) throw new Error('Exception: You do not have permission to call getOwner');
    return this.env.sheetOwner === null ? null : { getEmail: () => this.env.sheetOwner };
  }
  sheet(name) { return this.getSheetByName(name); }
  maybeFail(sheet, method) {
    const f = this.failOn;
    if (f && f.sheet === sheet && f.method === method) throw new Error(f.message || 'Service Spreadsheets failed while accessing document with id 1AbC.');
  }
  /** 利用者の入力から作られてしまった数式（アプリが意図して入れた数式は除く） */
  formulas() {
    const out = [];
    this.sheets.forEach(s => s.rows.forEach((row, r) => row && row.forEach((c, k) => {
      if (c && c.formula && !c.intended) out.push(`${s.name}!R${r}C${k}: ${c.formula}`);
    })));
    return out;
  }
  /** 値の写し（変わっていないことの確認用） */
  snapshot(except = []) {
    return JSON.stringify(this.sheets.filter(s => !except.includes(s.name))
      .map(s => [s.name, s.rows.map(row => row && row.map(c => c && [c.value, c.formula]))]));
  }
}

// ───────────── Ui・Session・LockService・HtmlService・Utilities の模擬 ─────────────

function makeUi(env) {
  const menu = {
    items: [],
    addItem(label, fn) { this.items.push([label, fn]); return this; },
    addSeparator() { this.items.push(['-']); return this; },
    addToUi() { env.menu = this; return this; },
  };
  return {
    ButtonSet: { OK: 'OK', OK_CANCEL: 'OK_CANCEL', YES_NO: 'YES_NO' },
    Button: { OK: 'OK', CANCEL: 'CANCEL', YES: 'YES', NO: 'NO', CLOSE: 'CLOSE' },
    createMenu(name) { menu.name = name; return menu; },
    alert(title, text, buttons) {
      env.alerts.push({ title, text, buttons });
      if (buttons !== 'YES_NO') return 'OK';
      const a = env.answers.shift();
      if (a !== 'yes' && a !== 'no') env.problems.push(`確認ダイアログの答えが用意されていません: ${text.slice(0, 40)}`);
      return a === 'yes' ? 'YES' : 'NO';
    },
    prompt(title, text) {
      env.prompts.push(title);
      if (!env.answers.length) env.problems.push(`入力の答えが用意されていません: ${title}`);
      const a = env.answers.length ? env.answers.shift() : null;
      return { getSelectedButton: () => (a === null ? 'CANCEL' : 'OK'), getResponseText: () => (a === null ? '' : a) };
    },
    showModalDialog(output, title) { env.dialogs.push({ output, title }); },
  };
}

function htmlOutput(content) {
  return {
    content, title: '', meta: {}, width: 0, height: 0,
    setTitle(t) { this.title = t; return this; },
    addMetaTag(n, c) { this.meta[n] = c; return this; },
    setWidth(w) { this.width = w; return this; },
    setHeight(h) { this.height = h; return this; },
    getContent() { return this.content; },
  };
}

/** <?= 名前 ?> だけを、Apps Script と同じくエスケープして展開する。渡していない変数は Apps Script と同じくエラー */
function renderTemplate(src, vars) {
  return src.replace(/<\?=\s*(\w+)\s*\?>/g, (all, k) => {
    if (!(k in vars)) throw new Error(`ReferenceError: "${k}" is not defined.`);
    return escapeHtml(String(vars[k]));
  });
}

const Utilities = {
  formatDate(d, tz, fmt) {
    const p = {};
    new Intl.DateTimeFormat('en-US', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    }).formatToParts(d).forEach(x => { p[x.type] = x.value; });
    return fmt.replace('yyyy', p.year).replace('MM', p.month).replace('dd', p.day)
      .replace('HH', p.hour).replace('mm', p.minute).replace('ss', p.second);
  },
};

/** 模擬環境を作り、Code.gs と QrCode.gs を読み込む。init なら初期セットアップまで済ませる */
function setup({ init = true } = {}) {
  const env = {
    active: OWNER, effective: OWNER, sheetOwner: OWNER, ownerUnknown: false, noUi: false, failTemplate: false,
    answers: [], alerts: [], prompts: [], dialogs: [], problems: [], logs: [], lockHeld: false, menu: null,
  };
  const ss = new MockSpreadsheet(env);
  const ui = makeUi(env);
  const log = level => (...a) => { env.logs.push([level, a.join(' ')]); };
  const ctx = {
    SpreadsheetApp: {
      getActiveSpreadsheet: () => ss,
      flush: () => {},
      getUi: () => {
        if (env.noUi) throw new Error('Exception: Cannot call SpreadsheetApp.getUi() from this context.');
        return ui;
      },
      newDataValidation: () => {
        const rule = { allowInvalid: true };
        const b = {
          requireValueInRange(range, dropdown) { Object.assign(rule, { type: 'range', range: `${range.sheet.name}!${range.a1}`, dropdown }); return b; },
          requireValueInList(list, dropdown) { Object.assign(rule, { type: 'list', list: [...list], dropdown }); return b; },
          requireNumberBetween(lo, hi) { Object.assign(rule, { type: 'between', between: [lo, hi] }); return b; },
          setAllowInvalid(v) { rule.allowInvalid = v; return b; },
          setHelpText(s) { rule.help = s; return b; },
          build: () => Object.assign({}, rule),
        };
        return b;
      },
      ProtectionType: { SHEET: 'SHEET', RANGE: 'RANGE' },
    },
    Session: {
      getActiveUser: () => ({ getEmail: () => env.active }),
      getEffectiveUser: () => ({ getEmail: () => env.effective }),
    },
    LockService: {
      getScriptLock: () => ({
        tryLock: ms => { env.lockWait = ms; if (env.lockHeld) return false; env.lockHeld = true; return true; },
        releaseLock: () => { env.lockHeld = false; },
      }),
    },
    HtmlService: {
      createTemplateFromFile(name) {
        const file = path.join(DIR, name + '.html');
        if (env.failTemplate || !fs.existsSync(file)) throw new Error(`Exception: No HTML file named ${name} was found.`);
        const t = { evaluate: () => htmlOutput(renderTemplate(fs.readFileSync(file, 'utf8'), t)) };
        return t;
      },
      createHtmlOutput: html => htmlOutput(html),
    },
    Utilities,
    console: { log: log('log'), info: log('info'), warn: log('warn'), error: log('error') },
  };
  vm.createContext(ctx);
  vm.runInContext(CODE, ctx, { filename: 'Code.gs' });
  vm.runInContext(QR, ctx, { filename: 'QrCode.gs' });

  const t = { ctx, ss, env };
  t.get = name => vm.runInContext(name, ctx);
  t.MSG = t.get('ZK_MSG');
  t.asOwner = () => Object.assign(env, { active: OWNER, effective: OWNER, noUi: false });
  /** スマホから（Webアプリはオーナーとして動き、画面はない） */
  t.asPhone = (email = MEMBER) => Object.assign(env, { active: email, effective: OWNER, noUi: true });
  t.rows = (name, cols) => ss.sheet(name).data(cols);
  t.stock = () => t.rows('在庫', 5);
  t.history = () => t.rows('履歴', 9);
  t.errors = () => t.rows('エラーログ', 7);
  t.qty = id => t.stock().find(r => r[0] === id)[2];
  t.set = (name, row, col, values) => ss.sheet(name).getRange(row, col, values.length, values[0].length).setValues(values);
  /** 画面から呼ぶのと同じく、戻り値をJSONにして返す */
  t.call = (name, ...args) => plain(ctx[name](...args));
  /** メニューを実行し、出たダイアログの文を返す。用意した答えはすべて使われる必要がある */
  t.menu = (name, answers = []) => {
    t.asOwner();
    env.answers = [...answers];
    env.alerts.length = 0;
    ctx[name]();
    assert.deepEqual(env.answers, [], `${name}: 使われなかった答えがあります`);
    assert.deepEqual(env.problems, []);
    return env.alerts.map(a => a.text);
  };
  /** 「在庫調整」シートに入力する（B列は数式なので触らない） */
  t.adjustRows = rows => rows.forEach(([id, op, value, memo = ''], i) => {
    t.set('在庫調整', i + 2, 1, [[id]]);
    t.set('在庫調整', i + 2, 3, [[op, value, memo]]);
  });
  t.results = () => t.rows('在庫調整', 6).map(r => r[5]);
  if (init) {
    t.menu('setupSheets');
    env.alerts.length = 0;
  }
  return t;
}

// ───────────── 画面（HTML）を動かすための簡易DOM ─────────────

class FakeElement {
  constructor(tag, attrs = {}) {
    this.tagName = tag.toUpperCase();
    this.attributes = Object.assign({}, attrs);
    this.children = [];
    this.parentNode = null;
    this.listeners = {};
    this.textContent = '';
    this.className = attrs.class || '';
    this.hidden = 'hidden' in attrs;
    this.disabled = 'disabled' in attrs;
    this.value = attrs.value || '';
    this.type = attrs.type || '';
    this.max = attrs.max || '';
    this.checked = false;
    this.dataset = {};
    Object.keys(attrs).filter(k => k.startsWith('data-')).forEach(k => {
      this.dataset[k.slice(5).replace(/-(\w)/g, (a, c) => c.toUpperCase())] = attrs[k];
    });
    const el = this;
    this.classList = {
      contains: c => el.className.split(/\s+/).includes(c),
      toggle(c, force) {
        const on = force === undefined ? !this.contains(c) : !!force;
        const list = el.className.split(/\s+/).filter(x => x && x !== c);
        if (on) list.push(c);
        el.className = list.join(' ');
        return on;
      },
    };
  }
  setAttribute(k, v) { this.attributes[k] = String(v); }
  getAttribute(k) { return k in this.attributes ? this.attributes[k] : null; }
  appendChild(c) { c.parentNode = this; this.children.push(c); return c; }
  addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
  dispatch(type, ev = {}) { (this.listeners[type] || []).forEach(fn => fn(Object.assign({ target: this }, ev))); }
  click() { if (!this.disabled) this.dispatch('click'); }
  focus() { this.focused = true; }
  closest(sel) {
    const cls = sel.replace(/^\./, '');
    for (let n = this; n; n = n.parentNode) if (n.classList && n.classList.contains(cls)) return n;
    return null;
  }
}

const settle = async () => { for (let i = 0; i < 6; i++) await new Promise(r => setImmediate(r)); };

/**
 * テンプレートを展開したHTMLを開き、スクリプトを動かす。
 * google.script.run は、画面から呼ぶ4つの関数だけを用意する（ほかの関数を呼ぶとエラーになり、テストが失敗する）。
 */
function openPage(html, t) {
  const page = { calls: [], confirms: [], confirmAnswers: [], printed: 0, network: 'up', namespaces: [] };
  const byId = {};
  const all = [];
  const track = el => { all.push(el); return el; };
  for (const m of html.replace(/<script>[\s\S]*?<\/script>/g, '').matchAll(/<(\w+)(\s[^>]*?)?>/g)) {
    const attrs = {};
    for (const a of (m[2] || '').matchAll(/([\w-]+)(?:="([^"]*)")?/g)) attrs[a[1]] = a[2] === undefined ? '' : unescapeHtml(a[2]);
    const el = track(new FakeElement(m[1], attrs));
    if (attrs.id) byId[attrs.id] = el;
  }
  const make = (ok, ng) => {
    const r = { withSuccessHandler: f => make(f, ng), withFailureHandler: f => make(ok, f) };
    ['getItem', 'stockIn', 'stockOut', 'adjustStock'].forEach(name => {
      r[name] = (...args) => {
        const sent = JSON.parse(JSON.stringify(args));
        page.calls.push([name, ...sent]);
        setImmediate(() => {
          if (page.network === 'down') {
            ng(new Error('NetworkError: Connection failure due to HTTP 0'));
            return;
          }
          let res;
          try {
            res = t.ctx[name](...sent);
          } catch (e) {
            ng(e);
            return;
          }
          ok(JSON.parse(JSON.stringify(res)));
        });
      };
    });
    return r;
  };
  const sandbox = {
    document: {
      getElementById: id => byId[id] || null,
      querySelectorAll: sel => { assert.equal(sel, 'button'); return all.filter(e => e.tagName === 'BUTTON'); },
      createElement: tag => track(new FakeElement(tag)),
      createElementNS: (ns, tag) => { page.namespaces.push(ns); return track(new FakeElement(tag)); },
      createTextNode: text => Object.assign(new FakeElement('#text'), { textContent: text }),
    },
    window: {
      confirm: msg => { page.confirms.push(msg); return page.confirmAnswers.length ? page.confirmAnswers.shift() : true; },
      print: () => { page.printed++; },
    },
    google: { script: { run: make(null, null) } },
    console,
  };
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
  vm.createContext(sandbox);
  scripts.forEach(s => vm.runInContext(s, sandbox));
  page.$ = id => byId[id];
  return page;
}

/** スマホでQRを読んで画面を開いたときと同じ */
async function openPhone(t, id, email = MEMBER) {
  t.asPhone(email);
  const out = t.ctx.doGet({ parameter: id === undefined ? {} : { id } });
  const page = openPage(out.getContent(), t);
  page.out = out;
  await settle();
  return page;
}

// ───────────── 権限と公開範囲 ─────────────

test('権限: マニフェストは3つのスコープだけを求め、Webアプリは組織内でオーナーとして動く', () => {
  assert.deepEqual([...MANIFEST.oauthScopes].sort(), [
    'https://www.googleapis.com/auth/script.container.ui',
    'https://www.googleapis.com/auth/spreadsheets.currentonly',
    'https://www.googleapis.com/auth/userinfo.email',
  ]);
  assert.deepEqual(MANIFEST.webapp, { executeAs: 'USER_DEPLOYING', access: 'DOMAIN' });
  assert.deepEqual(MANIFEST.dependencies, {});
  assert.equal(MANIFEST.runtimeVersion, 'V8');
  assert.equal(MANIFEST.exceptionLogging, 'STACKDRIVER');
  assert.equal(MANIFEST.timeZone, 'Asia/Tokyo');
});

test('権限: 外から呼べる関数（名前が _ で終わらない関数）は決めた12個だけ', () => {
  const t = setup({ init: false });
  const fns = Object.keys(t.ctx).filter(k => typeof t.ctx[k] === 'function' && !k.endsWith('_')).sort();
  assert.deepEqual(fns, PUBLIC_FUNCTIONS);
});

test('権限: 外部と通信する処理や、広い権限が必要なサービスを使っていない', () => {
  const code = (CODE + '\n' + QR).replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/ .*$/gm, '$1');
  for (const word of ['UrlFetchApp', 'DriveApp', 'DocumentApp', 'GmailApp', 'MailApp', 'ScriptApp', 'PropertiesService',
    'CacheService', 'openById', 'openByUrl', 'eval(', 'new Function', 'http://', 'setXFrameOptionsMode', 'ALLOWALL', '<?!=']) {
    assert.ok(!code.includes(word), `${word} を使っています`);
  }
  // https:// が出てくるのは、設定B1のURLの形を案内する文だけ
  assert.deepEqual([...new Set(code.match(/https?:\/\/[A-Za-z0-9./_-]*/g))], ['https://script.google.com/']);
});

test('コード: 見えない文字（方向制御文字など）が入っていない', () => {
  // 見た目と実際の処理を食い違わせる攻撃（Trojan Source）や、貼り付け時の文字化けを防ぐ。必要な文字は \\uXXXX で書く
  const invisible = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff\ufff9-\ufffd]/u;
  for (const name of ['Code.gs', 'QrCode.gs', 'Index.html', 'QrPrint.html', 'appsscript.json', 'test/zaiko.test.js']) {
    const lines = read(name).split('\n');
    const found = lines.map((l, i) => (invisible.test(l) ? i + 1 : 0)).filter(Boolean);
    assert.deepEqual(found, [], `${name} の ${found.join(', ')} 行目`);
  }
});

test('画面: 外部のファイルを読み込まず、innerHTML やエスケープしない出力を使わない。スクリプトに構文エラーがない', () => {
  for (const [name, html] of [['Index.html', INDEX], ['QrPrint.html', PRINT]]) {
    for (const word of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'new Function',
      '<script src', '<link', '<iframe', '<img', 'https://', 'localStorage', 'onclick=']) {
      assert.ok(!html.includes(word), `${name} に ${word} があります`);
    }
    // http:// が出てくるのは SVG の名前空間だけ（通信はしない）
    assert.deepEqual(html.match(/http:\/\/[^\s'"]*/g) || [], name === 'QrPrint.html' ? ['http://www.w3.org/2000/svg'] : []);
    // テンプレートで使うのは、自動でエスケープされる <?= 名前 ?> だけ
    for (const s of html.match(/<\?[\s\S]*?\?>/g) || []) assert.match(s, /^<\?= \w+ \?>$/, `${name}: ${s}`);
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
    assert.equal(scripts.length, 1, name);
    assert.doesNotThrow(() => new vm.Script(scripts[0]), name);
  }
});

test('権限: 組織外や、メールアドレスを取得できないアカウントは使えず、「権限」として記録する', () => {
  const t = setup();
  const before = t.ss.snapshot(['エラーログ']);
  for (const email of [OUTSIDER, '']) {
    t.asPhone(email);
    for (const r of [t.call('getItem', 'A001'), t.call('stockIn', 'A001', 1, ''), t.call('stockOut', 'A001', 1, ''), t.call('adjustStock', 'A001', 1, '')]) {
      assert.deepEqual(r, { ok: false, kind: '権限', message: t.MSG.AUTH });
    }
  }
  assert.equal(t.ss.snapshot(['エラーログ']), before);
  const log = t.errors();
  assert.equal(log.length, 8);
  assert.deepEqual(log.map(r => [r[1], r[4]]), [...Array(4).fill(['権限', OUTSIDER]), ...Array(4).fill(['権限', ''])]);
  assert.ok(log.every(r => isDate(r[0]) && r[5] === t.MSG.AUTH));
});

test('権限: Webアプリの画面は、組織外のアカウントには出さない', () => {
  const t = setup();
  t.asPhone(OUTSIDER);
  const out = t.ctx.doGet({ parameter: { id: 'A001' } });
  assert.ok(out.getContent().includes(escapeHtml(t.MSG.AUTH)));
  assert.ok(!out.getContent().includes('id="boot"'));
  assert.equal(out.meta.viewport, 'width=device-width, initial-scale=1');
  assert.deepEqual(t.errors().map(r => [r[1], r[2], r[3], r[4]]), [['権限', '画面を開く', 'A001', OUTSIDER]]);
});

test('権限: メニュー用の関数をWebアプリ経由で呼んでも、何も変わらず「権限」として記録する', () => {
  const t = setup();
  t.adjustRows([['A001', '入庫', 5]]);
  t.set('設定', 1, 2, [[WEBAPP_URL]]);
  const before = t.ss.snapshot(['エラーログ']);
  t.asPhone(MEMBER);
  for (const name of MENU_FUNCTIONS) assert.equal(t.ctx[name](), undefined, name);
  assert.doesNotThrow(() => t.ctx.onOpen());
  assert.equal(t.ss.snapshot(['エラーログ']), before);
  assert.equal(t.env.dialogs.length, 0);
  assert.deepEqual(t.errors().map(r => [r[1], r[2], r[4], r[5]]), [
    ['権限', '初期セットアップ', MEMBER, t.MSG.OWNER_ONLY],
    ['権限', '商品を登録', MEMBER, t.MSG.OWNER_ONLY],
    ['権限', '在庫調整を反映', MEMBER, t.MSG.OWNER_ONLY],
    ['権限', 'QRコードを印刷', MEMBER, t.MSG.OWNER_ONLY],
    ['権限', '履歴と在庫数を照合', MEMBER, t.MSG.OWNER_ONLY],
    ['権限', '履歴から在庫数を再計算', MEMBER, t.MSG.OWNER_ONLY],
  ]);
});

test('権限: オーナー以外の編集者はメニューを使えない。オーナーが分からない共有ドライブでは実行ユーザーで判断する', () => {
  const t = setup();
  Object.assign(t.env, { active: 'editor@example.com', effective: 'editor@example.com', noUi: false, answers: [] });
  t.env.alerts.length = 0;
  t.ctx.checkStock();
  assert.deepEqual(t.env.alerts.map(a => a.text), [t.MSG.OWNER_ONLY]);

  t.env.ownerUnknown = true;
  assert.match(t.menu('checkStock')[0], /一致しています/);
  t.env.ownerUnknown = false;
  t.env.sheetOwner = null;
  assert.match(t.menu('checkStock')[0], /一致しています/);
});

// ───────────── 初期セットアップ ─────────────

test('初期セットアップ: 6つのシートとサンプル3件ができ、在庫数と履歴の合計が一致する。2回実行しても増えない', () => {
  const t = setup({ init: false });
  const alerts = t.menu('setupSheets');
  assert.match(alerts[0], /次のシートを作りました：在庫、履歴、在庫一覧、在庫調整、設定、エラーログ/);
  assert.deepEqual(t.ss.sheets.map(s => s.name), SHEETS);
  assert.deepEqual(t.stock().map(r => r.slice(0, 4)), [
    ['A001', 'ボールペン（黒）', 50, '棚A-1'],
    ['A002', 'A4コピー用紙', 30, '棚B-2'],
    ['A003', 'ホッチキス針', 15, '棚A-3'],
  ]);
  assert.ok(t.stock().every(r => isDate(r[4])));
  assert.deepEqual(t.history().map(r => r.slice(1)), [
    ['A001', 'ボールペン（黒）', '初期登録', 50, 50, OWNER, '商品登録', ''],
    ['A002', 'A4コピー用紙', '初期登録', 30, 30, OWNER, '商品登録', ''],
    ['A003', 'ホッチキス針', '初期登録', 15, 15, OWNER, '商品登録', ''],
  ]);
  assert.match(t.menu('checkStock')[0], /一致しています（3 件）/);

  assert.match(t.menu('setupSheets')[0], /シートはすべてそろっています/);
  assert.equal(t.stock().length, 3);
  assert.equal(t.history().length, 3);
  assert.deepEqual(t.ss.formulas(), []);
  assert.deepEqual(t.errors(), []);
});

test('初期セットアップ: シートを保護し、閲覧用の「在庫一覧」だけは警告のみにする', () => {
  const t = setup();
  for (const name of ['在庫', '履歴', '在庫調整', '設定', 'エラーログ']) {
    const ps = t.ss.sheet(name).protections;
    assert.equal(ps.length, 1, name); // 2回目のセットアップでも増えない
    assert.equal(ps[0].warningOnly, false, name);
    assert.equal(ps[0].domainEdit, false, name);
    assert.deepEqual(ps[0].editors, [OWNER], name);
  }
  const view = t.ss.sheet('在庫一覧').protections;
  assert.equal(view.length, 1);
  assert.equal(view[0].warningOnly, true);
});

test('初期セットアップ: 文字列の列は書式なしテキストにし、在庫一覧と在庫調整に数式を入れる', () => {
  const t = setup();
  const fmt = (name, r, c) => t.ss.sheet(name).peek(r, c).format;
  assert.deepEqual([1, 2, 3, 4, 5].map(c => fmt('在庫', 2, c)), ['@', '@', '0', '@', 'yyyy/MM/dd HH:mm:ss']);
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8, 9].map(c => fmt('履歴', 500, c)),
    ['yyyy/MM/dd HH:mm:ss', '@', '@', '@', '+0;-0;0', '0', '@', '@', '@']);
  assert.equal(fmt('設定', 1, 2), '@');
  assert.match(t.ss.sheet('在庫一覧').peek(1, 1).formula, /^=QUERY\('在庫'!A1:E, "select A, B, C, D, E where A is not null order by A", 1\)$/);
  // 品名を出す数式は見出しのセルに入れる（データの行を削除しても消えない）
  assert.match(t.ss.sheet('在庫調整').peek(1, 2).formula,
    /^=\{"品名（自動表示）"; ARRAYFORMULA\(IF\(A2:A="", "", IFERROR\(VLOOKUP\(A2:A, '在庫'!A2:B, 2, FALSE\), "（登録されていないID）"\)\)\)\}$/);
  // 設定B1のURLは、セットアップをやり直しても消さない。在庫調整のB列（表示専用）に入力された値は消して数式を直す
  t.set('設定', 1, 2, [[WEBAPP_URL]]);
  t.adjustRows([['A001', '入庫', 1, 'メモ']]);
  t.set('在庫調整', 5, 2, [['手で入力']]);
  t.menu('setupSheets');
  assert.equal(t.ss.sheet('設定').peek(1, 2).value, WEBAPP_URL);
  assert.deepEqual(t.rows('在庫調整', 6), [['A001', '', '入庫', 1, 'メモ', '']]);
  assert.ok(t.ss.sheet('在庫調整').peek(1, 2).formula);
});

test('初期セットアップ: 在庫調整シートに、商品ID・操作・数量のプルダウン（入力規則）を付ける', () => {
  const t = setup();
  const rule = (r, c) => t.ss.sheet('在庫調整').peek(r, c).validation;
  for (const r of [2, 1000]) {
    assert.deepEqual(plain(rule(r, 1)), { allowInvalid: false, type: 'range', range: '在庫!A2:A', dropdown: true, help: '「在庫」シートにある商品IDを選んでください' });
    assert.deepEqual(plain(rule(r, 3)).list, ['入庫', '出庫', '棚卸し調整']);
    assert.equal(rule(r, 3).allowInvalid, false);
    assert.deepEqual(plain(rule(r, 4)).between, [0, 99]);
    assert.equal(rule(r, 4).allowInvalid, false);
  }
  assert.equal(rule(2, 5), null);
});

// ───────────── 照合・入庫・出庫・棚卸し調整（スマホ） ─────────────

test('照合: IDの大文字・小文字と全角を区別せずに見つけ、商品の内容を返す', () => {
  const t = setup();
  t.asPhone();
  for (const id of ['A001', 'a001', 'ａ００１', ' A001 ']) {
    const r = t.call('getItem', id);
    assert.equal(r.ok, true, id);
    assert.deepEqual({ ...r.item, updated: '' }, { id: 'A001', name: 'ボールペン（黒）', qty: 50, place: '棚A-1', updated: '' });
    assert.match(r.item.updated, /^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}$/);
  }
  assert.deepEqual(t.errors(), []);
});

test('照合: 登録されていないID・形式が正しくないIDは「入力」として記録し、案内を返す', () => {
  const t = setup();
  t.asPhone();
  assert.deepEqual(t.call('getItem', 'Z999'), { ok: false, kind: '入力', message: '商品ID「Z999」は登録されていません。IDを確かめてください。' });
  for (const id of ['A 001', '=1+1', '', '-A1', 'x'.repeat(33), 'あ', null, undefined, {}, ['A001'], true]) {
    assert.deepEqual(t.call('getItem', id), { ok: false, kind: '入力', message: t.MSG.BAD_ID }, JSON.stringify(id));
  }
  const log = t.errors();
  assert.equal(log.length, 12);
  assert.deepEqual(log[0].slice(1, 6), ['入力', '照合', 'Z999', MEMBER, '商品ID「Z999」は登録されていません。IDを確かめてください。']);
  assert.equal(log[2][3], '=1+1'); // 記録しても数式にはならない
  assert.deepEqual(t.ss.formulas(), []);
});

test('入庫・出庫: 在庫数と最終更新が変わり、履歴に1行ずつ記録される', () => {
  const t = setup();
  t.asPhone();
  const a = t.call('stockIn', 'A001', 5, '納品');
  assert.equal(a.ok, true);
  assert.equal(a.item.qty, 55);
  assert.equal(a.change, 5);
  const b = t.call('stockOut', 'a001', 10, '');
  assert.deepEqual([b.ok, b.item.id, b.item.qty, b.change], [true, 'A001', 45, -10]);
  assert.equal(t.qty('A001'), 45);
  const h = t.history();
  assert.deepEqual(h.slice(-2).map(r => r.slice(1)), [
    ['A001', 'ボールペン（黒）', '入庫', 5, 55, MEMBER, 'スマホ', '納品'],
    ['A001', 'ボールペン（黒）', '出庫', -10, 45, MEMBER, 'スマホ', ''],
  ]);
  assert.ok(isDate(h[4][0]));
  assert.ok(isDate(t.stock()[0][4]));
  assert.equal(t.env.lockHeld, false);
  assert.equal(t.env.lockWait, 10000);
  assert.deepEqual(t.errors(), []);
  t.asOwner();
  assert.match(t.menu('checkStock')[0], /一致しています/);
});

test('出庫: 在庫より多い数は拒否し、現在の在庫数を返す。シートは変えない', () => {
  const t = setup();
  t.asPhone();
  const before = t.ss.snapshot(['エラーログ']);
  const r = t.call('stockOut', 'A003', 16, '');
  assert.equal(r.ok, false);
  assert.equal(r.kind, '入力');
  assert.equal(r.message, '在庫が足りません（現在 15 個）。数量を確かめてください。実際の数と合わないときは「棚卸し調整」で直してください。');
  assert.equal(r.item.qty, 15);
  assert.equal(t.ss.snapshot(['エラーログ']), before);
  assert.equal(t.call('stockOut', 'A003', 15, '').item.qty, 0);
  assert.equal(t.call('stockOut', 'A003', 1, '').ok, false);
});

test('入庫: 在庫数が99を超える入庫は拒否する（99ちょうどは受け付ける）', () => {
  const t = setup();
  t.asPhone();
  const r = t.call('stockIn', 'A001', 50, '');
  assert.deepEqual([r.ok, r.kind, r.message, r.item.qty], [false, '入力', '入庫すると在庫数が99を超えます（現在 50 個）。数量を確かめてください。', 50]);
  assert.equal(t.call('stockIn', 'A001', 49, '').item.qty, 99);
  assert.equal(t.call('stockIn', 'A001', 1, '').ok, false);
  assert.equal(t.qty('A001'), 99);
});

test('数量: 入庫・出庫は1〜99、棚卸し調整は0〜99の整数だけを受け付ける', () => {
  const t = setup();
  t.asPhone();
  const bad = [0, 100, -1, 1.5, NaN, Infinity, '1.5', 'abc', '', ' ', '1e1', '0x10', '100', true, null, undefined, {}, [1]];
  for (const v of bad) {
    assert.deepEqual(t.call('stockIn', 'A002', v, ''), { ok: false, kind: '入力', message: t.MSG.BAD_QTY }, `入庫 ${String(v)}`);
  }
  for (const v of [-1, 100, 2.5, 'x', '', null, {}]) {
    assert.deepEqual(t.call('adjustStock', 'A002', v, ''), { ok: false, kind: '入力', message: t.MSG.BAD_ACTUAL }, `棚卸し ${String(v)}`);
  }
  assert.equal(t.history().length, 3);
  // 数字だけの文字列（全角も）は受け付ける
  assert.equal(t.call('stockIn', 'A002', '7', '').item.qty, 37);
  assert.equal(t.call('stockOut', 'A002', '０７', '').item.qty, 30);
  assert.equal(t.call('stockIn', 'A002', 1, '').item.qty, 31);
  assert.equal(t.call('adjustStock', 'A002', 0, '').item.qty, 0);
  assert.equal(t.call('adjustStock', 'A002', 99, '').item.qty, 99);
});

test('棚卸し調整: 実際の数との差分を履歴に残す。差分が0でも記録する', () => {
  const t = setup();
  t.asPhone();
  const r = t.call('adjustStock', 'A002', 27, '数え直し');
  assert.deepEqual([r.ok, r.item.qty, r.change], [true, 27, -3]);
  const z = t.call('adjustStock', 'A002', 27, '');
  assert.deepEqual([z.ok, z.change], [true, 0]);
  assert.deepEqual(t.history().slice(-2).map(x => x.slice(3, 9)), [
    ['棚卸し調整', -3, 27, MEMBER, 'スマホ', '数え直し'],
    ['棚卸し調整', 0, 27, MEMBER, 'スマホ', ''],
  ]);
});

test('メモ: 200文字を超えると拒否し、制御文字や方向制御文字は取り除く', () => {
  const t = setup();
  t.asPhone();
  assert.deepEqual(t.call('stockIn', 'A001', 1, 'x'.repeat(201)), { ok: false, kind: '入力', message: t.MSG.BAD_MEMO });
  assert.deepEqual(t.call('stockIn', 'A001', 1, 123), { ok: false, kind: '入力', message: t.MSG.BAD_MEMO });
  assert.equal(t.call('stockIn', 'A001', 1, 'あ'.repeat(200)).ok, true);
  assert.equal(t.call('stockIn', 'A001', 1, ' 請求\u202efdp.exe\u0007\n ').ok, true);
  assert.equal(t.call('stockIn', 'A001', 1, undefined).ok, true);
  assert.deepEqual(t.history().slice(-3).map(r => r[8]), ['あ'.repeat(200), '請求fdp.exe', '']);
});

test('数式の注入: メモ・品名・保管場所に = + - @（全角も）で始まる値を入れても数式にならない', () => {
  const t = setup();
  t.asPhone();
  const values = ['=IMPORTXML("https://example.com","//a")', '+1+1', '-1+2', '@SUM(1)', '＝1+1', '＋1'];
  values.forEach(v => assert.equal(t.call('stockIn', 'A001', 1, v).ok, true, v));
  assert.deepEqual(t.history().slice(-6).map(r => r[8]), values);
  assert.match(t.menu('registerItem', ['B001', '=HYPERLINK("https://example.com")', '@棚', '1', 'yes'])[1], /^登録しました。/);
  assert.deepEqual(t.stock()[3].slice(0, 4), ['B001', '=HYPERLINK("https://example.com")', 1, '@棚']);
  assert.deepEqual(t.ss.formulas(), []);
});

test('ID: 数字だけのIDも先頭の0が消えず、文字列のまま扱う', () => {
  const t = setup();
  t.menu('registerItem', ['0012', '六角レンチ', '', '3', 'yes']);
  assert.equal(t.stock()[3][0], '0012');
  t.asPhone();
  assert.equal(t.call('getItem', '0012').item.id, '0012');
  assert.equal(t.call('stockIn', '0012', 2, '').item.qty, 5);
  assert.deepEqual(t.history().slice(-1)[0].slice(1, 3), ['0012', '六角レンチ']);
});

// ───────────── 混雑・想定外のエラー・データの異常 ─────────────

test('ロック: ほかの処理中は「混雑」として返し、在庫は変えない', () => {
  const t = setup();
  t.asPhone();
  t.env.lockHeld = true; // ほかの人の処理がロックを持っている
  const before = t.ss.snapshot(['エラーログ']);
  assert.deepEqual(t.call('stockIn', 'A001', 1, ''), { ok: false, kind: '混雑', message: t.MSG.BUSY });
  assert.equal(t.ss.snapshot(['エラーログ']), before);
  assert.deepEqual(t.errors().map(r => [r[1], r[2], r[5]]), [['混雑', '入庫', t.MSG.BUSY]]);
  t.env.lockHeld = false;
  assert.equal(t.call('stockIn', 'A001', 1, '').ok, true);
});

test('想定外のエラー: 画面には内部情報を出さず、エラーログに詳細を残す。ロックは解放する', () => {
  const t = setup();
  t.asPhone();
  t.ss.failOn = { sheet: '履歴', method: 'setValues', message: 'Service Spreadsheets timed out while accessing document with id 1AbCdEf.' };
  const r = t.call('stockIn', 'A001', 1, '');
  assert.deepEqual(r, { ok: false, kind: 'システム', message: t.MSG.SYSTEM });
  assert.equal(t.env.lockHeld, false);
  assert.equal(t.qty('A001'), 50); // 履歴に書けなければ在庫数も変えない
  const [row] = t.errors();
  assert.deepEqual(row.slice(1, 6), ['システム', '入庫', 'A001', MEMBER, t.MSG.SYSTEM]);
  assert.match(row[6], /^Error: Service Spreadsheets timed out while accessing document with id 1AbCdEf\./);
  assert.ok(t.env.logs.some(([level, text]) => level === 'error' && text.includes('timed out')));
});

test('エラーログ: 書き込みに失敗しても、画面への返事は壊れない', () => {
  const t = setup();
  t.asPhone();
  t.ss.failOn = { sheet: 'エラーログ', method: 'appendRow' };
  assert.deepEqual(t.call('getItem', 'Z999'), { ok: false, kind: '入力', message: '商品ID「Z999」は登録されていません。IDを確かめてください。' });
  assert.ok(t.env.logs.some(([level, text]) => level === 'error' && text.includes('エラーログに書き込めませんでした')));
});

test('データの異常: 在庫数が整数でない・IDが重複しているときは「システム」として扱い、利用者には詳細を出さない', () => {
  const t = setup();
  t.set('在庫', 2, 3, [['abc']]);
  t.set('在庫', 5, 1, [['a002', '重複した行', 1, '', '']]);
  t.asPhone();
  assert.deepEqual(t.call('getItem', 'A001'), { ok: false, kind: 'システム', message: t.MSG.SYSTEM });
  assert.deepEqual(t.call('stockIn', 'A002', 1, ''), { ok: false, kind: 'システム', message: t.MSG.SYSTEM });
  const log = t.errors();
  assert.match(log[0][6], /「在庫」シートの商品ID「A001」の在庫数が正しくありません（abc）/);
  assert.match(log[1][6], /「在庫」シートに商品ID「A002」が複数あります/);
  assert.equal(t.call('getItem', 'A003').ok, true); // ほかの商品は使える
});

test('シートがない: 利用者には詳細を出さず、オーナーには直し方を示す', () => {
  const t = setup({ init: false });
  t.asPhone();
  assert.deepEqual(t.call('getItem', 'A001'), { ok: false, kind: 'システム', message: t.MSG.SYSTEM });
  assert.deepEqual(t.menu('checkStock'), ['「在庫」シートがありません。メニューの「在庫管理 → 初期セットアップ（初回のみ）」を実行してください。']);
  assert.ok(t.env.logs.some(([, text]) => text.includes('「在庫」シートがありません')));
});

// ───────────── Webアプリの画面を開く（doGet） ─────────────

test('doGet: QRのIDとアカウントをエスケープして画面に渡す', async () => {
  const t = setup();
  const attack = '"><img src=x onerror=alert(1)>';
  const p = await openPhone(t, attack);
  const html = p.out.getContent();
  assert.ok(!html.includes('<img src=x'));
  assert.ok(html.includes(escapeHtml(attack)));
  assert.equal(p.$('boot').dataset.id, attack); // 画面のスクリプトには元の文字列のまま届く
  assert.equal(p.$('boot').dataset.email, MEMBER);
  assert.deepEqual(Object.keys(JSON.parse(p.$('boot').dataset.msg)).sort(), ['BAD_ACTUAL', 'BAD_ID', 'BAD_QTY', 'NETWORK']);
  assert.equal(p.out.title, '在庫照合');
  assert.equal(p.out.meta.viewport, 'width=device-width, initial-scale=1');
  assert.deepEqual(p.calls, [['getItem', attack]]);
  assert.equal(p.$('msg').textContent, t.MSG.BAD_ID);
  // 長すぎるIDは64文字で切る
  const long = t.ctx.doGet({ parameter: { id: 'A'.repeat(500) } });
  assert.ok(long.getContent().includes(`data-id="${'A'.repeat(64)}"`));
});

test('doGet: 画面を作れないときはエラーを記録し、内部情報を出さない', () => {
  const t = setup();
  t.asPhone();
  t.env.failTemplate = true;
  const out = t.ctx.doGet({ parameter: { id: 'A001' } });
  assert.ok(out.getContent().includes(escapeHtml(t.MSG.SYSTEM)));
  assert.ok(!out.getContent().includes('No HTML file'));
  const [row] = t.errors();
  assert.deepEqual(row.slice(1, 5), ['システム', '画面を開く', 'A001', MEMBER]);
  assert.match(row[6], /No HTML file named Index was found/);
});

// ───────────── スマホの画面（Index.html）を動かす ─────────────

test('画面: QRから開くと自動で照合し、商品・在庫数・記録されるアカウントを表示する', async () => {
  const t = setup();
  const p = await openPhone(t, 'A001');
  assert.deepEqual(p.calls, [['getItem', 'A001']]);
  assert.equal(p.$('item').hidden, false);
  assert.equal(p.$('name').textContent, 'ボールペン（黒）');
  assert.equal(p.$('itemId').textContent, 'A001');
  assert.equal(p.$('place').textContent, '棚A-1');
  assert.equal(p.$('qty').textContent, '50');
  assert.equal(p.$('email').textContent, MEMBER);
  assert.equal(p.$('msg').textContent, '');
  assert.equal(p.$('amount').max, '99');
  assert.ok(p.$('searchBtn').disabled === false);
});

test('画面: IDを手で入力して照合できる。見つからないときは案内を出す', async () => {
  const t = setup();
  const p = await openPhone(t);
  assert.deepEqual(p.calls, []);
  assert.equal(p.$('item').hidden, true);
  p.$('idInput').value = 'z999';
  p.$('searchBtn').click();
  await settle();
  assert.equal(p.$('msg').textContent, '商品ID「z999」は登録されていません。IDを確かめてください。');
  assert.equal(p.$('msg').className, 'err');
  p.$('idInput').value = 'a002';
  p.$('idInput').dispatch('keydown', { key: 'Enter' });
  await settle();
  assert.equal(p.$('name').textContent, 'A4コピー用紙');
  assert.equal(p.$('msg').textContent, '');
});

test('画面: 入庫・出庫・棚卸し調整がサーバーに届き、表示と在庫シートが変わる。確認で取り消すと何も送らない', async () => {
  const t = setup();
  const p = await openPhone(t, 'A001');
  p.$('amount').value = '5';
  p.$('memo').value = '納品';
  p.$('inBtn').click();
  await settle();
  assert.match(p.confirms[0], /入庫：5 個でよろしいですか？/);
  assert.deepEqual(p.calls[1], ['stockIn', 'A001', 5, '納品']);
  assert.equal(p.$('qty').textContent, '55');
  assert.match(p.$('msg').textContent, /^入庫しました（5 個）。在庫は 55 個です。（\d{2}:\d{2}）$/);
  assert.equal(p.$('msg').className, 'ok');
  assert.equal(p.$('memo').value, '');

  p.$('amount').value = '3';
  p.$('outBtn').click();
  await settle();
  assert.deepEqual(p.calls[2], ['stockOut', 'A001', 3, '']);
  assert.equal(p.$('qty').textContent, '52');

  p.$('actual').value = '50';
  p.$('adjustBtn').click();
  await settle();
  assert.match(p.confirms[2], /在庫数を 52 → 50（-2）に合わせます。/);
  assert.match(p.$('msg').textContent, /^棚卸し調整しました（-2）。在庫は 50 個です。/);
  assert.equal(t.qty('A001'), 50);

  p.confirmAnswers.push(false);
  p.$('inBtn').click();
  await settle();
  assert.equal(p.calls.length, 4);
  assert.deepEqual(t.history().slice(-3).map(r => [r[3], r[4], r[7]]), [['入庫', 5, 'スマホ'], ['出庫', -3, 'スマホ'], ['棚卸し調整', -2, 'スマホ']]);
});

test('画面: 範囲外の数はサーバーに送らずに案内する', async () => {
  const t = setup();
  const p = await openPhone(t, 'A001');
  for (const v of ['0', '100', '1.5', '', '-1']) {
    p.$('amount').value = v;
    p.$('inBtn').click();
    await settle();
    assert.equal(p.$('msg').textContent, t.MSG.BAD_QTY, v);
  }
  for (const v of ['', '100', '-1']) {
    p.$('actual').value = v;
    p.$('adjustBtn').click();
    await settle();
    assert.equal(p.$('msg').textContent, t.MSG.BAD_ACTUAL, v);
  }
  assert.equal(p.calls.length, 1);
  assert.equal(p.confirms.length, 0);
});

test('画面: 在庫が足りないときは、サーバーの案内と最新の在庫数を表示する', async () => {
  const t = setup();
  const p = await openPhone(t, 'A003');
  assert.equal(p.$('qty').textContent, '15');
  t.call('stockOut', 'A003', 10, ''); // 別の人が先に出庫した
  p.$('amount').value = '8';
  p.$('outBtn').click();
  await settle();
  assert.match(p.$('msg').textContent, /^在庫が足りません（現在 5 個）。/);
  assert.equal(p.$('msg').className, 'err');
  assert.equal(p.$('qty').textContent, '5');
});

test('画面: 通信できないときは英語ではなく日本語で案内する。処理中はボタンを押せない', async () => {
  const t = setup();
  const p = await openPhone(t, 'A001');
  p.network = 'down';
  p.$('inBtn').click();
  assert.equal(p.$('inBtn').disabled, true);
  assert.equal(p.$('searchBtn').disabled, true);
  assert.equal(p.$('msg').textContent, '処理中です…');
  p.$('outBtn').click(); // 処理中の2回目は無視する
  await settle();
  assert.equal(p.calls.length, 2);
  assert.equal(p.$('msg').textContent, t.MSG.NETWORK);
  assert.ok(!p.$('msg').textContent.includes('NetworkError'));
  assert.equal(p.$('inBtn').disabled, false);
  assert.equal(t.qty('A001'), 50);
});

// ───────────── メニュー：商品登録・在庫調整・照合・再計算 ─────────────

test('商品登録: 入力した内容で登録し、初期在庫を「初期登録」として履歴に残す', () => {
  const t = setup();
  const alerts = t.menu('registerItem', ['b010', 'ガムテープ', '棚C-1', '12', 'yes']);
  assert.equal(t.env.prompts.length, 4);
  assert.match(alerts[0], /次の内容で登録します。よろしいですか？\n\nID：b010\n品名：ガムテープ\n保管場所：棚C-1\n初期在庫数：12/);
  assert.match(alerts[1], /^登録しました。/);
  assert.deepEqual(t.stock()[3].slice(0, 4), ['b010', 'ガムテープ', 12, '棚C-1']);
  assert.deepEqual(t.history()[3].slice(1), ['b010', 'ガムテープ', '初期登録', 12, 12, OWNER, '商品登録', '']);
  t.asPhone();
  assert.equal(t.call('getItem', 'B010').item.qty, 12);
});

test('商品登録: 重複・正しくない値・取り消しでは何も登録せず、理由を示す', () => {
  const t = setup();
  const cases = [
    [['a001'], ['商品ID「a001」はすでに登録されています。別のIDにしてください。']],
    [['B 1'], [t.MSG.BAD_ID]],
    [['B011', ''], [t.MSG.BAD_NAME]],
    [['B011', 'x'.repeat(101)], [t.MSG.BAD_NAME]],
    [['B011', '品', 'x'.repeat(101)], [t.MSG.BAD_PLACE]],
    [['B011', '品', '', '100'], [t.MSG.BAD_INITIAL]],
    [['B011', '品', '', '-1'], [t.MSG.BAD_INITIAL]],
    [[null], []],
    [['B011', null], []],
    [['B011', '品', '', '5', 'no'], null],
  ];
  for (const [answers, expected] of cases) {
    const alerts = t.menu('registerItem', answers);
    if (expected) assert.deepEqual(alerts, expected, JSON.stringify(answers));
  }
  assert.equal(t.stock().length, 3);
  assert.equal(t.history().length, 3);
});

test('在庫調整: 複数行をまとめて反映し、結果に「反映済み」を書く。もう一度実行しても二重に反映しない', () => {
  const t = setup();
  t.adjustRows([['A001', '入庫', 10, '入荷'], ['A001', '出庫', 5], ['A002', '棚卸し調整', 28, '数え直し'], ['a003', '出庫', 15]]);
  const alerts = t.menu('applyAdjustments', ['yes']);
  assert.match(alerts[0], /^4 行を反映します。よろしいですか？\n\n2行目：A001　入庫　10\n3行目：A001　出庫　5\n4行目：A002　棚卸し調整　28\n5行目：a003　出庫　15$/);
  assert.match(alerts[1], /^4 行を反映しました。/);
  assert.deepEqual(t.stock().map(r => r[2]), [55, 28, 0]);
  assert.deepEqual(t.history().slice(3).map(r => r.slice(1)), [
    ['A001', 'ボールペン（黒）', '入庫', 10, 60, OWNER, '在庫調整シート', '入荷'],
    ['A001', 'ボールペン（黒）', '出庫', -5, 55, OWNER, '在庫調整シート', ''],
    ['A002', 'A4コピー用紙', '棚卸し調整', -2, 28, OWNER, '在庫調整シート', '数え直し'],
    ['A003', 'ホッチキス針', '出庫', -15, 0, OWNER, '在庫調整シート', ''],
  ]);
  assert.ok(t.results().every(r => /^反映済み（\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}）$/.test(r)));

  assert.deepEqual(t.menu('applyAdjustments'), ['反映する行がありません。「在庫調整」シートで、商品ID・操作・数量を入力してください。']);
  assert.equal(t.history().length, 7);

  // 反映済みの下に足した行だけを反映する
  t.set('在庫調整', 6, 1, [['A002']]);
  t.set('在庫調整', 6, 3, [['入庫', 2, '']]);
  assert.match(t.menu('applyAdjustments', ['yes'])[0], /^1 行を反映します。/);
  assert.equal(t.qty('A002'), 30);
  assert.match(t.menu('checkStock')[0], /一致しています/);
});

test('在庫調整: 1行でも問題があれば何も反映せず、問題のある行の「結果」に理由を書く', () => {
  const t = setup();
  t.adjustRows([['A001', '入庫', 10], ['Z999', '出庫', 1], ['A002', '入庫', 0], ['A003', '移動', 1], ['A003', '出庫', 16]]);
  const before = t.ss.snapshot(['エラーログ', '在庫調整']);

  // 1回目：入力の形が正しくない行（数量0、操作が違う）
  assert.deepEqual(t.menu('applyAdjustments'), [t.get("zkMsg_('ADJUST_ERRORS', { count: 2 })")]);
  assert.deepEqual(t.results(), ['', '', '要修正：' + t.MSG.BAD_QTY, '要修正：' + t.MSG.BAD_OP, '']);
  assert.equal(t.ss.snapshot(['エラーログ', '在庫調整']), before);

  // 2回目：形は正しいが、在庫と合わない行（登録されていないID、在庫不足）
  // A003 は 5行目の出庫1 を差し引いた 14 個で、6行目の出庫16 を確かめる（上の行から順に積み重ねる）
  t.set('在庫調整', 4, 3, [['入庫', 1, '']]);
  t.set('在庫調整', 5, 3, [['出庫', 1, '']]);
  const alerts = t.menu('applyAdjustments', ['yes']);
  assert.equal(alerts.length, 2);
  assert.match(alerts[0], /^5 行を反映します。/);
  assert.equal(alerts[1], t.get("zkMsg_('ADJUST_ERRORS', { count: 2 })"));
  assert.deepEqual(t.results(), [
    '',
    '要修正：商品ID「Z999」は登録されていません。IDを確かめてください。',
    '',
    '',
    '要修正：在庫が足りません（現在 14 個）。数量を確かめてください。実際の数と合わないときは「棚卸し調整」で直してください。',
  ]);
  assert.equal(t.ss.snapshot(['エラーログ', '在庫調整']), before);

  // 確認で「いいえ」なら何も変えない
  t.set('在庫調整', 3, 1, [['A002']]);
  t.set('在庫調整', 6, 3, [['出庫', 1, '']]);
  t.menu('applyAdjustments', ['no']);
  assert.equal(t.ss.snapshot(['エラーログ', '在庫調整']), before);
  assert.deepEqual(t.errors().map(r => [r[1], r[2]]), [['入力', '在庫調整を反映'], ['入力', '在庫調整を反映']]);
});

test('照合（メニュー）: 一致していれば一致と、不一致があれば内容を示す。何も変更しない', () => {
  const t = setup();
  assert.deepEqual(t.menu('checkStock'), ['在庫数と履歴は一致しています（3 件）。']);
  t.set('在庫', 2, 3, [[52]]);
  t.set('在庫', 3, 3, [['']]);
  t.ss.sheet('履歴').appendRow(['2026/12/23', 'Z999', '消えた商品', '入庫', 4, 4, OWNER, 'スマホ', '']);
  t.ss.sheet('履歴').appendRow(['2026/12/23', 'A003', 'ホッチキス針', '入庫', 'x', '', OWNER, 'スマホ', '']);
  const before = t.ss.snapshot(['エラーログ']);
  const [text] = t.menu('checkStock');
  assert.match(text, /^4 件の問題があります。何も変更していません。/);
  assert.match(text, /A001 ボールペン（黒）：在庫数 52 → 履歴の合計 50/);
  assert.match(text, /A002 A4コピー用紙：在庫数 空欄 → 履歴の合計 30/);
  assert.match(text, /「履歴」シートの6行目：変動数が整数ではありません（x）/);
  assert.match(text, /商品ID「Z999」は履歴にありますが、「在庫」シートにありません（履歴の合計 4）/);
  assert.match(text, /履歴から在庫数を再計算/);
  assert.equal(t.ss.snapshot(['エラーログ']), before);
});

test('再計算: 確認のうえ、在庫数を履歴の合計に書き換える。「いいえ」なら何もしない', () => {
  const t = setup();
  t.set('在庫', 2, 3, [[52]]);
  t.set('在庫', 3, 3, [['']]);
  const before = t.ss.snapshot(['エラーログ']);
  const no = t.menu('recalculateStock', ['no']);
  assert.match(no[0], /^2 件の在庫数を、履歴の合計に書き換えます。よろしいですか？/);
  assert.equal(t.ss.snapshot(['エラーログ']), before);

  const yes = t.menu('recalculateStock', ['yes']);
  assert.equal(yes[1], '2 件の在庫数を書き換えました。');
  assert.deepEqual(t.stock().map(r => r[2]), [50, 30, 15]);
  assert.ok(isDate(t.stock()[1][4]));
  assert.equal(t.history().length, 3); // 履歴は変えない
  assert.deepEqual(t.menu('recalculateStock'), ['在庫数と履歴は一致しています（3 件）。直すものはありません。']);
});

// ───────────── QRコードの印刷 ─────────────

/** 16進数の文字列から模様に戻す */
function hexToModules(hex, size) {
  const bit = i => (parseInt(hex[i >> 2], 16) >> (3 - (i & 3))) & 1;
  return Array.from({ length: size }, (_, y) => Array.from({ length: size }, (_, x) => bit(y * size + x) === 1));
}

test('QR印刷: 設定B1のURLが正しくなければ開かず、直し方を示す', () => {
  const t = setup();
  for (const v of ['', 'https://example.com/exec', 'http://script.google.com/macros/s/ABC/exec', 'https://script.google.com/macros/s/ABC/dev',
    WEBAPP_URL + '?id=A001', 'javascript:alert(1)']) {
    t.set('設定', 1, 2, [[v]]);
    assert.deepEqual(t.menu('openQrPrint'), [t.MSG.BAD_URL], v);
  }
  assert.equal(t.env.dialogs.length, 0);
});

test('QR印刷: 各商品のURLを入れたQRを2cmで描き、チェックを外した商品は印刷しない', async () => {
  const t = setup();
  t.set('設定', 1, 2, [[WEBAPP_URL]]);
  assert.deepEqual(t.menu('openQrPrint'), []);
  const [dialog] = t.env.dialogs;
  assert.equal(dialog.title, 'QRコードを印刷');
  assert.deepEqual([dialog.output.width, dialog.output.height], [900, 650]);
  const p = openPage(dialog.output.getContent(), t);
  const labels = p.$('sheet').children;
  assert.deepEqual(labels.map(l => l.children[2].textContent), ['A001', 'A002', 'A003']);
  assert.deepEqual(labels.map(l => l.children[3].textContent), ['ボールペン（黒）', 'A4コピー用紙', 'ホッチキス針']);
  const encode = t.get('zkQrEncode_');
  for (const label of labels) {
    const id = label.children[2].textContent;
    const expected = encode(`${WEBAPP_URL}?id=${id}`).modules;
    const size = expected.length;
    const svg = label.children[1];
    assert.equal(svg.getAttribute('width'), (20 * (size + 8) / size).toFixed(3) + 'mm');
    assert.equal(svg.getAttribute('viewBox'), `-4 -4 ${size + 8} ${size + 8}`);
    // 描いた黒い四角を模様に戻し、作ったQRと1マスずつ比べる
    const drawn = Array.from({ length: size }, () => new Array(size).fill(false));
    for (const m of svg.children[1].getAttribute('d').matchAll(/M(\d+) (\d+)h(\d+)v1h-(\d+)z/g)) {
      assert.equal(m[3], m[4]);
      for (let x = +m[1]; x < +m[1] + +m[3]; x++) drawn[+m[2]][x] = true;
    }
    assert.deepEqual(drawn, plain(expected), id);
  }
  assert.deepEqual([...new Set(p.namespaces)], ['http://www.w3.org/2000/svg']);
  assert.equal(p.$('count').textContent, '印刷する枚数：3 枚');
  assert.match(p.$('note').textContent, /2cm 角で印刷されます/);

  p.$('noneBtn').click();
  assert.equal(p.$('count').textContent, '印刷する枚数：0 枚');
  assert.equal(p.$('printBtn').disabled, true);
  const first = labels[0].children[0].children[0];
  first.checked = true;
  first.dispatch('change');
  assert.equal(p.$('count').textContent, '印刷する枚数：1 枚');
  assert.deepEqual(labels.map(l => l.classList.contains('off')), [false, true, true]);
  p.$('printBtn').click();
  assert.equal(p.printed, 1);
  p.$('allBtn').click();
  assert.equal(p.$('count').textContent, '印刷する枚数：3 枚');
});

test('QR印刷: 形式の正しくないIDはQRを作らず、画面で知らせる（エスケープして表示）', () => {
  const t = setup();
  t.set('設定', 1, 2, [[WEBAPP_URL]]);
  t.set('在庫', 5, 1, [['<b>x', '手で書いた行', 1, '', '']]);
  t.menu('openQrPrint');
  const html = t.env.dialogs[0].output.getContent();
  assert.ok(html.includes(escapeHtml(t.get("zkMsg_('QR_SKIPPED', { ids: '<b>x' })"))));
  assert.ok(!html.includes('<b>x'));
  const p = openPage(html, t);
  assert.equal(p.$('sheet').children.length, 3);
});

// ───────────── QRコードの作り方そのもの ─────────────

test('QR: 型番ごとの容量が、規格表のバイトモードの文字数と一致する', () => {
  const dc = setup({ init: false }).get('zkQrDataCodewords_');
  const cap = (v, e) => Math.floor((dc(v, e) * 8 - 4 - (v <= 9 ? 8 : 16)) / 8);
  const KNOWN = {
    1: [17, 14, 11, 7], 2: [32, 26, 20, 14], 3: [53, 42, 32, 24], 4: [78, 62, 46, 34], 5: [106, 84, 60, 44],
    6: [134, 106, 74, 58], 7: [154, 122, 86, 64], 8: [192, 152, 108, 84], 9: [230, 180, 130, 98], 10: [271, 213, 151, 119],
    20: [858, 666, 482, 382], 30: [1732, 1370, 982, 742], 40: [2953, 2331, 1663, 1273],
  };
  for (const [v, caps] of Object.entries(KNOWN)) assert.deepEqual([0, 1, 2, 3].map(e => cap(+v, e)), caps, `型番 ${v}`);
});

test('QR: 別の実装（qrencode）で作った模様と、1マスずつ一致する', () => {
  // qrencode 4.1（-8 -l 各レベル -m 0）で作った模様を、このファイルと同じ16進数にして SHA-256 を取ったもの。
  // マスクの選び方は実装によって違ってよい（どれも正しいQR）ので、qrencode が選んだマスクに合わせて比べる。
  const KNOWN = [
    { text: 'A001', ecl: 0, version: 1, mask: 7, sha256: 'dc0c440e82b0106065d4edb9d8314a774c2985a375e7313860a427f3df42555e' },
    { text: 'https://script.google.com/a/macros/example.com/s/AKfycbTEST/exec?id=A001', ecl: 1, version: 5, mask: 1, sha256: '03fd76e8206043382680a6a220e2e3721ccb557e46881e72232b4a63479b6060' },
    { text: 'The quick brown fox jumps over the lazy dog. 0123456789 ~!@#$%^&*()_+-=[]{}', ecl: 2, version: 7, mask: 6, sha256: '1073dfbc9218850cdc598b816514f93347dca63c1341f3497202ed43d618ea9d' },
    { text: 'ZAIKO-COUNT/known-answer/version-8/level-H/0123456789/abcdefghijklmnopqrstu', ecl: 3, version: 8, mask: 4, sha256: '0eb9638da7596fde1dd6c27dafd4612bd25c90ffe4e4045b2b621850f44b42af' },
    { text: 'L'.repeat(150) + '/16bit-length/' + 'x'.repeat(136), ecl: 0, version: 11, mask: 2, sha256: 'b18c121120560ffeccb966615412437e702faada007268f2ec9d70338dd3b22f' },
  ];
  const t = setup({ init: false });
  const encode = t.get('zkQrEncode_');
  const toHex = t.get('zkQrToHex_');
  for (const k of KNOWN) {
    const qr = encode(k.text, { ecl: k.ecl, mask: k.mask });
    assert.equal(qr.version, k.version, k.text.slice(0, 20));
    assert.equal(crypto.createHash('sha256').update(toHex(qr.modules)).digest('hex'), k.sha256, k.text.slice(0, 20));
  }
});

test('QR: 実際のURL（約140文字）は型番8・誤り訂正M（49×49マス）になり、2cmなら1マス約0.41mm', () => {
  const t = setup({ init: false });
  const qr = t.get('zkQrEncode_')(`${WEBAPP_URL}?id=${'A'.repeat(32)}`);
  assert.deepEqual([qr.version, qr.ecl, qr.size], [8, 'M', 49]);
  assert.ok(20 / qr.size > 0.4);
  // 短ければ、同じ大きさのまま誤り訂正を強くする
  assert.equal(t.get('zkQrEncode_')('A001').ecl, 'H');
});

test('QR: 半角の英数字と記号以外や、入りきらない長さは作らない', () => {
  const encode = setup({ init: false }).get('zkQrEncode_');
  assert.throws(() => encode('在庫'), /半角の英数字と記号だけ/);
  assert.throws(() => encode('a\nb'), /半角の英数字と記号だけ/);
  assert.throws(() => encode('x'.repeat(2332)), /入りきりません/);
  assert.equal(encode('x'.repeat(2331)).version, 40);
});

const HAS_ZBAR = (() => {
  try {
    execFileSync('zbarimg', ['--version'], { stdio: 'ignore' });
    return true;
  } catch (e) {
    return false;
  }
})();

test('QR: zbarimg が入っていれば、型番1〜40の模様を実際に読み取れる', { skip: HAS_ZBAR ? false : 'zbarimg がないので省略' }, () => {
  const t = setup({ init: false });
  const encode = t.get('zkQrEncode_');
  const dc = t.get('zkQrDataCodewords_');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zaiko-qr-'));
  let seed = 12345;
  const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const text = n => Array.from({ length: n }, () => String.fromCharCode(0x21 + Math.floor(rand() * 94))).join('');
  const cases = [];
  for (let v = 1; v <= 40; v++) cases.push({ v, e: v % 4 });
  for (let e = 0; e < 4; e++) cases.push({ v: 8, e }); // 実際に使う大きさは全レベルで
  try {
    for (const { v, e } of cases) {
      const cap = Math.floor((dc(v, e) * 8 - 4 - (v <= 9 ? 8 : 16)) / 8);
      const s = text(cap); // その型番にぎりぎり入る長さ
      const qr = encode(s, { ecl: e });
      assert.equal(qr.version, v);
      const scale = qr.size > 100 ? 3 : 4;
      const w = (qr.size + 8) * scale;
      const img = Buffer.alloc(w * w, 255);
      qr.modules.forEach((row, y) => row.forEach((d, x) => {
        if (!d) return;
        for (let dy = 0; dy < scale; dy++) img.fill(0, ((y + 4) * scale + dy) * w + (x + 4) * scale, ((y + 4) * scale + dy) * w + (x + 5) * scale);
      }));
      const file = path.join(dir, 'qr.pgm');
      fs.writeFileSync(file, Buffer.concat([Buffer.from(`P5\n${w} ${w}\n255\n`), img]));
      const got = execFileSync('zbarimg', ['--raw', '-q', '-Sdisable', '-Sqrcode.enable', '-Sbinary', file], { encoding: 'latin1' }).replace(/\n$/, '');
      assert.equal(got, s, `型番 ${v}・レベル ${'LMQH'[e]}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ───────────── メニュー ─────────────

test('メニュー: 「在庫管理」に6つの項目があり、どれも外から呼べる関数を指す', () => {
  const t = setup({ init: false });
  t.ctx.onOpen();
  assert.equal(t.env.menu.name, '在庫管理');
  const items = t.env.menu.items.filter(i => i[0] !== '-');
  assert.deepEqual(items.map(i => i[1]).sort(), MENU_FUNCTIONS.slice().sort());
  assert.deepEqual(items.map(i => i[0]), ['初期セットアップ（初回のみ）', '商品を登録', '在庫調整を反映', 'QRコードを印刷', '履歴と在庫数を照合', '履歴から在庫数を再計算']);
});

// ───────────── ドキュメント ─────────────

/** マークダウンの見出しの下にある最初の表の、1列目の値（見出し行は除く） */
function docTableFirstColumn(md, heading) {
  const lines = md.split('\n');
  const start = lines.findIndex(l => /^#{2,3} /.test(l) && l.replace(/^#+ /, '').trim() === heading);
  assert.ok(start >= 0, `見出し「${heading}」がありません`);
  const out = [];
  let inTable = false;
  for (const l of lines.slice(start + 1)) {
    if (/^#{1,3} /.test(l)) break;
    if (!l.startsWith('|')) {
      if (inTable) break;
      continue;
    }
    if (!inTable) { inTable = true; continue; } // 見出し行
    if (/^\|[\s|:-]+\|$/.test(l)) continue; // 区切り行
    out.push(l.split('|')[1].trim());
  }
  return out;
}

const docMessages = t => Object.fromEntries(Object.entries(plain(t.MSG)).map(([k, v]) => [k, v.replace(/\{\w+\}/g, '〇')]));

test('ドキュメント: 管理者マニュアルの「エラーメッセージ一覧」が、コードのメッセージと一字一句一致する（過不足なし）', () => {
  const msgs = docMessages(setup({ init: false }));
  const listed = docTableFirstColumn(read('管理者マニュアル.md'), 'エラーメッセージ一覧');
  assert.deepEqual(listed.filter(m => !Object.values(msgs).includes(m)), [], 'コードにないメッセージ');
  assert.deepEqual(Object.keys(msgs).filter(k => !listed.includes(msgs[k])), [], 'マニュアルにないメッセージ');
  assert.equal(new Set(listed).size, listed.length, '同じメッセージが2回あります');
});

test('ドキュメント: 利用者マニュアルに、スマホに出るメッセージがすべて一字一句同じで載っている', () => {
  const msgs = docMessages(setup({ init: false }));
  const phone = ['AUTH', 'BUSY', 'SYSTEM', 'NETWORK', 'BAD_ID', 'NOT_FOUND', 'BAD_QTY', 'BAD_ACTUAL', 'BAD_MEMO', 'SHORTAGE', 'OVER_MAX'];
  const listed = docTableFirstColumn(read('利用者マニュアル.md'), '4. 画面に出るメッセージと、すること');
  assert.deepEqual(listed, phone.map(k => msgs[k]));
});

test('ドキュメント: マニュアルとメッセージに出てくる「在庫管理 → …」が、実際のメニュー名と一致する', () => {
  const t = setup({ init: false });
  t.ctx.onOpen();
  const items = t.env.menu.items.filter(i => i[0] !== '-').map(i => i[0]);
  const texts = ['管理者マニュアル.md', '利用者マニュアル.md', '動作確認.md', '../README.md'].map(read).concat(Object.values(plain(t.MSG)));
  const named = new Set(texts.flatMap(s => [...s.matchAll(/在庫管理 → ([^*」\n]+?)(?:\*\*|」)/g)].map(m => m[1].trim())));
  assert.ok(named.size >= 5);
  assert.deepEqual([...named].filter(n => !items.includes(n)), []);
});
