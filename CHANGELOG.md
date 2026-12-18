# Changelog

## 0.33 · First public release

- Reduce short and sustained volume spikes with a 120 ms lookahead and add advance warnings for compatible buffered WebM streams.
- Make history opt-in on each device. Keep at most 200 events and omit full URLs and page titles from new entries. Turning off history clears it.
- Analyze buffered audio in the player environment. Pass only timing and loudness estimates to the warning UI. Restrict injection to HTTPS and loopback test pages.
- Add English and Traditional Chinese interfaces. Play the preview chime only on request.
- Include synthetic audio regression tests, a muted Chromium integration test and a reproducible extension packager.

Known limits include audio delay, missed warnings on some players, false positives on emphatic speech and ambiguous warnings with multiple simultaneous media elements.
