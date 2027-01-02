'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const APP_JS_PATH = fs.existsSync(path.join(ROOT, 'src', 'app.js'))
  ? path.join(ROOT, 'src', 'app.js')
  : path.join(ROOT, 'app.js');
const GAS_PATH = path.join(ROOT, 'backend', 'Code.gs');
const appLogic = require(APP_JS_PATH);

let passed = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`  PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL: ${name}`);
    console.error(err);
    process.exitCode = 1;
  }
}

console.log('--- Frontend Logic Tests ---');

test('normalizeForCompare: English hyphen equals space', () => {
  assert.strictEqual(
    appLogic.normalizeForCompare('Could you double-check the report?', 'en'),
    appLogic.normalizeForCompare('Could you double check the report', 'en')
  );
});

test('normalizeForCompare: Japanese kanji numbers equal Arabic numerals', () => {
  assert.strictEqual(
    appLogic.normalizeForCompare('明日の朝、七時に駅の前で会いましょう。', 'ja'),
    appLogic.normalizeForCompare('明日の朝、7時に駅の前で会いましょう。', 'ja')
  );
  assert.strictEqual(
    appLogic.normalizeForCompare('毎日三十分歩くようにしています。', 'ja'),
    appLogic.normalizeForCompare('毎日30分歩くようにしています。', 'ja')
  );
});

test('applyValidJaKanjiEquivalence: 分かりやすい <-> わかりやすい', () => {
  const target = appLogic.normalizeForCompare('説明がわかりやすかったので', 'ja');
  const user = appLogic.normalizeForCompare('説明が分かりやすかったので', 'ja');
  assert.strictEqual(appLogic.applyValidJaKanjiEquivalence(user, target), target);
});

test('buildClozeDisplay: German separable verb anfangen', () => {
  const out = appLogic.buildClozeDisplay('Wann fängt der Film im Kino heute Abend an?', 'anfangen', 'de');
  assert.strictEqual(out, 'Wann ______ der Film im Kino heute Abend ___?');
});

test('buildClozeDisplay: English inflection delay -> delayed', () => {
  const out = appLogic.buildClozeDisplay('Our flight was delayed by an hour.', 'delay', 'en');
  assert.strictEqual(out, 'Our flight was ______ by an hour.');
});

test('buildClozeDisplay: Japanese grammar stem ようにする -> ようにしています', () => {
  const out = appLogic.buildClozeDisplay('毎日三十分歩くようにしています。', 'ようにする', 'ja');
  assert.ok(out.includes('＿＿＿＿'), `Expected blank in: ${out}`);
  assert.ok(!out.includes('ようにし'), `Expected stem to be blanked in: ${out}`);
});

test('Regression: pure-kanji noun 今度 must NOT match 今日', () => {
  assert.strictEqual(
    appLogic.matchClozeInSentence('今日はとても寒いですね。', '今度', 'ja'),
    null
  );
});

test('Regression: ようにする must NOT match standalone ように、', () => {
  assert.strictEqual(
    appLogic.matchClozeInSentence('重要なメールを見落とさないように、毎朝チェックしています。', 'ようにする', 'ja'),
    null
  );
});

test('Regression: dual-form grading accepts BOTH surface form and dictionary form', () => {
  const jaItem = { lang: 'ja', word: 'ようにする' };
  const jaMatch = appLogic.matchClozeInSentence('毎日三十分歩くようにしています。', 'ようにする', 'ja');
  assert.ok(jaMatch);
  assert.strictEqual(appLogic.isQuizAnswerMatch('ようにしています', jaItem, jaMatch), true);
  assert.strictEqual(appLogic.isQuizAnswerMatch('ようにする', jaItem, jaMatch), true);
  assert.strictEqual(appLogic.isQuizAnswerMatch('用に', jaItem, jaMatch), false);

  const enItem = { lang: 'en', word: 'delay' };
  const enMatch = appLogic.matchClozeInSentence('Our flight was delayed by an hour.', 'delay', 'en');
  assert.ok(enMatch);
  assert.strictEqual(appLogic.isQuizAnswerMatch('delayed', enItem, enMatch), true);
  assert.strictEqual(appLogic.isQuizAnswerMatch('delay', enItem, enMatch), true);

  const deItem = { lang: 'de', word: 'anfangen' };
  const deMatch = appLogic.matchClozeInSentence('Wann fängt der Film im Kino heute Abend an?', 'anfangen', 'de');
  assert.ok(deMatch);
  assert.strictEqual(appLogic.isQuizAnswerMatch('anfangen', deItem, deMatch), true);
  assert.strictEqual(appLogic.isQuizAnswerMatch('fängt an', deItem, deMatch), true);
  assert.strictEqual(appLogic.isQuizAnswerMatch('fängt', deItem, deMatch), true);
});

