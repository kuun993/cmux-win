//! Experimental Windows Terminal HWND renderer. All controls live on the
//! workbench UI thread. The existing terminal socket owns input and ConPTY.
use libloading::os::windows::{LOAD_LIBRARY_SEARCH_SYSTEM32, Library};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{cell::RefCell, collections::HashMap, ffi::c_void, ptr::null_mut, sync::OnceLock};
use tauri::WebviewWindow;
use windows_sys::Win32::{
    Foundation::{HWND, RECT},
    Graphics::Gdi::{
        CombineRgn, CreateRectRgn, CreateSolidBrush, DeleteObject, NULLREGION, RGN_DIFF, RGN_ERROR,
        SetWindowRgn,
    },
    System::LibraryLoader::GetModuleHandleW,
    UI::{
        Input::KeyboardAndMouse::{GetKeyState, VK_MENU},
        Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
        WindowsAndMessaging::*,
    },
};

const DLL: &str = "Microsoft.Terminal.Control.dll";
const DIGEST: [u8; 32] = [
    0x37, 0xc2, 0x61, 0x08, 0xda, 0xd7, 0x5c, 0x1f, 0x73, 0x78, 0x41, 0x84, 0xcb, 0x34, 0xe8, 0xb1,
    0x4d, 0xe8, 0xaf, 0xf8, 0xf1, 0x05, 0x33, 0x19, 0xe4, 0x0a, 0xa4, 0x74, 0x53, 0x47, 0x6e, 0x5f,
];

// microsoft/terminal @ 9ae724aa, src/cascadia/TerminalControl/HwndTerminal.hpp.
// Match the native API, including 32-bit til::CoordType and COLORREF (BGR).
#[repr(C)]
struct Theme {
    background: u32,
    foreground: u32,
    selection: u32,
    cursor: u32,
    colors: [u32; 16],
}
#[repr(C)]
#[derive(Default, Copy, Clone)]
struct Size {
    width: i32,
    height: i32,
}
type Handle = *mut c_void;
type ScrollCallback = extern "system" fn(i32, i32, i32);
thread_local! {
    // The pinned control reports scroll changes synchronously during output
    // and resize. The callback has no context pointer and cannot borrow PANES.
    static SCROLL_BOTTOM: std::cell::Cell<Option<i32>> = const { std::cell::Cell::new(None) };
}
extern "system" fn scroll_changed(_top: i32, height: i32, size: i32) {
    SCROLL_BOTTOM.set(Some(size.saturating_sub(height).max(0)));
}

struct Api {
    create: unsafe extern "system" fn(HWND, *mut HWND, *mut Handle) -> i32,
    destroy: unsafe extern "system" fn(Handle),
    calculate: unsafe extern "system" fn(Handle, i32, i32, *mut Size) -> i32,
    resize: unsafe extern "system" fn(Handle, Size, *mut Size) -> i32,
    theme: unsafe extern "system" fn(Handle, Theme, *const u16, i32, i32),
    output: unsafe extern "system" fn(Handle, *const u16),
    on_scroll: unsafe extern "system" fn(Handle, ScrollCallback),
    scroll: unsafe extern "system" fn(Handle, i32),
    _library: Library,
}

impl Api {
    fn load() -> Result<Self, String> {
        let path = std::env::current_exe()
            .map_err(|e| e.to_string())?
            .with_file_name(DLL);
        let bytes = std::fs::read(&path).map_err(|_| "未安装原生控件")?;
        if Sha256::digest(bytes).as_slice() != DIGEST {
            return Err("原生控件版本不匹配".into());
        }
        // SAFETY: fixed package path and pinned x64 build. No DLL path, export
        // name, handle or pointer comes from the webview. Keep loaded for the
        // process lifetime because the library registers a native window class.
        unsafe {
            let lib = Library::load_with_flags(path, LOAD_LIBRARY_SEARCH_SYSTEM32)
                .map_err(|_| "无法加载原生控件")?;
            Ok(Self {
                create: *lib.get("CreateTerminal").map_err(|_| "缺少创建接口")?,
                destroy: *lib.get("DestroyTerminal").map_err(|_| "缺少销毁接口")?,
                calculate: *lib
                    .get("TerminalCalculateResize")
                    .map_err(|_| "缺少网格测量接口")?,
                resize: *lib
                    .get("TerminalTriggerResizeWithDimension")
                    .map_err(|_| "缺少布局接口")?,
                theme: *lib.get("TerminalSetTheme").map_err(|_| "缺少主题接口")?,
                output: *lib.get("TerminalSendOutput").map_err(|_| "缺少输出接口")?,
                on_scroll: *lib
                    .get("TerminalRegisterScrollCallback")
                    .map_err(|_| "缺少滚动回调")?,
                scroll: *lib.get("TerminalUserScroll").map_err(|_| "缺少滚动接口")?,
                _library: lib,
            })
        }
    }
}

