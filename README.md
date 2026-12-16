# 台股選股網站（GitHub 版）

兩套策略每日盤後各選 8 檔：**收斂突破**（強勢股回檔整理收縮後轉強，持有 14 日、停利 +25%）與**族群連動**（強勢族群＋法人資金流向，持有 10 日、停利 +35%），皆不停損、扣交易成本 0.471%、進場日漲停買不到剔除。含今日名單與候補、價格篩選、成績單（凍結名單累積）、回測、族群強弱、K 線與自選股。

完全免費、零本機安裝：不用安裝 Python/Node.js，不用申請任何 API key，全部在瀏覽器裡複製貼上完成。資料來自證交所與櫃買中心公開資料，由 GitHub Actions 每個交易日台北時間 18:37 自動更新，GitHub Pages 顯示。

> 本站為公開邏輯的近似實作與歷史模擬，非投資建議；回測與成績單不代表未來績效。

## 檔案說明

| 檔案 | 用途 | 你要做的事 |
|---|---|---|
| `index.html` | 網站前端 | 貼上 |
| `scraper.js` | 抓資料與選股引擎 | 貼上 |
| `.github/workflows/update.yml` | 每日排程 | 貼上（注意路徑） |
| `state.json` | 凍結批次/成績單累積 | 貼上初始空檔，之後**不要手動修改** |
| `history.json` | 歷史行情快取 | 貼上初始空檔，之後**不要手動修改** |
| `data.json` | 網站顯示資料 | 不用貼，第一次執行後自動產生 |
| `README.md` | 本說明 | 可貼可不貼 |

## 設定步驟（全部在瀏覽器）

### 1. 建立 repo
1. 登入 GitHub，右上角 **+ → New repository**。
2. Repository name 填 `stock-screener`（或你喜歡的名字），選 **Public**（Pages 免費版需要公開 repo）。
3. 勾選 **Add a README file**，按 **Create repository**。

### 2. 逐檔貼上檔案
對每個檔案重複：repo 頁面 **Add file → Create new file**，檔名欄輸入完整路徑，把檔案內容整份貼上，按 **Commit changes**。

依序建立：
1. `index.html`
2. `scraper.js`
3. `.github/workflows/update.yml`（在檔名欄直接打這串，GitHub 會自動建資料夾）
4. `state.json`（內容就是 `{"version":1,"batches":[]}`）
5. `history.json`（內容就是 `{"version":1,"days":{},"names":{},"holidays":{},"failed":{}}`）

### 3. 開啟 Actions 寫入權限
1. repo 上方 **Settings → Actions → General**。
2. 拉到 **Workflow permissions**，選 **Read and write permissions**，按 **Save**。
   （排程要把更新後的資料 commit 回 repo，沒有這個權限會失敗。）

### 4. 手動跑第一次
1. repo 上方 **Actions** 分頁，左側點 **台股選股每日更新**。
2. 右側 **Run workflow → Run workflow**。
3. 第一次會回補約 7 個月歷史行情，約需 **5–12 分鐘**（上櫃資料來源較慢）。等它變成綠色勾勾。之後每日更新只需抓一天，約 1 分鐘內。
   - 如果失敗變紅色，先確認第 3 步權限有開，再 Run workflow 一次（已抓到的歷史會保留，不會重來）。

### 5. 開啟 GitHub Pages
1. **Settings → Pages**。
2. Source 選 **Deploy from a branch**，Branch 選 **main**、資料夾 **/ (root)**，按 **Save**。
3. 等 1–2 分鐘，頁面上方會出現你的網站網址：`https://你的帳號.github.io/stock-screener/`

完成。之後每個交易日台北時間 18:37 自動更新名單與成績單，你只要打開網站看。

## 常見問題

- **網站顯示「無法載入 data.json」**：第一次 Actions 還沒跑完或失敗。回 Actions 分頁確認綠色勾勾後重新整理。
- **排程沒有準時觸發**：GitHub 免費排程偶爾會延遲幾分鐘到幾十分鐘，尖峰時段甚至可能跳過一次；隔天會自動補抓缺漏日期，名單以最新交易日為準。也可以隨時到 Actions 手動 Run workflow。
- **某天資料抓取失敗**：網站頂部會顯示警告日期，下次更新會自動重試補齊，不會把失敗誤記成休市日。
- **自選股換裝置不見了**：自選股存在瀏覽器本機（localStorage），不隨 repo 同步，這是正常現象。
- **想改策略參數**：編輯 `scraper.js` 最上方的 `STRATEGIES`（持有天數、停利）或選股邏輯，commit 後下次更新生效。已凍結的歷史批次不會被改寫。
- **不要手動編輯 `state.json`、`history.json`、`data.json`**：它們是自動累積的資料，改壞會讓成績單或歷史遺失。

## 回測怎麼看

回測頁用相同邏輯在過去每個交易日重播，比較持有期報酬與同期加權指數、0050。它是歷史模擬、不是實盤成績；批次高度重疊不可複利，樣本期間有限，請勿當作未來績效保證。成績單頁則是本站上線後實際產生並凍結的名單，冷啟動時批次少屬正常。