test('Explicit form & separable multi-part cloze matching and grading', () => {
  const deSent = 'Der Film fängt um acht Uhr an.';
  const deMatch = appLogic.matchClozeInSentence(deSent, 'anfangen', 'de', 'fängt ... an');
  assert.ok(deMatch);
  assert.strictEqual(deMatch.cloze, 'Der Film ______ um acht Uhr ______.');
  assert.strictEqual(appLogic.isQuizAnswerMatch('anfangen', { lang: 'de', word: 'anfangen' }, deMatch), true);
  assert.strictEqual(appLogic.isQuizAnswerMatch('fängt an', { lang: 'de', word: 'anfangen' }, deMatch), true);
  assert.strictEqual(appLogic.isQuizAnswerMatch('fängt ... an', { lang: 'de', word: 'anfangen' }, deMatch), true);

  const enPh = appLogic.matchClozeInSentence('Can you pick me up at six?', 'pick up', 'en', 'pick ... up');
  assert.ok(enPh);
  assert.strictEqual(enPh.cloze, 'Can you ______ me ______ at six?');
  assert.strictEqual(appLogic.isQuizAnswerMatch('pick up', { lang: 'en', word: 'pick up' }, enPh), true);
  assert.strictEqual(appLogic.isQuizAnswerMatch('pick ... up', { lang: 'en', word: 'pick up' }, enPh), true);
});

test('mergeCloudIntoLocal: updates mastered, applies soft delete, preserves form, protects pending queue', () => {
  const localState = {
    history: {},
    vocab: [
      { id: '1', lang: 'en', word: 'postpone', form: 'postponed', pos: 'v.', meaning: '延後', mastered: false, deleted: false, passedDays: ['2026-12-20'], lastReviewed: '2026-12-20', sourceSentence: 'We decided to postpone.', updatedAt: 100 },
      { id: '2', lang: 'de', word: 'Wecker', form: 'Wecker', pos: 'm.', meaning: '鬧鐘', mastered: false, deleted: false, passedDays: [], lastReviewed: '', sourceSentence: '', updatedAt: 100 },
      { id: '3', lang: 'ja', word: '延期', form: '延期', pos: 'えんき', meaning: '延期', mastered: true, deleted: false, passedDays: ['2026-12-21', '2026-12-22'], lastReviewed: '2026-12-22', sourceSentence: '', updatedAt: 300 }
    ],
    syncQueue: {
      history: [],
      vocab: [
        { lang: 'ja', word: '延期', mastered: true, deleted: false, updatedAt: 300 }
      ]
    }
  };

  appLogic.mergeCloudIntoLocal(localState, {
    history: { '2026-12-25': [{ lang: 'en', level: 'B2', accuracy: 90, replays: 1, text: 'Test.', time: '09:00' }] },
    vocab: [
      { lang: 'en', word: 'postpone', form: '', pos: 'v.', meaning: '延後', mastered: true, deleted: false, passedDays: ['2026-12-20', '2026-12-24'], lastReviewed: '2026-12-24', updatedAt: 200 },
      { lang: 'de', word: 'Wecker', pos: 'm.', meaning: '鬧鐘', mastered: false, deleted: true, passedDays: [], lastReviewed: '', updatedAt: 200 },
      { lang: 'de', word: 'anfangen', form: 'fängt ... an', pos: 'v.', meaning: '開始', mastered: false, deleted: false, passedDays: [], lastReviewed: '', updatedAt: 200 },
      { lang: 'ja', word: '延期', pos: 'えんき', meaning: '延期', mastered: false, deleted: false, passedDays: [], lastReviewed: '', updatedAt: 250 }
    ]
  });

  const postpone = localState.vocab.find((v) => v.word === 'postpone');
  const wecker = localState.vocab.find((v) => v.word === 'Wecker');
  const enki = localState.vocab.find((v) => v.word === '延期');
  const anf = localState.vocab.find((v) => v.word === 'anfangen');

  assert.strictEqual(postpone.mastered, true, 'mastered should update false -> true');
  assert.strictEqual(postpone.form, 'postponed', 'empty remote form must not wipe local form');
  assert.strictEqual(anf.form, 'fängt ... an', 'new cloud vocab form should be imported');
  assert.deepStrictEqual(postpone.passedDays, ['2026-12-20', '2026-12-24']);
  assert.strictEqual(wecker.deleted, true, 'soft delete should apply');
  assert.strictEqual(enki.mastered, true, 'pending local edit must be protected');
  assert.strictEqual(localState.history['2026-12-25'].length, 1);
});

