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

use tauri::menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem, HELP_SUBMENU_ID};
use tauri::{AppHandle, Emitter, Manager, Runtime};
use tauri_plugin_opener::OpenerExt;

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
            if !label.starts_with("Quit") {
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

/// Quits the way the window's close button does: the close is prevented and
/// handed to the frontend, which runs every exit guard and then closes the
/// window, which ends the app. The window is raised first so a guard's prompt
/// is not asked in a minimized window. With no window there is nothing left to
/// guard, and `exit` still runs the exit hook.
pub(crate) fn quit<R: Runtime>(app: &AppHandle<R>) {
    let Some(window) = app.get_webview_window("main") else {
        app.exit(0);
        return;
    };
    crate::commands::launch::focus_main_window(app);
    if let Err(error) = window.close() {
        tracing::error!(%error, "Could not ask the window to close for Quit");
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

    /// The menu's Quit must raise the window's `CloseRequested`, the event the
    /// app's close handler turns into the frontend's exit guards. Building the
    /// menu itself needs the real main thread, so this drives the click. The
    /// mock runtime reports window events only through the run loop.
    #[test]
    fn quit_asks_the_window_to_close() {
        let app = tauri::test::mock_app();
        tauri::WebviewWindowBuilder::new(&app, "main", tauri::WebviewUrl::default())
            .build()
            .unwrap();

        let close_requested = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let seen = std::sync::Arc::clone(&close_requested);
        app.run(move |app, event| match event {
            tauri::RunEvent::Ready => on_event(app, &MenuEvent { id: ID_QUIT.into() }),
            tauri::RunEvent::WindowEvent {
                event: tauri::WindowEvent::CloseRequested { .. },
                ..
            } => seen.store(true, std::sync::atomic::Ordering::SeqCst),
            // A Quit that never asked the window to close: end the run so the
            // assertion below reports it instead of the test hanging.
            tauri::RunEvent::MainEventsCleared => {
                if let Some(window) = app.get_webview_window("main") {
                    window.destroy().unwrap();
                }
            }
            _ => {}
        });

        assert!(
            close_requested.load(std::sync::atomic::Ordering::SeqCst),
            "Quit ended the app without asking the window to close"
        );
    }
}
