/**
 * QRコードを作る（外部サービスを使わない）
 *
 * 印刷用の画面（QrPrint.html）に渡す白黒の模様を作る。画像にするのは画面側。
 * JIS X 0510（ISO/IEC 18004）の手順どおりに作る。文字はバイトモードで入れ、使えるのは半角の英数字と記号だけ。
 * 誤り訂正レベルは M 以上にする。同じ大きさに収まるなら、より強いレベル（Q、H）に上げる。
 */

/** 誤り訂正レベル。添字の順（0=L、1=M、2=Q、3=H）で下の表を引く。bits は形式情報に入れる値 */
const ZK_QR_LEVELS = [
  { name: 'L', bits: 1 },
  { name: 'M', bits: 0 },
  { name: 'Q', bits: 3 },
  { name: 'H', bits: 2 },
];

/** 型番ごとの、1ブロックあたりの誤り訂正コード語の数（添字 0 は使わない） */
const ZK_QR_ECC_PER_BLOCK = [
  [-1, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
  [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28],
  [-1, 13, 22, 18, 26, 18, 24, 18, 22, 20, 24, 28, 26, 24, 20, 30, 24, 28, 28, 26, 30, 28, 30, 30, 30, 30, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
  [-1, 17, 28, 22, 16, 22, 28, 26, 26, 24, 28, 24, 28, 22, 24, 24, 30, 28, 28, 26, 28, 30, 24, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
];

/** 型番ごとの、誤り訂正ブロックの数（添字 0 は使わない） */
const ZK_QR_ECC_BLOCKS = [
  [-1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25],
  [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49],
  [-1, 1, 1, 2, 2, 4, 4, 6, 6, 8, 8, 8, 10, 12, 16, 12, 17, 16, 18, 21, 20, 23, 23, 25, 27, 29, 34, 34, 35, 38, 40, 43, 45, 48, 51, 53, 56, 59, 62, 65, 68],
  [-1, 1, 1, 2, 4, 4, 4, 5, 6, 8, 8, 11, 11, 16, 16, 18, 16, 19, 21, 25, 25, 25, 34, 30, 32, 35, 37, 40, 42, 45, 48, 51, 54, 57, 60, 63, 66, 70, 74, 77, 81],
];

/**
 * 文字列からQRコードを作る。
 * @param {string} text 半角の英数字と記号だけ（URLなど）
 * @param {{ecl?: number, version?: number, mask?: number}} [opt] テスト用。ecl を指定すると強いレベルへの引き上げをしない
 * @return {{version: number, size: number, ecl: string, mask: number, modules: boolean[][]}} modules[y][x] が true なら黒
 */
function zkQrEncode_(text, opt) {
  opt = opt || {};
  const s = String(text);
  if (!/^[\x20-\x7e]*$/.test(s)) throw new Error('QRコードに入れられるのは、半角の英数字と記号だけです');
  const bytes = [];
  for (let i = 0; i < s.length; i++) bytes.push(s.charCodeAt(i));

  const fixedEcl = opt.ecl !== undefined;
  const minEcl = fixedEcl ? opt.ecl : 1;
  const fits = (v, e) => zkQrBitsNeeded_(bytes.length, v) <= zkQrDataCodewords_(v, e) * 8;
  let version = 0;
  for (let v = opt.version || 1; v <= (opt.version || 40); v++) {
    if (fits(v, minEcl)) { version = v; break; }
  }
  if (!version) throw new Error('文字が多すぎて、QRコードに入りきりません');
  let ecl = minEcl;
  if (!fixedEcl) for (let e = minEcl + 1; e <= 3; e++) if (fits(version, e)) ecl = e;

  // データを並べる：モード（0100＝バイト）、文字数、データ、終端、0埋め、埋め草
  const capacity = zkQrDataCodewords_(version, ecl) * 8;
  const bits = [];
  const put = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
  put(4, 4);
  put(bytes.length, version <= 9 ? 8 : 16);
  bytes.forEach(b => put(b, 8));
  put(0, Math.min(4, capacity - bits.length));
  put(0, (8 - bits.length % 8) % 8);
  for (let pad = 0xec; bits.length < capacity; pad ^= 0xec ^ 0x11) put(pad, 8);
  const data = [];
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    data.push(b);
  }

  const qr = zkQrNewMatrix_(version, ecl);
  zkQrDrawFunctionPatterns_(qr);
  zkQrDrawCodewords_(qr, zkQrAddEcc_(data, version, ecl));

  // 8種類のマスクを試し、読み取りにくい模様（減点）がいちばん少ないものを選ぶ
  let mask = opt.mask;
  if (mask === undefined) {
    let best = Infinity;
    for (let m = 0; m < 8; m++) {
      zkQrApplyMask_(qr, m);
      zkQrDrawFormatBits_(qr, m);
      const penalty = zkQrPenalty_(qr.modules);
      if (penalty < best) { best = penalty; mask = m; }
      zkQrApplyMask_(qr, m); // 同じマスクをもう一度かけると元に戻る
    }
  }
  zkQrApplyMask_(qr, mask);
  zkQrDrawFormatBits_(qr, mask);
  return { version, size: qr.size, ecl: ZK_QR_LEVELS[ecl].name, mask, modules: qr.modules };
}

/** 模様を、左上から行ごとに並べた16進数の文字列にする（1文字＝4マス。最後は0で埋める） */
function zkQrToHex_(modules) {
  const flat = [];
  modules.forEach(row => row.forEach(dark => flat.push(dark ? 1 : 0)));
  while (flat.length % 4) flat.push(0);
  let hex = '';
  for (let i = 0; i < flat.length; i += 4) hex += ((flat[i] << 3) | (flat[i + 1] << 2) | (flat[i + 2] << 1) | flat[i + 3]).toString(16);
  return hex;
}

function zkQrBitsNeeded_(byteCount, version) {
  return 4 + (version <= 9 ? 8 : 16) + byteCount * 8;
}

/** 型番の中で、データと誤り訂正に使えるマスの数 */
function zkQrRawModules_(version) {
  let result = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const numAlign = Math.floor(version / 7) + 2;
    result -= (25 * numAlign - 10) * numAlign - 55;
    if (version >= 7) result -= 36;
  }
  return result;
}

/** データに使えるコード語（8ビット）の数 */
function zkQrDataCodewords_(version, ecl) {
  return Math.floor(zkQrRawModules_(version) / 8) - ZK_QR_ECC_PER_BLOCK[ecl][version] * ZK_QR_ECC_BLOCKS[ecl][version];
}

// ───────────────────────── 誤り訂正（リード・ソロモン符号） ─────────────────────────

/** データをブロックに分けて誤り訂正コード語を付け、規格どおりに交互に並べる */
function zkQrAddEcc_(data, version, ecl) {
  const numBlocks = ZK_QR_ECC_BLOCKS[ecl][version];
  const eccLen = ZK_QR_ECC_PER_BLOCK[ecl][version];
  const raw = Math.floor(zkQrRawModules_(version) / 8);
  const numShort = numBlocks - raw % numBlocks;
  const shortLen = Math.floor(raw / numBlocks);
  const divisor = zkQrRsDivisor_(eccLen);
  const blocks = [];
  for (let i = 0, k = 0; i < numBlocks; i++) {
    const dat = data.slice(k, k + shortLen - eccLen + (i < numShort ? 0 : 1));
    k += dat.length;
    const ecc = zkQrRsRemainder_(dat, divisor);
    if (i < numShort) dat.push(0); // 短いブロックは長さをそろえるため仮に足す（並べるときに飛ばす）
    blocks.push(dat.concat(ecc));
  }
  const result = [];
  for (let i = 0; i < blocks[0].length; i++) {
    blocks.forEach((block, j) => {
      if (i !== shortLen - eccLen || j >= numShort) result.push(block[i]);
    });
  }
  return result;
}

function zkQrRsDivisor_(degree) {
  const result = new Array(degree).fill(0);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      result[j] = zkQrGfMul_(result[j], root);
      if (j + 1 < degree) result[j] ^= result[j + 1];
    }
    root = zkQrGfMul_(root, 0x02);
  }
  return result;
}

