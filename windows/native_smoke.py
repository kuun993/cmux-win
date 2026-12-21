"""Open the installed desktop with WebView2 on the disposable Windows runner."""
import sys
import time
import traceback

import desktop

started = time.monotonic()
fit = desktop.fit_window
passed = False


def exercise(window, api):
    global passed
    try:
        fit(window, api)
        deadline = time.monotonic() + 25
        while not window.evaluate_js("""Boolean(window.studio && window.pywebview?.api?.choose_directory &&
                document.querySelector('#first-run [data-tool=project]')?.offsetWidth)"""):
            if time.monotonic() > deadline:
                raise TimeoutError("Desktop bridge or project panel unavailable")
            time.sleep(.2)
        print("WebView2 home ready, ms", round((time.monotonic() - started) * 1000), flush=True)
        assert api.hotkey(True) and api.hotkey(False)
        assert api.to_tray()
        api._show()
        assert api._tray.Visible
        passed = True
    except Exception:
        traceback.print_exc()
    finally:
        window.destroy()


desktop.fit_window = exercise
desktop.run(sys.argv[1])
assert passed, "Desktop integration failed"
print("Native WebView2, tray and hotkey checks passed")
