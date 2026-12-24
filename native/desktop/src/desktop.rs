use crate::policy::{self, Options};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::Duration,
};
use tauri::{
    AppHandle, Manager, State, Theme, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    ipc::CapabilityBuilder,
    menu::{Menu, MenuItem},
    tray::{MouseButton, TrayIconBuilder, TrayIconEvent},
    webview::NewWindowResponse,
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
use tauri_winrt_notification::Toast;
use uuid::Uuid;

const WINDOW: &str = "workbench";
const SHORTCUT: &str = "Ctrl+Alt+M";

struct Session {
    options: Options,
    nonce: String,
    smoke_passed: Arc<AtomicBool>,
}

fn restore(app: &AppHandle) -> tauri::Result<()> {
    let window = app
        .get_webview_window(WINDOW)
        .ok_or(tauri::Error::WindowNotFound)?;
    window.show()?;
    window.unminimize()?;
    window.set_focus()
}

fn to_tray(window: &WebviewWindow, english: bool) -> tauri::Result<()> {
    let app = window.app_handle();
    let (open, close) = if english {
        ("Open workspace", "Close window (keep service running)")
    } else {
        ("打开工作台", "关闭窗口（保留服务）")
    };
    let open = MenuItem::with_id(app, "open", open, true, None::<&str>)?;
    let close = MenuItem::with_id(app, "close", close, true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &close])?;
    if let Some(tray) = app.tray_by_id(WINDOW) {
        tray.set_menu(Some(menu))?;
    } else {
        let icon = app.default_window_icon().ok_or_else(|| {
            tauri::Error::InvalidIcon(std::io::Error::other("Missing application icon"))
        })?;
        TrayIconBuilder::with_id(WINDOW)
            .icon(icon.clone())
            .tooltip("cmux-win")
            .menu(&menu)
            .show_menu_on_left_click(false)
            .on_menu_event(|app, event| match event.id().as_ref() {
                "open" => {
                    let _ = restore(app);
                }
                "close" => {
                    if let Some(window) = app.get_webview_window(WINDOW) {
                        let _ = window.close();
                    }
                }
                _ => {}
            })
            .on_tray_icon_event(|tray, event| {
                if matches!(
                    event,
                    TrayIconEvent::DoubleClick {
                        button: MouseButton::Left,
                        ..
                    }
                ) {
                    let _ = restore(tray.app_handle());
                }
            })
            .build(app)?;
    }
    // Never hide a window if its tray icon couldn't be created.
    window.hide()
}

fn hotkey(app: &AppHandle, enabled: bool) -> bool {
    let shortcuts = app.global_shortcut();
    if shortcuts.is_registered(SHORTCUT) == enabled {
        return true;
    }
    if enabled {
        shortcuts
            .on_shortcut(SHORTCUT, |app, _, event| {
                if event.state == ShortcutState::Pressed {
                    let _ = restore(app);
                }
            })
            .is_ok()
    } else {
        shortcuts.unregister(SHORTCUT).is_ok()
    }
}