function zkQrRsRemainder_(data, divisor) {
  const result = divisor.map(() => 0);
  data.forEach(b => {
    const factor = b ^ result.shift();
    result.push(0);
    divisor.forEach((coef, i) => { result[i] ^= zkQrGfMul_(coef, factor); });
  });
  return result;
}

/** GF(2^8) のかけ算（既約多項式 0x11D） */
function zkQrGfMul_(x, y) {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z;
}

// ───────────────────────── 模様を描く ─────────────────────────

function zkQrNewMatrix_(version, ecl) {
  const size = version * 4 + 17;
  const grid = () => Array.from({ length: size }, () => new Array(size).fill(false));
  return { version, ecl, size, modules: grid(), isFunction: grid() };
}

function zkQrSet_(qr, x, y, dark) {
  qr.modules[y][x] = dark;
  qr.isFunction[y][x] = true;
}

/** 位置検出パターン・タイミングパターン・位置合わせパターン・形式情報と型番情報の場所を描く */
function zkQrDrawFunctionPatterns_(qr) {
  const size = qr.size;
  for (let i = 0; i < size; i++) {
    zkQrSet_(qr, 6, i, i % 2 === 0);
    zkQrSet_(qr, i, 6, i % 2 === 0);
  }
  [[3, 3], [size - 4, 3], [3, size - 4]].forEach(([cx, cy]) => {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx;
        const y = cy + dy;
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        if (x >= 0 && x < size && y >= 0 && y < size) zkQrSet_(qr, x, y, dist !== 2 && dist !== 4);
      }
    }
  });
  const pos = zkQrAlignmentPositions_(qr.version);
  const n = pos.length;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      // 位置検出パターンと重なる3か所には置かない
      if ((i === 0 && j === 0) || (i === 0 && j === n - 1) || (i === n - 1 && j === 0)) continue;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) zkQrSet_(qr, pos[i] + dx, pos[j] + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
      }
    }
  }
  zkQrDrawFormatBits_(qr, 0); // 場所を確保するための仮の値。マスクを決めたあと描き直す
  if (qr.version >= 7) {
    let rem = qr.version;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const bits = (qr.version << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >>> i) & 1) !== 0;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      zkQrSet_(qr, a, b, dark);
      zkQrSet_(qr, b, a, dark);
    }
  }
}

