"""Optional offline test. Use a local Chromium build with unpacked extension support."""
import io
import math
import os
import subprocess
import struct
import tempfile
import wave
from pathlib import Path

from playwright.sync_api import sync_playwright


def tone(at=2):
    out = io.BytesIO()
    with wave.open(out, "wb") as wav:
        wav.setparams((1, 2, 48000, 0, "NONE", ""))
        wav.writeframes(b"".join(
            struct.pack("<h", int((22000 if at * 48000 <= i < at * 48000 + 28800 else 1300)
                                  * math.sin(math.tau * i / 48)))
            for i in range((at + 2) * 48000)
        ))
    return out.getvalue()


def main():
    ext = Path(__file__).resolve().parents[1] / "extension"
    base = "http://127.0.0.1:17854/"
    audio = tone()
    stream = subprocess.check_output([
        "ffmpeg", "-v", "error", "-i", "pipe:0", "-c:a", "libopus", "-b:a", "64k",
        "-f", "webm", "-cluster_time_limit", "6000", "pipe:1",
    ], input=tone(5))


    def fixture(route):
        if route.request.url == base + "stream":
            route.fulfill(content_type="text/html", body="""
            <audio></audio><button>Stream</button>
            <script>
            const player = document.querySelector('audio');
            const source = new MediaSource();
            player.src = URL.createObjectURL(source);
            window.messages = [];
            window.addEventListener("message", e => {
              if (e.data?.__earguard) messages.push(e.data);
            });
            document.querySelector("button").onclick = async () => {
              const buffer = source.addSourceBuffer('audio/webm; codecs="opus"');
              const data = await fetch('/test.webm').then(r => r.arrayBuffer());
              buffer.addEventListener('updateend', () => source.endOfStream(), {once:true});
              buffer.appendBuffer(data);
              await player.play();
            };
            </script>""")
        elif route.request.url == base + "test.webm":
            route.fulfill(content_type="audio/webm", body=stream)
        elif route.request.url == base:
            route.fulfill(content_type="text/html", body=(
                '<title>EarGuard test</title><audio src="/tone.wav"></audio>'
                '<button onclick="document.querySelector(\'audio\').play()">Play</button>'))
        elif route.request.url == base + "tone.wav":
            route.fulfill(content_type="audio/wav", body=audio)
        else:
            route.abort()

    with tempfile.TemporaryDirectory() as profile, sync_playwright() as pw:
        ctx = pw.chromium.launch_persistent_context(
            profile, executable_path=os.environ.get("LOCAL_CHROMIUM") or pw.chromium.executable_path,
            headless=True, args=["--lang=" + os.environ.get("EARGUARD_LANG", "en-US"), "--mute-audio", "--disable-background-networking",
                                 f"--disable-extensions-except={ext}", f"--load-extension={ext}"])
        try:
            errors = []
            ctx.on("weberror", lambda e: errors.append(str(e.error)))

            worker = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event("serviceworker")
            popup = ctx.new_page()
            popup.goto(worker.url.rsplit("/", 1)[0] + "/popup.html")
            popup.wait_for_function("typeof refreshHistory === 'function' && document.querySelector('#logSum').textContent === t('noHistory')")
            assert not popup.locator("#history").is_checked()
            popup.wait_for_function("document.querySelector('#cap').value === '70'")
            assert popup.locator("#play").is_disabled()
            assert popup.locator("#capVal").inner_text() == popup.evaluate("t('unlimited')")
            if os.environ.get("EARGUARD_SCREENSHOT"):
                popup.wait_for_function("document.querySelector('#status').textContent !== '讀取中…'")
                popup.locator("body").screenshot(path=os.environ["EARGUARD_SCREENSHOT"], animations="disabled")
            page = ctx.new_page()
            page.route("**/*", fixture)
            page.set_default_timeout(8000)
            popup.set_default_timeout(5000)
            page.goto(base)
            page.wait_for_function("window.__earGuardPrefetch === true", timeout=5000)
            page.get_by_role("button").click()
            page.wait_for_function("document.querySelector('audio').currentTime > 1", timeout=5000)
            banner = page.locator('body > div[style*="2147483647"]')
            assert banner.count() == 0, "Unexpected banner before the volume change"
            banner.wait_for(state="attached", timeout=5000)
            assert page.locator("audio").evaluate("a => a.currentTime") >= 1.9
            print("PASS: extension loaded and banner appeared during the loud segment")
            page.wait_for_function("document.querySelector('audio').currentTime > 3")
            assert not popup.evaluate("async () => (await chrome.storage.local.get('events')).events")
            popup.locator("#history").check()
            popup.wait_for_function("document.querySelector('#logSum').textContent === t('none')")
            assert popup.evaluate("chrome.storage.local.get(null)").get("keepHistory")
            page.bring_to_front()
            page.goto(base + "stream")
            page.wait_for_function("source.readyState === 'open'")
            page.get_by_role("button").click()
            page.wait_for_function("messages.some(m=>m.__earguard==='levels')")
            banner.wait_for(state="attached")
            at = page.evaluate("player.currentTime")
            assert 1.7 < at < 4.8, f"expected an advance warning before 5 s, got {at}"
            assert page.evaluate("messages.every(m => !('buf' in m))")
            print(f"PASS: WebM notification at {at:.2f}s before a spike at 5s")
            page.wait_for_function("player.currentTime > 6")
            popup.locator("#log li").wait_for(state="attached", timeout=9000)
            saved = popup.evaluate("async () => (await chrome.storage.local.get('events')).events")
            assert len(saved) == 1 and set(saved[0]) == {"at", "host", "vt", "rise", "cut"}
            assert saved[0]["host"] == "127.0.0.1"
            popup.locator("#history").uncheck()
            popup.locator("#log li").wait_for(state="detached")
            assert popup.evaluate("chrome.storage.local.get('events')") == {"events": []}
            print("PASS: opt-in, limited history fields and clearing on opt-out")
            popup.locator("label.sw").click()
            popup.wait_for_function("document.querySelector('#cap').disabled")
            assert popup.evaluate("chrome.storage.sync.get('enabled')") == {"enabled": False}
            page.bring_to_front()
            page.reload()
            page.wait_for_function("source.readyState === 'open'")
            page.get_by_role("button").click()
            page.wait_for_function("player.currentTime > 5.6")
            assert page.evaluate("messages.every(m=>m.__earguard!=='levels')")
            assert banner.count() == 0
            print("PASS: disabled playback has no levels or banner")
            assert not errors, errors
        finally:
            ctx.close()


if __name__ == "__main__":
    main()