#[derive(Deserialize, PartialEq, Clone)]
#[serde(deny_unknown_fields)]
pub struct Layout {
    x: i32,
    y: i32,
    width: i32,
    height: i32,
    dpi: i32,
    font: i32,
    palette: [u32; 19],
    #[serde(default)]
    hidden: bool,
    #[serde(default)]
    offset: u16,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Request {
    Layout {
        id: u32,
        layout: Layout,
    },
    Output {
        id: u32,
        data: String,
    },
    Viewport {
        id: u32,
        offset: u16,
        caret: Option<[u16; 2]>,
    },
    Selection {
        id: u32,
        rects: Vec<[u16; 4]>,
    },
    Preedit {
        id: u32,
        rect: Option<[u16; 4]>,
    },
    Hide {
        id: u32,
    },
    Close {
        id: u32,
    },
}

// A selection covers the first line, zero or more full lines and the last
// line. Tint the original glyphs without giving WT mouse capture or focus.
fn highlight(host: HWND, alpha: u8) -> HWND {
    static REGISTERED: OnceLock<bool> = OnceLock::new();
    let class = windows_sys::core::w!("CmuxSelectionHighlight");
    // SAFETY: the process owns the class and the pane owns its child windows.
    unsafe {
        let instance = GetModuleHandleW(null_mut());
        if !REGISTERED.get_or_init(|| {
            let brush = CreateSolidBrush(0x00ffb36c);
            if brush.is_null() {
                return false;
            }
            let wc = WNDCLASSW {
                lpfnWndProc: Some(DefWindowProcW),
                hInstance: instance,
                hbrBackground: brush,
                lpszClassName: class,
                ..Default::default()
            };
            if RegisterClassW(&wc) == 0 {
                DeleteObject(brush);
                return false;
            }
            true
        }) {
            return null_mut();
        }
        let hwnd = CreateWindowExW(
            WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE,
            class,
            null_mut(),
            WS_CHILD | WS_DISABLED,
            0,
            0,
            0,
            0,
            host,
            null_mut(),
            instance,
            null_mut(),
        );
        if !hwnd.is_null() && SetLayeredWindowAttributes(hwnd, 0, alpha, LWA_ALPHA) == 0 {
            DestroyWindow(hwnd);
            return null_mut();
        }
        hwnd
    }
}

// Reveal WebView2's composition view through the display-only host. Coordinates
// are physical pixels relative to the host, whose dimensions omit partial cells.
fn clip_preedit(host: HWND, pixels: Size, rect: [u16; 4]) -> bool {
    let [x, y, w, h] = rect.map(i32::from);
    if w == 0 || h == 0 || x + w > pixels.width || y + h > pixels.height {
        return false;
    }
    // SAFETY: the UI thread owns host. Windows takes ownership of the resulting
    // region only on success and releases it upon replacement or destruction.
    unsafe {
        let visible = CreateRectRgn(0, 0, pixels.width, pixels.height);
        if visible.is_null() {
            return false;
        }
        let hole = CreateRectRgn(x, y, x + w, y + h);
        if hole.is_null() {
            DeleteObject(visible);
            return false;
        }
        let shape = CombineRgn(visible, visible, hole, RGN_DIFF);
        DeleteObject(hole);
        if matches!(shape, RGN_ERROR | NULLREGION) || SetWindowRgn(host, visible, 1) == 0 {
            DeleteObject(visible);
            return false;
        }
        true
    }
}

struct Pane {
    api: &'static Api,
    host: HWND,
    owner: Option<WebviewWindow>,
    terminal: Handle,
    last: Option<Layout>,
    grid: Size,
    pixels: Size,
    highlights: [HWND; 3],
    bottom: i32,
    scrolled: bool,
    caret: HWND,
    clipped: bool,
}
impl Pane {
    fn new(parent: HWND, owner: Option<WebviewWindow>) -> Result<Self, String> {
        static API: OnceLock<Result<Api, String>> = OnceLock::new();
        let api = API.get_or_init(Api::load).as_ref().map_err(Clone::clone)?;
        // SAFETY: this thread owns parent and both child windows. The disabled
        // container clips the control at (0,0) and leaves input to WebView2.
        unsafe {
            let host = CreateWindowExW(
                WS_EX_NOACTIVATE,
                windows_sys::core::w!("STATIC"),
                null_mut(),
                WS_CHILD | WS_DISABLED | WS_CLIPCHILDREN | WS_CLIPSIBLINGS,
                0,
                0,
                0,
                0,
                parent,
                null_mut(),
                null_mut(),
                null_mut(),
            );
            if host.is_null() {
                return Err("无法创建显示区域".into());
            }
            let mut hwnd = null_mut();
            let mut terminal = null_mut();
            if (api.create)(host, &mut hwnd, &mut terminal) < 0
                || hwnd.is_null()
                || terminal.is_null()
            {
                if !terminal.is_null() {
                    (api.destroy)(terminal);
                }
                DestroyWindow(host);
                return Err("Windows Terminal 初始化失败".into());
            }
            // A disabled host keeps keyboard focus in WebView2, but wheel
            // messages can still target WT or propagate to the workbench.
            // Subclass only these windows on their owning UI thread.
            if owner.is_some()
                && [hwnd, host, parent]
                    .into_iter()
                    .any(|window| SetWindowSubclass(window, Some(wheel_proc), 1, 0) == 0)
            {
                (api.destroy)(terminal);
                DestroyWindow(host);
                return Err("无法接收原生终端滚轮事件".into());
            }
            (api.on_scroll)(terminal, scroll_changed);
            Ok(Self {
                api,
                host,
                owner,
                terminal,
                last: None,
                grid: Size::default(),
                pixels: Size::default(),
                highlights: [null_mut(); 3],
                bottom: 0,
                scrolled: false,
                caret: null_mut(),
                clipped: false,
            })
        }
    }

