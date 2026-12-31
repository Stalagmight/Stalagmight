//! Whether the frontend's close listener answered a close request.
//!
//! Every close request is prevented in the backend and handed to the frontend
//! listener (`src/hooks/useBeforeUnload.ts`), which runs the exit guards and
//! closes the window itself. A listener that is not there (not yet registered,
//! a blank or crashed webview) answers nothing, and the window would stay open
//! forever. The listener therefore acknowledges every request it receives, at
//! once and before any question, and a quit that got no acknowledgement within
//! [`CLOSE_ACK_TIMEOUT`] exits anyway (`app_menu::quit`), still through the
//! exit hook. A request that was acknowledged is never cut: the listener may be
//! asking the user.

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use tauri::State;

/// How long a quit waits for the listener's acknowledgement. The listener
/// answers within one IPC round trip, so this only ever runs out when nothing
/// is listening.
pub const CLOSE_ACK_TIMEOUT: Duration = Duration::from_secs(5);

/// Close requests sent and acknowledged, counted.
#[derive(Default)]
pub struct CloseAck {
    requested: AtomicU64,
    acknowledged: AtomicU64,
}

impl CloseAck {
    /// Counts a close request about to be sent; returns its number.
    pub fn begin(&self) -> u64 {
        self.requested.fetch_add(1, Ordering::SeqCst) + 1
    }

    /// Whether the listener answered `request` or a later one.
    pub fn acknowledged(&self, request: u64) -> bool {
        self.acknowledged.load(Ordering::SeqCst) >= request
    }

    fn acknowledge(&self) {
        let latest = self.requested.load(Ordering::SeqCst);
        self.acknowledged.fetch_max(latest, Ordering::SeqCst);
    }
}

/// What a quit does once [`CLOSE_ACK_TIMEOUT`] has passed.
#[derive(Debug, PartialEq, Eq)]
pub enum AfterTimeout {
    /// Nobody answered the close request: exit through the exit hook.
    Exit,
    /// The listener answered (it may be asking the user), or the exit is
    /// already under way.
    Nothing,
}

/// The decision, pure so it is testable without a running app.
pub fn after_timeout(acknowledged: bool, exit_under_way: bool) -> AfterTimeout {
    if acknowledged || exit_under_way {
        AfterTimeout::Nothing
    } else {
        AfterTimeout::Exit
    }
}

/// The close listener received a close request.
#[tauri::command]
pub fn ack_close_request(ack: State<'_, CloseAck>) {
    ack.acknowledge();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_unanswered_quit_exits() {
        assert_eq!(after_timeout(false, false), AfterTimeout::Exit);
    }

    #[test]
    fn an_answered_quit_waits_for_the_user() {
        assert_eq!(after_timeout(true, false), AfterTimeout::Nothing);
    }

    #[test]
    fn a_quit_whose_exit_is_under_way_does_nothing_more() {
        assert_eq!(after_timeout(false, true), AfterTimeout::Nothing);
    }

    #[test]
    fn an_acknowledgement_covers_the_requests_sent_before_it() {
        let ack = CloseAck::default();
        let first = ack.begin();
        assert!(!ack.acknowledged(first));
        ack.acknowledge();
        assert!(ack.acknowledged(first));

        let second = ack.begin();
        assert!(
            !ack.acknowledged(second),
            "an old answer must not cover a new request"
        );
        ack.acknowledge();
        assert!(ack.acknowledged(second));
    }
}
