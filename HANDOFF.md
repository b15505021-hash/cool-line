# 專案協作交接紀錄（HANDOFF）

## 最新開發進度（Antigravity 填寫）
- **更新時間**：2026-12-15 10:02
- **對應 Commit**：`aaecd78`（遠端 `origin/main` 已同步，線上 GAS 為第 37 版）
- **修改檔案**：
  - `gas/Code.gs`
  - `cloud_sync.py`
  - `line_service.py`
  - `rich_menu.py`
  - `ai_summarizer.py`
  - `gradescope_scraper.py`（新增）
  - `.github/workflows/daily_cool.yml`
  - `build_wizard.py` / `COOL-LINE_一鍵安裝精靈.html` / `COOL-LINE_Antigravity安裝包.zip`
- **改動重點**：
  1. **通知降噪與 Gemini 摘要**：關閉講義／檔案上傳通知；修正 `Submission Posted` 誤判為考試通知；升級為 `gemini-3.5-flash-lite` 50 字內精簡摘要；緊急／動態通知改為 Flex Message 卡片。
  2. **防窺成績系統（近 7 天自動清除）**：支援 NTU COOL（含全班平均／中位數／Q1–Q3 箱型圖與 `▼ 你` 標記）＋ Gradescope 成績同步；修正無分數項目 `text: ''` 空字串導致 LINE 400 無反應問題，並標示「⏳ 已批改但未有成績」；新增「👀 一鍵揭曉全部成績」與滑動總覽第 5 頁成績卡。
  3. **Rich Menu V3 與一句話新增待辦**：調整 6 格排版（滑動總覽／本週戰況／新增待辦／立即爬 COOL／本月日曆／查成績）；新增待辦簡化為一句話輸入「日期 時間 項目 (作業/考試)」。
  4. **早安／晚安準時排程**：將 08:00 早報與新增的 22:00 睡前搶救交由 GAS 準時推播，GitHub Actions 錯開 UTC 整點提前於 06:17 / 21:17 同步資料。
  5. **iPhone 鎖定畫面分色行事曆**：GAS `doGet` 支援 `?format=ics&cat=exam`（紅）與 `?format=ics&cat=homework`（綠），行程提前 24 小時開始、完成自動移除。
  6. **分享包升級**：`build_wizard.py` 新增「老用戶 10 秒一鍵更新」彈窗、選填 WeBWorK/Gradescope 設定與完成頁紅綠分色 ICS 訂閱連結。
- **測試結果**：
  - 所有 Python 檔通過 `py_compile`；`gradescope_scraper.py`、`cloud_sync.py` 實測成功同步至 GAS（`SYNC_OK`）；`?format=ics&cat=exam` 與 `cat=homework` 實測回傳 `200 OK`；Gemini / LINE / GAS Webhook / OAuth API 健康檢查全數 `200 OK`。
- **建議 Codex 重點檢查項目**：
  1. `gas/Code.gs` 所有 Flex Message 建置函式（尤其 `buildGradesListFlex_`、`buildGradeBlindFlex_`、`buildGradeRevealFlex_`、`buildGradesRevealAllFlex_`、`buildAlertFlexMessage_`）是否還有任何欄位可能產生空字串 `""` 或超過 LINE Flex 限制。
  2. `cloud_sync.py`、`gradescope_scraper.py`、`webwork_scraper.py` 的例外處理、時區轉換（UTC vs `Asia/Taipei`）與 7 天過濾邊界條件。
  3. `build_wizard.py` 白名單與 JS 上傳邏輯（`pushRepoFilesToGitHub`、`quickUpdateGitHub`）是否完全無個人機密外洩風險。

---

## 程式碼審查意見（Codex 填寫）
- **審查時間**：（尚無紀錄）
- **審查結果**：（待 Codex 審查）
- **已直接修復的問題**：無
- **遺留建議／下一步注意事項**：無