test('getDeArticleInfo: German noun gender detection', () => {
  assert.strictEqual(appLogic.getDeArticleInfo('Wecker', 'm.').article, 'der');
  assert.strictEqual(appLogic.getDeArticleInfo('die Jacke', 'f.').article, 'die');
  assert.strictEqual(appLogic.getDeArticleInfo('Salz', 'n.').article, 'das');
  assert.strictEqual(appLogic.getDeArticleInfo('vergessen', 'v.'), null);
});

test('computeMastery: replay penalty rule', () => {
  assert.strictEqual(appLogic.computeMastery(90, 2).score, 90);
  assert.strictEqual(appLogic.computeMastery(90, 4).score, 82);
  assert.strictEqual(appLogic.computeMastery(90, 12).score, 70);
});

test('pickNextQuizItem: mixes 0/2 and previous-day 1/2 randomly, defers passed-today', () => {
  const today = '2026-12-28';
  const prevDay = { id: 'prev', word: '届く', passedDays: ['2026-12-27'] };
  const fresh = { id: 'fresh', word: '共有', passedDays: [] };
  const doneToday = { id: 'done', word: '延期', passedDays: ['2026-12-28'] };

  // With rand = 0 -> index 0 (fresh); with rand = 0.9 -> index 1 (prevDay)
  // Both 0/2 and previous-day 1/2 are eligible equally; doneToday is excluded until alone.
  assert.strictEqual(
    appLogic.pickNextQuizItem([doneToday, fresh, prevDay], today, () => null, () => 0).id,
    'fresh'
  );
  assert.strictEqual(
    appLogic.pickNextQuizItem([doneToday, fresh, prevDay], today, () => null, () => 0.9).id,
    'prev'
  );
  assert.strictEqual(
    appLogic.pickNextQuizItem([doneToday], today, () => null, () => 0).id,
    'done'
  );
});

test('getCalendarTierStyle: 6 distinct discrete color bands with white text at 100%', () => {
  const bands = [45, 65, 75, 85, 95, 100].map((v) => appLogic.getCalendarTierStyle(v));
  const uniqueBgs = new Set(bands.map((b) => b.bg));
  assert.strictEqual(uniqueBgs.size, 6, 'All 6 score bands must have distinct colors');
  assert.strictEqual(appLogic.getCalendarTierStyle(100).text, '#FFFFFF');
  assert.strictEqual(appLogic.getCalendarTierStyle(85).text, '#18181B');
});

if (!fs.existsSync(GAS_PATH)) {
  console.log('--- Skipping Code.gs tests (not present in dist repo) ---');
  console.log(`Total passed: ${passed}`);
  process.exit(process.exitCode || 0);
}

console.log('--- Mocked Apps Script Code.gs Tests ---');

