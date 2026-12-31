//! The macOS menu bar: Tauri's default menu with a filled Help menu and a
//! guarded Quit.
//!
//! When an app sets no menu of its own, Tauri installs its default macOS menu,
//! whose Help submenu is empty: opening it shows only the system search field.
//! This keeps that default menu (the predefined Edit items are what make
//! copy/paste work in text fields), fills Help with three entries, and swaps
//! the predefined Quit for one that closes the window (see [`guard_quit`]).
//!
//! Windows and Linux get no menu bar from Tauri, so this is macOS-only.

use std::time::Duration;
use tauri::menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem, HELP_SUBMENU_ID};

use tauri::{AppHandle, Emitter, Manager, Runtime};
use tauri_plugin_opener::OpenerExt;

use crate::commands::close_ack::{after_timeout, AfterTimeout, CloseAck, CLOSE_ACK_TIMEOUT};

/// The user guide (`docs/user-guide/`), read on GitHub while the website does
/// not publish it (#792). Point back at the website's `/docs/` once it does.
const USER_GUIDE_URL: &str =
    "https://github.com/Stalagmight/Stalagmight/blob/master/docs/user-guide/index.md";
const REPORT_ISSUE_URL: &str = "https://github.com/Stalagmight/Stalagmight/issues/new";

/// Asks the frontend to open the keyboard shortcuts dialog. The listener is
/// `src/hooks/useHelpMenu.ts`, which keeps the same name.
const SHOW_SHORTCUTS_EVENT: &str = "menu:keyboard-shortcuts";

const ID_USER_GUIDE: &str = "help.user-guide";
const ID_SHORTCUTS: &str = "help.keyboard-shortcuts";
const ID_REPORT_ISSUE: &str = "help.report-issue";
const ID_QUIT: &str = "app.quit";

/// Tauri's default menu with the Help submenu filled in and Quit guarded.
pub(crate) fn build<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    let menu = Menu::default(app)?;
    guard_quit(app, &menu)?;
    let Some(help) = menu
        .get(HELP_SUBMENU_ID)
        .and_then(|item| item.as_submenu().cloned())
    else {
        tracing::warn!("Default menu has no Help submenu; leaving it as Tauri built it");
        return Ok(menu);
    };
    help.append_items(&[
        &MenuItem::with_id(app, ID_USER_GUIDE, "Stalagmight Help", true, None::<&str>)?,
        &MenuItem::with_id(app, ID_SHORTCUTS, "Keyboard Shortcuts", true, None::<&str>)?,
        &PredefinedMenuItem::separator(app)?,
        &MenuItem::with_id(
            app,
            ID_REPORT_ISSUE,
            "Report an Issue...",
            true,
            None::<&str>,
        )?,
    ])?;
    Ok(menu)
}

/// Replaces the predefined Quit with an item of ours, at the same place, with
/// the same label and Cmd+Q. The predefined item sends `terminate:`, which ends
/// the process without asking the window to close: Tauri then raises neither
/// `CloseRequested` nor `ExitRequested`, only `Exit`, so it would skip the
/// unsaved-changes and SpeleoDB guards and the exit hook. Ours is handled by
/// [`quit`]. The predefined item is found by its label, the only thing Tauri
/// exposes of it.
fn guard_quit<R: Runtime>(app: &AppHandle<R>, menu: &Menu<R>) -> tauri::Result<()> {
    let mut replaced = false;
    for item in menu.items()? {
        let Some(submenu) = item.as_submenu() else {
            continue;
        };
        for (position, entry) in submenu.items()?.iter().enumerate() {
            let Some(predefined) = entry.as_predefined_menuitem() else {
                continue;
            };
            let label = predefined.text()?;
            if !is_quit_label(&label) {
                continue;
            }
            let ours = MenuItem::with_id(app, ID_QUIT, &label, true, Some("CmdOrCtrl+Q"))?;
            submenu.remove_at(position)?;
            submenu.insert(&ours, position)?;
            replaced = true;
        }
    }
    if !replaced {
        tracing::warn!("Default menu has no Quit item; Quit is left as Tauri built it");
    }
    Ok(())
}

