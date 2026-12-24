# Changelog

## 0.36 · Opening audio and spike detection

- Start with **No limit** on new installations. Preserve saved limits and enable the optional preview only for a numeric limit.
- Check the first 120 ms of audible input for exceptionally loud starts. Re-arm on replay and source changes. Very short sounds can still pass through.
- Adapt to speech and music after quiet introductions while continuing to reduce sudden and sustained spikes. Prepare the worklet during media loading.
- Keep per-device history opt-in and support English and Traditional Chinese. Site access and permissions are unchanged from the public 0.33 release.

## 0.33 · First public release

- Reduce short and sustained volume spikes with a 120 ms lookahead and add advance warnings for compatible buffered WebM streams.
- Make history opt-in on each device. Keep at most 200 events and omit full URLs and page titles from new entries. Turning off history clears it.
- Analyze buffered audio in the player environment. Pass only timing and loudness estimates to the warning UI. Restrict injection to HTTPS and loopback test pages.
- Add English and Traditional Chinese interfaces. Play the preview chime only on request.
- Include synthetic audio regression tests, a muted Chromium integration test and a reproducible extension packager.

Known limits include audio delay, missed warnings on some players, false positives on emphatic speech and ambiguous warnings with multiple simultaneous media elements.
