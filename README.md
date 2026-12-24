# EarGuard

[繁體中文](README.zh-TW.md) · [Download](https://github.com/ac334677790/earguard-extension/releases/latest) · [Privacy](PRIVACY.md) · [Contributing](CONTRIBUTING.md)

[![EarGuard checks](https://github.com/ac334677790/earguard-extension/actions/workflows/test.yml/badge.svg)](https://github.com/ac334677790/earguard-extension/actions/workflows/test.yml)

<img src="docs/popup.png" alt="EarGuard popup showing the volume limit, optional preview and local history switch" width="270" align="right">

**Keep dialogue at a comfortable level when the next scene suddenly gets loud.** EarGuard watches for abrupt increases in web audio and video, reduces gain during a spike, then brings it back up. Some buffered WebM streams also get a short on-screen countdown.

- Chrome and Edge, Manifest V3. English and Traditional Chinese.
- No account, remote code, telemetry or build step.
- Spike history is off by default. Audio processing stays in the browser.

## Try it

1. Download **EarGuard-v0.36.zip** from the [release](https://github.com/ac334677790/earguard-extension/releases/tag/v0.36). Extract it somewhere permanent. If you cloned this repository, use the `extension/` directory instead.
2. Open `chrome://extensions` or `edge://extensions`. Enable **Developer mode** and select **Load unpacked**. Choose the directory containing `manifest.json`.
3. Reload a video tab and press play. Pin EarGuard to adjust the limit. The default is **No limit**. A previously saved limit is preserved. Choose a numeric limit to enable the preview. Lower your speakers before using **Preview chime**.

EarGuard checks the first 120 ms of audible material for exceptionally loud starts. It leaves ordinary openings alone and adapts to sustained changes in dialogue or music. Very brief opening spikes can pass through. The limit is a relative software scale. “No limit” leaves sudden-spike detection enabled. Use the top switch to bypass processing. Avoid running multiple copies at once.

<br clear="right">

## What happens to the audio?

The [AudioWorklet](extension/worklet.js) delays playback by **120 ms**. It tracks K-weighted levels over 5, 25 and 100 ms, compares them with recent levels and applies gain to delayed samples. The short delay can affect lip sync. Detection can miss spikes or reduce emphatic speech. EarGuard cannot guarantee a physical output level.

The [WebM analyzer](extension/prefetch.js) separately looks at already buffered audio. When enough data is available, the [page overlay](extension/content.js) can warn up to **three seconds** ahead. Real-time reduction works independently of this feature.

Supported pages include HTTPS and local test pages. Cross-origin media without CORS, protected streams, media already connected to another audio graph and some autoplay scenarios may not work. Multiple simultaneous players can confuse advance warnings. Desktop apps and system audio are outside the extension.

## Verify it without playing a loud sound

With Node.js 20+ and Python 3.11+, run from the repository root:

```sh
node --test
python scripts/package.py
```

The tests synthesize signals at 44.1 and 48 kHz and exercise history consent, retention and localization. The packager writes an allowlisted ZIP and a SHA-256 checksum to `dist/`. See the [browser test guide](CONTRIBUTING.md) for muted Chromium playback, including a generated WebM stream.

## Project

[Changes](CHANGELOG.md) · [Report a bug](https://github.com/ac334677790/earguard-extension/issues/new/choose) · [Security](SECURITY.md) · [MIT license](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)

Maintained by [@ac334677790](https://github.com/ac334677790).