    fn viewport(&mut self, offset: u16, caret: Option<[u16; 2]>) -> Result<(), String> {
        // WT and xterm have different scrollback limits. Anchor to the last
        // screen, including after one buffer has begun evicting old lines.
        if offset > 0 || self.scrolled {
            let top = (self.bottom - i32::from(offset)).max(0);
            // SAFETY: the UI thread owns this control and top is in its buffer.
            unsafe { (self.api.scroll)(self.terminal, top) }
            self.scrolled = offset > 0;
        }
        // TerminalSetFocused also associates WT's TSF input provider. Keep the
        // IME with WebView2 and mirror its caret without moving OS focus.
        let Some([col, row]) = caret.filter(|_| offset == 0) else {
            self.hide_caret();
            return Ok(());
        };
        let (x, y) = (i32::from(col), i32::from(row));
        if x >= self.grid.width || y >= self.grid.height {
            return Err("光标超出终端区域".into());
        }
        let dpi = self.last.as_ref().map_or(96, |layout| layout.dpi);
        let width = ((dpi + 24) / 48).clamp(1, (self.pixels.width / self.grid.width).max(1));
        let top = y * self.pixels.height / self.grid.height;
        // SAFETY: this child is owned and clipped by the pane like the selection.
        unsafe {
            if self.caret.is_null() {
                self.caret = highlight(self.host, 255);
            }
            if self.caret.is_null()
                || SetWindowPos(
                    self.caret,
                    HWND_TOP,
                    x * self.pixels.width / self.grid.width,
                    top,
                    width,
                    (y + 1) * self.pixels.height / self.grid.height - top,
                    SWP_NOACTIVATE | SWP_SHOWWINDOW,
                ) == 0
            {
                return Err("无法显示终端光标".into());
            }
        }
        Ok(())
    }

    fn hide_caret(&self) {
        if !self.caret.is_null() {
            // SAFETY: the child lives as long as this pane.
            unsafe { ShowWindow(self.caret, SW_HIDE) };
        }
    }

