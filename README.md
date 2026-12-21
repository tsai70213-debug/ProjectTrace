# ProjectTrace

備線核對台，用來查閱 Excel 線表、核對線長與接線內容，並記錄完成狀態和現場修改。

## 啟動

1. 安裝 Node.js 22 以上版本，並在專案根目錄執行 `npm ci`。
2. 在 Windows 檔案總管雙擊 `wiring-demo/start-local.cmd`，或在專案根目錄執行 `node wiring-demo/server.cjs --start`。
3. 開啟 [localhost:8764](http://localhost:8764/)，輸入工號後即可操作。

## Neon 連線

1. 開啟 Neon 專案的 **Connect** 視窗，複製 PostgreSQL 連線字串。[Neon 官方連線說明](https://neon.com/docs/connect/connect-from-any-app)
2. 將 `.env.example` 複製為專案根目錄的 `.env.local`，填入 `DATABASE_URL`。這個檔案已由 Git 忽略。也可使用同名環境變數。
3. 執行 `npm run db:check`。看到 `Neon: connected` 後，重新啟動本機服務。可開啟 [資料庫健康檢查](http://localhost:8764/_health/database) 確認執行中的服務已讀到設定。

設定 Neon 後，新操作事件會寫入 `public.projecttrace_tracking_events`，並繼續記錄在本機 `tracking.log`。首次寫入會建立資料表，連線帳號需有建表及寫入權限。Neon 暫時無法寫入時，瀏覽器會重試。既有紀錄留在本機檔案，匯入的 Excel 線表及核對資料仍存於瀏覽器。

在 Vercel，從儲存庫根目錄部署，並在專案環境變數設定 `DATABASE_URL`。網頁操作事件透過 `/_tracking` 寫入同一張資料表，`/_health/database` 提供即時連線檢查。網頁內的工號由操作者自行填入，作為事件追蹤欄位。

匯入 Excel 時，正式站和已設定 Neon 的本機版會將原檔儲存至 `public.projecttrace_workbooks`，包含檔名、SHA-256、大小、工號與匯入時間。每個檔案上限 4 MB。同一檔名與內容再次匯入時會更新工號與匯入時間，檔案留存一份。

## 正式站共用線表

- 管理者以 `m6466` 與管理者通行碼登入，在側欄匯入並發布 Excel。移除會停止共用，Neon 仍保存原檔與核對資料。
- 使用者以自己的工號與使用者通行碼登入即可讀取共用線表。線長調整、接線狀態與備註先保留為瀏覽器草稿，按「儲存核對結果」才會送出目前線表的修改。
- 管理者按「重新整理核對結果」即可查看已儲存的內容與工號。「重新整理共用線表」會更新檔案清單。報告以已儲存的核對結果為準。
- 在 Vercel 專案設定 `PROJECTTRACE_ADMIN_CODE_HASH`、`PROJECTTRACE_WORKER_CODE_HASH`（通行碼的 SHA-256 雜湊）及 `PROJECTTRACE_SESSION_SECRET`（簽署登入憑證的獨立亂數）。本機版維持單機清單與操作方式。
- 啟用共用前封存的 Excel，可由管理者重新匯入並發布。

## 操作

- 開啟「線表檔案」側欄後，按「匯入 Excel」可一次選取多份 `.xls` 或 `.xlsx` 線表。匯入格式須包含 NO、線名、前接頭與長度欄位。
- 按線表旁的「移除」並確認，即可將該線表從清單移除。原始 Excel 與已儲存的核對紀錄會保留。
- 在「線表檔案」側欄切換來源，再從備線清單選取一筆，查看兩端接頭、剝線長與線材示意圖。
- 記錄線長是否需要增減、接線核對結果與現場備註。「匯出核對報告」會下載含操作工號與修改履歷的 Excel。
- 核對資料儲存在目前瀏覽器。透過 localhost 使用時，服務也會將操作事件追加到 `wiring-demo/logs/tracking.log`。

公開版內建虛構線表供試用。原始線表、備份、匯出報告與執行紀錄屬於本機資料。

Excel 讀寫使用隨附的 SheetJS Community Edition 0.20.3，授權見 [SheetJS LICENSE](wiring-demo/vendor/LICENSE.txt)。

## 現場照片

「修改事項／現場備註」下方的「現場照片」預設收合並顯示張數，展開時才載入縮圖。要上傳時，請先展開並選擇照片分類，再從相簿選取。照片選取後立即儲存，請等處理完成再切換線號。每筆備註最多 5 張，同一筆的多條線長共用照片。支援瀏覽器可解碼的圖片，每張原檔上限 15 MB，輸出 JPEG 長邊最多 1920 px，縮圖最多 320 px。照片不會嵌入 Excel 匯出檔。

新上傳的照片在私有 Blob 中依「線表檔名／工作表／線號、線名與原表列」分類。檔名包含台灣上傳日期與時間、工號、分類、識別碼及 full（大圖）或 thumb（縮圖）。特殊符號會轉為連字號。舊照片保留 UUID 路徑，仍可在系統中查看和刪除。

HTTPS 共用版沿用 Neon 與登入環境設定。請在 Vercel 專案連接一個 **Private** Blob store，確認部署環境有伺服器端的 `BLOB_READ_WRITE_TOKEN` 後重新部署。首次使用會在 Neon 建立 projecttrace_photos 表及索引。所有已登入工號可查看有效線表的照片，僅上傳工號及管理員可刪除。工號沿用現有的共用通行碼機制，無法防止同事以他人工號登入。

`PHOTO_LIMIT_BYTES` 是選填的照片總預算，預設 1000000000 bytes。照片區顯示已登記的影像與縮圖用量，達 80% 提醒，超額停止新增。此數值包含撤下線表的照片及上傳中的預留容量，不包含同一 Blob store 內的其他檔案與流量。撤下線表會保留照片，重新發布相同檔名及內容會重新關聯。若需清除照片，請在撤下線表前刪除。

本機 HTTP 版使用 IndexedDB，只在同一瀏覽器與來源共用，清除網站資料會刪除照片。本機工號僅供介面區分權限。
