# 推送紀錄

## 第 6 次推送（2026-12-01）

分支 `main`

- 新增「整份線表一鍵核對」，處理目前開啟的 Excel 中所有工作表，包括搜尋或篩選未顯示的線材。
- 將待核對的線長設為「不需調整」，待核對的接線內容設為「正確」。保留既有調整量、接線異常與備註，並顯示補齊筆數及仍需修改的筆數。
- 共用線表維持手動儲存。儲存時重新確認欄位仍待核對，保留其他使用者先儲存的選項。

變更檔案

- 更新 `wiring-demo/app.js`、`wiring-demo/index.html` 與 `wiring-demo/styles.css`，加入整份線表操作、結果提示及跨工作表草稿處理。
- 更新 `api/shared.mjs` 與 `wiring-demo/database.cjs`，驗證批次核對的欄位條件並保留共用異動紀錄。
- 更新 `PUSH_LOG.md`，記錄本次變更及驗證結果。

檢核

- [x] 掃描待推送內容，未發現 API 金鑰、權杖或含帳密的連線字串。
- [x] 通過 JavaScript 語法、本機 Vercel 建置及 Git 待提交差異檢查。部署環境變數不需更新。
- [x] 在瀏覽器驗證跨工作表、篩選下的整份核對、保留異常及其他線表不受影響。
- [x] 使用本機 PostgreSQL 驗證手動儲存與多人更新同一線表時保留先前選項，並通過分線核對、匯出及主要介面操作的回歸測試。
- [x] 已推送內容提交 `59897fa`，並確認 GitHub 的 `main` 與本機提交一致。

## 第 5 次推送（2026-12-01）

分支 `main`

- 搜尋或篩選排除目前線材時收起編輯區，並提供清除篩選的入口。編輯造成狀態變更時，會保留並標示該列，方便填完調整量。
- 支援點選整列開啟核對明細，並保留線名按鈕的鍵盤操作。
- 切換工號前新增可取消的確認視窗。手機版增加頁首操作間距，核對輸入欄位字級提高至至少 16px。
- 收錄 [AGY 測試報告](AGY_UI_UX_TEST_REPORT.md) 及前四項改善的複測結果。匯出彈窗版面與實機 iOS Safari 驗證仍待處理。

變更檔案

- 更新 `wiring-demo/app.js`、`wiring-demo/index.html` 與 `wiring-demo/styles.css`，調整篩選、選列、工號切換與手機欄位。
- 新增 `AGY_UI_UX_TEST_REPORT.md` 並更新 `PUSH_LOG.md`。

檢核

- [x] 掃描待推送內容，未發現 API 金鑰、權杖或含帳密的連線字串。
- [x] 通過 JavaScript 語法、Vercel 建置及 Git 待提交差異檢查。部署環境變數不需更新。
- [x] 在電腦版及 360px、390px 手機模擬驗證前四項操作，並以模擬 API 驗證切換取消及搜尋無結果時的共用草稿儲存。
- [x] 通過管理員統計、分線核對與 Excel 匯出回歸測試。
- [x] 已推送內容提交 `67954d7`，並確認 GitHub 的 `main` 與本機提交一致。

## 第 4 次推送（2026-11-30）

分支 `main`

- 新增管理員專用的「線表統計」，可切換查看全部線表或單一線表。總覽依需修改筆數排序，並列出待修改線材及已儲存的修改前後值、時間與工號。
- 圓餅圖顯示核對狀態分布，折線圖顯示近 14 天每日異動筆數。統計可手動重新整理。
- 改用原生對話框的點擊背景關閉功能，保留舊瀏覽器的相容處理。原格式匯出錯誤會保留原始原因。

變更檔案

- 新增 `wiring-demo/admin-statistics.js`，處理統計、圖表、修改明細及畫面切換。
- 更新 `wiring-demo/app.js`、`wiring-demo/index.html` 與 `wiring-demo/styles.css`，整合管理員介面及對話框行為。
- 更新 `api/shared.mjs` 與 `wiring-demo/database.cjs`，提供管理員查詢共用線表核對紀錄的入口。
- 更新 `wiring-demo/server.cjs`、`scripts/build-vercel.cjs` 與 `PUSH_LOG.md`，整合本機服務、建置及推送紀錄。

檢核

- [x] 掃描待推送內容，未發現 API 金鑰、權杖或含帳密的連線字串。
- [x] 通過 JavaScript 語法、Vercel 建置及 Git 待提交差異檢查。部署環境變數不需更新。
- [x] 在 Chrome 驗證統計介面、鍵盤操作、側欄及匯出。以測試資料庫替身驗證管理員權限、統計重新整理及排除未儲存草稿。
- [x] AGY 使用本機內建範例完成電腦與模擬手機的使用者測試。篩選後保留舊明細、整列選取及切換工號等操作問題仍待修正。
- [x] 已推送內容提交 `9d0be4f`，並確認 GitHub 的 `main` 與本機提交一致。