    fn select(&mut self, rects: &[[u16; 4]]) -> bool {
        let (cols, rows) = (self.grid.width, self.grid.height);
        if rects.len() > self.highlights.len()
            || rects.iter().any(|rect| {
                let [x, y, w, h] = rect.map(i32::from);
                w == 0 || h == 0 || x + w > cols || y + h > rows
            })
        {
            return false;
        }
        let px = |x: i32| x * self.pixels.width / cols;
        let py = |y: i32| y * self.pixels.height / rows;
        // SAFETY: these children belong to this host and are destroyed with it.
        unsafe {
            for (i, hwnd) in self.highlights.iter_mut().enumerate() {
                let Some(rect) = rects.get(i) else {
                    if !hwnd.is_null() {
                        ShowWindow(*hwnd, SW_HIDE);
                    }
                    continue;
                };
                if hwnd.is_null() {
                    *hwnd = highlight(self.host, 78);
                }
                let [x, y, w, h] = rect.map(i32::from);
                if hwnd.is_null()
                    || SetWindowPos(
                        *hwnd,
                        HWND_TOP,
                        px(x),
                        py(y),
                        px(x + w) - px(x),
                        py(y + h) - py(y),
                        SWP_NOACTIVATE | SWP_SHOWWINDOW,
                    ) == 0
                {
                    return false;
                }
            }
        }
        true
    }

    fn preedit(&mut self, rect: Option<[u16; 4]>) -> Result<bool, String> {
        if self.last.as_ref().is_some_and(|layout| !layout.hidden)
            && rect.is_some_and(|r| clip_preedit(self.host, self.pixels, r))
        {
            self.clipped = true;
            return Ok(true);
        }
        // A failed replacement must not leave the previous hole on screen.
        if self.clipped {
            // SAFETY: passing NULL restores the full rectangular host.
            if unsafe { SetWindowRgn(self.host, null_mut(), 1) } == 0 {
                return Err("无法恢复原生终端显示区域".into());
            }
            self.clipped = false;
        }
        Ok(rect.is_none())
    }