function createMockSheet(initialRows, startColOffset) {
  // Store 1-based [row][col] sparse grid
  const cells = {};
  const setCell = (r, c, val) => {
    if (!cells[r]) cells[r] = {};
    cells[r][c] = val;
  };
  const getCell = (r, c) => (cells[r] && cells[r][c] !== undefined ? cells[r][c] : '');
  const writeLog = [];

  (initialRows || []).forEach((rowObj) => {
    rowObj.vals.forEach((v, i) => setCell(rowObj.row, (rowObj.col || startColOffset || 2) + i, v));
  });

  const getLastRow = () => {
    const keys = Object.keys(cells).map(Number).filter((r) => {
      return Object.values(cells[r] || {}).some((v) => v !== '' && v !== null && v !== undefined);
    });
    return keys.length ? Math.max(...keys) : 0;
  };
  const getLastColumn = () => {
    let maxC = 0;
    Object.values(cells).forEach((row) => {
      Object.entries(row).forEach(([c, v]) => {
        if (v !== '' && v !== null && v !== undefined) maxC = Math.max(maxC, Number(c));
      });
    });
    return maxC;
  };

  return {
    _cells: cells,
    _writeLog: writeLog,
    getLastRow,
    getLastColumn,
    getRange(a, b, numRows, numCols) {
      let r1, c1, nr, nc;
      if (typeof a === 'string') {
        const parts = a.split(':');
        const parseRef = (ref) => {
          const m = ref.match(/^([A-Z]+)(\d+)$/);
          return { c: m[1].charCodeAt(0) - 64, r: Number(m[2]) };
        };
        const p1 = parseRef(parts[0]);
        const p2 = parts[1] ? parseRef(parts[1]) : p1;
        r1 = p1.r; c1 = p1.c;
        nr = p2.r - p1.r + 1;
        nc = p2.c - p1.c + 1;
      } else {
        r1 = a; c1 = b; nr = numRows || 1; nc = numCols || 1;
      }
      return {
        getValue: () => getCell(r1, c1),
        getDisplayValues: () => {
          const out = [];
          for (let r = r1; r < r1 + nr; r++) {
            const rowArr = [];
            for (let c = c1; c < c1 + nc; c++) {
              rowArr.push(String(getCell(r, c)));
            }
            out.push(rowArr);
          }
          return out;
        },
        setValue: (v) => {
          writeLog.push({ r1, c1, nr: 1, nc: 1 });
          setCell(r1, c1, v);
        },
        setValues: (matrix) => {
          writeLog.push({ r1, c1, nr: matrix.length, nc: matrix[0] ? matrix[0].length : 0 });
          for (let i = 0; i < matrix.length; i++) {
            for (let j = 0; j < matrix[i].length; j++) {
              const raw = matrix[i][j];
              // Simulate Google Sheets stripping leading apostrophe in display value
              setCell(r1 + i, c1 + j, typeof raw === 'string' && raw.startsWith("'") ? raw.slice(1) : raw);
            }
          }
        }
      };
    }
  };
}

function loadGasVm(propsMap, historySheet, vocabSheet) {
  const fetchCalls = [];
  const sandbox = {
    console,
    Date,
    JSON,
    Math,
    Number,
    String,
    Array,
    Set,
    Object,
    RegExp,
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: (k) => (propsMap[k] !== undefined ? propsMap[k] : null)
      })
    },
    ContentService: {
      MimeType: { JSON: 'application/json' },
      createTextOutput: (txt) => ({
        _txt: txt,
        setMimeType() { return this; }
      })
    },
    LockService: {
      getScriptLock: () => ({
        waitLock() {},
        releaseLock() {}
      })
    },
    SpreadsheetApp: {
      getActiveSpreadsheet: () => ({
        getSheetByName: (name) => (name === '挑戰紀錄' ? historySheet : name === '困難生字庫' ? vocabSheet : null)
      })
    },
    Utilities: {
      formatDate: (d, _tz, fmt) => {
        const dt = d instanceof Date ? new Date(d.getTime()) : new Date('2026-12-26T12:00:00+08:00');
        // Shift to UTC+8 when testing sendWeeklyReport dates
        const tpe = new Date(dt.getTime() + 8 * 3600 * 1000);
        const y = tpe.getUTCFullYear();
        const m = String(tpe.getUTCMonth() + 1).padStart(2, '0');
        const day = String(tpe.getUTCDate()).padStart(2, '0');
        if (fmt === 'yyyy-MM-dd') return d && d.getTime && Math.abs(Date.now() - d.getTime()) < 5000 ? '2026-12-26' : `${y}-${m}-${day}`;
        return '2026-12-26 20:30:00';
      },
      sleep: () => {}
    },
    Logger: {
      log: () => {}
    },
    UrlFetchApp: {
      fetch: (url, opts) => {
        fetchCalls.push({ url, opts });
        return { getResponseCode: () => 200, getContentText: () => '{"id":"mock"}' };
      }
    }
  };
  const code = fs.readFileSync(GAS_PATH, 'utf8');
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  return { sandbox, fetchCalls };
}

