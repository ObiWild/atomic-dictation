(function () {
  'use strict';

  const LANG_CONFIG = {
    en: { name: '英文', bcp47: 'en-US', levels: ['A1', 'A2', 'B1', 'B2', 'C1', 'C2'], defaultLevel: 'B2' },
    ja: { name: '日文', bcp47: 'ja-JP', levels: ['A1 (N5)', 'A2 (N4)', 'B1 (N3)', 'B2 (N2)', 'C1 (N1)', 'C2 (N1+)'], defaultLevel: 'B1 (N3)' },
    de: { name: '德文', bcp47: 'de-DE', levels: ['A1', 'A2', 'B1', 'B2', 'C1', 'C2'], defaultLevel: 'A1' }
  };

  const STORAGE_KEY = 'atomic_dictation_state_v5';
  const CONFIG_KEY = 'atomic_dictation_config_v5';
  const LEGACY_VOCAB_META_KEY = 'atomic_dictation_vocab_meta_v1';

  const JA_VALID_KANJI_VARIANTS = [
    ['分かり', 'わかり'],
    ['判り', 'わかり'],
    ['易く', 'やすく'],
    ['易か', 'やすか'],
    ['易い', 'やすい'],
    ['直ぐ', 'すぐ'],
    ['出来', 'でき'],
    ['致し', 'いたし'],
    ['為', 'ため'],
    ['有り', 'あり'],
    ['有る', 'ある'],
    ['居り', 'おり'],
    ['居る', 'いる'],
    ['良い', 'いい'],
    ['方', 'ほう'],
    ['事', 'こと'],
    ['時', 'とき'],
    ['所', 'ところ'],
    ['下さ', 'くださ'],
    ['頂き', 'いただき'],
    ['頂く', 'いただく'],
    ['有難う', 'ありがとう'],
    ['御座い', 'ござい'],
    ['お願い', 'おねがい'],
    ['宜しく', 'よろしく'],
    ['済みません', 'すみません'],
    ['下さい', 'ください']
  ];

  const JA_KANJI_DIGIT = {
    '零': 0, '〇': 0, '一': 1, '二': 2, '三': 3, '四': 4,
    '五': 5, '六': 6, '七': 7, '八': 8, '九': 9
  };

  const JA_COUNTERS = '時分秒日月年人つ本枚回階円歳個冊匹番週間';

  const DE_SEPARABLE_PREFIXES = [
    'zurück', 'aus', 'auf', 'ein', 'mit', 'nach', 'vor', 'weg', 'bei', 'ab', 'an', 'zu'
  ];

  // Runtime data
  let SENTENCE_BANK = { en: [], ja: [], de: [] };
  let AUDIO_MANIFEST = {}; // text -> filename (PWA mode)
  let EMBEDDED_AUDIO = {}; // text -> data URI (single-file demo mode)
  let IS_INLINE_MODE = false;

  // ---------- Pure Helpers (also exported for Node unit tests) ----------

  function escapeHtml(str) {
    return String(str == null ? '' : str).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;'
    }[c]));
  }

  function escapeRegExp(s) {
    return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function normDateKey(raw) {
    const s = String(raw || '').trim();
    const iso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    if (iso) return `${iso[1]}-${iso[2].padStart(2, '0')}-${iso[3].padStart(2, '0')}`;
    const d = new Date(s);
    if (!isNaN(d.getTime()) && d.getFullYear() >= 2020) {
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    }
    return '';
  }

  function normTimeStr(raw) {
    const s = String(raw || '').trim();
    const m = s.match(/(\d{1,2}):(\d{2})/);
    if (m) return `${m[1].padStart(2, '0')}:${m[2]}`;
    return '';
  }

  function getTodayStr() {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  }

  function getDayEntries(dayRecord) {
    if (!dayRecord) return [];
    if (Array.isArray(dayRecord)) return dayRecord;
    return Object.entries(dayRecord).map(([lang, info]) => Object.assign({ lang }, info));
  }

  function computeMastery(accuracy, replays) {
    const penalty = Math.min(20, Math.max(0, (Number(replays) || 0) - 2) * 4);
    const score = Math.max(0, (Number(accuracy) || 0) - penalty);
    const label = score >= 90 ? '秒懂' : score >= 75 ? '穩健' : score >= 50 ? '靠重聽' : '需加強';
    return { score, penalty, label };
  }

  function kanjiNumberToInt(kstr) {
    if (!kstr) return null;
    if (kstr === '十') return 10;
    if (kstr.includes('十')) {
      const parts = kstr.split('十');
      if (parts.length !== 2) return null;
      const tens = parts[0] === '' ? 1 : JA_KANJI_DIGIT[parts[0]];
      const ones = parts[1] === '' ? 0 : JA_KANJI_DIGIT[parts[1]];
      if (tens == null || ones == null) return null;
      return tens * 10 + ones;
    }
    if (kstr.length === 1 && JA_KANJI_DIGIT[kstr] != null) {
      return JA_KANJI_DIGIT[kstr];
    }
    return null;
  }

  function normalizeJaNumbers(str) {
    const re = new RegExp(`([零〇一二三四五六七八九]?十[一二三四五六七八九]?|[零〇一二三四五六七八九])([${JA_COUNTERS}])`, 'g');
    return String(str || '').replace(re, (full, knum, counter) => {
      const val = kanjiNumberToInt(knum);
      return val == null ? full : `${val}${counter}`;
    });
  }

  function applyValidJaKanjiEquivalence(userNorm, targetNorm) {
    let res = userNorm;
    for (const [kanjiForm, kanaForm] of JA_VALID_KANJI_VARIANTS) {
      if (targetNorm.includes(kanaForm) && res.includes(kanjiForm)) {
        res = res.split(kanjiForm).join(kanaForm);
      }
      if (targetNorm.includes(kanjiForm) && res.includes(kanaForm)) {
        res = res.split(kanaForm).join(kanjiForm);
      }
    }
    return res;
  }

  function normalizeForCompare(str, lang) {
    let s = String(str || '').trim().toLowerCase();
    if (lang === 'ja') {
      s = s.replace(/[\s。、！？,.!?「」『』（）()]/g, '');
      return normalizeJaNumbers(s);
    }
    // Replace hyphens/dashes with space BEFORE stripping punctuation
    // so "double-check" matches "double check" cleanly
    s = s.replace(/[-–—]/g, ' ');
    s = s.replace(/[.,!?;:'"()„“”«»]/g, '');
    return s.replace(/\s+/g, ' ').trim();
  }

  function levenshtein(a, b) {
    const m = a.length;
    const n = b.length;
    const dp = Array.from({ length: m + 1 }, () => Array(n + 1).fill(0));
    for (let i = 0; i <= m; i++) dp[i][0] = i;
    for (let j = 0; j <= n; j++) dp[0][j] = j;
    for (let i = 1; i <= m; i++) {
      for (let j = 1; j <= n; j++) {
        const cost = a[i - 1] === b[j - 1] ? 0 : 1;
        dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
      }
    }
    return dp[m][n];
  }

  function lcsMatchedTargetIndices(targetSeq, userSeq) {
    const m = targetSeq.length;
    const n = userSeq.length;
    const dp = Array.from({ length: m + 1 }, () => Array(n + 1).fill(0));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (targetSeq[i] === userSeq[j]) dp[i][j] = 1 + dp[i + 1][j + 1];
        else dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    const matched = new Set();
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (targetSeq[i] === userSeq[j]) {
        matched.add(i);
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        i++;
      } else {
        j++;
      }
    }
    return matched;
  }

  function getBadgeInfo(acc) {
    if (acc === 100) return { emoji: '🎉', label: '完美達成', cls: 'pill-emerald' };
    if (acc >= 80) return { emoji: '🔵', label: '高正確率', cls: 'pill-blue' };
    if (acc >= 50) return { emoji: '🟡', label: '中等表現', cls: 'pill-amber' };
    return { emoji: '🔴', label: '需要加強', cls: 'pill-rose' };
  }

  function getDeArticleInfo(word, pos) {
    const p = String(pos || '').trim().toLowerCase();
    const w = String(word || '').trim().toLowerCase();
    if (/^(der)\s/.test(w) || p === 'm.' || p === 'm' || p === 'n.(m)' || p.startsWith('mask')) {
      return { article: 'der', cls: 'de-der' };
    }
    if (/^(die)\s/.test(w) || p === 'f.' || p === 'f' || p.startsWith('fem')) {
      return { article: 'die', cls: 'de-die' };
    }
    if (/^(das)\s/.test(w) || p === 'n.' || p === 'n' || p.startsWith('neut')) {
      return { article: 'das', cls: 'de-das' };
    }
    return null;
  }

  function renderGermanArticleHtml(lang, word, pos) {
    if (lang !== 'de') return '';
    const info = getDeArticleInfo(word, pos);
    if (!info) return '';
    return `<span class="de-article ${info.cls}">${info.article}</span>`;
  }

  const JA_GODAN_ROW = {
    'う': '[わいうえおっ]',
    'く': '[かきくけこい]',
    'ぐ': '[がぎぐげごい]',
    'す': '[さしすせそ]',
    'つ': '[たちつてとっ]',
    'ぬ': '[なにぬねのん]',
    'ぶ': '[ばびぶべぼん]',
    'む': '[まみむめもん]',
    'る': '[らりるれろっ]'
  };
  const JA_ICHIDAN_BEFORE_RU = /[えけげせぜてでねへべぺめれいきぎしじちぢにひびぴみり]$/;

  /**
   * Match explicit surface `form` (single or `...`-separated multi-part like "fängt ... an").
   * Uses no regex lookbehind for older Safari compatibility.
   */
  function matchExplicitFormInSentence(sentenceText, explicitForm, lang) {
    const txt = String(sentenceText || '');
    const raw = String(explicitForm || '').trim();
    if (!txt || !raw) return null;
    const isW = (c) => !!c && /[\p{L}\p{M}\p{N}']/u.test(c);
    const segs = raw.split(/\s*\.\.\.\s*/).map((p) => p.trim()).filter(Boolean);
    if (!segs.length) return null;

    const parts = [];
    let cursor = 0;
    for (const seg of segs) {
      let found = -1;
      for (let p = txt.indexOf(seg, cursor); p >= 0; p = txt.indexOf(seg, p + 1)) {
        if (lang === 'ja' || (!isW(txt[p - 1]) && !isW(txt[p + seg.length]))) {
          found = p;
          break;
        }
      }
      if (found < 0) return null;
      parts.push({ start: found, end: found + seg.length, text: seg });
      cursor = found + seg.length;
    }

    const blank = lang === 'ja' ? '＿＿＿＿' : '______';
    let cloze = txt;
    for (let i = parts.length - 1; i >= 0; i--) {
      const pt = parts[i];
      cloze = cloze.slice(0, pt.start) + blank + cloze.slice(pt.end);
    }
    const surfaceJoined = parts.map((p) => p.text).join(' ');
    const displayMatched = parts.length > 1 ? parts.map((p) => p.text).join(' ... ') : parts[0].text;
    return {
      cloze,
      matchedText: displayMatched,
      acceptedForms: [surfaceJoined, raw]
    };
  }

  /**
   * Strict cloze matcher: uses explicit `form` (single or multi-part `...`) first;
   * otherwise falls back to strict rules that never chop pure-kanji nouns (e.g. 今度 != 今日)
   * and returns both the cloze display and ALL accepted answer forms.
   */
  function matchClozeInSentence(sentenceText, targetWord, lang, explicitForm) {
    const txt = String(sentenceText || '');
    const w = String(targetWord || '').trim();
    if (!txt || !w) return null;

    if (explicitForm) {
      const exp = matchExplicitFormInSentence(txt, explicitForm, lang);
      if (exp) {
        const forms = exp.acceptedForms.slice();
        if (!forms.includes(w)) forms.push(w);
        return {
          cloze: exp.cloze,
          matchedText: exp.matchedText,
          acceptedForms: forms
        };
      }
    }

    // 1. Japanese: exact match first, then strict grammatical inflection only
    if (lang === 'ja') {
      if (txt.includes(w)) {
        return {
          cloze: txt.replace(w, '＿＿＿＿'),
          matchedText: w,
          acceptedForms: [w]
        };
      }
      // Suru-verb / grammar ending in する (e.g. ようにする -> ようにしています)
      // Requires the verb part [しさすせ] so "ように、" does NOT match "ようにする"
      if (w.endsWith('する') && w.length >= 4) {
        const base = w.slice(0, -2);
        const suruRe = new RegExp(
          `${escapeRegExp(base)}(?:して(?:い(?:ます|る|た|ました|ません|なかった))?|した|します|しました|しません|しない|し|さ(?:れ|せ)?|せ)`
        );
        const m = txt.match(suruRe);
        if (m) {
          return {
            cloze: txt.replace(m[0], '＿＿＿＿'),
            matchedText: m[0],
            acceptedForms: [m[0], w]
          };
        }
        return null;
      }

      const lastChar = w.slice(-1);
      const hasKanji = /[\u4e00-\u9fff]/.test(w);
      if ((w.length >= 3 || hasKanji) && (lastChar === 'い' || JA_GODAN_ROW[lastChar])) {
        const stem = w.slice(0, -1);
        if (!stem) return null;
        if (lastChar === 'い' && w.length >= 3) {
          const adjRe = new RegExp(`${escapeRegExp(stem)}(?:かった|くて|くない|く|い)`);
          const m = txt.match(adjRe);
          if (m) {
            return {
              cloze: txt.replace(m[0], '＿＿＿＿'),
              matchedText: m[0],
              acceptedForms: [m[0], w]
            };
          }
          return null;
        }
        if (JA_GODAN_ROW[lastChar]) {
          const rowPat = (lastChar === 'る' && JA_ICHIDAN_BEFORE_RU.test(stem))
            ? '(?:[らりるれろっ]?)'
            : JA_GODAN_ROW[lastChar];
          const auxPat = '(?:てい(?:ます|る|た|ました)|ます|ました|ません|て|た|ない)';
          const verbRe = new RegExp(
            lastChar === 'る' && JA_ICHIDAN_BEFORE_RU.test(stem)
              ? `${escapeRegExp(stem)}(?:${JA_GODAN_ROW['る']}${auxPat}?|${auxPat})`
              : `${escapeRegExp(stem)}${rowPat}${auxPat}?`
          );
          const m = txt.match(verbRe);
          if (m && m[0] !== stem) {
            return {
              cloze: txt.replace(m[0], '＿＿＿＿'),
              matchedText: m[0],
              acceptedForms: [m[0], w]
            };
          }
        }
      }
      // Never chop pure-kanji nouns (e.g. 今度, 延期, 共有)
      return null;
    }

    // 2. Exact word boundary match (EN / DE)
    const exactRe = new RegExp(`\\b${escapeRegExp(w)}\\b`, 'i');
    const exactM = txt.match(exactRe);
    if (exactM) {
      return {
        cloze: txt.replace(exactRe, '______'),
        matchedText: exactM[0],
        acceptedForms: exactM[0].toLowerCase() === w.toLowerCase() ? [w] : [exactM[0], w]
      };
    }

    // 3. German: strip article, separable verbs, and regular verb conjugations
    if (lang === 'de') {
      const stripped = w.replace(/^(der|die|das)\s+/i, '').trim();
      if (stripped && stripped !== w) {
        const stRe = new RegExp(`\\b${escapeRegExp(stripped)}\\b`, 'i');
        const stM = txt.match(stRe);
        if (stM) {
          return {
            cloze: txt.replace(stRe, '______'),
            matchedText: stM[0],
            acceptedForms: [stM[0], stripped, w]
          };
        }
      }

      const lowerW = stripped.toLowerCase();
      for (const prefix of DE_SEPARABLE_PREFIXES) {
        if (lowerW.startsWith(prefix) && lowerW.length > prefix.length + 3) {
          let stem = lowerW.slice(prefix.length);
          if (stem.endsWith('en')) stem = stem.slice(0, -2);
          else if (stem.endsWith('n')) stem = stem.slice(0, -1);
          if (stem.length >= 3) {
            const stemPattern = escapeRegExp(stem)
              .replace(/a/g, '[aä]')
              .replace(/o/g, '[oö]')
              .replace(/u/g, '[uü]');
            const sepRe = new RegExp(`\\b(${stemPattern}[a-zäöüß]{0,4})\\b([\\s\\S]*?)\\b(${escapeRegExp(prefix)})\\b(?=[\\s.!?,;:]|$)`, 'i');
            const sepM = txt.match(sepRe);
            if (sepM) {
              return {
                cloze: txt.replace(sepRe, '______$2___'),
                matchedText: `${sepM[1]} ... ${sepM[3]}`,
                acceptedForms: [w, `${sepM[1]} ${sepM[3]}`, sepM[1]]
              };
            }
          }
        }
      }

      // Regular German verb conjugation (e.g. wohnen -> wohnt)
      if (lowerW.endsWith('en') && lowerW.length >= 5) {
        const stem = lowerW.slice(0, -2);
        const stemPattern = escapeRegExp(stem)
          .replace(/a/g, '[aä]')
          .replace(/o/g, '[oö]')
          .replace(/u/g, '[uü]');
        const conjRe = new RegExp(`\\b(${stemPattern}(?:e|st|t|en|te|ten))\\b`, 'i');
        const conjM = txt.match(conjRe);
        if (conjM) {
          return {
            cloze: txt.replace(conjRe, '______'),
            matchedText: conjM[0],
            acceptedForms: [conjM[0], w]
          };
        }
      }
      return null;
    }

    // 4. English inflections (single word or 2-word phrasal verb) — no arbitrary substring chopping
    if (lang === 'en') {
      const parts = w.split(/\s+/);
      if (parts.length === 1 && w.length >= 3) {
        let base = escapeRegExp(w);
        if (w.endsWith('e') && w.length >= 4) base = `${escapeRegExp(w.slice(0, -1))}e?`;
        else if (w.endsWith('y') && w.length >= 4) base = `${escapeRegExp(w.slice(0, -1))}(?:y|ie)`;
        const infRe = new RegExp(`\\b${base}(?:s|es|d|ed|ing)?\\b`, 'i');
        const infM = txt.match(infRe);
        if (infM) {
          return {
            cloze: txt.replace(infRe, '______'),
            matchedText: infM[0],
            acceptedForms: [infM[0], w]
          };
        }
      } else if (parts.length === 2 && parts[0].length >= 2) {
        let vBase = escapeRegExp(parts[0]);
        if (parts[0].endsWith('e') && parts[0].length >= 4) vBase = `${escapeRegExp(parts[0].slice(0, -1))}e?`;
        const phrRe = new RegExp(`\\b${vBase}(?:s|es|d|ed|ing)?\\s+${escapeRegExp(parts[1])}\\b`, 'i');
        const phrM = txt.match(phrRe);
        if (phrM) {
          return {
            cloze: txt.replace(phrRe, '______'),
            matchedText: phrM[0],
            acceptedForms: [phrM[0], w]
          };
        }
      }
    }

    return null;
  }

  function buildClozeDisplay(sentenceText, targetWord, lang) {
    const res = matchClozeInSentence(sentenceText, targetWord, lang);
    return res ? res.cloze : String(sentenceText || '');
  }

  function isQuizAnswerMatch(userRaw, quizItemObj, sentenceObj) {
    if (!quizItemObj) return false;
    const lang = quizItemObj.lang;
    const cleanDots = (s) => String(s || '').replace(/\s*\.\.\.\s*/g, ' ');
    const candidates = [quizItemObj.word];
    if (sentenceObj && Array.isArray(sentenceObj.acceptedForms)) {
      sentenceObj.acceptedForms.forEach((f) => {
        if (f && !candidates.includes(f)) candidates.push(f);
      });
    }
    const bareUserDe = lang === 'de'
      ? normalizeForCompare(cleanDots(userRaw).replace(/^(der|die|das)\s+/i, ''), 'de')
      : '';
    for (const cand of candidates) {
      const targetNorm = normalizeForCompare(cleanDots(cand), lang);
      let ansNorm = normalizeForCompare(cleanDots(userRaw), lang);
      if (lang === 'ja') {
        ansNorm = applyValidJaKanjiEquivalence(ansNorm, targetNorm);
      }
      if (ansNorm && ansNorm === targetNorm) return true;
      if (lang === 'de') {
        const bareCand = normalizeForCompare(cleanDots(cand).replace(/^(der|die|das)\s+/i, ''), 'de');
        if (bareUserDe && bareUserDe === bareCand) return true;
      }
    }
    return false;
  }

  function mergeHistoryRecords(baseHistory, incomingHistory) {
    const out = {};
    const addMap = (src) => {
      Object.entries(src || {}).forEach(([rawKey, rec]) => {
        const dk = normDateKey(rawKey);
        if (!dk) return;
        if (!out[dk]) out[dk] = [];
        const cur = out[dk];
        getDayEntries(rec).forEach((item) => {
          if (!item || !item.text) return;
          const nt = normTimeStr(item.time);
          const cleanItem = Object.assign({}, item, {
            lang: String(item.lang || '').trim(),
            level: String(item.level || '').trim(),
            accuracy: Number(item.accuracy) || 0,
            replays: Number(item.replays) || 0,
            text: String(item.text).trim(),
            time: nt
          });
          if (!cur.some((c) => c.lang === cleanItem.lang && c.text === cleanItem.text && c.time === cleanItem.time)) {
            cur.push(cleanItem);
          }
        });
      });
    };
    addMap(baseHistory);
    addMap(incomingHistory);
    return out;
  }

  function vocabKey(lang, word) {
    return `${String(lang || '').trim()}|${String(word || '').trim()}`;
  }

  function mergePassedDays(a, b) {
    const set = new Set();
    if (Array.isArray(a)) a.forEach((d) => { const n = normDateKey(d); if (n) set.add(n); });
    if (Array.isArray(b)) b.forEach((d) => { const n = normDateKey(d); if (n) set.add(n); });
    return Array.from(set).sort();
  }

  /**
   * Fixes legacy V4.5 bug where existing words were ignored on merge
   * (causing "mastered" to revert and "deleted" words to resurrect).
   * Respects pending unsynced local edits inside state.syncQueue.
   */
  function mergeCloudIntoLocal(localState, cloudData) {
    if (!cloudData || typeof cloudData !== 'object') return localState;

    if (cloudData.history) {
      localState.history = mergeHistoryRecords(localState.history, cloudData.history);
    }

    const pendingVocabKeys = new Set();
    const queueVocab = (localState.syncQueue && Array.isArray(localState.syncQueue.vocab))
      ? localState.syncQueue.vocab
      : [];
    queueVocab.forEach((v) => {
      if (v && v.word) pendingVocabKeys.add(vocabKey(v.lang, v.word));
    });

    if (Array.isArray(cloudData.vocab)) {
      if (!Array.isArray(localState.vocab)) localState.vocab = [];
      const indexByKey = new Map();
      localState.vocab.forEach((item, idx) => {
        if (item && item.word) indexByKey.set(vocabKey(item.lang, item.word), idx);
      });

      cloudData.vocab.forEach((cv) => {
        if (!cv || !cv.word) return;
        const key = vocabKey(cv.lang, cv.word);
        const cloudUpdatedAt = Number(cv.updatedAt) || 0;
        const cloudItem = {
          id: cv.id || `${cv.lang}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          lang: String(cv.lang || '').trim(),
          word: String(cv.word || '').trim(),
          form: String(cv.form || '').trim(),
          pos: String(cv.pos || '').trim(),
          meaning: String(cv.meaning || '').trim(),
          mastered: Boolean(cv.mastered),
          deleted: Boolean(cv.deleted),
          passedDays: mergePassedDays(cv.passedDays, []),
          lastReviewed: normDateKey(cv.lastReviewed) || '',
          sourceSentence: String(cv.sourceSentence || '').trim(),
          updatedAt: cloudUpdatedAt
        };

        if (!indexByKey.has(key)) {
          indexByKey.set(key, localState.vocab.length);
          localState.vocab.push(cloudItem);
          return;
        }

        // Do not overwrite an in-flight unsynced local edit
        if (pendingVocabKeys.has(key)) return;

        const existing = localState.vocab[indexByKey.get(key)];
        const localUpdatedAt = Number(existing.updatedAt) || 0;

        // Cloud wins when timestamp is newer/equal OR when no timestamps exist (legacy sheet truth)
        if (cloudUpdatedAt >= localUpdatedAt || (cloudUpdatedAt === 0 && localUpdatedAt === 0)) {
          existing.mastered = cloudItem.mastered;
          existing.deleted = cloudItem.deleted;
          if (cloudItem.pos) existing.pos = cloudItem.pos;
          if (cloudItem.meaning) existing.meaning = cloudItem.meaning;
          existing.updatedAt = Math.max(cloudUpdatedAt, localUpdatedAt);
        }
        // Always merge cross-day review metadata cleanly
        if (cloudItem.passedDays.length || (existing.passedDays && existing.passedDays.length)) {
          if (cloudUpdatedAt >= localUpdatedAt) {
            existing.passedDays = cloudItem.passedDays.length
              ? cloudItem.passedDays
              : (existing.passedDays || []);
          } else {
            existing.passedDays = mergePassedDays(existing.passedDays, cloudItem.passedDays);
          }
        }
        if (cloudItem.lastReviewed && (!existing.lastReviewed || cloudItem.lastReviewed >= existing.lastReviewed)) {
          existing.lastReviewed = cloudItem.lastReviewed;
        }
        if (cloudItem.form && !existing.form) {
          existing.form = cloudItem.form;
        }
        if (cloudItem.sourceSentence && !existing.sourceSentence) {
          existing.sourceSentence = cloudItem.sourceSentence;
        }
      });
    }

    return localState;
  }

  /**
   * Smart quiz selector:
   *   Pool 1 (eligible): ALL words not yet passed today (mixes 0/2 and previous-day 1/2 randomly)
   *   Pool 2 (fallback): words already passed today (cannot graduate today)
   * Inside the chosen pool, prefer items that have a valid cloze sentence (~78%).
   */
  function pickNextQuizItem(pool, todayStr, findClozeFn, randFn) {
    if (!Array.isArray(pool) || !pool.length) return null;
    const rng = typeof randFn === 'function' ? randFn : Math.random;
    const eligible = [];
    const passedToday = [];
    pool.forEach((v) => {
      const days = Array.isArray(v.passedDays) ? v.passedDays : [];
      if (days.includes(todayStr)) {
        passedToday.push(v);
      } else {
        eligible.push(v);
      }
    });
    const tierPool = eligible.length ? eligible : passedToday;
    const clozeCandidates = typeof findClozeFn === 'function'
      ? tierPool.filter((v) => Boolean(findClozeFn(v)))
      : [];
    const pickPool = (clozeCandidates.length && clozeCandidates.length < tierPool.length && rng() < 0.78)
      ? clozeCandidates
      : (clozeCandidates.length === tierPool.length && clozeCandidates.length ? clozeCandidates : tierPool);
    return pickPool[Math.floor(rng() * pickPool.length)];
  }

  /**
   * Discrete 6-tier calendar heatmap palette (Option A) so 60s/70s/80s/90s stand out clearly.
   */
  function getCalendarTierStyle(acc) {
    const v = Number(acc) || 0;
    if (v >= 100) return { bg: '#3B82F6', text: '#FFFFFF', tier: 'perfect' };
    if (v >= 90) return { bg: '#60A5FA', text: '#18181B', tier: '90s' };
    if (v >= 80) return { bg: '#6EE7B7', text: '#18181B', tier: '80s' };
    if (v >= 70) return { bg: '#FDE047', text: '#18181B', tier: '70s' };
    if (v >= 60) return { bg: '#FDBA74', text: '#18181B', tier: '60s' };
    return { bg: '#FCA5A5', text: '#18181B', tier: 'low' };
  }

  // Export pure helpers for Node.js verification tests
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      escapeHtml,
      normalizeForCompare,
      applyValidJaKanjiEquivalence,
      normalizeJaNumbers,
      buildClozeDisplay,
      matchClozeInSentence,
      isQuizAnswerMatch,
      pickNextQuizItem,
      getCalendarTierStyle,
      mergeCloudIntoLocal,
      computeMastery,
      getDeArticleInfo,
      levenshtein,
      lcsMatchedTargetIndices
    };
  }

  // Stop here when loaded inside Node.js
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return;
  }

  // ---------- Config & State Persistence ----------

  function loadConfig() {
    try {
      const raw = localStorage.getItem(CONFIG_KEY);
      if (!raw) return { gasUrl: '', apiToken: '' };
      const parsed = JSON.parse(raw);
      return {
        gasUrl: String(parsed.gasUrl || '').trim(),
        apiToken: String(parsed.apiToken || '').trim()
      };
    } catch (e) {
      return { gasUrl: '', apiToken: '' };
    }
  }

  function saveConfig(cfg) {
    try {
      localStorage.setItem(CONFIG_KEY, JSON.stringify(cfg));
    } catch (e) {}
  }

  function createDefaultState() {
    return {
      levelsVersion: 3,
      levels: { en: 'B2', ja: 'B1 (N3)', de: 'A1' },
      history: {},
      vocab: [],
      offsets: { en: 0, ja: 0, de: 0 },
      syncQueue: { history: [], vocab: [] },
      lastSyncTime: ''
    };
  }

  function migrateLegacyMeta(targetState) {
    try {
      const raw = localStorage.getItem(LEGACY_VOCAB_META_KEY);
      if (!raw) return;
      const legacy = JSON.parse(raw) || {};
      (targetState.vocab || []).forEach((v) => {
        const meta = legacy[vocabKey(v.lang, v.word)];
        if (!meta) return;
        if (Array.isArray(meta.passedDays) && meta.passedDays.length && (!v.passedDays || !v.passedDays.length)) {
          v.passedDays = mergePassedDays(meta.passedDays, []);
        }
        if (meta.lastReviewed && !v.lastReviewed) {
          v.lastReviewed = normDateKey(meta.lastReviewed);
        }
      });
    } catch (e) {}
  }

  function loadState() {
    const defaults = createDefaultState();
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return defaults;
      const parsed = JSON.parse(raw);
      const merged = {
        levelsVersion: 3,
        levels: Object.assign({}, defaults.levels, parsed.levels || {}),
        history: mergeHistoryRecords({}, parsed.history || {}),
        vocab: Array.isArray(parsed.vocab)
          ? parsed.vocab.filter((v) => v && v.word).map((v) => ({
            id: v.id || `${v.lang}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            lang: String(v.lang || '').trim(),
            word: String(v.word || '').trim(),
            form: String(v.form || '').trim(),
            pos: String(v.pos || '').trim(),
            meaning: String(v.meaning || '').trim(),
            mastered: Boolean(v.mastered),
            deleted: Boolean(v.deleted),
            passedDays: mergePassedDays(v.passedDays, []),
            lastReviewed: normDateKey(v.lastReviewed) || '',
            sourceSentence: String(v.sourceSentence || '').trim(),
            updatedAt: Number(v.updatedAt) || 0
          }))
          : [],
        offsets: Object.assign({}, defaults.offsets, parsed.offsets || {}),
        syncQueue: {
          history: (parsed.syncQueue && Array.isArray(parsed.syncQueue.history)) ? parsed.syncQueue.history : [],
          vocab: (parsed.syncQueue && Array.isArray(parsed.syncQueue.vocab)) ? parsed.syncQueue.vocab : []
        },
        lastSyncTime: String(parsed.lastSyncTime || '')
      };
      migrateLegacyMeta(merged);
      return merged;
    } catch (e) {
      return defaults;
    }
  }

  function saveState() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch (e) {}
  }

  let config = loadConfig();
  let state = loadState();

  // UI state
  let currentLang = 'en';
  let currentSpeed = 1;
  let replayCount = 0;
  let hasSubmittedCurrent = false;
  let isSyncingCloud = false;
  let currentSentenceCache = null;
  let currentSentenceCacheKey = '';
  let calYear = new Date().getFullYear();
  let calMonth = new Date().getMonth();
  let calFilter = 'all';
  let vocabFilter = 'all';
  let vocabStatus = 'pending';
  let vocabSearch = '';
  let vocabSort = 'newest';
  let expandedContextIds = new Set();
  let quizItem = null;
  let quizRoundDone = 0;
  let quizRoundTotal = 5;
  let quizRoundCorrect = 0;
  let quizUsedIds = new Set();
  let quizMode = 'word';
  let quizSentenceObj = null;
  let quizAnsweredCurrent = false;
  let confettiRaf = null;
  let confettiStopTimer = null;
  let toastTimer = null;

  // ---------- Toast & Offline Canvas Confetti ----------

  function showToast(msg) {
    const el = document.getElementById('toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.add('show');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2300);
  }

  function clearConfetti() {
    if (confettiRaf) {
      cancelAnimationFrame(confettiRaf);
      confettiRaf = null;
    }
    if (confettiStopTimer) {
      clearTimeout(confettiStopTimer);
      confettiStopTimer = null;
    }
    const canvas = document.getElementById('confetti-canvas');
    if (canvas) {
      const ctx = canvas.getContext('2d');
      if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
      canvas.classList.add('hidden');
    }
  }

  function launchConfetti() {
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const canvas = document.getElementById('confetti-canvas');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    clearConfetti();
    canvas.width = window.innerWidth;
    canvas.height = window.innerHeight;
    canvas.classList.remove('hidden');

    const colors = ['#10b981', '#60a5fa', '#fcd34d', '#fca5a5', '#18181b'];
    const particles = Array.from({ length: 48 }, () => ({
      x: canvas.width * 0.5 + (Math.random() - 0.5) * 40,
      y: canvas.height * 0.68,
      vx: (Math.random() - 0.5) * 9,
      vy: -6 - Math.random() * 8,
      size: 5 + Math.random() * 5,
      color: colors[Math.floor(Math.random() * colors.length)],
      rot: Math.random() * Math.PI * 2,
      vrot: (Math.random() - 0.5) * 0.25,
      life: 1
    }));

    function tick() {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      let alive = 0;
      particles.forEach((p) => {
        p.x += p.vx;
        p.y += p.vy;
        p.vy += 0.28;
        p.vx *= 0.99;
        p.rot += p.vrot;
        p.life -= 0.015;
        if (p.life <= 0) return;
        alive++;
        ctx.save();
        ctx.globalAlpha = Math.max(0, p.life);
        ctx.translate(p.x, p.y);
        ctx.rotate(p.rot);
        ctx.fillStyle = p.color;
        ctx.fillRect(-p.size / 2, -p.size / 2, p.size, p.size * 0.65);
        ctx.restore();
      });
      if (alive > 0) {
        confettiRaf = requestAnimationFrame(tick);
      } else {
        clearConfetti();
      }
    }

    confettiRaf = requestAnimationFrame(tick);
    confettiStopTimer = setTimeout(clearConfetti, 2200);
  }

  // ---------- Cloud Sync (Fast Delta + Token Auth) ----------

  function isCloudConfigured() {
    return Boolean(config.gasUrl && /^https:\/\/script\.google\.com\//.test(config.gasUrl));
  }

  function pendingSyncCount() {
    const q = state.syncQueue || { history: [], vocab: [] };
    return (q.history ? q.history.length : 0) + (q.vocab ? q.vocab.length : 0);
  }

  function updateSyncBadge(mode, detail) {
    const badge = document.getElementById('cloud-sync-badge');
    const txt = document.getElementById('cloud-sync-text');
    if (!badge || !txt) return;
    badge.className = 'sync-pill';
    if (!isCloudConfigured()) {
      txt.textContent = '本機模式';
      return;
    }
    if (mode === 'syncing') {
      badge.classList.add('syncing');
      txt.textContent = '同步中…';
    } else if (mode === 'synced') {
      badge.classList.add('synced');
      txt.textContent = detail ? `已同步 ${detail}` : '已同步雲端';
    } else if (mode === 'failed') {
      badge.classList.add('failed');
      const cnt = pendingSyncCount() || 1;
      txt.textContent = `待同步 (${cnt}) · 重試`;
    } else {
      const cnt = pendingSyncCount();
      if (cnt > 0) {
        badge.classList.add('failed');
        txt.textContent = `待同步 (${cnt})`;
      } else if (state.lastSyncTime) {
        badge.classList.add('synced');
        txt.textContent = `已同步 ${state.lastSyncTime}`;
      } else {
        txt.textContent = '待連線';
      }
    }
  }

  async function fetchWithTimeout(url, options, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs || 15000);
    try {
      return await fetch(url, Object.assign({}, options, { signal: controller.signal }));
    } finally {
      clearTimeout(timer);
    }
  }

  function nowHHMM() {
    const now = new Date();
    return `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  }

  function enqueueHistorySync(dateStr, entry) {
    if (!state.syncQueue) state.syncQueue = { history: [], vocab: [] };
    state.syncQueue.history.push(Object.assign({ date: dateStr }, entry));
    saveState();
  }

  function enqueueVocabSync(vocabItem) {
    if (!state.syncQueue) state.syncQueue = { history: [], vocab: [] };
    const key = vocabKey(vocabItem.lang, vocabItem.word);
    // Coalesce multiple rapid edits to the same word in the queue
    state.syncQueue.vocab = state.syncQueue.vocab.filter((v) => vocabKey(v.lang, v.word) !== key);
    state.syncQueue.vocab.push({
      id: vocabItem.id,
      lang: vocabItem.lang,
      word: vocabItem.word,
      form: vocabItem.form || '',
      pos: vocabItem.pos || '',
      meaning: vocabItem.meaning || '',
      mastered: Boolean(vocabItem.mastered),
      deleted: Boolean(vocabItem.deleted),
      passedDays: Array.isArray(vocabItem.passedDays) ? vocabItem.passedDays.slice() : [],
      lastReviewed: vocabItem.lastReviewed || '',
      sourceSentence: vocabItem.sourceSentence || '',
      updatedAt: Number(vocabItem.updatedAt) || Date.now()
    });
    saveState();
  }

  function triggerDeltaSync() {
    if (!isCloudConfigured()) {
      updateSyncBadge('local');
      return;
    }
    flushSyncQueue(false);
  }

  async function flushSyncQueue(isManual) {
    if (!isCloudConfigured()) {
      updateSyncBadge('local');
      return false;
    }
    if (isSyncingCloud) return false;

    const q = state.syncQueue || { history: [], vocab: [] };
    if (!q.history.length && !q.vocab.length) {
      if (isManual) return fetchFromCloud(true);
      updateSyncBadge('idle');
      return true;
    }

    isSyncingCloud = true;
    updateSyncBadge('syncing');

    // Snapshot what we are sending so edits made mid-flight stay queued
    const sentHistory = q.history.slice();
    const sentVocab = q.vocab.slice();
    const sentHistoryKeys = new Set(sentHistory.map((h) => `${h.date}|${h.time}|${h.text}`));
    const sentVocabTimestamps = new Map(sentVocab.map((v) => [vocabKey(v.lang, v.word), Number(v.updatedAt) || 0]));

    const groupedHistory = {};
    sentHistory.forEach((h) => {
      if (!groupedHistory[h.date]) groupedHistory[h.date] = [];
      groupedHistory[h.date].push({
        lang: h.lang,
        level: h.level,
        accuracy: h.accuracy,
        replays: h.replays,
        text: h.text,
        time: h.time
      });
    });

    try {
      const res = await fetchWithTimeout(config.gasUrl, {
        method: 'POST',
        redirect: 'follow',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({
          token: config.apiToken,
          mode: 'delta',
          history: groupedHistory,
          vocab: sentVocab
        })
      }, 15000);

      const text = await res.text();
      const data = JSON.parse(text);
      if (!data || data.status !== 'ok') {
        throw new Error((data && data.message) || '同步回應異常');
      }

      // Remove only the successfully flushed items
      state.syncQueue.history = state.syncQueue.history.filter(
        (h) => !sentHistoryKeys.has(`${h.date}|${h.time}|${h.text}`)
      );
      state.syncQueue.vocab = state.syncQueue.vocab.filter((v) => {
        const k = vocabKey(v.lang, v.word);
        if (!sentVocabTimestamps.has(k)) return true;
        return (Number(v.updatedAt) || 0) > sentVocabTimestamps.get(k);
      });

      state.lastSyncTime = nowHHMM();
      saveState();
      updateSyncBadge(pendingSyncCount() > 0 ? 'idle' : 'synced', state.lastSyncTime);
      if (isManual) showToast('雲端試算表已同步完成！');
      return true;
    } catch (err) {
      updateSyncBadge('failed');
      if (isManual) showToast('同步失敗：' + (err.message || '請檢查網址、密鑰或網路'));
      return false;
    } finally {
      isSyncingCloud = false;
    }
  }

  async function fetchFromCloud(isManual) {
    if (!isCloudConfigured()) {
      updateSyncBadge('local');
      return false;
    }

    // Flush pending local changes first so local updates aren't missed
    if (pendingSyncCount() > 0) {
      const flushed = await flushSyncQueue(false);
      if (!flushed) return false;
    }

    if (isSyncingCloud) return false;
    isSyncingCloud = true;
    updateSyncBadge('syncing');

    try {
      const sep = config.gasUrl.includes('?') ? '&' : '?';
      const url = `${config.gasUrl}${sep}token=${encodeURIComponent(config.apiToken || '')}`;
      const res = await fetchWithTimeout(url, { method: 'GET', redirect: 'follow' }, 15000);
      const text = await res.text();
      const data = JSON.parse(text);
      if (!data || data.status !== 'ok') {
        throw new Error((data && data.message) || '讀取雲端失敗');
      }

      mergeCloudIntoLocal(state, data);
      if (!hasSubmittedCurrent) {
        currentSentenceCache = null;
        currentSentenceCacheKey = '';
      }
      state.lastSyncTime = nowHHMM();
      saveState();
      updateHeaderStats();
      renderPractice();
      renderCalendar();
      renderVocabList();
      updateSyncBadge('synced', state.lastSyncTime);
      if (isManual) showToast('已從 Google 試算表更新最新紀錄');
      return true;
    } catch (err) {
      updateSyncBadge('failed');
      if (isManual) showToast('雲端讀取失敗：' + (err.message || '請檢查網址與密鑰'));
      return false;
    } finally {
      isSyncingCloud = false;
    }
  }

  async function testCloudConnection(gasUrl, apiToken) {
    const sep = gasUrl.includes('?') ? '&' : '?';
    const url = `${gasUrl}${sep}action=ping&token=${encodeURIComponent(apiToken || '')}`;
    const res = await fetchWithTimeout(url, { method: 'GET', redirect: 'follow' }, 12000);
    const text = await res.text();
    const data = JSON.parse(text);
    if (!data || data.status !== 'ok') {
      throw new Error((data && data.message) || '密鑰或網址驗證失敗');
    }
    return data;
  }

  async function pushFullBackupToCloud() {
    if (!isCloudConfigured()) return;
    // Queue all local history & vocab (useful on initial connect from existing local records)
    Object.entries(state.history || {}).forEach(([d, entries]) => {
      getDayEntries(entries).forEach((entry) => {
        if (entry && entry.text) enqueueHistorySync(d, entry);
      });
    });
    (state.vocab || []).forEach((v) => {
      if (v && v.word) enqueueVocabSync(v);
    });
    await flushSyncQueue(false);
  }

  // ---------- Audio Playback (Inline Data URI or Local MP3) ----------

  function hasAudioForText(text) {
    if (!text) return false;
    if (IS_INLINE_MODE) return Boolean(EMBEDDED_AUDIO[text]);
    return Boolean(AUDIO_MANIFEST[text]);
  }

  function resolveAudioSrc(text) {
    if (IS_INLINE_MODE) return EMBEDDED_AUDIO[text] || '';
    const file = AUDIO_MANIFEST[text];
    return file ? `./audio/${file}` : '';
  }

  function updateVoiceStatus() {
    const statusEl = document.getElementById('voice-status');
    const warnEl = document.getElementById('voice-warning');
    const item = getCurrentSentence();
    if (!statusEl || !item) return;
    if (hasAudioForText(item.text)) {
      statusEl.textContent = `原生語音 (${LANG_CONFIG[currentLang].bcp47})`;
      if (warnEl) warnEl.classList.add('hidden');
    } else {
      statusEl.textContent = '系統語音（無離線檔）';
    }
  }

  function speakText(text, langKey, onEndCb) {
    const wave = document.getElementById('waveform');
    const player = document.getElementById('native-audio-player');
    if (player) {
      player.pause();
      player.currentTime = 0;
    }
    if ('speechSynthesis' in window) window.speechSynthesis.cancel();

    const src = resolveAudioSrc(text);
    if (src && player) {
      player.src = src;
      player.playbackRate = currentSpeed;
      player.onplay = () => wave && wave.classList.remove('paused-wave');
      player.onended = () => {
        if (wave) wave.classList.add('paused-wave');
        if (onEndCb) onEndCb();
      };
      player.onerror = () => {
        if (wave) wave.classList.add('paused-wave');
        showToast('音訊播放失敗，請再試一次');
      };
      const p = player.play();
      if (p && typeof p.catch === 'function') {
        p.catch(() => {
          if (wave) wave.classList.add('paused-wave');
          showToast('請再次點擊播放按鈕');
        });
      }
      return;
    }

    if (!('speechSynthesis' in window)) {
      showToast('此瀏覽器不支援系統語音');
      return;
    }
    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = LANG_CONFIG[langKey].bcp47;
    utter.rate = currentSpeed;
    utter.onstart = () => wave && wave.classList.remove('paused-wave');
    utter.onend = () => {
      if (wave) wave.classList.add('paused-wave');
      if (onEndCb) onEndCb();
    };
    utter.onerror = () => wave && wave.classList.add('paused-wave');
    window.speechSynthesis.speak(utter);
  }

  // ---------- Practice Selection & Rendering ----------

  function getPracticedTexts(lang) {
    const practiced = new Set();
    Object.values(state.history || {}).forEach((dayVal) => {
      getDayEntries(dayVal).forEach((e) => {
        if (e && e.lang === lang && e.text) practiced.add(e.text.trim());
      });
    });
    return practiced;
  }

  function pickSentenceForCurrentState() {
    const level = state.levels[currentLang] || LANG_CONFIG[currentLang].defaultLevel;
    const allForLang = SENTENCE_BANK[currentLang] || [];
    if (!allForLang.length) return null;
    let pool = allForLang.filter((s) => s.level === level);
    if (!pool.length) pool = allForLang;
    const audioPool = pool.filter((s) => hasAudioForText(s.text));
    const activePool = audioPool.length ? audioPool : pool;
    const practiced = getPracticedTexts(currentLang);
    const unpracticed = activePool.filter((s) => !practiced.has(s.text.trim()));
    const finalPool = unpracticed.length ? unpracticed : activePool;
    const offset = state.offsets[currentLang] || 0;
    return finalPool[Math.abs(offset) % finalPool.length];
  }

  function getCurrentSentence() {
    const level = state.levels[currentLang] || LANG_CONFIG[currentLang].defaultLevel;
    const offset = state.offsets[currentLang] || 0;
    const key = `${currentLang}|${level}|${offset}`;
    if (currentSentenceCache && currentSentenceCacheKey === key) {
      return currentSentenceCache;
    }
    currentSentenceCache = pickSentenceForCurrentState();
    currentSentenceCacheKey = key;
    return currentSentenceCache;
  }

  function resetSubmitButton() {
    const btn = document.getElementById('submit-btn');
    if (btn) btn.textContent = hasSubmittedCurrent ? '已批改 · 換下一題 →' : '送出批改';
  }

  function renderPractice() {
    ['en', 'ja', 'de'].forEach((lang) => {
      const btn = document.querySelector(`.lang-btn[data-lang="${lang}"]`);
      if (!btn) return;
      const pillLevel = document.getElementById(`pill-level-${lang}`);
      if (pillLevel) pillLevel.textContent = state.levels[lang];
      const todayDone = getDayEntries(state.history[getTodayStr()]).some((e) => e.lang === lang);
      const badge = document.getElementById(`done-badge-${lang}`);
      if (badge) badge.classList.toggle('hidden', !todayDone);
      btn.classList.toggle('active', lang === currentLang);
    });

    const levelSelect = document.getElementById('level-select');
    if (levelSelect) {
      levelSelect.innerHTML = '';
      LANG_CONFIG[currentLang].levels.forEach((lvl) => {
        const opt = document.createElement('option');
        opt.value = lvl;
        opt.textContent = lvl;
        if (lvl === state.levels[currentLang]) opt.selected = true;
        levelSelect.appendChild(opt);
      });
    }

    const deBar = document.getElementById('de-char-bar');
    if (deBar) deBar.classList.toggle('hidden', currentLang !== 'de');
    const replayEl = document.getElementById('replay-count');
    if (replayEl) replayEl.textContent = String(replayCount);
    const hintBox = document.getElementById('hint-box');
    if (hintBox) hintBox.classList.add('hidden');
    resetSubmitButton();
    updateVoiceStatus();
  }

  function goToNextQuestion() {
    clearConfetti();
    state.offsets[currentLang] = (state.offsets[currentLang] || 0) + 1;
    replayCount = 0;
    hasSubmittedCurrent = false;
    currentSentenceCache = null;
    currentSentenceCacheKey = '';
    document.getElementById('dictation-input').value = '';
    document.getElementById('result-card').classList.add('hidden');
    saveState();
    renderPractice();
    showToast('已切換下一題');
  }

  // ---------- Vocab Helpers ----------

  function activeVocabList() {
    return (state.vocab || []).filter((v) => !v.deleted);
  }

  function upsertVocab(lang, wordObj, sourceSentence) {
    const cleanWord = String(wordObj.word || '').trim();
    if (!cleanWord) return null;
    const nowTs = Date.now();
    let item = state.vocab.find((v) => v.lang === lang && v.word === cleanWord);
    if (item) {
      if (item.deleted) {
        item.deleted = false;
        item.mastered = false;
        item.form = wordObj.form || item.form || '';
        item.pos = wordObj.pos || item.pos;
        item.meaning = wordObj.meaning || item.meaning;
        item.sourceSentence = sourceSentence || item.sourceSentence || '';
        item.updatedAt = nowTs;
        enqueueVocabSync(item);
      } else if ((sourceSentence && !item.sourceSentence) || (wordObj.form && !item.form)) {
        if (sourceSentence && !item.sourceSentence) item.sourceSentence = sourceSentence;
        if (wordObj.form && !item.form) item.form = String(wordObj.form).trim();
        item.updatedAt = nowTs;
        enqueueVocabSync(item);
      }
      return item;
    }

    item = {
      id: `${lang}_${nowTs}_${Math.random().toString(36).slice(2, 6)}`,
      lang,
      word: cleanWord,
      form: String(wordObj.form || '').trim(),
      pos: String(wordObj.pos || '').trim(),
      meaning: String(wordObj.meaning || '').trim(),
      mastered: false,
      deleted: false,
      passedDays: [],
      lastReviewed: '',
      sourceSentence: String(sourceSentence || '').trim(),
      updatedAt: nowTs
    };
    state.vocab.unshift(item);
    enqueueVocabSync(item);
    return item;
  }

  function findSourceSentence(v) {
    const targetWord = String(v.word || '').trim().toLowerCase();
    if (!targetWord) return null;
    const bankList = SENTENCE_BANK[v.lang] || [];

    // Priority 1: explicitly saved sourceSentence
    if (v.sourceSentence) {
      const bankHit = bankList.find((s) => s.text === v.sourceSentence);
      return {
        text: v.sourceSentence,
        translation: bankHit ? (bankHit.translation || '') : ''
      };
    }

    // Priority 2: sentence bank vocab link or cloze match
    for (const s of bankList) {
      if ((s.vocab || []).some((sv) => String(sv.word || '').trim().toLowerCase() === targetWord)) {
        return { text: s.text, translation: s.translation || '' };
      }
    }
    for (const s of bankList) {
      const cloze = buildClozeDisplay(s.text, v.word, v.lang);
      if (cloze !== s.text) {
        return { text: s.text, translation: s.translation || '' };
      }
    }

    // Priority 3: practice history
    const dates = Object.keys(state.history || {}).sort().reverse();
    for (const d of dates) {
      for (const e of getDayEntries(state.history[d])) {
        if (!e || e.lang !== v.lang || !e.text) continue;
        const cloze = buildClozeDisplay(e.text, v.word, v.lang);
        if (cloze !== e.text) {
          return { text: e.text, translation: `練習於 ${d}` };
        }
      }
    }
    return null;
  }

  function findClozeSentence(v) {
    const src = findSourceSentence(v);
    if (src && hasAudioForText(src.text)) {
      const m = matchClozeInSentence(src.text, v.word, v.lang, v.form);
      if (m) {
        return {
          text: src.text,
          translation: src.translation || '',
          cloze: m.cloze,
          matchedText: m.matchedText,
          acceptedForms: m.acceptedForms
        };
      }
    }

    for (const s of (SENTENCE_BANK[v.lang] || [])) {
      if (!hasAudioForText(s.text)) continue;
      const bankVocab = (s.vocab || []).find((sv) => String(sv.word || '').trim().toLowerCase() === String(v.word || '').trim().toLowerCase());
      const m = matchClozeInSentence(s.text, v.word, v.lang, (bankVocab && bankVocab.form) || v.form);
      if (m) {
        return {
          text: s.text,
          translation: s.translation || '',
          cloze: m.cloze,
          matchedText: m.matchedText,
          acceptedForms: m.acceptedForms
        };
      }
    }
    return null;
  }

  // ---------- Grading ----------

  function gradeSubmission() {
    if (hasSubmittedCurrent) {
      goToNextQuestion();
      return;
    }

    const userRaw = document.getElementById('dictation-input').value.trim();
    if (!userRaw) {
      showToast('請先輸入你聽到的內容');
      return;
    }

    const item = getCurrentSentence();
    if (!item) return;

    const targetNorm = normalizeForCompare(item.text, currentLang);
    let userNorm = normalizeForCompare(userRaw, currentLang);
    if (currentLang === 'ja') {
      userNorm = applyValidJaKanjiEquivalence(userNorm, targetNorm);
    }

    let accuracy = 0;
    let diffHtml = '';

    if (currentLang === 'ja') {
      const targetChars = [...targetNorm];
      const userChars = [...userNorm];
      const dist = levenshtein(userChars, targetChars);
      const maxLen = Math.max(targetChars.length, 1);
      accuracy = Math.max(0, Math.round(((maxLen - dist) / maxLen) * 100));
      const matched = lcsMatchedTargetIndices(targetChars, userChars);
      diffHtml = targetChars.map((ch, idx) =>
        matched.has(idx)
          ? `<span class="diff-ok-char">${escapeHtml(ch)}</span>`
          : `<span class="diff-miss-char">${escapeHtml(ch)}</span>`
      ).join('');
    } else {
      const targetWords = targetNorm.split(' ').filter(Boolean);
      const userWords = userNorm.split(' ').filter(Boolean);
      const dist = levenshtein(userWords, targetWords);
      const maxLen = Math.max(targetWords.length, 1);
      accuracy = Math.max(0, Math.round(((maxLen - dist) / maxLen) * 100));
      const matched = lcsMatchedTargetIndices(targetWords, userWords);
      diffHtml = targetWords.map((w, idx) =>
        matched.has(idx)
          ? `<span class="diff-ok-word">${escapeHtml(w)}</span>`
          : `<span class="diff-miss-word">${escapeHtml(w)}</span>`
      ).join('');
    }

    const badge = getBadgeInfo(accuracy);
    document.getElementById('result-badge-emoji').textContent = badge.emoji;
    document.getElementById('result-accuracy').textContent = `${accuracy}%`;
    hasSubmittedCurrent = true;
    document.getElementById('result-meta').textContent = `${LANG_CONFIG[currentLang].name} · ${item.level} · 重聽 ${replayCount} 次`;

    const tierPill = document.getElementById('result-tier-pill');
    tierPill.textContent = badge.label;
    tierPill.className = `pill ${badge.cls}`;

    document.getElementById('diff-output').innerHTML = diffHtml;
    document.getElementById('answer-text').textContent = item.text;
    document.getElementById('answer-translation').textContent = item.translation;

    const mastery = computeMastery(accuracy, replayCount);
    const mPill = document.getElementById('result-mastery-pill');
    if (mPill) {
      mPill.textContent = mastery.penalty > 0
        ? `熟練度 ${mastery.score}%（-${mastery.penalty}% 重聽）`
        : `熟練度 ${mastery.score}% · ${mastery.label}`;
      mPill.className = `pill pill-sm ${
        mastery.score >= 90 ? 'pill-emerald' :
        mastery.score >= 75 ? 'pill-sky' :
        mastery.score >= 50 ? 'pill-amber' : 'pill-rose'
      }`;
    }

    const gBox = document.getElementById('grammar-note-box');
    const gLabel = document.getElementById('grammar-note-label');
    const gText = document.getElementById('grammar-note-text');
    if (gBox && gText) {
      if (item.grammarNote) {
        gLabel.textContent = currentLang === 'ja' ? '文法與句型重點' : currentLang === 'en' ? '詞組搭配與聽音陷阱' : '一句話提醒';
        gText.textContent = item.grammarNote;
        gBox.classList.remove('hidden');
      } else {
        gBox.classList.add('hidden');
      }
    }

    // Record history entry & enqueue delta sync
    const today = getTodayStr();
    const nowTime = nowHHMM();
    const entry = {
      lang: currentLang,
      accuracy,
      replays: replayCount,
      level: item.level,
      text: item.text,
      time: nowTime
    };
    const existing = getDayEntries(state.history[today]);
    existing.push(entry);
    state.history[today] = existing;
    enqueueHistorySync(today, entry);

    // Auto-add vocab when accuracy < 80% BEFORE rendering buttons
    if (accuracy < 80 && Array.isArray(item.vocab)) {
      item.vocab.forEach((v) => upsertVocab(currentLang, v, item.text));
    }

    const vocabContainer = document.getElementById('sentence-vocab-list');
    vocabContainer.innerHTML = '';
    (item.vocab || []).forEach((v) => {
      const exists = state.vocab.some((sv) => !sv.deleted && sv.word === v.word && sv.lang === currentLang);
      const row = document.createElement('div');
      row.className = 'vocab-inline-row';
      row.innerHTML = `
        <div class="min-w-0">
          <div class="word-head">
            ${renderGermanArticleHtml(currentLang, v.word, v.pos)}
            <span class="word-main">${escapeHtml(v.word)}</span>
            <span class="word-pos">(${escapeHtml(v.pos)})</span>
          </div>
          <p class="word-meaning">${escapeHtml(v.meaning)}</p>
        </div>
        <div class="flex-gap-1-5 shrink-0">
          <button type="button" class="chip-btn speak-word-btn" data-word="${escapeHtml(v.word)}" aria-label="播放發音">🔊</button>
          <button type="button" class="chip-btn save-word-btn ${exists ? 'saved' : ''}" data-word="${escapeHtml(v.word)}" data-form="${escapeHtml(v.form || '')}" data-pos="${escapeHtml(v.pos)}" data-meaning="${escapeHtml(v.meaning)}">
            ${exists ? '已收藏' : '＋生字'}
          </button>
        </div>
      `;
      vocabContainer.appendChild(row);
    });

    document.getElementById('result-card').classList.remove('hidden');
    saveState();
    resetSubmitButton();
    updateHeaderStats();
    renderPractice();
    triggerDeltaSync();

    clearConfetti();
    if (accuracy === 100) launchConfetti();
  }

  // ---------- Calendar ----------

  function lerpColor(c1, c2, t) {
    return `rgb(${Math.round(c1[0] + (c2[0] - c1[0]) * t)}, ${Math.round(c1[1] + (c2[1] - c1[1]) * t)}, ${Math.round(c1[2] + (c2[2] - c1[2]) * t)})`;
  }

  function getCleanColor(acc) {
    const stops = [
      [0, [252, 165, 165]],
      [45, [252, 211, 77]],
      [72, [110, 231, 183]],
      [100, [96, 165, 250]]
    ];
    const v = Math.max(0, Math.min(100, acc));
    for (let i = 0; i < stops.length - 1; i++) {
      const [p1, c1] = stops[i];
      const [p2, c2] = stops[i + 1];
      if (v >= p1 && v <= p2) return lerpColor(c1, c2, (v - p1) / (p2 - p1));
    }
    return 'rgb(96, 165, 250)';
  }

  function getGradientStyle(acc) {
    return `linear-gradient(135deg, ${getCleanColor(acc)} 0%, ${getCleanColor(Math.min(100, acc + 6))} 100%)`;
  }

  function getDaySummary(dayRecord, langFilter) {
    const lf = langFilter || 'all';
    let entries = getDayEntries(dayRecord);
    if (lf !== 'all') entries = entries.filter((e) => e.lang === lf);
    if (!entries.length) return null;
    const avg = Math.round(entries.reduce((s, e) => s + (Number(e.accuracy) || 0), 0) / entries.length);
    return { avg, count: entries.length, badge: getBadgeInfo(avg) };
  }

  function computeStreak(langFilter) {
    const lf = langFilter || 'all';
    const hasAny = Object.keys(state.history || {}).some((d) => Boolean(getDaySummary(state.history[d], lf)));
    if (!hasAny) return 0;
    let streak = 0;
    const cursor = new Date();
    while (true) {
      const key = `${cursor.getFullYear()}-${String(cursor.getMonth() + 1).padStart(2, '0')}-${String(cursor.getDate()).padStart(2, '0')}`;
      if (getDaySummary(state.history[key], lf)) {
        streak++;
        cursor.setDate(cursor.getDate() - 1);
      } else if (streak === 0) {
        cursor.setDate(cursor.getDate() - 1);
        const yKey = `${cursor.getFullYear()}-${String(cursor.getMonth() + 1).padStart(2, '0')}-${String(cursor.getDate()).padStart(2, '0')}`;
        if (getDaySummary(state.history[yKey], lf)) {
          streak++;
          cursor.setDate(cursor.getDate() - 1);
        } else {
          break;
        }
      } else {
        break;
      }
    }
    return streak;
  }

  function updateHeaderStats() {
    document.getElementById('header-streak').textContent = String(computeStreak('all'));
    const pendingCount = activeVocabList().filter((v) => !v.mastered).length;
    document.getElementById('vocab-count-badge').textContent = `(${pendingCount})`;
  }

  function renderCalendar() {
    const completedDays = Object.keys(state.history || {}).filter((d) => Boolean(getDaySummary(state.history[d], calFilter)));
    const totalDays = completedDays.length;
    const streak = computeStreak(calFilter);
    let avgAcc = '--%';
    if (totalDays > 0) {
      const sum = completedDays.reduce((acc, d) => acc + getDaySummary(state.history[d], calFilter).avg, 0);
      avgAcc = `${Math.round(sum / totalDays)}%`;
    }
    document.getElementById('stat-total-days').textContent = `${totalDays} 天`;
    document.getElementById('stat-streak-days').textContent = `${streak} 天`;
    document.getElementById('stat-avg-acc').textContent = avgAcc;

    document.getElementById('calendar-month-title').textContent = `${calYear} 年 ${calMonth + 1} 月`;
    const grid = document.getElementById('calendar-grid');
    grid.innerHTML = '';

    const firstDay = new Date(calYear, calMonth, 1);
    const startWeekday = (firstDay.getDay() + 6) % 7;
    const daysInMonth = new Date(calYear, calMonth + 1, 0).getDate();
    for (let i = 0; i < startWeekday; i++) grid.appendChild(document.createElement('div'));

    const todayStr = getTodayStr();
    for (let d = 1; d <= daysInMonth; d++) {
      const dateKey = `${calYear}-${String(calMonth + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      const summary = getDaySummary(state.history[dateKey], calFilter);
      const cell = document.createElement('button');
      cell.type = 'button';
      const isToday = dateKey === todayStr;
      if (summary) {
        const tierStyle = getCalendarTierStyle(summary.avg);
        cell.style.background = tierStyle.bg;
        cell.style.color = tierStyle.text;
        cell.className = `cal-cell has-data${isToday ? ' today-ring' : ''}`;
        cell.innerHTML = `<span class="cal-cell-day">${d}</span><span class="cal-cell-sub">${summary.avg === 100 ? '🎉100%' : summary.avg + '%'}</span>`;
        cell.addEventListener('click', () => showDayDetail(dateKey));
      } else {
        cell.className = `cal-cell${isToday ? ' today-empty' : ''}`;
        cell.innerHTML = `<span class="cal-cell-day">${d}</span><span class="cal-cell-dot">·</span>`;
      }
      grid.appendChild(cell);
    }
  }

  function showDayDetail(dateKey) {
    const rec = state.history[dateKey];
    if (!rec) return;
    const card = document.getElementById('day-detail-card');
    document.getElementById('day-detail-title').textContent = `${dateKey} 挑戰明細`;
    const container = document.getElementById('day-detail-items');
    container.innerHTML = '';
    getDayEntries(rec)
      .filter((info) => calFilter === 'all' || info.lang === calFilter)
      .forEach((info) => {
        const b = getBadgeInfo(info.accuracy);
        const m = computeMastery(info.accuracy, info.replays);
        const langName = LANG_CONFIG[info.lang] ? LANG_CONFIG[info.lang].name : info.lang;
        const div = document.createElement('div');
        div.className = 'day-detail-row';
        div.innerHTML = `
          <div class="min-w-0 flex-1">
            <span class="font-semibold text-zinc-900">${escapeHtml(langName)} · ${escapeHtml(info.level)}${info.time ? ' · ' + escapeHtml(info.time) : ''}</span>
            <p class="day-detail-text">${escapeHtml(info.text)}</p>
          </div>
          <div class="text-right shrink-0">
            <span class="font-bold text-zinc-900">${b.emoji} ${escapeHtml(info.accuracy)}%</span>
            <p class="day-detail-sub">熟練度 ${m.score}% · 重聽 ${escapeHtml(info.replays)} 次</p>
          </div>
        `;
        container.appendChild(div);
      });
    card.classList.remove('hidden');
  }

  // ---------- Vocab List & Quiz ----------

  function updateVocabCounters() {
    const visible = activeVocabList();
    const pendingAll = visible.filter((v) => !v.mastered);
    const masteredAll = visible.filter((v) => v.mastered);
    document.getElementById('vcount-pending').textContent = String(pendingAll.length);
    document.getElementById('vcount-mastered').textContent = String(masteredAll.length);

    const statusPool = vocabStatus === 'pending' ? pendingAll : masteredAll;
    document.querySelectorAll('.vfilter-btn').forEach((btn) => {
      const f = btn.dataset.vfilter;
      const cnt = f === 'all' ? statusPool.length : statusPool.filter((v) => v.lang === f).length;
      const span = btn.querySelector('.vlang-cnt');
      if (span) span.textContent = String(cnt);
    });
  }

  function buildVocabRow(v) {
    const src = findSourceSentence(v);
    const isExpanded = expandedContextIds.has(v.id);
    const daysCnt = Array.isArray(v.passedDays) ? v.passedDays.length : 0;
    const streakBadge = (!v.mastered && daysCnt > 0)
      ? `<span class="streak-chip">跨日 ${daysCnt}/2</span>`
      : '';
    const ctxBtn = src
      ? `<button type="button" class="chip-btn outline v-ctx-btn" data-id="${escapeHtml(v.id)}">${isExpanded ? '收合' : '例句'}</button>`
      : '';
    const ctxHtml = (src && isExpanded)
      ? `<div class="vocab-ctx-box"><p class="font-semibold text-zinc-900">${escapeHtml(src.text)}</p>${src.translation ? `<p>${escapeHtml(src.translation)}</p>` : ''}</div>`
      : '';

    const row = document.createElement('div');
    row.className = 'vocab-row';
    row.innerHTML = `
      <div class="vocab-row-top">
        <div class="min-w-0 flex-1">
          <div class="word-head">
            <span class="lang-tag">${escapeHtml(LANG_CONFIG[v.lang] ? LANG_CONFIG[v.lang].name : v.lang)}</span>
            ${renderGermanArticleHtml(v.lang, v.word, v.pos)}
            <span class="word-main ${v.mastered ? 'mastered' : ''}">${escapeHtml(v.word)}</span>
            <span class="word-pos">${escapeHtml(v.pos)}</span>
            ${streakBadge}
          </div>
          <p class="word-meaning">${escapeHtml(v.meaning)}</p>
        </div>
        <div class="flex-gap-1 shrink-0">
          <button type="button" class="chip-btn v-speak-btn" data-word="${escapeHtml(v.word)}" data-lang="${escapeHtml(v.lang)}" aria-label="播放發音">🔊</button>
          ${ctxBtn}
          <button type="button" class="chip-btn ${v.mastered ? '' : 'emerald'} v-toggle-btn" data-id="${escapeHtml(v.id)}">
            ${v.mastered ? '恢復' : '熟記'}
          </button>
          <button type="button" class="chip-del v-del-btn" data-id="${escapeHtml(v.id)}" aria-label="刪除">✕</button>
        </div>
      </div>
      ${ctxHtml}
    `;
    return row;
  }

  function renderVocabList() {
    updateVocabCounters();
    const container = document.getElementById('vocab-list');
    const q = vocabSearch.trim().toLowerCase();
    let items = activeVocabList().filter((v) => (vocabStatus === 'pending' ? !v.mastered : Boolean(v.mastered)));
    if (vocabFilter !== 'all') items = items.filter((v) => v.lang === vocabFilter);
    if (q) {
      items = items.filter((v) =>
        (v.word || '').toLowerCase().includes(q) ||
        (v.pos || '').toLowerCase().includes(q) ||
        (v.meaning || '').toLowerCase().includes(q)
      );
    }

    if (vocabSort === 'alpha') {
      items = items.slice().sort((a, b) => (a.word || '').localeCompare(b.word || ''));
    } else if (vocabSort === 'oldest') {
      items = items.slice().sort((a, b) => (a.lastReviewed || '').localeCompare(b.lastReviewed || ''));
    } else {
      items = items.slice().reverse();
    }

    if (!items.length) {
      const msg = q
        ? `找不到符合「${escapeHtml(vocabSearch)}」的生字。`
        : vocabStatus === 'pending'
          ? '目前沒有待複習的困難生字。太棒了！'
          : '目前還沒有已熟記的單字。';
      container.innerHTML = `<div class="empty-state">${msg}</div>`;
      return;
    }

    container.innerHTML = '';
    if (vocabFilter === 'all' && vocabSort !== 'alpha') {
      ['en', 'ja', 'de'].forEach((langKey) => {
        const group = items.filter((v) => v.lang === langKey);
        if (!group.length) return;
        const hdr = document.createElement('div');
        hdr.className = 'vocab-group-hdr';
        hdr.innerHTML = `<span>${LANG_CONFIG[langKey].name}</span><span class="text-zinc-400" style="font-weight:400;">${group.length} 字</span>`;
        container.appendChild(hdr);
        group.forEach((v) => container.appendChild(buildVocabRow(v)));
      });
    } else {
      items.forEach((v) => container.appendChild(buildVocabRow(v)));
    }
  }

  function loadQuizQuestion(excludeCurrent, isNewRound) {
    const allPool = activeVocabList().filter((v) => !v.mastered && (vocabFilter === 'all' || v.lang === vocabFilter));
    if (!allPool.length) {
      showToast('目前沒有待複習的困難生字');
      return false;
    }
    if (isNewRound) {
      quizRoundDone = 0;
      quizRoundCorrect = 0;
      quizUsedIds = new Set();
      quizRoundTotal = Math.min(5, allPool.length);
    }

    let pool = allPool.filter((v) => !quizUsedIds.has(v.id));
    if (!pool.length) {
      quizUsedIds = new Set();
      pool = (excludeCurrent && quizItem && allPool.length > 1)
        ? allPool.filter((v) => v.id !== quizItem.id)
        : allPool;
    }

    quizItem = pickNextQuizItem(pool, getTodayStr(), findClozeSentence);
    quizUsedIds.add(quizItem.id);
    quizAnsweredCurrent = false;

    quizSentenceObj = findClozeSentence(quizItem);
    quizMode = quizSentenceObj ? 'cloze' : 'word';

    const qNum = Math.min(quizRoundDone + 1, quizRoundTotal);
    document.getElementById('quiz-progress-badge').textContent = `${qNum} / ${quizRoundTotal}`;

    const playBtn = document.getElementById('quiz-play-btn');
    const playWordBtn = document.getElementById('quiz-play-word-btn');
    const clozeBox = document.getElementById('quiz-cloze-box');
    const langName = LANG_CONFIG[quizItem.lang].name;

    if (quizMode === 'cloze') {
      playBtn.textContent = '🔊 播放整句';
      playWordBtn.classList.remove('hidden');
      clozeBox.textContent = quizSentenceObj.cloze;
      clozeBox.classList.remove('hidden');
      const hasInflection = quizSentenceObj.matchedText && quizSentenceObj.matchedText.toLowerCase() !== quizItem.word.toLowerCase();
      document.getElementById('quiz-lang-label').textContent = hasInflection
        ? `${langName} · 句子挖空聽打（輸入句中變化形或原形皆可）`
        : `${langName} · 句子挖空聽打（請輸入空格內的單字）`;
    } else {
      playBtn.textContent = '🔊 播放單字';
      playWordBtn.classList.add('hidden');
      clozeBox.classList.add('hidden');
      document.getElementById('quiz-lang-label').textContent = `${langName} · 單字聽寫（找不到例句音檔，改播單字）`;
    }

    document.getElementById('quiz-de-char-bar').classList.toggle('hidden', quizItem.lang !== 'de');
    const hintBox = document.getElementById('quiz-hint-box');
    hintBox.textContent = `${quizItem.pos ? `[${quizItem.pos}] ` : ''}${quizItem.meaning}`;
    hintBox.classList.add('hidden');
    document.getElementById('quiz-hint-btn').textContent = '看提示';
    document.getElementById('quiz-input').value = '';
    document.getElementById('quiz-check-btn').textContent = '檢查';
    document.getElementById('quiz-feedback').classList.add('hidden');
    document.getElementById('vocab-quiz-box').classList.remove('hidden');

    speakText(quizMode === 'cloze' ? quizSentenceObj.text : quizItem.word, quizItem.lang);
    return true;
  }

  function checkQuizAnswer() {
    if (!quizItem) return;
    if (quizAnsweredCurrent) {
      if (quizRoundDone >= quizRoundTotal) loadQuizQuestion(true, true);
      else loadQuizQuestion(true, false);
      return;
    }

    const ansRaw = document.getElementById('quiz-input').value.trim();
    if (!ansRaw) {
      showToast('請先輸入答案');
      return;
    }

    const activeCloze = quizMode === 'cloze' ? quizSentenceObj : null;
    const isCorrect = isQuizAnswerMatch(ansRaw, quizItem, activeCloze);

    quizAnsweredCurrent = true;
    quizRoundDone++;
    const today = getTodayStr();
    const nowTs = Date.now();
    let passedDays = Array.isArray(quizItem.passedDays) ? quizItem.passedDays.slice() : [];
    const fb = document.getElementById('quiz-feedback');
    fb.classList.remove('hidden');

    const transNote = (activeCloze && activeCloze.translation)
      ? `｜${activeCloze.translation}`
      : '';
    const answerDetail = (activeCloze && activeCloze.matchedText && activeCloze.matchedText.toLowerCase() !== quizItem.word.toLowerCase())
      ? `句中：${activeCloze.matchedText}（原形：${quizItem.word} · ${quizItem.meaning}）`
      : `${quizItem.word}（${quizItem.meaning}）`;

    if (isCorrect) {
      quizRoundCorrect++;
      const alreadyToday = passedDays.includes(today);
      if (!alreadyToday) passedDays.push(today);
      quizItem.passedDays = passedDays;
      quizItem.lastReviewed = today;
      quizItem.updatedAt = nowTs;
      if (passedDays.length >= 2) {
        quizItem.mastered = true;
        fb.textContent = `🎓 答對！已跨日答對 2 次，${answerDetail} 自動標記為已熟記${transNote}`;
        showToast(`🎓 ${quizItem.word} 已自動熟記`);
      } else if (alreadyToday) {
        fb.textContent = `🎉 答對了！${answerDetail} · 今日已計 1 次（跨日 ${passedDays.length}/2）${transNote}`;
      } else {
        fb.textContent = `🎉 答對了！${answerDetail} · 跨日 ${passedDays.length}/2${transNote}`;
      }
      fb.className = 'quiz-feedback ok';
      if (activeCloze) {
        document.getElementById('quiz-cloze-box').textContent = activeCloze.text;
      }
    } else {
      quizItem.passedDays = [];
      quizItem.lastReviewed = today;
      quizItem.updatedAt = nowTs;
      fb.textContent = `再試一次！正解：${answerDetail}${transNote}`;
      fb.className = 'quiz-feedback err';
    }

    if (quizRoundDone >= quizRoundTotal) {
      fb.textContent += ` ｜ 本輪完成：${quizRoundCorrect}/${quizRoundTotal}`;
      document.getElementById('quiz-check-btn').textContent = '再來一輪';
    } else {
      document.getElementById('quiz-check-btn').textContent = '下一題 →';
    }

    enqueueVocabSync(quizItem);
    saveState();
    triggerDeltaSync();
    updateHeaderStats();
    renderVocabList();
  }

  // ---------- Settings Modal & Offline Cache ----------

  function setInlineStatus(id, msg, isError) {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = msg;
    el.className = `status-inline ${isError ? 'err' : 'ok'}`;
    el.classList.remove('hidden');
  }

  function openSettingsModal() {
    document.getElementById('cfg-gas-url').value = config.gasUrl || '';
    document.getElementById('cfg-api-token').value = config.apiToken || '';
    document.getElementById('cfg-status-msg').classList.add('hidden');
    document.getElementById('offline-cache-section').classList.toggle('hidden', IS_INLINE_MODE);
    document.getElementById('settings-modal').classList.remove('hidden');
  }

  function closeSettingsModal() {
    document.getElementById('settings-modal').classList.add('hidden');
  }

  async function prefetchAllAudio() {
    if (IS_INLINE_MODE) return;
    if (!('caches' in window)) {
      setInlineStatus('prefetch-status-msg', '此瀏覽器不支援離線快取 API', true);
      return;
    }
    const files = Object.values(AUDIO_MANIFEST || {});
    if (!files.length) {
      setInlineStatus('prefetch-status-msg', '找不到音檔清單', true);
      return;
    }
    const btn = document.getElementById('prefetch-audio-btn');
    btn.disabled = true;
    const total = files.length;
    let done = 0;
    let failed = 0;
    setInlineStatus('prefetch-status-msg', `準備下載 0 / ${total}…`, false);

    try {
      const cache = await caches.open('atomic-dictation-v6-audio');
      const keepUrls = new Set(files.map((f) => new URL(`./audio/${f}`, location.href).href));
      const concurrency = 6;
      let idx = 0;
      async function worker() {
        while (idx < files.length) {
          const file = files[idx++];
          const url = `./audio/${file}`;
          try {
            const existing = await cache.match(url);
            if (!existing) {
              const res = await fetch(url);
              if (res.ok) await cache.put(url, res);
              else failed++;
            }
          } catch (e) {
            failed++;
          }
          done++;
          if (done % 10 === 0 || done === total) {
            setInlineStatus('prefetch-status-msg', `已快取 ${done} / ${total}${failed ? `（失敗 ${failed}）` : ''}`, failed > 0);
          }
        }
      }
      await Promise.all(Array.from({ length: concurrency }, worker));
      // Clean up stale MP3s no longer referenced by manifest.json + drop legacy v5 cache
      let removed = 0;
      const cachedReqs = await cache.keys();
      for (const req of cachedReqs) {
        if (req.url.endsWith('.mp3') && !keepUrls.has(req.url)) {
          await cache.delete(req);
          removed++;
        }
      }
      if (caches.delete) await caches.delete('atomic-dictation-v5-audio').catch(() => {});
      const cleanNote = removed ? `（已清理 ${removed} 筆過期音檔）` : '';
      showToast(failed ? `離線快取完成（${failed} 個失敗）${cleanNote}` : `已全部快取 ${total} 筆離線音檔！${cleanNote}`);
    } catch (e) {
      setInlineStatus('prefetch-status-msg', '快取過程發生錯誤：' + e.message, true);
    } finally {
      btn.disabled = false;
    }
  }

  function fallbackCopy(text) {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
      showToast('已複製備份 JSON');
    } catch (e) {
      showToast('複製失敗，請手動複製');
    }
    document.body.removeChild(ta);
  }

  function insertCharInto(inputEl, ch) {
    if (!inputEl) return;
    const start = inputEl.selectionStart != null ? inputEl.selectionStart : inputEl.value.length;
    const end = inputEl.selectionEnd != null ? inputEl.selectionEnd : inputEl.value.length;
    inputEl.value = inputEl.value.slice(0, start) + ch + inputEl.value.slice(end);
    inputEl.focus();
    inputEl.setSelectionRange(start + ch.length, start + ch.length);
  }

  // ---------- Event Bindings ----------

  function bindEvents() {
    document.querySelectorAll('.nav-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        clearConfetti();
        const target = btn.dataset.tab;
        document.querySelectorAll('.nav-tab').forEach((b) => b.classList.toggle('active', b === btn));
        document.getElementById('view-practice').classList.toggle('hidden', target !== 'practice');
        document.getElementById('view-calendar').classList.toggle('hidden', target !== 'calendar');
        document.getElementById('view-vocab').classList.toggle('hidden', target !== 'vocab');
        if (target === 'calendar') renderCalendar();
        if (target === 'vocab') renderVocabList();
      });
    });

    document.querySelectorAll('.lang-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        clearConfetti();
        currentLang = btn.dataset.lang;
        replayCount = 0;
        hasSubmittedCurrent = false;
        currentSentenceCache = null;
        currentSentenceCacheKey = '';
        document.getElementById('dictation-input').value = '';
        document.getElementById('result-card').classList.add('hidden');
        renderPractice();
      });
    });

    document.getElementById('level-select').addEventListener('change', (e) => {
      clearConfetti();
      state.levels[currentLang] = e.target.value;
      replayCount = 0;
      hasSubmittedCurrent = false;
      currentSentenceCache = null;
      currentSentenceCacheKey = '';
      document.getElementById('dictation-input').value = '';
      document.getElementById('result-card').classList.add('hidden');
      saveState();
      renderPractice();
    });

    document.querySelectorAll('.speed-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        currentSpeed = parseFloat(btn.dataset.speed);
        document.querySelectorAll('.speed-btn').forEach((b) => b.classList.toggle('active', b === btn));
      });
    });

    document.getElementById('next-question-btn').addEventListener('click', goToNextQuestion);

    document.getElementById('play-audio-btn').addEventListener('click', () => {
      const item = getCurrentSentence();
      if (!item) return;
      if (!hasSubmittedCurrent) {
        replayCount++;
        document.getElementById('replay-count').textContent = String(replayCount);
      }
      speakText(item.text, currentLang);
    });

    document.getElementById('hint-btn').addEventListener('click', () => {
      const item = getCurrentSentence();
      if (!item) return;
      const box = document.getElementById('hint-box');
      if (currentLang === 'ja') {
        box.textContent = `提示：共 ${item.text.length} 字，開頭「${item.text.slice(0, 2)}...」`;
      } else {
        const words = item.text.split(' ');
        box.textContent = `提示：共 ${words.length} 個單字，開頭 "${words[0]} ..."`;
      }
      box.classList.toggle('hidden');
    });

    document.querySelectorAll('#de-char-bar .char-btn').forEach((btn) => {
      btn.addEventListener('click', () => insertCharInto(document.getElementById('dictation-input'), btn.dataset.char));
    });

    document.querySelectorAll('.quiz-char-btn').forEach((btn) => {
      btn.addEventListener('click', () => insertCharInto(document.getElementById('quiz-input'), btn.dataset.qchar));
    });

    document.getElementById('submit-btn').addEventListener('click', gradeSubmission);
    document.getElementById('clear-btn').addEventListener('click', () => {
      const input = document.getElementById('dictation-input');
      input.value = '';
      input.focus();
    });

    document.getElementById('sentence-vocab-list').addEventListener('click', (e) => {
      const speakBtn = e.target.closest('.speak-word-btn');
      if (speakBtn) {
        speakText(speakBtn.dataset.word, currentLang);
        return;
      }
      const saveBtn = e.target.closest('.save-word-btn');
      if (saveBtn) {
        const word = saveBtn.dataset.word;
        const item = getCurrentSentence();
        const existing = state.vocab.find((v) => !v.deleted && v.word === word && v.lang === currentLang);
        if (!existing) {
          upsertVocab(currentLang, {
            word,
            form: saveBtn.dataset.form || '',
            pos: saveBtn.dataset.pos,
            meaning: saveBtn.dataset.meaning
          }, item ? item.text : '');
          saveBtn.textContent = '已收藏';
          saveBtn.className = 'chip-btn save-word-btn saved';
          showToast('已加入困難生字');
        } else {
          existing.deleted = true;
          existing.updatedAt = Date.now();
          enqueueVocabSync(existing);
          saveBtn.textContent = '＋生字';
          saveBtn.className = 'chip-btn save-word-btn';
          showToast('已從困難生字移除');
        }
        saveState();
        triggerDeltaSync();
        updateHeaderStats();
      }
    });

    // Calendar
    document.getElementById('prev-month-btn').addEventListener('click', () => {
      calMonth--;
      if (calMonth < 0) { calMonth = 11; calYear--; }
      renderCalendar();
    });
    document.getElementById('next-month-btn').addEventListener('click', () => {
      calMonth++;
      if (calMonth > 11) { calMonth = 0; calYear++; }
      renderCalendar();
    });
    document.querySelectorAll('.cfilter-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        calFilter = btn.dataset.cfilter;
        document.querySelectorAll('.cfilter-btn').forEach((b) => b.classList.toggle('active', b === btn));
        document.getElementById('day-detail-card').classList.add('hidden');
        renderCalendar();
      });
    });

    // Vocab
    document.querySelectorAll('.vstatus-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        vocabStatus = btn.dataset.vstatus;
        document.querySelectorAll('.vstatus-btn').forEach((b) => b.classList.toggle('active', b === btn));
        renderVocabList();
      });
    });
    document.querySelectorAll('.vfilter-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        vocabFilter = btn.dataset.vfilter;
        document.querySelectorAll('.vfilter-btn').forEach((b) => b.classList.toggle('active', b === btn));
        renderVocabList();
      });
    });
    document.getElementById('vocab-search-input').addEventListener('input', (e) => {
      vocabSearch = e.target.value || '';
      renderVocabList();
    });
    document.getElementById('vocab-sort-select').addEventListener('change', (e) => {
      vocabSort = e.target.value || 'newest';
      renderVocabList();
    });

    document.getElementById('vocab-list').addEventListener('click', (e) => {
      const speakBtn = e.target.closest('.v-speak-btn');
      if (speakBtn) {
        speakText(speakBtn.dataset.word, speakBtn.dataset.lang);
        return;
      }
      const ctxBtn = e.target.closest('.v-ctx-btn');
      if (ctxBtn) {
        const id = ctxBtn.dataset.id;
        if (expandedContextIds.has(id)) expandedContextIds.delete(id);
        else expandedContextIds.add(id);
        renderVocabList();
        return;
      }
      const toggleBtn = e.target.closest('.v-toggle-btn');
      if (toggleBtn) {
        const item = state.vocab.find((v) => v.id === toggleBtn.dataset.id);
        if (item) {
          item.mastered = !item.mastered;
          item.updatedAt = Date.now();
          if (!item.mastered) {
            item.passedDays = [];
            item.lastReviewed = getTodayStr();
          }
          enqueueVocabSync(item);
          saveState();
          triggerDeltaSync();
          updateHeaderStats();
          renderVocabList();
        }
        return;
      }
      const delBtn = e.target.closest('.v-del-btn');
      if (delBtn) {
        const item = state.vocab.find((v) => v.id === delBtn.dataset.id);
        if (item) {
          item.deleted = true;
          item.updatedAt = Date.now();
          enqueueVocabSync(item);
          saveState();
          triggerDeltaSync();
          updateHeaderStats();
          renderVocabList();
          showToast('已刪除生字');
        }
      }
    });

    // Quiz
    document.getElementById('start-quiz-btn').addEventListener('click', () => loadQuizQuestion(false, true));
    document.getElementById('quiz-next-btn').addEventListener('click', () => {
      if (quizRoundDone >= quizRoundTotal) loadQuizQuestion(true, true);
      else loadQuizQuestion(true, false);
    });
    document.getElementById('close-quiz-btn').addEventListener('click', () => {
      document.getElementById('vocab-quiz-box').classList.add('hidden');
    });
    document.getElementById('quiz-play-btn').addEventListener('click', () => {
      if (!quizItem) return;
      speakText(quizMode === 'cloze' && quizSentenceObj ? quizSentenceObj.text : quizItem.word, quizItem.lang);
    });
    document.getElementById('quiz-play-word-btn').addEventListener('click', () => {
      if (quizItem) speakText(quizItem.word, quizItem.lang);
    });
    document.getElementById('quiz-hint-btn').addEventListener('click', () => {
      const box = document.getElementById('quiz-hint-box');
      const isHidden = box.classList.contains('hidden');
      box.classList.toggle('hidden', !isHidden);
      document.getElementById('quiz-hint-btn').textContent = isHidden ? '隱藏提示' : '看提示';
    });
    document.getElementById('quiz-check-btn').addEventListener('click', checkQuizAnswer);
    document.getElementById('quiz-input').addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        checkQuizAnswer();
      }
    });
    document.getElementById('dictation-input').addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        gradeSubmission();
      }
    });

    // Settings Modal
    document.getElementById('open-settings-btn').addEventListener('click', openSettingsModal);
    document.getElementById('cal-open-settings-btn').addEventListener('click', openSettingsModal);
    document.getElementById('close-settings-btn').addEventListener('click', closeSettingsModal);
    document.getElementById('settings-modal').addEventListener('click', (e) => {
      if (e.target.id === 'settings-modal') closeSettingsModal();
    });

    document.getElementById('cloud-sync-badge').addEventListener('click', () => {
      if (!isCloudConfigured()) openSettingsModal();
      else flushSyncQueue(true);
    });

    document.getElementById('toggle-token-vis-btn').addEventListener('click', () => {
      const input = document.getElementById('cfg-api-token');
      const btn = document.getElementById('toggle-token-vis-btn');
      const isPw = input.type === 'password';
      input.type = isPw ? 'text' : 'password';
      btn.textContent = isPw ? '隱藏' : '顯示';
    });

    document.getElementById('save-sync-cfg-btn').addEventListener('click', async () => {
      const gasUrl = document.getElementById('cfg-gas-url').value.trim();
      const apiToken = document.getElementById('cfg-api-token').value.trim();
      if (!gasUrl || !/^https:\/\/script\.google\.com\//.test(gasUrl)) {
        setInlineStatus('cfg-status-msg', '請輸入正確的 Google Apps Script /exec 網址', true);
        return;
      }
      setInlineStatus('cfg-status-msg', '測試連線中…', false);
      try {
        await testCloudConnection(gasUrl, apiToken);
        config = { gasUrl, apiToken };
        saveConfig(config);
        setInlineStatus('cfg-status-msg', '連線成功！正在同步最新紀錄…', false);
        await fetchFromCloud(false);
        if (!Object.keys(state.history || {}).length && !state.vocab.length) {
          // already empty after pull
        }
        setInlineStatus('cfg-status-msg', '已儲存並完成雙向同步！', false);
        showToast('雲端同步設定完成');
      } catch (err) {
        setInlineStatus('cfg-status-msg', '連線失敗：' + (err.message || '請確認部署權限與密鑰'), true);
      }
    });

    document.getElementById('manual-sync-now-btn').addEventListener('click', async () => {
      if (!isCloudConfigured()) {
        setInlineStatus('cfg-status-msg', '請先填寫並儲存 Apps Script 網址與密鑰', true);
        return;
      }
      setInlineStatus('cfg-status-msg', '同步中…', false);
      const ok = await fetchFromCloud(true);
      setInlineStatus('cfg-status-msg', ok ? '雙向同步完成！' : '同步失敗，請檢查網路與密鑰', !ok);
    });

    document.getElementById('clear-sync-cfg-btn').addEventListener('click', () => {
      config = { gasUrl: '', apiToken: '' };
      saveConfig(config);
      document.getElementById('cfg-gas-url').value = '';
      document.getElementById('cfg-api-token').value = '';
      updateSyncBadge('local');
      setInlineStatus('cfg-status-msg', '已清除雲端設定（切換回純本機模式）', false);
    });

    document.getElementById('prefetch-audio-btn').addEventListener('click', prefetchAllAudio);

    document.getElementById('export-sync-btn').addEventListener('click', () => {
      const payload = JSON.stringify({ history: state.history, vocab: state.vocab });
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(payload).then(() => showToast('已複製備份 JSON')).catch(() => fallbackCopy(payload));
      } else {
        fallbackCopy(payload);
      }
    });

    document.getElementById('toggle-import-btn').addEventListener('click', () => {
      document.getElementById('import-box').classList.toggle('hidden');
    });

    document.getElementById('apply-import-btn').addEventListener('click', () => {
      const raw = document.getElementById('import-json-input').value.trim();
      if (!raw) {
        showToast('請先貼上備份 JSON');
        return;
      }
      try {
        const cleaned = raw.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
        const parsed = JSON.parse(cleaned);
        mergeCloudIntoLocal(state, parsed);
        saveState();
        updateHeaderStats();
        renderPractice();
        renderCalendar();
        renderVocabList();
        if (isCloudConfigured()) pushFullBackupToCloud();
        document.getElementById('import-json-input').value = '';
        document.getElementById('import-box').classList.add('hidden');
        showToast('紀錄已成功匯入並合併！');
      } catch (e) {
        showToast('格式不正確，請確認貼上的 JSON');
      }
    });
  }

  // ---------- Bootstrap ----------

  async function initData() {
    if (window.__INLINE_DATA__) {
      IS_INLINE_MODE = true;
      SENTENCE_BANK = window.__INLINE_DATA__.sentences || { en: [], ja: [], de: [] };
      EMBEDDED_AUDIO = window.__INLINE_DATA__.audio || {};
      return;
    }

    IS_INLINE_MODE = false;
    try {
      const [sRes, mRes] = await Promise.all([
        fetch('./data/sentences.json'),
        fetch('./audio/manifest.json')
      ]);
      if (sRes.ok) SENTENCE_BANK = await sRes.json();
      if (mRes.ok) AUDIO_MANIFEST = await mRes.json();
    } catch (e) {
      showToast('題庫載入失敗，請確認網路或離線快取');
    }
  }

  function registerServiceWorker() {
    if (IS_INLINE_MODE) return;
    if (!('serviceWorker' in navigator)) return;
    if (!location.protocol.startsWith('http')) return;
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  async function boot() {
    document.getElementById('today-date-label').textContent = getTodayStr();
    bindEvents();
    await initData();
    registerServiceWorker();
    updateHeaderStats();
    renderPractice();
    updateSyncBadge('idle');
    if (isCloudConfigured()) {
      fetchFromCloud(false);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