## 第 3 次推送（2026-11-30）

分支 `main`

- 同一線號有多筆原表線長時，依原表列號逐條核對及調整，並在報告保留各條的結果與修改紀錄。
- 匯出前可勾選一份或多份線表。合併的 Excel 核對報告會標示來源線表及版本。
- 新增「依原檔格式匯出」，將已儲存的調整後線長填入 Excel 副本，修改的儲存格以紅字、黃底標示。多份副本會打包為 ZIP。

變更檔案

- 更新 `api/shared.mjs`，驗證逐條線長的調整方向及調整量。
- 更新 `wiring-demo/app.js`、`wiring-demo/index.html` 與 `wiring-demo/styles.css`，加入分線欄位與匯出選擇視窗。
- 新增 `wiring-demo/original-workbook.js`，保留原 Excel 格式並寫入調整值與標色。
- 更新 `wiring-demo/server.cjs` 與 `scripts/build-vercel.cjs`，將匯出程式納入本機服務及 Vercel 建置。
- 更新 `PUSH_LOG.md`，記錄本次變更及檢核結果。

檢核

- [x] 掃描待推送內容，未發現 API 金鑰、權杖或含帳密的連線字串。原始線表及本機設定未列入提交。
- [x] 通過 JavaScript 語法、Vercel 建置及 Git 待提交差異檢查。部署環境變數不需更新。
- [x] 在 Chrome 驗證分線、單份與多份報告匯出，以及由一般使用者儲存後讓管理者重新整理讀取結果的流程。共用流程使用測試資料庫替身。
- [x] 在 Microsoft Excel 驗證匯出的 XLS 與 XLSX 可開啟，且調整儲存格為紅字、黃底。
- [x] 已推送內容提交 `a06a134`，並確認 GitHub 的 `main` 與本機提交一致。

## 第 2 次推送（2026-11-30）

分支 `main`

- 本機服務可選擇將新追蹤事件同步寫入 Neon，並提供資料庫健康檢查。
- 將 Excel 匯入移到線表側欄，新增移除確認、移除追蹤事件及空清單畫面。同名檔案會沿用獨立的版本編號。

變更檔案

- 新增 `.env.example`、`package.json`、`package-lock.json` 與 `wiring-demo/database.cjs`，提供空白連線設定範例、依賴鎖定及 Neon 資料存取。
- 更新 `wiring-demo/server.cjs`、`app.js`、`index.html` 與 `styles.css`，整合事件寫入和線表側欄操作。
- 更新 `README.md` 與 `PUSH_LOG.md`，記錄啟動、連線設定、操作及推送歷程。

檢核

- [x] 掃描待提交內容，未發現 API 金鑰、權杖或含帳密的連線字串。
- [x] 通過 `npm ci`、JavaScript 語法及 Git 待提交差異檢查。
- [x] 以 `npm run db:check` 確認 Neon 連線，並在 Chrome 驗證匯入、取消移除、移除、空清單保留、再匯入及本機追蹤紀錄。Neon 端的事件實際寫入未納入本次測試。
- [x] 已推送內容提交 `b8c571a`，並確認 GitHub 的 `main` 與本機提交一致。

## 第 1 次推送（2026-11-27）

分支 `main`

- 建立 ProjectTrace 備線核對台，支援 Excel 匯入、線材示意圖、線長調整與接線狀態核對。
- 提供工號識別、Excel 核對報告、瀏覽器紀錄移轉及 localhost 操作日誌。
- 公開版內建虛構線表，原始工作簿、備份、匯出報告與日誌保留於本機。

新增檔案

- `wiring-demo/app.js`、`index.html`、`styles.css` 與 `demo-data.js` 包含核對操作、介面及虛構範例。
- `wiring-demo/server.cjs`、`start-local.cmd` 與 `vendor/` 提供本機啟動、日誌及 Excel 讀寫。
- `.gitignore`、`README.md` 與 `PUSH_LOG.md` 記錄檔案排除規則、使用方式與推送歷程。

檢核

- [x] 檢查待提交檔案與機密格式，未發現 API 金鑰或權杖。
- [x] 通過 JavaScript 語法與 Git 待提交差異檢查。
- [x] 在 Chrome 驗證工號、線表切換、Excel 匯出及追蹤紀錄。
- [x] 已推送初始內容提交 `c8961aa`，並確認 GitHub 上的公開 `main` 分支與本機提交一致。
