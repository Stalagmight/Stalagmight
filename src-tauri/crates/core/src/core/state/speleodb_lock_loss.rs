//! A CONFIRMED lock loss ends the claim (#840 S2).
//!
//! SpeleoDB's lock is the ACCOUNT's and carries no acquisition id this app can
//! read, so a claim (`speleodb_session::LockClaim`) that outlives its lock does not
//! stay harmless: the next time the account locks the project, from any computer,
//! "SpeleoDB names this account as the holder" is true again and the stale claim
//! passes every holder check. Leaving the project then released the other
//! computer's lock; offline, a close was held up asking about a lock that was long
//! gone; and a reopen took the other computer's session over without asking.
//!
//! What an ownership read may conclude:
//!
//! | SpeleoDB's answer | The claim | The edit gate |
//! | --- | --- | --- |
//! | a project whose lock is free, or another account's | ends | shuts with it |
//! | this account's lock, write permission gone | stays: it can still be handed back | shuts (*) |
//! | 401, 403 | stays: nothing was said about the lock | shuts (*) |
//! | no reply, any other status, an unreadable lock field | stays | unchanged |
//!
//! (*) On the status refresh and the check before a remote write, the two reads that
//! ask about the permission; the others leave the gate to them.
//!
//! ## Why a claim has a tag
//!
//! A reply can be old by the time it is read: the request leaves, the lock is seen
//! free, this app acquires it again, and only then does the reply arrive. Project
//! and account are the same on both sides of that, so they cannot tell the claim
//! the reply is about from its successor. Each acquisition therefore has a
//! [`ClaimTag`] of its own. [`AppState::speleodb_watch_lock`] takes the tag BEFORE
//! the request is sent, and [`AppState::speleodb_settle_lock_watch`] ends exactly
//! that claim or none.
//!
//! "This acquisition is over" never stops being true, so it is recorded on the tag
//! itself, which every copy of the claim shares: a claim already taken out of the
//! list by a release in flight (a close, a quit, a sign-out waiting for its turn)
//! is stood down as well ([`LockReleaseParams::claim`]), and one put back after a
//! failed release is not ([`AppState::speleodb_restore_lock_claim`]).
//!
//! The other half of the rule is that a claim must not keep its old tag across a
//! newer acquisition: Start Editing's commit mints a new one, and
//! [`AppState::speleodb_renew_claim_tag`] covers every way that verb can walk away
//! after its request was answered.
//!
//! Most of these reads run inside a lock-ops span. The project listing, the
//! file-access read, a cached copy's removal and the background re-verify do not
//! (an edit must never wait for the network); the tag is what makes them safe.
//!
//! [`LockReleaseParams::claim`]: super::speleodb_lock_release::LockReleaseParams::claim

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use super::speleodb::lock_held_by_me;
use super::AppState;
use crate::speleodb::auth::same_server;
use crate::speleodb::models::Project;

/// The identity of ONE acquisition, shared by every copy of its claim, and whether
/// SpeleoDB has said since that it is over.
#[derive(Debug, Clone, Default)]
pub(super) struct ClaimTag(Arc<AtomicBool>);

impl ClaimTag {
    /// Whether both name the same acquisition.
    pub(super) fn is(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }

    /// Whether SpeleoDB has confirmed this acquisition's lock gone.
    pub(super) fn is_over(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }

    fn end(&self) {
        self.0.store(true, Ordering::SeqCst);
    }
}

/// What one ownership read is about, taken before the request is sent: the project,
/// the account asking, and the claim that account held on it at that moment.
#[derive(Debug, Clone)]
pub(super) struct LockWatch {
    project_id: String,
    /// The account whose token the request carries. `None` when the session had
    /// already moved to another one: the answer then says nothing about a claim.
    email: Option<String>,
    claim: Option<ClaimTag>,
}

impl LockWatch {
    pub(super) fn is_about(&self, project_id: &str) -> bool {
        self.project_id.eq_ignore_ascii_case(project_id)
    }

    /// Whether `holder`, from a reply SpeleoDB answered, confirms that the asking
    /// account does not hold the lock. `false` when there is no account to compare.
    pub(super) fn confirms_loss(&self, holder: Option<&str>) -> bool {
        self.email.is_some() && !lock_held_by_me(holder, self.email.as_deref())
    }
}

/// The holder a project reply names.
pub(super) fn holder_of(project: &Project) -> Option<&str> {
    project
        .active_mutex
        .as_ref()
        .map(|mutex| mutex.user.as_str())
}

