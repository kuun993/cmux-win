import ctypes
from ctypes import wintypes
from pathlib import Path
import threading


class RECT(ctypes.Structure):
    _fields_ = [("left", wintypes.LONG), ("top", wintypes.LONG), ("right", wintypes.LONG), ("bottom", wintypes.LONG)]


class MONITORINFO(ctypes.Structure):
    _fields_ = [
        ("cbSize", wintypes.DWORD),
        ("rcMonitor", RECT),
        ("rcWork", RECT),
        ("dwFlags", wintypes.DWORD),
    ]


SWP_NOZORDER = 0x0004
SWP_NOACTIVATE = 0x0010
MONITOR_DEFAULTTONEAREST = 2
SW_MINIMIZE = 6


def screen_metrics():
    try:
        ctypes.windll.shcore.SetProcessDpiAwareness(2)
    except Exception:
        try:
            ctypes.windll.user32.SetProcessDPIAware()
        except Exception:
            pass
    try:
        w = ctypes.windll.user32.GetSystemMetrics(0)
        h = ctypes.windll.user32.GetSystemMetrics(1)
        return w, h
    except Exception:
        return 1440, 900


def get_window_rect(hwnd):
    r = RECT()
    ctypes.windll.user32.GetWindowRect(hwnd, ctypes.byref(r))
    return r


def get_work_area(hwnd):
    user32 = ctypes.windll.user32
    mon = user32.MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST)
    mi = MONITORINFO()
    mi.cbSize = ctypes.sizeof(MONITORINFO)
    if user32.GetMonitorInfoW(mon, ctypes.byref(mi)):
        return mi.rcWork
    r = RECT()
    user32.SystemParametersInfoW(0x0030, 0, ctypes.byref(r), 0)
    return r


def set_window_rect(hwnd, rect):
    ctypes.windll.user32.SetWindowPos(
        hwnd,
        0,
        rect.left,
        rect.top,
        rect.right - rect.left,
        rect.bottom - rect.top,
        SWP_NOZORDER | SWP_NOACTIVATE,
    )


