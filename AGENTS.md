# 原子聽打助手 V6 — 雲端自動維護手冊（`AGENTS.md`）

本文件給 Antigravity Remote Agent（雲端代理）閱讀。每週執行「題庫汰舊換新＋音檔生成／清理＋週日成果驗收報告」時，請嚴格遵守以下規範。

## 1. 最高安全與架構原則（不可違反）

- **零個資原則（Zero-PII）**：本倉庫是公開靜態網頁（GitHub Pages）。**絕對禁止**將任何 Google 試算表網址／ID、Apps Script `/exec` 網址、`API_TOKEN`、`DISCORD_WEBHOOK_URL`、或個人練習紀錄／生字庫寫入或 commit 到此倉庫。
- **純淺色極簡風與零外部 CDN**：禁止引入 Tailwind CDN、Google Fonts 或其他外部 JS/CSS CDN。
- **逐字比對規則**：維持「正解句子」為唯一基準（綠底正確、紅底底線漏打／打錯），禁止改成刪除線 Diff。
- **資料夾結構**：
  - `index.html`、`styles.css`、`app.js`、`sw.js`、`manifest.webmanifest`、`icon*`：App 外殼（每週通常**不需修改**）。
  - `data/sentences.json`：三語題庫（每週更新這裡）。
  - `audio/*.mp3`＋`audio/manifest.json`：離線原生語音與索引表（由 `scripts/sync_audio.py` 自動維護）。
  - `scripts/`：`sync_audio.py`、`verify_repo.py`、`test_logic.js`。

## 2. 每週題庫汰舊換新與水位規則

1. **讀取個人近期進度（唯讀）**：從使用者已授權的 Google 試算表讀取 `挑戰紀錄`（近 7 天＋所有已練習題目原文）與 `困難生字庫`（所有狀態非 `已刪除`／非 `已熟記` 的待複習生字及其 `來源例句`）。
2. **維持各等級未練存量**：
   - **六大主力等級**（`en`: `B1`、`B2`；`ja`: `A2 (N4)`、`B1 (N3)`；`de`: `A1`、`A2`）：每級維持 **最少 7 題** 未練新題（上限 20 題）。
   - **其他非主力等級**：每級維持 **最少 5 題** 未練新題（上限 15 題）。
3. **淘汰舊題與保護挖空例句**：
   - 從 `data/sentences.json` 移除已在 `挑戰紀錄` 練過的舊題。
   - **例外保護**：若某個舊題綁定了「未熟記生字」，請將該生字與其 `sourceSentence` 放進暫存檔 `/tmp/keep_unmastered.json`（建議使用含語言與詞性的完整格式：`{"words": [{"word": "...", "lang": "de", "pos": "m."}], "sentences": [{"text": "...", "lang": "de"}]}`，亦相容純字串陣列；**絕對不要放進 Git 倉庫！**），讓 `sync_audio.py` 在垃圾回收時保留該音檔供挖空抽考使用。
4. **新題品質規格**：每筆新題必須包含：
   - `level`：精準對應 `en/de`（`A1`..`C2`）或 `ja`（`A1 (N5)`..`C2 (N1+)`）。
   - `text`：自然道地的日常／職場口語句子。
   - `translation`：流暢的繁體中文翻譯。
   - `vocab`：1–2 個重點單字／片語 `{ "word", "form", "pos", "meaning" }`。
     - **`form`（必填）**：標出該字在 `text` 裡實際出現的表面寫法（含大小寫）。單段直接寫如 `"delayed"`；**德文分離動詞或英文分離片語**用 `" ... "` 分隔各段（如 `"fängt ... an"`、`"pick ... up"`），每段必須依序一字不差存在於 `text` 中（`verify_repo.py` 會嚴格檢查）。
     - **德文名詞**請填寫 `pos`（`m.` / `f.` / `n.`），`sync_audio.py` 會自動連同 `der / die / das` 一起發音。
   - `grammarNote`（必填，依語言客製）：
     - 日文：主打文法句型重點（例：`「〜ので」表示客觀原因`）。
     - 英文：主打詞組搭配與聽音陷阱（例：`send out 連讀常被聽成單音節`）。
     - 德文：極簡 1 行提醒（例：分離動詞位置、詞性變化或發音）。

## 3. 音檔自動合成、清理與驗證流程

更新完 `data/sentences.json` 後，依序執行：

```bash
pip install --quiet edge-tts
python3 scripts/sync_audio.py --keep-json /tmp/keep_unmastered.json
python3 scripts/verify_repo.py
```

- `scripts/sync_audio.py` 會自動用神經網路原生語音（`en-US-JennyNeural` / `ja-JP-NanamiNeural` / `de-DE-KatjaNeural`）補齊新題缺漏 MP3、更新 `audio/manifest.json`、並刪除過期孤兒 MP3。
- **`scripts/verify_repo.py` 必須 exit 0（0 個資洩漏、0 外部 CDN、0 缺漏 MP3、`form` 一致性 PASS、全部單元測試 PASS）** 後才能 commit 與 push 到 `main`。
- Push 完成後，GitHub Pages 會於約 1 分鐘內自動上線。

## 4. 週日晨間驗收報告格式（直接回覆在對話中，勿寫入倉庫）

報告以繁體中文撰寫，語氣坦率客觀且溫暖協作，固定包含這 3 段：

1. **🌱 本週成果累積**
   - 7 天內出勤天數、三語各自完成題數、平均正確率、熟練度與平均重聽次數。
   - 本週成功畢業（轉為「已熟記」）的生字亮點。
2. **🔍 AI 發現的隱藏規律（你可能沒注意到的點）**
   - 對比「正確率 vs 重聽次數（熟練度落差）」：找出「聽對了但其實靠重聽撐起來」或「明顯變快了」的語言。
   - 觀察反覆失分的詞性／句型陷阱（如德文分離動詞／冠詞性別、日文長句接續或數字、英文連讀／介系詞片語），用白話舉 1–2 個本週實例。
3. **🎯 本週題庫調整與下週建議**
   - 簡述本週淘汰幾題舊題、補了幾題新題、針對弱點微調了哪些出題情境。
   - 明確建議六大主力等級本週要「維持」還是「試探微調升等」。
