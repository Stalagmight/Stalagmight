//! Quits macOS asks for from outside the app (the Dock's Quit, logging out,
//! shutting down, an AppleScript `quit`) run the same exit guards as closing
//! the window.
//!
//! AppKit asks with `terminate:`. tao's app delegate has no
//! `applicationShouldTerminate:`, so AppKit terminates at once and Tauri raises
//! only `RunEvent::Exit`: no `CloseRequested`, no `ExitRequested`. [`install`]
//! adds that method to the delegate's class. It cancels the terminate and runs
//! the menu's Quit ([`crate::app_menu::quit`]) instead, so a logout or shutdown
//! is cancelled and has to be started again once the guards let the app go.
//!
//! The app's own exit never sends `terminate:` (tao ends its loop with `stop:`),
//! so the guard never cancels it. A terminate that arrives once the exit is
//! under way ([`approve_exit`]) goes through, so a logout started then goes on.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;

use tauri::AppHandle;

/// The app the guard quits through, set once by [`install`].
static APP: OnceLock<AppHandle> = OnceLock::new();
/// The exit hook let the exit through: the guards are done.
static EXIT_APPROVED: AtomicBool = AtomicBool::new(false);

/// The answer to one `applicationShouldTerminate:`.
#[derive(Debug, PartialEq, Eq)]
enum Reply {
    /// Let AppKit terminate the app.
    Now,
    /// Cancel the terminate and quit through the window's guards instead.
    CancelAndQuit,
}

/// Terminate only once the exit is under way, or when there is no app to quit
/// through (nothing else would ever end the process).
fn decide(exit_approved: bool, can_quit_through_window: bool) -> Reply {
    if exit_approved || !can_quit_through_window {
        Reply::Now
    } else {
        Reply::CancelAndQuit
    }
}

/// Called by the exit hook when it lets the exit go ahead.
pub(crate) fn approve_exit() {
    EXIT_APPROVED.store(true, Ordering::SeqCst);
}

/// Whether the exit hook has let the exit go ahead.
pub(crate) fn exit_under_way() -> bool {
    EXIT_APPROVED.load(Ordering::SeqCst)
}

/// Guards every later `terminate:`. Call once, on the main thread, after the
/// event loop has set up the app delegate (the `setup` hook).
pub(crate) fn install(app: &AppHandle) {
    if APP.set(app.clone()).is_err() {
        return;
    }
    match sys::add_to_app_delegate() {
        Ok(()) => tracing::info!("macOS quit requests now run the exit guards"),
        Err(reason) => tracing::warn!(
            reason,
            "macOS quit requests from outside the app menu skip the exit guards"
        ),
    }
}

/// What the added method does.
fn should_terminate() -> Reply {
    let app = APP.get();
    let reply = decide(exit_under_way(), app.is_some());
    let (Reply::CancelAndQuit, Some(app)) = (&reply, app) else {
        return Reply::Now;
    };
    // Deferred to the event loop, where the menu's Quit runs too: AppKit can ask
    // from inside a modal dialog, while Tauri holds the window state.
    let app = app.clone();
    let spawned = std::thread::Builder::new()
        .name("quit-guard".into())
        .spawn(move || {
            let handle = app.clone();
            if let Err(error) = app.run_on_main_thread(move || crate::app_menu::quit(&handle)) {
                tracing::error!(%error, "Could not start the guarded quit");
            }
        });
    if let Err(error) = spawned {
        tracing::error!(%error, "Could not start the guarded quit; letting macOS quit");
        return Reply::Now;
    }
    reply
}

/// The Objective-C runtime calls. The only `unsafe` in the module.
#[expect(
    unsafe_code,
    reason = "adding a method to AppKit's delegate needs the Objective-C runtime"
)]
mod sys {
    use super::Reply;
    use objc2::runtime::{AnyClass, AnyObject, Imp, Sel};
    use objc2::{class, ffi, msg_send, sel};

    /// `NSApplicationTerminateReply`, an `NSUInteger`.
    const TERMINATE_CANCEL: usize = 0;
    const TERMINATE_NOW: usize = 1;

    /// The method's type encoding: returns `NSUInteger` (`Q` on 64-bit),
    /// takes `self` (`@`), `_cmd` (`:`) and the sender (`@`).
    const TYPES: &std::ffi::CStr = c"Q@:@";

    type Handler = extern "C-unwind" fn(&AnyObject, Sel, *mut AnyObject) -> usize;

    extern "C-unwind" fn application_should_terminate(
        _delegate: &AnyObject,
        _cmd: Sel,
        _sender: *mut AnyObject,
    ) -> usize {
        answer(super::should_terminate)
    }

