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
    UI::WindowsAndMessaging::*,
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
struct Grid {
    cols: i32,
    rows: i32,
}
type Handle = *mut c_void;
struct Api {
    create: unsafe extern "system" fn(HWND, *mut HWND, *mut Handle) -> i32,
    destroy: unsafe extern "system" fn(Handle),
    resize: unsafe extern "system" fn(Handle, i32, i32, *mut Grid) -> i32,
    theme: unsafe extern "system" fn(Handle, Theme, *const u16, i32, i32),
    output: unsafe extern "system" fn(Handle, *const u16),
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
                resize: *lib
                    .get("TerminalTriggerResize")
                    .map_err(|_| "缺少布局接口")?,
                theme: *lib.get("TerminalSetTheme").map_err(|_| "缺少主题接口")?,
                output: *lib.get("TerminalSendOutput").map_err(|_| "缺少输出接口")?,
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
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Request {
    Layout { id: u32, layout: Layout },
    Output { id: u32, data: String },
    Hide { id: u32 },
    Close { id: u32 },
}

struct Pane {
    api: &'static Api,
    host: HWND,
    terminal: Handle,
    last: Option<Layout>,
    grid: Grid,
}
impl Pane {
    fn new(parent: HWND) -> Result<Self, String> {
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
            Ok(Self {
                api,
                host,
                terminal,
                last: None,
                grid: Grid::default(),
            })
        }
    }

    fn show(&mut self, next: Layout) -> Result<Value, String> {
        let changed = self.last.as_ref().is_none_or(|old| {
            old.dpi != next.dpi || old.font != next.font || old.palette != next.palette
        });
        // SAFETY: the API was loaded before creating the pane and all arguments
        // outlive the synchronous calls. Resize returns character dimensions.
        unsafe {
            if changed {
                let theme = Theme {
                    background: next.palette[0],
                    foreground: next.palette[1],
                    selection: next.palette[2],
                    cursor: 5,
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
                let hr = (self.api.resize)(self.terminal, next.width, next.height, &mut self.grid);
                if hr < 0 || self.grid.cols < 2 || self.grid.rows < 1 {
                    return Err("原生控件布局失败".into());
                }
            }
            if SetWindowPos(
                self.host,
                HWND_TOP,
                next.x,
                next.y,
                next.width,
                next.height,
                SWP_NOACTIVATE | SWP_SHOWWINDOW,
            ) == 0
            {
                return Err("无法放置原生控件".into());
            }
        }
        self.last = Some(next);
        Ok(json!({"cols": self.grid.cols, "rows":self.grid.rows}))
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

fn render(parent: HWND, request: Request) -> Result<Value, String> {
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
                        e.insert(Pane::new(parent)?)
                    }
                };
                return pane.show(layout);
            }
            Request::Output { id, data } => {
                if data.len() > 512 * 1024 {
                    return Err("原生输出批次过大".into());
                }
                let pane = panes.get(&id).ok_or("原生控件已关闭")?;
                let utf16 = data
                    .encode_utf16()
                    .filter(|c| *c != 0)
                    .chain([0])
                    .collect::<Vec<_>>();
                // SAFETY: the pinned API consumes a null-terminated string synchronously.
                unsafe { (pane.api.output)(pane.terminal, utf16.as_ptr()) }
            }
            Request::Hide { id } => {
                if let Some(pane) = panes.get(&id) {
                    // SAFETY: pane is still owned by this thread.
                    unsafe {
                        ShowWindow(pane.host, SW_HIDE);
                    }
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
        };
        let result = render(parent, Request::Layout { id: 0, layout }).and_then(|_| {
            render(
                parent,
                Request::Output {
                    id: 0,
                    data: "Terminal · 中文".into(),
                },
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
                .and_then(|hwnd| render(hwnd.0, request));
            let _ = tx.try_send(result);
        })
        .map_err(|e| e.to_string())?;
    rx.recv().await.ok_or("桌面窗口已关闭")?
}
