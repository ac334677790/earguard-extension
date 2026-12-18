# EarGuard 聲音保護器

[English](README.md) · [下載最新版本](https://github.com/ac334677790/earguard-extension/releases/latest) · [資料使用](PRIVACY.md) · [參與開發](CONTRIBUTING.md)

看影片時，對話音量剛好，下一秒卻突然響起喇叭聲。EarGuard 會比較當下與近期的響度，在突增時壓低音量，再恢復原本的音量。部分 WebM 影音還能提前倒數。

## 安裝與使用

1. 下載發行頁的 **EarGuard-v0.33.zip**，解壓縮後保留資料夾。若下載整份原始碼，請使用其中的 `extension/`。
2. 在 Chrome 開啟 `chrome://extensions`，或在 Edge 開啟 `edge://extensions`。開啟「開發人員模式」，按「載入未封裝項目」，選有 `manifest.json` 的那一層。
3. 重新整理原本的影片分頁，按一下播放，再從工具列釘選 EarGuard。請避免同時啟用兩份。
4. 最大音量預設 50，滑桿不會自動發聲。想聽參考音時，請先調低系統音量再按「試聽鈴聲」。「不限制」仍會偵測突增，可用右上角總開關停用。

## 使用限制

- 軟體刻度無法保證耳機或喇叭的實際音量。120 毫秒前瞻延遲可能影響嘴型同步。影片剛開始時可能漏判，說話重音也可能被壓小。
- 部分 WebM 串流會在畫面上方提前最多 3 秒倒數。即使沒有倒數，即時壓低仍可獨立運作。多個播放器同時播放時，預警可能對到另一支影片。
- 支援 HTTPS 與本機測試頁。部分跨網域、受保護或已接入其他音訊處理器的影片可能無法處理。只處理網頁媒體，不控制桌面程式。

## 隱私與驗證

預設不儲存紀錄。選擇開啟後，最多保留 200 筆本機紀錄，關閉紀錄會清空資料。總開關與音量上限可能隨瀏覽器帳號同步。[詳細說明](PRIVACY.md)

在專案根目錄執行 `node --test tests/worklet.test.js tests/history.test.js` 可檢查音訊、紀錄與翻譯。執行 `python scripts/package.py` 可在 `dist/` 產生擴充功能與 SHA-256 校驗碼。測試與打包都不需要 API 金鑰。

[MIT 授權](LICENSE) · [第三方聲明](THIRD_PARTY_NOTICES.md) · [回報問題](https://github.com/ac334677790/earguard-extension/issues/new/choose)