impl AppState {
    /// Take down which claim an ownership read of `project_id`, about to be sent to
    /// `endpoint` with `token`, will be about.
    pub(super) fn speleodb_watch_lock(
        &self,
        endpoint: &str,
        token: &str,
        project_id: &str,
    ) -> LockWatch {
        let email = self.speleodb_account_of(endpoint, token);
        let claim = email.as_deref().and_then(|email| {
            self.speleodb_session_lock().ok().and_then(|session| {
                session
                    .locks_acquired_here
                    .iter()
                    .find(|claim| {
                        claim.project_id == project_id
                            && claim.taken_by(Some(endpoint), Some(email))
                    })
                    .map(|claim| claim.tag().clone())
            })
        });
        LockWatch {
            project_id: project_id.to_owned(),
            email,
            claim,
        }
    }

    /// [`Self::speleodb_watch_lock`] for a read that answers for every project of
    /// the account at once (the project listing): one watch per claim it holds.
    pub(super) fn speleodb_watch_account_locks(
        &self,
        endpoint: &str,
        token: &str,
    ) -> Vec<LockWatch> {
        let Some(email) = self.speleodb_account_of(endpoint, token) else {
            return Vec::new();
        };
        self.speleodb_session_lock()
            .map(|session| {
                session
                    .locks_acquired_here
                    .iter()
                    .filter(|claim| claim.taken_by(Some(endpoint), Some(&email)))
                    .map(|claim| LockWatch {
                        project_id: claim.project_id.clone(),
                        email: Some(email.clone()),
                        claim: Some(claim.tag().clone()),
                    })
                    .collect()
            })
            .unwrap_or_default()
    }

    /// The signed-in account, if `endpoint` and `token` are still its own.
    fn speleodb_account_of(&self, endpoint: &str, token: &str) -> Option<String> {
        self.speleodb_active_account()
            .ok()
            .filter(|(now_endpoint, now_token, _)| {
                same_server(now_endpoint, endpoint) && now_token == token
            })
            .map(|(_, _, email)| email)
    }

    /// Act on the `holder` an ANSWERED ownership read named. When it is not the
    /// account that asked, the claim watched is over: it leaves the list, which
    /// shuts the edit gate if it was the one holding it open, whatever it was
    /// (bound, a pointer, or deliberately kept: there is no lock left to keep).
    /// A claim made since the read was sent is another acquisition and stays.
    ///
    /// Returns whether the read confirmed the loss, claim or no claim.
    pub(super) fn speleodb_settle_lock_watch(
        &self,
        watch: &LockWatch,
        holder: Option<&str>,
    ) -> bool {
        if !watch.confirms_loss(holder) {
            return false;
        }
        let Some(lost) = &watch.claim else {
            return true;
        };
        // A poisoned session is recovered: a lock known to be gone must not be
        // released later because its record could not be reached now.
        let mut session = self
            .speleodb
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        lost.end();
        let generation = self.speleodb_session_generation();
        let mut ended = false;
        session.locks_acquired_here.retain(|claim| {
            let gone = claim.tag().is(lost);
            if gone && claim.editing() == Some(generation) {
                self.speleodb_lock_lost_in
                    .store(generation, Ordering::SeqCst);
            }
            ended |= gone;
            !gone
        });
        if session
            .acquired_by_this_flow
            .as_ref()
            .is_some_and(|claim| claim.tag().is(lost))
        {
            session.acquired_by_this_flow = None;
        }
        drop(session);
        tracing::info!(
            project_id = %watch.project_id,
            taken_since = holder.is_some(),
            ended,
            purpose = "a confirmed lock loss ends the claim (#840 S2)",
            "speleodb: SpeleoDB says this account's lock is gone; the claim is over"
        );
        true
    }

    /// Whether the open project's edit session was ended by a confirmed lock loss, and
    /// none has started since: what the shell says "Editing stopped" from, whichever
    /// read found out and whatever SpeleoDB answers by the time it asks.
    pub(super) fn speleodb_session_lost_its_lock(&self) -> bool {
        self.speleodb_lock_lost_in.load(Ordering::SeqCst) == self.speleodb_session_generation()
    }

    /// Give the signed-in account's claim on `project_id`, if it has one, the
    /// identity of a NEW acquisition. Start Editing calls it once its lock request
    /// has been answered (or lost): whatever an earlier read said about the lock is
    /// about the acquisition before this one, and must not end the pointer to it.
    pub(super) fn speleodb_renew_claim_tag(&self, project_id: &str) {
        let Ok(mut session) = self.speleodb_session_lock() else {
            return;
        };
        let (endpoint, email) = (session.endpoint.clone(), session.email.clone());
        for claim in &mut session.locks_acquired_here {
            if claim.project_id == project_id
                && claim.taken_by(endpoint.as_deref(), email.as_deref())
            {
                claim.renew_tag();
            }
        }
    }
}
