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
- **審查時間**　2026-12-15 10:19（台北），基準 dcdaf02。
- **晨報診斷**　12/12、12/13 的 [Actions 紀錄](https://github.com/b15505021-hash/cool-line/actions/runs/49073839284) 顯示 GAS 回覆 SYNC_OK，但 last_morning_date 仍為 12/09。12/13 有一輪在台北 13:53 才啟動，超過當時 11:00 的截止時間。原 GAS 在 LINE 成功前就寫入日期，失敗會擋住同日重試。未取得線上 GAS 觸發器及 LINE 回應紀錄，無法認定歷次漏發都出於同一原因。
- **排程修復**　GAS 以台北日期加鎖去重，晨報及睡前提醒皆於 LINE 接受後才標記。08:00 至 10:59 的五分鐘巡檢會先檢查晨報，Actions 增加 09:17 備援。排程同步在 08:00 至 17:59 可補發，手動同步不占用晨報標記。觸發時間仍可能受平台延遲影響。
- **訊息及儲存**　Push、Reply 共用空值、文字、動作與 UTF-8 容量檢查。單卡與輪播預留餘量，過大時減列或改傳文字。成績卡保留零分，忽略無效統計，揭曉通知預覽隱藏分數。屬性維持每筆 7,500 bytes 上限，清單可能省略超量項目。
- **同步及爬蟲**　驗證 SYNC_OK，成績抓取異常時仍同步待辦。近七天採含端點的 168 小時區間，排除未來及缺少日期的成績。Canvas 無時區視為 UTC，Gradescope 無時區視為台北，缺評分時間以截止或開放時間估算並標示，可能漏掉延後公布的成績。WeBWorK 自動升級舊 HTTP 網址、移除連結工作階段參數，不支援 HTTPS 的站點會略過。
- **分享包**　重建專案內 HTML 與 ZIP。限定白名單、核對 CONFIG、環境樣板與 SHA-256，移除瀏覽器權杖草稿。快速更新不呼叫 Secrets API，精靈遇既有倉庫停止安裝，CLI 保留已存在的 Secrets。變更既有密碼請至 GitHub 設定。檔案雜湊不等同來源簽章，檢查與建立 Secret 期間應避免同時修改。
- **驗證**　python -m py_compile、python -m unittest discover -s tests（6 項）、node tests/gas.cjs、node tests/wizard.cjs、ZIP 解壓與白名單內容比對、git check-ignore、git diff --check 通過。模擬 LINE 429 後重試、併發、超長多語訊息、時間邊界、個別課程逾時、工作階段參數與分享包竄改。
- **部署交接**　僅本機提交，未推送、部署、登入課程平台或傳送實際 LINE 訊息。請由 Antigravity 更新 GitHub 工作流與既有 GAS 部署，檢查授權、三個觸發器、LINE 配額、WeBWorK HTTPS 相容性及次日晨報實收。可參照 [LINE 訊息規格](https://developers.line.biz/en/reference/messaging-api/nojs)、[GAS 配額](https://developers.google.com/apps-script/guides/services/quotas) 和 [排程說明](https://developers.google.com/apps-script/guides/triggers/installable)。

### 2026-12-15 Gemini 公告摘要補查
- 截圖的 📌 是原文備援。12/13 兩次 Actions 執行環境的 GEMINI_API_KEY 皆空，無法藉此補入 GAS。線上部署為第 38 版，專案原始碼使用佔位字元，尚未確認當時 Script Properties 或 API 回應。本機以虛構公告測試 gemini-3.5-flash-lite 成功。
- GAS 移除郵件回覆頁尾，整合多段模型輸出，忽略思考片段，改用 API 清單中的備援模型。失敗顯示原因與原文重點。取消公告不再推算 23:59 期限。已重建分享包，通過編譯、GAS、精靈及 ZIP 檢查。新版部署後可執行 testGeminiSummary，不發送 LINE。