class WindowApi:
    def __init__(self):
        self._window = None
        self._maximized = False
        self._restore_rect = None
        self._tray = None
        self._hotkey_thread = None
        self._hotkey_tid = None
        self._hotkey_lock = threading.Lock()

    def _hwnd(self):
        h = self._window.native.Handle
        if hasattr(h, "ToInt32"):
            return int(h.ToInt32())
        return int(h)

    def is_maximized(self):
        return {"maximized": bool(self._maximized)}

    def minimize(self):
        try:
            ctypes.windll.user32.ShowWindow(self._hwnd(), SW_MINIMIZE)
        except Exception:
            try:
                self._window.minimize()
            except Exception:
                pass

    def toggle_maximize(self):
        try:
            hwnd = self._hwnd()
            if self._maximized:
                rect = self._restore_rect or get_work_area(hwnd)
                set_window_rect(hwnd, rect)
                self._maximized = False
            else:
                self._restore_rect = get_window_rect(hwnd)
                set_window_rect(hwnd, get_work_area(hwnd))
                self._maximized = True
            return {"maximized": bool(self._maximized)}
        except Exception:
            try:
                self._window.maximize()
            except Exception:
                pass
            self._maximized = True
            return {"maximized": True}

    def choose_directory(self):
        import webview
        mode = webview.FileDialog.FOLDER if hasattr(webview, "FileDialog") else webview.FOLDER_DIALOG
        paths = self._window.create_file_dialog(mode, allow_multiple=False)
        return str(paths[0]) if paths else None

    def _show(self, *_):
        self._window.show()
        hwnd = self._hwnd()
        ctypes.windll.user32.ShowWindow(hwnd, 9)
        ctypes.windll.user32.SetForegroundWindow(hwnd)

    def _create_tray(self):
        from System.Drawing import Icon
        from System.Windows.Forms import NotifyIcon, ContextMenuStrip
        tray = NotifyIcon()
        tray.Text = "cmux-win"
        tray.Icon = Icon(str(Path(__file__).with_name("cmux-win.ico")))
        tray.DoubleClick += self._show
        tray.BalloonTipClicked += self._show
        menu = ContextMenuStrip()
        menu.Items.Add("打开工作台").Click += self._show
        menu.Items.Add("关闭窗口（保留服务）").Click += self._exit_window
        tray.ContextMenuStrip = menu
        tray.Visible = True
        self._tray = tray

    def _exit_window(self, *_):
        self.close()

    def to_tray(self):
        try:
            if self._tray is None:
                from System import Action
                self._window.native.Invoke(Action(self._create_tray))
            self._window.hide()
            return True
        except Exception:
            return False

    def notify(self, title, message):
        if self._tray is None:
            return False
        try:
            from System import Action
            def display():
                self._tray.BalloonTipTitle = str(title)[:60]
                self._tray.BalloonTipText = str(message)[:180] or "终端通知"
                self._tray.ShowBalloonTip(4000)
            self._window.native.BeginInvoke(Action(display))
            return True
        except Exception:
            return False

    def _listen_hotkey(self, ready):
        user32 = ctypes.windll.user32
        # Bind only while explicitly enabled in this desktop process.
        msg = wintypes.MSG()
        user32.PeekMessageW(ctypes.byref(msg), None, 0, 0, 0)
        if not user32.RegisterHotKey(None, 1, 0x4003, ord("M")):
            ready.set()
            return
        self._hotkey_tid = ctypes.windll.kernel32.GetCurrentThreadId()
        ready.set()
        try:
            while user32.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
                if msg.message == 0x0312:
                    self._show()
        finally:
            user32.UnregisterHotKey(None, 1)
            self._hotkey_tid = None

    def hotkey(self, enabled):
        with self._hotkey_lock:
            if not enabled:
                if self._hotkey_tid:
                    ctypes.windll.user32.PostThreadMessageW(self._hotkey_tid, 0x0012, 0, 0)
                    self._hotkey_thread.join(timeout=1)
                return self._hotkey_tid is None
            if self._hotkey_tid:
                return True
            ready = threading.Event()
            self._hotkey_thread = threading.Thread(target=self._listen_hotkey, args=(ready,), daemon=True)
            self._hotkey_thread.start()
            return ready.wait(timeout=2) and self._hotkey_tid is not None

    def _dispose(self, *_):
        self.hotkey(False)
        if self._tray is not None:
            self._tray.Visible = False
            self._tray.Dispose()
            self._tray = None

    def open_external(self, url):
        try:
            if str(url).lower().startswith(("http://", "https://")):
                import webbrowser
                webbrowser.open(url)
        except Exception:
            pass

    def close(self):
        try:
            self._window.destroy()
        except Exception:
            pass


def fit_window(win, api):
    import time
    hwnd = 0
    for _ in range(80):
        try:
            h = api._hwnd()
            if h and ctypes.windll.user32.IsWindow(h):
                hwnd = h
                break
        except Exception:
            pass
        time.sleep(0.05)
    if not hwnd:
        return
    time.sleep(0.15)
    try:
        wa = get_work_area(hwnd)
        avail_w = max(600, wa.right - wa.left)
        avail_h = max(400, wa.bottom - wa.top)
        width = max(1000, min(1600, int(avail_w * 0.86)))
        height = max(640, min(960, int(avail_h * 0.86)))
        left = wa.left + (avail_w - width) // 2
        top = wa.top + (avail_h - height) // 2
        set_window_rect(hwnd, RECT(left, top, left + width, top + height))
    except Exception:
        pass


def run(url):
    import webview

    api = WindowApi()
    screen_metrics()
    win = webview.create_window(
        "cmux-win",
        url,
        width=1000,
        height=640,
        min_size=(820, 540),
        frameless=True,
        easy_drag=False,
        shadow=True,
        background_color="#080a0f",
        js_api=api,
        text_select=True,
    )
    api._window = win
    win.events.closed += api._dispose
    storage = Path.home() / ".local" / "share" / "cmux-win-webview"
    storage.mkdir(parents=True, exist_ok=True)
    webview.start(
        fit_window,
        [win, api],
        gui="edgechromium",
        debug=False,
        private_mode=False,
        storage_path=str(storage),
    )