test('Code.gs rejects missing/wrong API_TOKEN on doGet & doPost', () => {
  const h = createMockSheet([{ row: 7, vals: ['日期', '時間', '語言', '難度', '正確率 (%)', '重聽次數', '題目原文', '備註'] }]);
  const v = createMockSheet([{ row: 5, vals: ['加入日期', '語言', '單字/片語', '詞性/讀音', '中文解釋', '熟記狀態'] }]);
  const { sandbox } = loadGasVm({ API_TOKEN: 'secret-123' }, h, v);

  const g1 = JSON.parse(sandbox.doGet({ parameter: {} })._txt);
  const g2 = JSON.parse(sandbox.doGet({ parameter: { token: 'wrong' } })._txt);
  const p1 = JSON.parse(sandbox.doPost({ postData: { contents: JSON.stringify({ token: 'wrong', vocab: [] }) } })._txt);
  assert.strictEqual(g1.code, 'UNAUTHORIZED');
  assert.strictEqual(g2.code, 'UNAUTHORIZED');
  assert.strictEqual(p1.code, 'UNAUTHORIZED');
});

test('Code.gs ping, duplicate vocab safety, selective writes, soft delete & passedDays', () => {
  const h = createMockSheet([{ row: 7, vals: ['日期', '時間', '語言', '難度', '正確率 (%)', '重聽次數', '題目原文', '備註'] }]);
  const v = createMockSheet([
    { row: 5, vals: ['加入日期', '語言', '單字/片語', '詞性/讀音', '中文解釋', '熟記狀態', '跨日進度', '來源例句'] },
    { row: 6, vals: ['2026-12-20', '英文', 'postpone', 'v.', '延後', '未熟記', '', ''] },
    { row: 7, vals: ['2026-12-20', '德文', 'Wecker', 'm.', '鬧鐘', '未熟記', '', ''] }
  ]);
  const { sandbox } = loadGasVm({ API_TOKEN: 'secret-123' }, h, v);

  // ping
  const ping = JSON.parse(sandbox.doGet({ parameter: { action: 'ping', token: 'secret-123' } })._txt);
  assert.strictEqual(ping.status, 'ok');
  assert.strictEqual(ping.pong, true);

  // Clear writeLog before doPost
  v._writeLog.length = 0;

  // Send 1 unchanged word, 1 updated word, and 2 duplicate NEW words (must NOT crash with row -1!)
  const postRes = JSON.parse(sandbox.doPost({
    postData: {
      contents: JSON.stringify({
        token: 'secret-123',
        history: {
          '2026-12-26': [{ lang: 'en', level: 'B2', accuracy: 92, replays: 1, text: 'Hello world.', time: '09:15' }]
        },
        vocab: [
          { lang: 'en', word: 'postpone', pos: 'v.', meaning: '延後', mastered: false, deleted: false, passedDays: [], lastReviewed: '', updatedAt: 0, sourceSentence: '' },
          { lang: 'de', word: 'Wecker', form: 'Wecker', pos: 'm.', meaning: '鬧鐘', mastered: false, deleted: true, passedDays: ['2026-12-26'], lastReviewed: '2026-12-26', updatedAt: 500, sourceSentence: 'Den Wecker stellen.' },
          { lang: 'ja', word: '傘', form: '傘', pos: 'かさ', meaning: '雨傘', mastered: false, deleted: false, passedDays: ['2026-12-26'], lastReviewed: '2026-12-26', updatedAt: 501, sourceSentence: '傘を持って出かけたほうがいいですよ。' },
          { lang: 'ja', word: '傘', form: '傘', pos: 'かさ', meaning: '雨傘', mastered: false, deleted: false, passedDays: ['2026-12-26'], lastReviewed: '2026-12-26', updatedAt: 501, sourceSentence: '傘を持って出かけたほうがいいですよ。' }
        ]
      })
    }
  })._txt);

  assert.strictEqual(postRes.status, 'ok');
  assert.strictEqual(postRes.addedHistory, 1);
  assert.strictEqual(postRes.addedVocab, 1, 'duplicate new vocab should only be inserted once');
  assert.strictEqual(postRes.updatedVocab, 1, 'unchanged row postpone should NOT be rewritten');

  // Verify doGet returns soft-deleted flag, passedDays, form & sourceSentence
  const getRes = JSON.parse(sandbox.doGet({ parameter: { token: 'secret-123' } })._txt);
  const wecker = getRes.vocab.find((x) => x.word === 'Wecker');
  const kasa = getRes.vocab.find((x) => x.word === '傘');
  assert.strictEqual(wecker.deleted, true);
  assert.strictEqual(wecker.form, 'Wecker');
  assert.strictEqual(wecker.sourceSentence, 'Den Wecker stellen.');
  assert.deepStrictEqual(kasa.passedDays, ['2026-12-26']);
  assert.strictEqual(kasa.form, '傘');
});

