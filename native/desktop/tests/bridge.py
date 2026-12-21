"""Exercise the real frontend and injection script with a simulated Tauri transport."""
import json
import unittest
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright


HOST = Path(__file__).resolve().parents[1]
STATIC = HOST.parents[1] / "static"
PAGE = "http://127.0.0.1:18791/?v=0.9.0"


class BridgeTests(unittest.TestCase):
    def test_desktop_scope_and_controls(self):
        with sync_playwright() as pw:
            browser = pw.chromium.launch()
            page = browser.new_page()
            errors = []
            page.on("pageerror", lambda err: errors.append(str(err)))
            page.set_default_timeout(6000)
            page.route_web_socket("**/*", lambda socket: None)

            def serve(route):
                url = urlsplit(route.request.url)
                if route.request.frame != page.main_frame:
                    return route.fulfill(body="<html></html>", content_type="text/html")
                if route.request.url == PAGE:
                    return route.fulfill(path=STATIC / "index.html")
                if url.path.startswith("/static/"):
                    return route.fulfill(path=STATIC / url.path.removeprefix("/static/"))
                if url.path.startswith("/api/"):
                    return route.fulfill(json={"shell_profiles": [], "wsl_distros": [], "checks": []})
                return route.fulfill(body="<html></html>", content_type="text/html")

            page.route("**/*", serve)
            script = (HOST / "src" / "bridge.js").read_text(encoding="utf-8")
            page.add_init_script("""
                window.calls = [];
                window.__TAURI_INTERNALS__ = {invoke: async (cmd, {nonce, action}) => {
                  if (cmd !== 'desktop' || nonce !== 'fixture') throw new Error('wrong transport');
                  window.calls.push(action);
                  if (action.op === 'choose_directory') return 'C:/test project';
                  if (action.op === 'is_maximized') return {maximized: false};
                  return true;
                }};
            """ + script + f"({json.dumps(PAGE)}, 'fixture', true);")
            page.goto(PAGE)
            page.wait_for_function("calls.some(x => x.op === 'smoke')")
            self.assertFalse(page.locator("#win-controls").count())
            page.locator(".brand").click()
            page.locator("#first-run [data-tool=project]").click()
            page.locator("#studio-pick").click()
            self.assertEqual(page.locator("#studio-path").input_value(), "C:/test project")
            page.keyboard.press("Escape")
            page.locator("#first-run [data-tool=doctor]").click()
            page.locator("#studio-hotkey").check()
            page.locator("#studio-tray").click()
            page.evaluate("""() => {
                document.getElementById('browser-url').value = 'https://example.org/';
                document.getElementById('browser-external').click();
                showBrowserNotification({workspace_name: 'project', title: 'ready'});
            }""")
            calls = page.evaluate("calls")
            self.assertIn({"op": "open_external", "url": "https://example.org/"}, calls)
            self.assertIn({"op": "notify", "title": "project", "message": "ready"}, calls)
            self.assertIn({"op": "drag"}, calls)
            self.assertIn({"op": "hotkey", "enabled": True}, calls)
            self.assertIn({"op": "to_tray"}, calls)
            self.assertNotIn({"op": "close"}, calls)

            # HTML file drags must still reach the existing upload overlay.
            page.evaluate("""() => {
                const dataTransfer = new DataTransfer();
                dataTransfer.items.add(new File(['test'], 'sample.txt'));
                window.dispatchEvent(new DragEvent('dragenter', {dataTransfer}));
            }""")
            self.assertTrue(page.locator("#drop-overlay").is_visible())

            # Exercise both the same URL in a sandboxed preview and a different origin.
            frame = page.locator("#browser-frame").element_handle().content_frame()
            for url in (PAGE, PAGE.replace("18791", "18792")):
                frame.goto(url)
                self.assertFalse(frame.evaluate("!!window.pywebview"))
                self.assertTrue(frame.evaluate("""() => {
                    try { return !parent.pywebview; } catch { return true; }
                }"""))
            for url in (PAGE.replace("18791", "18792"), PAGE + "&other=1"):
                page.goto(url)
                self.assertFalse(page.evaluate("!!window.pywebview"))
            self.assertEqual(errors, [])
            browser.close()


if __name__ == "__main__":
    unittest.main()
