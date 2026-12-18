# Contributing to EarGuard

English and Traditional Chinese reports are welcome. Use a [bug report](https://github.com/ac334677790/earguard-extension/issues/new/choose) for a missed spike, unwanted reduction, incorrect warning or player compatibility issue. Remove private links and playback history. For sensitive reports, see [Security](SECURITY.md).

## Run locally

1. Load `extension/` as an unpacked Chromium extension. After editing a script, reload the extension and refresh the media page.
2. Run `node --test tests/worklet.test.js tests/history.test.js` with Node.js 20 or newer. The audio cases feed synthetic PCM to the actual worklet in 128-sample blocks. Assertions compare **the same audio samples** after compensating for the 120 ms delay.
3. For browser integration, use Python 3.11+, FFmpeg with the libopus encoder on PATH, and a Chromium build supporting unpacked extensions. In an isolated Python environment run:

```sh
python -m pip install playwright==1.64.1
python -m playwright install chromium
python tests/browser_smoke.py
```

Set `LOCAL_CHROMIUM` to a compatible full Chromium executable if already installed. The test uses a fresh temporary profile and muted playback. It generates WAV and WebM in memory, intercepts the fixture page's requests and checks the timing of an on-screen warning. No streaming account is needed. A pass does not establish compatibility with a particular streaming service.

## Propose a change

- Keep changes focused. For a DSP change, add a regression signal and check both sides of the transient at both sample rates.
- For new UI strings, update both catalogs under `extension/_locales/`. Explain changes to site access, stored fields and network behavior.
- Include test results, browser version and any untested cases in the pull request. Please contribute only work you can share under the [MIT license](LICENSE).

## Release checks

Update the manifest version, changelog and download instructions together. Run `python scripts/package.py`, extract the ZIP, and check that the manifest is at its root. Verify the SHA-256 digest from the tagged source. Publish the extension ZIP and SHA256SUMS only after reviewing CI and the packaged files.