    /// The reply AppKit gets. A panic must not unwind through AppKit's frames:
    /// it is caught, and the app then quits as macOS asked.
    fn answer(decide: impl FnOnce() -> Reply + std::panic::UnwindSafe) -> usize {
        match std::panic::catch_unwind(decide) {
            Ok(Reply::CancelAndQuit) => TERMINATE_CANCEL,
            Ok(Reply::Now) | Err(_) => TERMINATE_NOW,
        }
    }

    pub(super) fn add_to_app_delegate() -> Result<(), &'static str> {
        // SAFETY: `sharedApplication` takes no arguments and returns the
        // process's NSApplication; `install` runs on the main thread.
        let app: *mut AnyObject = unsafe { msg_send![class!(NSApplication), sharedApplication] };
        if app.is_null() {
            return Err("no NSApplication");
        }
        // SAFETY: `app` is the live NSApplication; `delegate` takes no
        // arguments and returns an object or nil.
        let delegate: *mut AnyObject = unsafe { msg_send![app, delegate] };
        // SAFETY: tao keeps its delegate alive for the event loop's lifetime
        // (`EventLoop::delegate`), which outlives this call.
        let Some(delegate) = (unsafe { delegate.as_ref() }) else {
            return Err("NSApplication has no delegate");
        };
        add_to(delegate.class())
    }

    /// Adds the method to `class`, unless it implements one already.
    pub(super) fn add_to(class: &AnyClass) -> Result<(), &'static str> {
        let handler: Handler = application_should_terminate;
        // SAFETY: an `Imp` is a type-erased method pointer. The runtime calls it
        // with the signature `TYPES` declares, which is `Handler`'s.
        let imp = unsafe { std::mem::transmute::<Handler, Imp>(handler) };
        let class = std::ptr::from_ref(class).cast_mut();
        // SAFETY: `class` is a registered class, `TYPES` is NUL-terminated and
        // describes `imp`. Adding a method to a live class is what the runtime
        // is for; it only fails when the class already has one of its own.
        let added = unsafe {
            ffi::class_addMethod(
                class,
                sel!(applicationShouldTerminate:),
                imp,
                TYPES.as_ptr(),
            )
        };
        if added.as_bool() {
            Ok(())
        } else {
            Err("the app delegate already answers applicationShouldTerminate:")
        }
    }

    #[cfg(test)]
    #[expect(clippy::unwrap_used, clippy::panic)]
    mod tests {
        use super::*;
        use objc2::runtime::ClassBuilder;

        /// AppKit's `NSTerminateCancel` is 0 and `NSTerminateNow` is 1.
        #[test]
        fn replies_are_appkits_values() {
            assert_eq!(answer(|| Reply::CancelAndQuit), 0);
            assert_eq!(answer(|| Reply::Now), 1);
        }

        #[test]
        fn a_panic_lets_macos_quit() {
            assert_eq!(answer(|| panic!("a bug in the guard")), 1);
        }

        /// The added method answers through `should_terminate`. No app is
        /// installed in tests, so its answer is to terminate.
        #[test]
        fn the_added_method_answers_should_terminate() {
            let class = ClassBuilder::new(c"QuitGuardTestDelegate", class!(NSObject))
                .unwrap()
                .register();
            assert!(!class.responds_to(sel!(applicationShouldTerminate:)));

            add_to(class).unwrap();
            assert!(class.responds_to(sel!(applicationShouldTerminate:)));
            assert!(add_to(class).is_err(), "a second add must not replace it");

            // SAFETY: `class` is an NSObject subclass; `new` returns a retained
            // instance (leaked, the test is short-lived).
            let delegate: *mut AnyObject = unsafe { msg_send![class, new] };
            // SAFETY: the method was just added with this signature.
            let reply: usize = unsafe {
                msg_send![delegate, applicationShouldTerminate: std::ptr::null_mut::<AnyObject>()]
            };
            assert_eq!(reply, 1, "NSTerminateNow");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_quit_request_is_cancelled_and_guarded() {
        assert_eq!(decide(false, true), Reply::CancelAndQuit);
    }

    #[test]
    fn a_quit_request_once_the_exit_is_under_way_goes_through() {
        assert_eq!(decide(true, true), Reply::Now);
    }

    #[test]
    fn a_quit_request_with_nothing_to_quit_through_goes_through() {
        assert_eq!(decide(false, false), Reply::Now);
        assert_eq!(decide(true, false), Reply::Now);
    }
}