test('Code.gs V6 removes daily reminder functions cleanly', () => {
  const code = fs.readFileSync(GAS_PATH, 'utf8');
  assert.strictEqual(code.includes('sendDailyReminder'), false, 'sendDailyReminder must be removed in V6');
  assert.strictEqual(code.includes('testDailyReminder'), false, 'testDailyReminder must be removed in V6');
});

test('Code.gs sendWeeklyReport summarizes 7-day metrics and mastery insights', () => {
  const h = createMockSheet([
    { row: 7, vals: ['日期', '時間', '語言', '難度', '正確率 (%)', '重聽次數', '題目原文', '備註'] },
    { row: 8, vals: ['2026-12-20', '09:00', '英文', 'B2', '88', '6', 'EN 1', ''] },
    { row: 9, vals: ['2026-12-24', '09:05', '日文', 'B1 (N3)', '92', '1', 'JA 1', ''] },
    { row: 10, vals: ['2026-12-25', '09:05', '日文', 'B1 (N3)', '90', '2', 'JA 2', ''] },
    { row: 11, vals: ['2026-12-26', '09:05', '日文', 'B1 (N3)', '94', '1', 'JA 3', ''] },
    { row: 12, vals: ['2026-12-26', '09:10', '德文', 'A1', '50', '5', 'DE 1', ''] },
    { row: 13, vals: ['2026-12-01', '09:10', '英文', 'B1', '100', '1', 'Old outside 7d', ''] }
  ]);
  const v = createMockSheet([
    { row: 5, vals: ['加入日期', '語言', '單字/片語', '詞性/讀音', '中文解釋', '熟記狀態'] },
    { row: 6, vals: ['2026-12-20', '英文', 'postpone', 'v.', '延後', '未熟記'] },
    { row: 7, vals: ['2026-12-20', '德文', 'Zug', 'm.', '火車', '已熟記'] },
    { row: 8, vals: ['2026-12-20', '德文', 'Wecker', 'm.', '鬧鐘', '已刪除'] }
  ]);
  const mockWebhook = 'https://discord.com/api/webhooks/000/mock';
  const { sandbox, fetchCalls } = loadGasVm({ DISCORD_WEBHOOK_URL: mockWebhook }, h, v);
  sandbox.sendWeeklyReport();
  assert.strictEqual(fetchCalls.length, 1);
  const content = JSON.parse(fetchCalls[0].opts.payload).content;
  assert.ok(content.includes('4 / 7 天'), `Expected 4 active days: ${content}`);
  assert.ok(content.includes('共完成 5 題'), `Expected 5 total items: ${content}`);
  assert.ok(content.includes('待複習 1 字｜已熟記 1 字'), `Expected 1 pending / 1 mastered: ${content}`);
  assert.ok(content.includes('平均重聽偏多'), `Expected EN high-replay insight: ${content}`);
  assert.ok(content.includes('可考慮微調升等'), `Expected JA level-up insight: ${content}`);
  assert.ok(content.includes('放慢至 0.8x'), `Expected DE coaching insight: ${content}`);
});

console.log(`Total passed: ${passed}`);
