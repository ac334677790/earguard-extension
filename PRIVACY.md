# EarGuard 0.33 · Privacy and site access

EarGuard has no developer-operated data collection, advertising, telemetry or remote code. It does not request microphone access. It processes media already playing or buffered by the page. EarGuard does not save recordings or upload audio.

| What | Where and why |
| --- | --- |
| Media and warnings | Scripts run on allowed HTTPS pages, localhost and 127.0.0.1, including frames, to detect media and WebM buffers. The player-side analyzer sends timing and 100 ms loudness estimates via same-origin window messages. Page scripts can observe or imitate these messages. They are used only for warnings. |
| Settings | The main switch and volume limit use `chrome.storage.sync` and may sync through the browser account. |
| Optional history | Off by default. With consent, `chrome.storage.local` retains up to 200 events on this device. The popup displays the latest 50. Entries contain the player hostname, event time, media time, rise, reduction and, for supported YouTube watch pages, the video ID. Incognito events are excluded. |
| Replay | Clicking a supported entry opens a YouTube watch URL with the ID and playback offset. The site receives that visit. New entries do not store full URLs, page titles or extra query parameters. |

Turn off **Keep history on this device** or select **Clear** to erase records, including legacy logs if present. The main processing switch bypasses reduction and asks the player-side analyzer to stop. Page scripts share that environment. To stop all injection, disable the extension or restrict site access in the browser, then reload affected pages.

## 繁體中文

EarGuard 在瀏覽器處理已播放或緩衝的音訊，不讀麥克風、不存錄音、不上傳音訊，沒有廣告或分析追蹤。腳本會在允許的 HTTPS 頁面、localhost 和 127.0.0.1（含子框架）執行。WebM 預讀只透過同源視窗訊息傳遞時間與每 0.1 秒的響度估計值。同頁腳本可能觀察或模擬這些預警訊息。

總開關與音量上限可隨瀏覽器帳號同步。攔截紀錄預設關閉。開啟後只在本機保留最近 200 筆，面板顯示最近 50 筆。欄位包括播放器網域、發生時間、播放位置、升幅、降幅，以及支援的 YouTube 影片 ID。新紀錄不存完整網址、額外查詢參數、標題或無痕視窗事件。點擊可回放的紀錄會造訪 YouTube。

關閉「在此裝置記錄攔截」或按「清除」會刪除紀錄，含可能存在的舊版資料。總開關只控制音量處理並通知預讀腳本停止。若要完全停止注入，請在瀏覽器停用或限制網站存取後重新整理分頁。