    fn show(&mut self, next: Layout) -> Result<Value, String> {
        self.preedit(None)?;
        self.select(&[]);
        self.hide_caret();
        let changed = self.last.as_ref().is_none_or(|old| {
            old.dpi != next.dpi || old.font != next.font || old.palette != next.palette
        });
        // SAFETY: the API was loaded before creating the pane and all arguments
        // outlive the synchronous calls. Both sizes have the pinned til::size ABI.
        unsafe {
            if changed {
                let theme = Theme {
                    background: next.palette[0],
                    foreground: next.palette[1],
                    selection: next.palette[2],
                    cursor: 6,
                    colors: next.palette[3..].try_into().unwrap(),
                };
                (self.api.theme)(
                    self.terminal,
                    theme,
                    windows_sys::core::w!("Cascadia Mono"),
                    next.font,
                    next.dpi,
                );
            }
            let resize = changed
                || self
                    .last
                    .as_ref()
                    .is_none_or(|old| (old.width, old.height) != (next.width, next.height));
            if resize {
                // Mouse hit tests need the exact pixel extent of complete cells.
                // The pane can have a partial row/column of unused space.
                let hr =
                    (self.api.calculate)(self.terminal, next.width, next.height, &mut self.grid);
                if hr < 0 || self.grid.width < 2 || self.grid.height < 1 {
                    return Err("原生控件测量失败".into());
                }
                SCROLL_BOTTOM.set(None);
                let hr = (self.api.resize)(self.terminal, self.grid, &mut self.pixels);
                self.bottom = SCROLL_BOTTOM.take().unwrap_or(self.bottom);
                if hr < 0
                    || !(1..=next.width).contains(&self.pixels.width)
                    || !(1..=next.height).contains(&self.pixels.height)
                {
                    return Err("原生控件布局失败".into());
                }
            }
            // Size and populate the control off screen. Only expose it once
            // replay is complete, already positioned at the requested row.
            let visibility = if next.hidden {
                SWP_HIDEWINDOW
            } else {
                self.viewport(next.offset, None)?;
                SWP_SHOWWINDOW
            };
            if SetWindowPos(
                self.host,
                HWND_TOP,
                next.x,
                next.y,
                self.pixels.width,
                self.pixels.height,
                SWP_NOACTIVATE | visibility,
            ) == 0
            {
                return Err("无法放置原生控件".into());
            }
        }
        self.last = Some(next);
        Ok(json!({
            "cols": self.grid.width, "rows": self.grid.height,
            "pixelWidth": self.pixels.width, "pixelHeight": self.pixels.height,
            "selectionOverlay": true, "preeditClip": true,
            "nativeViewport": true, "historyRows": self.bottom
        }))
    }
}
impl Drop for Pane {
    fn drop(&mut self) {
        // SAFETY: one unique owner, destroyed on the creating UI thread.
        unsafe {
            (self.api.destroy)(self.terminal);
            DestroyWindow(self.host);
        }
    }
}

thread_local! {
    static PANES: RefCell<HashMap<u32, Pane>> = RefCell::new(HashMap::new());
}

// WM_MOUSEWHEEL uses signed screen coordinates, including on monitors to the
// left of the primary display. Route by the pane under the pointer, not focus.
fn forward_wheel(wparam: usize, lparam: isize) -> bool {
    let x = i32::from(lparam as i16);
    let y = i32::from((lparam >> 16) as i16);
    let delta = (wparam >> 16) as i16;
    let target = PANES.with(|panes| {
        let panes = panes.try_borrow().ok()?;
        panes.iter().find_map(|(&id, pane)| {
            let mut rect = RECT::default();
            // SAFETY: each pane owns its host for the duration of this borrow.
            unsafe {
                if IsWindowVisible(pane.host) == 0 || GetWindowRect(pane.host, &mut rect) == 0 {
                    return None;
                }
            }
            if (rect.left..rect.right).contains(&x) && (rect.top..rect.bottom).contains(&y) {
                Some((pane.owner.clone()?, id, x - rect.left, y - rect.top))
            } else {
                None
            }
        })
    });
    let Some((owner, id, x, y)) = target else {
        return false;
    };
    let keys = wparam & 0x0c; // MK_SHIFT | MK_CONTROL
    // SAFETY: the current UI thread is processing this mouse message.
    let alt = unsafe { GetKeyState(i32::from(VK_MENU)) < 0 };
    // Only numeric coordinates, modifiers and the pane id enter the fixed
    // script. The web terminal remains the sole owner of PTY input.
    owner.eval(format!(
        "window.dispatchEvent(new CustomEvent('cmux:wheel',{{detail:[{id},{x},{y},{delta},{keys},{alt}]}}))"
    )).is_ok()
}

unsafe extern "system" fn wheel_proc(
    hwnd: HWND,
    msg: u32,
    wparam: usize,
    lparam: isize,
    subclass: usize,
    _: usize,
) -> isize {
    if msg == WM_MOUSEWHEEL && forward_wheel(wparam, lparam) {
        return 0;
    }
    // SAFETY: comctl32 owns this callback's subclass chain. Never retain a
    // pointer to a pane or re-dispatch a consumed wheel to an ancestor.
    unsafe {
        if msg == WM_NCDESTROY {
            RemoveWindowSubclass(hwnd, Some(wheel_proc), subclass);
        }
        DefSubclassProc(hwnd, msg, wparam, lparam)
    }
}

fn render(parent: HWND, request: Request, owner: Option<WebviewWindow>) -> Result<Value, String> {
    PANES.with_borrow_mut(|panes| {
        match request {
            Request::Layout { id, layout } => {
                let mut rect = RECT::default();
                // SAFETY: only the current workbench's client area is queried.
                if unsafe { GetClientRect(parent, &mut rect) } == 0
                    || layout.x < 0
                    || layout.y < 0
                    || !(16..=16384).contains(&layout.width)
                    || !(16..=16384).contains(&layout.height)
                    || layout.x > rect.right - layout.width
                    || layout.y > rect.bottom - layout.height
                    || !(8..=24).contains(&layout.font)
                    || !(48..=768).contains(&layout.dpi)
                {
                    return Err("原生控件区域超出窗口".into());
                }
                let limit = panes.len() >= 16;
                let pane = match panes.entry(id) {
                    std::collections::hash_map::Entry::Occupied(e) => e.into_mut(),
                    std::collections::hash_map::Entry::Vacant(e) => {
                        if limit {
                            return Err("原生分屏数量已达上限".into());
                        }
                        e.insert(Pane::new(parent, owner)?)
                    }
                };
                return pane.show(layout);
            }
            Request::Output { id, data } => {
                if data.len() > 512 * 1024 {
                    return Err("原生输出批次过大".into());
                }
                let pane = panes.get_mut(&id).ok_or("原生控件已关闭")?;
                let utf16 = data
                    .encode_utf16()
                    .filter(|c| *c != 0)
                    .chain([0])
                    .collect::<Vec<_>>();
                SCROLL_BOTTOM.set(None);
                // SAFETY: the pinned API consumes a null-terminated string synchronously.
                unsafe { (pane.api.output)(pane.terminal, utf16.as_ptr()) }
                pane.bottom = SCROLL_BOTTOM.take().unwrap_or(pane.bottom);
                return Ok(json!({"historyRows": pane.bottom}));
            }
            Request::Viewport { id, offset, caret } => {
                let pane = panes.get_mut(&id).ok_or("原生控件已关闭")?;
                pane.viewport(offset, caret)?;
            }
            Request::Selection { id, rects } => {
                let pane = panes.get_mut(&id).ok_or("原生控件已关闭")?;
                if !pane.select(&rects) {
                    pane.select(&[]);
                    return Ok(json!(false));
                }
                return Ok(json!(true));
            }
            Request::Preedit { id, rect } => {
                let pane = panes.get_mut(&id).ok_or("原生控件已关闭")?;
                return Ok(json!(pane.preedit(rect)?));
            }
            Request::Hide { id } => {
                if let Some(pane) = panes.get_mut(&id) {
                    pane.hide_caret();
                    // SAFETY: pane is still owned by this thread.
                    unsafe {
                        ShowWindow(pane.host, SW_HIDE);
                    }
                    if let Some(layout) = &mut pane.last {
                        layout.hidden = true;
                    }
                    pane.preedit(None)?;
                }
            }
            Request::Close { id } => {
                panes.remove(&id);
            }
        }
        Ok(Value::Null)
    })
}

pub fn clear() {
    PANES.with_borrow_mut(HashMap::clear);
}

// Run the first creation and paint in a disposable process. A missing graphics
// capability can terminate a native render thread before it returns an HRESULT.
pub fn probe() -> Result<(), String> {
    use windows_sys::Win32::System::{Com::*, Diagnostics::Debug::*};
    // SAFETY: dedicated process and single STA. Its hidden test window only
    // hosts the pinned control. No user session or terminal data is accessed.
    unsafe {
        SetErrorMode(SEM_NOGPFAULTERRORBOX | SEM_FAILCRITICALERRORS);
        if CoInitializeEx(null_mut(), COINIT_APARTMENTTHREADED as u32) < 0 {
            return Err("COM 初始化失败".into());
        }
        let parent = CreateWindowExW(
            WS_EX_NOACTIVATE,
            windows_sys::core::w!("STATIC"),
            null_mut(),
            WS_POPUP,
            0,
            0,
            400,
            240,
            null_mut(),
            null_mut(),
            null_mut(),
            null_mut(),
        );
        if parent.is_null() {
            return Err("无法创建预检窗口".into());
        }
        let layout = Layout {
            x: 0,
            y: 0,
            width: 400,
            height: 240,
            dpi: 96,
            font: 11,
            palette: [0; 19],
            hidden: false,
            offset: 0,
        };
        let result = render(parent, Request::Layout { id: 0, layout }, None).and_then(|_| {
            render(
                parent,
                Request::Output {
                    id: 0,
                    data: "Terminal · 中文".into(),
                },
                None,
            )
        });
        let mut message = MSG::default();
        for _ in 0..12 {
            while PeekMessageW(&mut message, null_mut(), 0, 0, PM_REMOVE) != 0 {
                TranslateMessage(&message);
                DispatchMessageW(&message);
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        clear();
        DestroyWindow(parent);
        CoUninitialize();
        result.map(|_| ())
    }
}

fn check_renderer() -> Result<(), String> {
    use std::{
        process::Command,
        time::{Duration, Instant},
    };
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    if !exe.with_file_name(DLL).is_file() {
        return Err("未安装原生控件".into());
    }
    let mut child = Command::new(exe)
        .arg("--check-renderer")
        .spawn()
        .map_err(|_| "无法启动原生预检")?;
    let deadline = Instant::now() + Duration::from_secs(8);
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => return Ok(()),
            Ok(Some(_)) => return Err("原生控件预检未通过".into()),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(40)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("原生控件预检超时".into());
            }
        }
    }
}

pub async fn dispatch(window: &WebviewWindow, request: Request) -> Result<Value, String> {
    static READY: OnceLock<Result<(), String>> = OnceLock::new();
    if matches!(request, Request::Layout { .. }) {
        if let Some(result) = READY.get() {
            result.clone()?;
        } else {
            tauri::async_runtime::spawn_blocking(|| READY.get_or_init(check_renderer).clone())
                .await
                .map_err(|e| e.to_string())??;
        }
    }
    let (tx, mut rx) = tauri::async_runtime::channel(1);
    let owner = window.clone();
    window
        .run_on_main_thread(move || {
            let result = owner
                .hwnd()
                .map_err(|e| e.to_string())
                .and_then(|hwnd| render(hwnd.0, request, Some(owner)));
            let _ = tx.try_send(result);
        })
        .map_err(|e| e.to_string())?;
    rx.recv().await.ok_or("桌面窗口已关闭")?
}