/// The predefined Quit's label: "Quit" and the app's name.
fn is_quit_label(label: &str) -> bool {
    label == "Quit" || label.starts_with("Quit ")
}

/// Quits the way the window's close button does: the close is prevented and
/// handed to the frontend, which runs every exit guard and then closes the
/// window, which ends the app. The window is raised first so a guard's prompt
/// is not asked in a minimized window. With no window there is nothing left to
/// guard, and `exit` still runs the exit hook. A close request the frontend
/// never acknowledges exits anyway (see `commands::close_ack`).
pub(crate) fn quit<R: Runtime>(app: &AppHandle<R>) {
    quit_then(app, CLOSE_ACK_TIMEOUT, |app| app.exit(0));
}

/// [`quit`], with the unanswered-request exit passed in so tests can run it.
fn quit_then<R: Runtime>(
    app: &AppHandle<R>,
    timeout: Duration,
    exit: impl FnOnce(&AppHandle<R>) + Send + 'static,
) {
    let Some(window) = app.get_webview_window("main") else {
        exit(app);
        return;
    };
    let request = app.try_state::<CloseAck>().map(|ack| ack.begin());
    crate::commands::launch::focus_main_window(app);
    if let Err(error) = window.close() {
        tracing::error!(%error, "Could not ask the window to close for Quit");
    }
    let app = app.clone();
    let spawned = std::thread::Builder::new()
        .name("quit-ack-wait".into())
        .spawn(move || {
            std::thread::sleep(timeout);
            let acknowledged = request
                .zip(app.try_state::<CloseAck>())
                .is_some_and(|(request, ack)| ack.acknowledged(request));
            if after_timeout(acknowledged, crate::quit_guard::exit_under_way())
                == AfterTimeout::Exit
            {
                tracing::warn!(
                    timeout_secs = timeout.as_secs(),
                    "Nothing answered the close request for Quit; exiting"
                );
                exit(&app);
            }
        });
    if let Err(error) = spawned {
        tracing::error!(%error, "Could not wait for the close request's answer");
    }
}

/// Handles clicks on the entries `build` adds. Every other menu event (the
/// predefined items) is handled by the OS and ignored here.
pub(crate) fn on_event<R: Runtime>(app: &AppHandle<R>, event: &MenuEvent) {
    match event.id().as_ref() {
        ID_USER_GUIDE => open_in_browser(app, USER_GUIDE_URL),
        ID_REPORT_ISSUE => open_in_browser(app, REPORT_ISSUE_URL),
        ID_QUIT => quit(app),
        ID_SHORTCUTS => {
            if let Err(error) = app.emit(SHOW_SHORTCUTS_EVENT, ()) {
                tracing::warn!(%error, "Could not ask the window to show keyboard shortcuts");
            }
        }
        _ => {}
    }
}

fn open_in_browser<R: Runtime>(app: &AppHandle<R>, url: &str) {
    if let Err(error) = app.opener().open_url(url, None::<&str>) {
        tracing::warn!(%error, url, "Could not open a Help menu link");
    }
}

#[cfg(test)]
#[expect(clippy::unwrap_used)]
mod tests {
    use super::*;
    use crate::commands::close_ack::ack_close_request;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::Arc;

    fn app_with_window() -> tauri::App<tauri::test::MockRuntime> {
        let app = tauri::test::mock_app();
        app.manage(CloseAck::default());
        tauri::WebviewWindowBuilder::new(&app, "main", tauri::WebviewUrl::default())
            .build()
            .unwrap();
        app
    }

    /// Ends a mock run after a few loop turns (about a second each), so a
    /// regression fails its assertion instead of hanging the test.
    fn end_after_turns<R: Runtime>(app: &AppHandle<R>, turns: &AtomicUsize, limit: usize) {
        if turns.fetch_add(1, Ordering::SeqCst) + 1 >= limit {
            if let Some(window) = app.get_webview_window("main") {
                window.destroy().unwrap();
            }
        }
    }

