# COOL-LINE 專案協作規範（AGENTS.md）

## 專案簡介與技術棧
- **專案名稱**：COOL-LINE（台大 NTU COOL ＋ WeBWorK ＋ Gradescope 智慧死線警報、防窺成績總覽與 LINE 互動行事曆助理）
- **架構**：雙雲端零成本架構
  - **GitHub Actions + Python 3.12**：`requests`、`beautifulsoup4`、`playwright`、`line-bot-sdk`、`google-genai`、`python-dotenv`
  - **Google Apps Script (`gas/Code.gs`)**：處理 LINE Webhook（免費 Reply API）、每 5 分鐘 Gmail 巡檢 + Gemini 3.5 精簡摘要、每日 08:00 早報／22:00 睡前搶救排程、以及 `?format=ics`（支援 `cat=exam` 紅／`cat=homework` 綠）iPhone 鎖定畫面行事曆訂閱。
  - **朋友分享包**：`build_wizard.py`（產出單檔 `COOL-LINE_一鍵安裝精靈.html`）、`build_agent_pack.py`（產出 `COOL-LINE_Antigravity安裝包.zip`）。

## 資料夾與核心檔案結構
- `cloud_sync.py`：主同步腳本（COOL 未繳交作業/測驗、WeBWorK、Gradescope、近 7 天成績＋全班統計同步至 GAS）。
- `auth_helper.py` / `scraper.py`：Playwright 台大 ADFS SSO 自動登入與 Canvas REST API 封裝。
- `webwork_scraper.py` / `gradescope_scraper.py`：選填模組（未設環境變數即自動略過）。
- `line_service.py` / `rich_menu.py`：LINE Messaging API v3 Flex 卡片推播與 6 格常駐圖文選單（V3）。
- `ai_summarizer.py`：Gemini (`gemini-3.5-flash-lite`) 50 字內公告摘要。
- `gas/Code.gs`：Google Apps Script 雲端核心（目前已熱更新至線上第 37 版）。
- `deploy_gas.py`：透過 Apps Script REST API 本機一鍵熱更新線上 GAS（憑證檔不入 Git）。
- `build_wizard.py` / `build_agent_pack.py`：建置朋友分享包（嚴格白名單，絕不夾帶個人機密）。
- `.github/workflows/daily_cool.yml`：GitHub Actions 每日排程（06:17 / 21:17 / 週日 19:17）與手動／成績事件觸發。

## 開發與協作規範
1. **風格與範圍**：修改程式碼保持風格一致、不隨意重構無關檔案。
2. **資安紅線（絕對禁止入 Git 或分享包）**：
   - `.env`、`gas_oauth_client.json`、`gas_token.json`、`.gas_deploy_config.json`、`.install_state.json`、`Code.personal.gs` 嚴禁提交或打包。
   - `gas/Code.gs` 的 `CONFIG` 區必須維持佔位字元（`'請填入您的_...'`），不可硬編碼個人金鑰。
3. **LINE / GAS 技術限制**：
   - LINE Flex Message **嚴禁 `text` 欄位為空字串 `""`**（會導致 400 Bad Request 已讀不回）。
   - GAS `PropertiesService` 單一屬性上限約 9 KB（目前以 `SAFE_PROP_BYTES = 7500` 保護）。
   - Rich Menu `chatBarText` 限 ≤ 14 字元。
4. **角色分工與區塊隔離**：
   - **Antigravity**：負責需求規劃、架構設計、功能實作、GAS 部署與測試，完成後更新 `HANDOFF.md` 的「最新開發進度（Antigravity 填寫）」並 `git commit`。
   - **Codex**：讀取 `AGENTS.md` 與 `HANDOFF.md` 後進行程式碼審查；若發現 Bug、潛在資安或邊界問題，先由 Codex 直接修復並執行驗證（如 `python -m py_compile`），再將審查結果與修復內容寫入 `HANDOFF.md` 的「程式碼審查意見（Codex 填寫）」並 `git commit`。
   - **區塊隔離**：雙方各自只更新 `HANDOFF.md` 中屬於自己的區塊，不覆蓋對方紀錄。