fn notify(app: &AppHandle, title: &str, message: &str) -> bool {
    let handle = app.clone();
    let message = if message.is_empty() {
        "终端通知"
    } else {
        message
    };
    Toast::new(&app.config().identifier)
        .title(&title.chars().take(60).collect::<String>())
        .text1(&message.chars().take(180).collect::<String>())
        .on_activated(move |_| {
            let _ = restore(&handle);
            Ok(())
        })
        .show()
        .is_ok()
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
enum Action {
    Render {
        request: crate::renderer::Request,
    },
    IsMaximized,
    Minimize,
    ToggleMaximize,
    Drag,
    SetTheme {
        theme: Theme,
    },
    ChooseDirectory,
    OpenExternal {
        url: String,
    },
    ToTray {
        #[serde(default)]
        english: bool,
    },
    Hotkey {
        enabled: bool,
    },
    Notify {
        title: String,
        message: String,
    },
    Close,
    Smoke,
}

// Async commands run off the WebView2 UI thread. The hotkey and tray APIs
// dispatch to that thread and wait for registration to finish.
#[tauri::command]
async fn desktop(
    window: WebviewWindow,
    state: State<'_, Session>,
    nonce: String,
    action: Action,
) -> Result<Value, String> {
    if window.label() != WINDOW
        || nonce != state.nonce
        || window.url().as_ref().ok() != Some(&state.options.page)
    {
        return Err("Unexpected desktop caller".into());
    }
    let app = window.app_handle();
    let error = |e: tauri::Error| e.to_string();
    match action {
        Action::Render { request } => return crate::renderer::dispatch(&window, request).await,
        Action::IsMaximized | Action::ToggleMaximize => {
            if matches!(action, Action::ToggleMaximize) {
                if window.is_maximized().map_err(error)? {
                    window.unmaximize().map_err(error)?;
                } else {
                    window.maximize().map_err(error)?;
                }
            }
            return Ok(json!({"maximized": window.is_maximized().map_err(error)?}));
        }
        Action::Minimize => window.minimize().map_err(error)?,
        Action::Drag => window.start_dragging().map_err(error)?,
        Action::SetTheme { theme } => window.set_theme(Some(theme)).map_err(error)?,
        Action::ChooseDirectory => {
            let folder = rfd::AsyncFileDialog::new()
                .set_parent(&window)
                .pick_folder()
                .await;
            return Ok(json!(
                folder.map(|f| f.path().to_string_lossy().into_owned())
            ));
        }
        Action::OpenExternal { url } => {
            return Ok(json!(
                policy::external(&url).is_some_and(|u| webbrowser::open(u.as_str()).is_ok())
            ));
        }
        Action::ToTray { english } => return Ok(json!(to_tray(&window, english).is_ok())),
        Action::Hotkey { enabled } => return Ok(json!(hotkey(app, enabled))),
        Action::Notify { title, message } => return Ok(json!(notify(app, &title, &message))),
        Action::Close => window.close().map_err(error)?,
        Action::Smoke if state.options.smoke => {
            let passed = smoke_checks(&window).map_err(error)?;
            state.smoke_passed.store(passed, Ordering::Release);
            window.close().map_err(error)?;
        }
        Action::Smoke => return Err("Smoke mode is disabled".into()),
    }
    Ok(Value::Null)
}

fn smoke_checks(window: &WebviewWindow) -> tauri::Result<bool> {
    let app = window.app_handle();
    if window.is_decorated()? || !window.is_resizable()? || !window.is_visible()? {
        return Ok(false);
    }
    if !hotkey(app, true) || !hotkey(app, false) {
        return Ok(false);
    }
    to_tray(window, false)?;
    let hidden = !window.is_visible()? && app.tray_by_id(WINDOW).is_some();
    restore(app)?;
    Ok(hidden && window.is_visible()?)
}

fn setup(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let session = app.state::<Session>();
    let page = session.options.page.clone();
    // Tauri ACL checks the origin of the IPC request. Only this command
    // is granted, with no generic core, filesystem, shell or plugin APIs.
    app.add_capability(
        CapabilityBuilder::new("workbench")
            .local(false)
            .webview(WINDOW)
            .remote(page.origin().ascii_serialization())
            .permission("allow-desktop"),
    )?;
    let bridge = format!(
        "{}({}, {}, {});",
        include_str!("bridge.js"),
        serde_json::to_string(page.as_str())?,
        serde_json::to_string(&session.nonce)?,
        session.options.smoke,
    );
    let window = WebviewWindowBuilder::new(app, WINDOW, WebviewUrl::External(page.clone()))
        .title("cmux-win")
        .inner_size(1280., 800.)
        .min_inner_size(820., 540.)
        .prevent_overflow()
        .center()
        .decorations(false)
        .resizable(true)
        .shadow(true)
        .theme(Some(Theme::Dark))
        .devtools(false)
        .disable_drag_drop_handler()
        .initialization_script(bridge)
        .on_page_load(|window, event| {
            if matches!(event.event(), tauri::webview::PageLoadEvent::Started) {
                let _ = window.run_on_main_thread(crate::renderer::clear);
            }
        })
        .on_navigation(move |url| *url == page)
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .build()?;
    // The workbench's DOM listener cannot reach cross-origin preview frames.
    window.with_webview(|webview| {
        // SAFETY: Tauri calls this closure on the owning WebView2 UI thread.
        let result = unsafe {
            webview
                .controller()
                .CoreWebView2()
                .and_then(|view| view.Settings())
                .and_then(|settings| settings.SetAreDefaultContextMenusEnabled(false))
        };
        if let Err(error) = result {
            eprintln!("Could not disable WebView2 context menus: {error}");
        }
    })?;
    Ok(())
}

pub fn run(options: Options) -> tauri::Result<i32> {
    let smoke = options.smoke;
    if smoke {
        thread::spawn(|| {
            thread::sleep(Duration::from_secs(30));
            eprintln!("Desktop smoke test timed out");
            std::process::exit(124);
        });
    }
    let passed = Arc::new(AtomicBool::new(false));
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .manage(Session {
            options,
            nonce: Uuid::new_v4().to_string(),
            smoke_passed: passed.clone(),
        })
        .invoke_handler(tauri::generate_handler![desktop])
        .setup(setup)
        .build(tauri::generate_context!())?;
    let code = app.run_return(|app, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            let _ = app.global_shortcut().unregister_all();
            app.remove_tray_by_id(WINDOW);
        }
    });
    if smoke && !passed.load(Ordering::Acquire) {
        return Ok(1);
    }
    Ok(code)
}