    #[test]
    fn only_the_quit_item_is_matched() {
        assert!(is_quit_label("Quit Stalagmight"));
        assert!(is_quit_label("Quit"));
        assert!(!is_quit_label("Hide Stalagmight"));
        assert!(!is_quit_label("Quitter"));
        assert!(!is_quit_label("About Stalagmight"));
    }

    /// The menu's Quit must raise the window's `CloseRequested`, the event the
    /// app's close handler turns into the frontend's exit guards. Building the
    /// menu itself needs the real main thread, so this drives the click. The
    /// mock runtime reports window events only through the run loop.
    #[test]
    fn quit_asks_the_window_to_close() {
        let app = app_with_window();
        let close_requested = Arc::new(AtomicBool::new(false));
        let seen = Arc::clone(&close_requested);
        let turns = AtomicUsize::new(0);
        app.run(move |app, event| match event {
            tauri::RunEvent::Ready => on_event(app, &MenuEvent { id: ID_QUIT.into() }),
            tauri::RunEvent::WindowEvent {
                event: tauri::WindowEvent::CloseRequested { .. },
                ..
            } => {
                seen.store(true, Ordering::SeqCst);
                // Answer as the frontend listener does, so the unanswered-quit
                // exit stays out of this test.
                ack_close_request(app.state::<CloseAck>());
            }
            tauri::RunEvent::MainEventsCleared => end_after_turns(app, &turns, 1),
            _ => {}
        });

        assert!(
            close_requested.load(Ordering::SeqCst),
            "Quit ended the app without asking the window to close"
        );
    }

    /// The backend prevents every close and waits for the frontend. With no
    /// listener to answer, Quit must still end the app.
    #[test]
    fn an_unanswered_quit_exits() {
        let app = app_with_window();
        let exited = Arc::new(AtomicBool::new(false));
        let turns = AtomicUsize::new(0);
        let on_ready = Arc::clone(&exited);
        app.run(move |app, event| match event {
            tauri::RunEvent::Ready => {
                let exited = Arc::clone(&on_ready);
                quit_then(app, Duration::from_millis(50), move |app| {
                    exited.store(true, Ordering::SeqCst);
                    app.get_webview_window("main").unwrap().destroy().unwrap();
                });
            }
            tauri::RunEvent::WindowEvent {
                event: tauri::WindowEvent::CloseRequested { api, .. },
                ..
            } => api.prevent_close(),
            tauri::RunEvent::MainEventsCleared => end_after_turns(app, &turns, 4),
            _ => {}
        });

        assert!(
            exited.load(Ordering::SeqCst),
            "nobody answered, and Quit stayed"
        );
    }

    /// An answered close request may be the user's unsaved-changes prompt: Quit
    /// must not exit behind it.
    #[test]
    fn an_answered_quit_waits_for_the_user() {
        let app = app_with_window();
        let exited = Arc::new(AtomicBool::new(false));
        let turns = AtomicUsize::new(0);
        let on_ready = Arc::clone(&exited);
        app.run(move |app, event| match event {
            tauri::RunEvent::Ready => {
                let exited = Arc::clone(&on_ready);
                quit_then(app, Duration::from_millis(50), move |_| {
                    exited.store(true, Ordering::SeqCst);
                });
            }
            tauri::RunEvent::WindowEvent {
                event: tauri::WindowEvent::CloseRequested { api, .. },
                ..
            } => {
                api.prevent_close();
                ack_close_request(app.state::<CloseAck>());
            }
            tauri::RunEvent::MainEventsCleared => end_after_turns(app, &turns, 3),
            _ => {}
        });

        assert!(
            !exited.load(Ordering::SeqCst),
            "Quit exited behind an answered close"
        );
    }
}