/** 位置合わせパターンの中心の座標（型番1はなし） */
function zkQrAlignmentPositions_(version) {
  if (version === 1) return [];
  const numAlign = Math.floor(version / 7) + 2;
  const step = Math.floor((version * 8 + numAlign * 3 + 5) / (numAlign * 4 - 4)) * 2;
  const result = [6];
  for (let pos = version * 4 + 17 - 7; result.length < numAlign; pos -= step) result.splice(1, 0, pos);
  return result;
}

/** 形式情報（誤り訂正レベルとマスク）を2か所に描く */
function zkQrDrawFormatBits_(qr, mask) {
  const size = qr.size;
  const data = (ZK_QR_LEVELS[qr.ecl].bits << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  const bits = ((data << 10) | rem) ^ 0x5412;
  const bit = i => ((bits >>> i) & 1) !== 0;
  for (let i = 0; i <= 5; i++) zkQrSet_(qr, 8, i, bit(i));
  zkQrSet_(qr, 8, 7, bit(6));
  zkQrSet_(qr, 8, 8, bit(7));
  zkQrSet_(qr, 7, 8, bit(8));
  for (let i = 9; i < 15; i++) zkQrSet_(qr, 14 - i, 8, bit(i));
  for (let i = 0; i < 8; i++) zkQrSet_(qr, size - 1 - i, 8, bit(i));
  for (let i = 8; i < 15; i++) zkQrSet_(qr, 8, size - 15 + i, bit(i));
  zkQrSet_(qr, 8, size - 8, true); // 常に黒のマス
}

/** データを右下から2列ずつ、上下に往復しながら置く */
function zkQrDrawCodewords_(qr, codewords) {
  const size = qr.size;
  let i = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5; // タイミングパターンの列は飛ばす
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (!qr.isFunction[y][x] && i < codewords.length * 8) {
          qr.modules[y][x] = ((codewords[i >>> 3] >>> (7 - (i & 7))) & 1) !== 0;
          i++;
        }
      }
    }
  }
}

function zkQrApplyMask_(qr, mask) {
  const tests = [
    (x, y) => (x + y) % 2 === 0,
    (x, y) => y % 2 === 0,
    (x, y) => x % 3 === 0,
    (x, y) => (x + y) % 3 === 0,
    (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
    (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
    (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
    (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
  ];
  const invert = tests[mask];
  for (let y = 0; y < qr.size; y++) {
    for (let x = 0; x < qr.size; x++) {
      if (!qr.isFunction[y][x] && invert(x, y)) qr.modules[y][x] = !qr.modules[y][x];
    }
  }
}

// ───────────────────────── マスクの評価（減点の計算） ─────────────────────────

function zkQrPenalty_(m) {
  const size = m.length;
  let result = 0;
  for (let y = 0; y < size; y++) result += zkQrLinePenalty_(i => m[y][i], size);
  for (let x = 0; x < size; x++) result += zkQrLinePenalty_(i => m[i][x], size);
  for (let y = 0; y < size - 1; y++) {
    for (let x = 0; x < size - 1; x++) {
      const c = m[y][x];
      if (c === m[y][x + 1] && c === m[y + 1][x] && c === m[y + 1][x + 1]) result += 3;
    }
  }
  let dark = 0;
  m.forEach(row => row.forEach(c => { if (c) dark++; }));
  const total = size * size;
  result += (Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1) * 10;
  return result;
}

/** 1行（または1列）の減点：同じ色の連続と、位置検出パターンに似た並び（1:1:3:1:1） */
function zkQrLinePenalty_(get, size) {
  let result = 0;
  let runColor = false;
  let runLen = 0;
  const history = [0, 0, 0, 0, 0, 0, 0];
  const addHistory = len => {
    if (history[0] === 0) len += size; // 端の外側は白が続いているものとして数える
    history.pop();
    history.unshift(len);
  };
  const finderLike = () => {
    const n = history[1];
    const core = n > 0 && history[2] === n && history[3] === n * 3 && history[4] === n && history[5] === n;
    return (core && history[0] >= n * 4 && history[6] >= n ? 1 : 0) + (core && history[6] >= n * 4 && history[0] >= n ? 1 : 0);
  };
  for (let i = 0; i < size; i++) {
    const c = get(i);
    if (c === runColor) {
      runLen++;
      if (runLen === 5) result += 3;
      else if (runLen > 5) result++;
    } else {
      addHistory(runLen);
      if (!runColor) result += finderLike() * 40;
      runColor = c;
      runLen = 1;
    }
  }
  if (runColor) {
    addHistory(runLen);
    runLen = 0;
  }
  addHistory(runLen + size);
  result += finderLike() * 40;
  return result;
}
