//! macOS: let a fault inside Rust's own SIGSEGV / SIGBUS handler end the app.
//!
//! Rust std handles both signals to report stack overflows, and each stays
//! blocked while the handler runs. When the handler itself cannot run (its code
//! page is unreadable because the disk image holding the app is gone), macOS
//! does not kill the thread: it retries the fault forever, at 100% CPU and
//! without a crash report. Re-installing the same handler with
//! `SA_RESETHAND | SA_NODEFER` makes that second fault take the default action,
//! a crash. See `docs/macos-fault-signals.md`.

use libc::{c_int, SA_NODEFER, SA_ONSTACK, SA_RESETHAND, SA_SIGINFO, SIG_DFL, SIG_IGN};

/// The flags std installs its handler with. A handler missing either is not
/// std's; any flag beyond them is kept.
const STD_FLAGS: c_int = SA_SIGINFO | SA_ONSTACK;

/// The two signals a bad memory access raises.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FaultSignal {
    Segv,
    Bus,
}

/// How the process handles one signal: the parts of a `sigaction` that decide
/// whether the handler is std's.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Disposition {
    handler: usize,
    flags: c_int,
    /// The handler blocks no signals beyond its own.
    blocks_nothing_else: bool,
    /// The handler's code is in the same binary as this module, as std's is.
    in_this_binary: bool,
}

/// Why both handlers were left as they were.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LeftAlone {
    /// `sigaction` refused to report a disposition (its errno).
    Unreadable(FaultSignal, i32),
    /// The default action or an ignored signal: no handler to re-install.
    NoHandler(FaultSignal),
    /// SIGSEGV and SIGBUS go to different handlers.
    TwoHandlers,
    /// Installed without one of std's flags.
    OtherFlags(FaultSignal, c_int),
    /// Blocks more signals than std's handler does.
    BlocksMore(FaultSignal),
    /// The handler belongs to a library, not to this binary.
    ElsewhereInProcess,
}

/// What [`harden`] did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    LeftAlone(LeftAlone),
    /// Each signal's own result, an errno when the kernel refused it. One
    /// refusal does not undo the other: a handler left as it was is no worse
    /// off than before.
    Reinstalled {
        segv: Result<(), i32>,
        bus: Result<(), i32>,
    },
}

/// Whether `found` is std's handler, going by everything but its address.
fn check(signal: FaultSignal, found: Disposition) -> Result<(), LeftAlone> {
    if found.handler == SIG_DFL || found.handler == SIG_IGN {
        return Err(LeftAlone::NoHandler(signal));
    }
    if !found.in_this_binary {
        return Err(LeftAlone::ElsewhereInProcess);
    }
    if found.flags & STD_FLAGS != STD_FLAGS {
        return Err(LeftAlone::OtherFlags(signal, found.flags));
    }
    if !found.blocks_nothing_else {
        return Err(LeftAlone::BlocksMore(signal));
    }
    Ok(())
}

/// Read both dispositions and accept them only as std's pair.
fn std_handlers(
    read: impl Fn(FaultSignal) -> Result<Disposition, i32>,
) -> Result<(Disposition, Disposition), LeftAlone> {
    let read = |signal| read(signal).map_err(|errno| LeftAlone::Unreadable(signal, errno));
    let segv = read(FaultSignal::Segv)?;
    let bus = read(FaultSignal::Bus)?;
    check(FaultSignal::Segv, segv)?;
    check(FaultSignal::Bus, bus)?;
    if segv.handler != bus.handler {
        return Err(LeftAlone::TwoHandlers);
    }
    Ok((segv, bus))
}

/// The whole decision, over the two system calls it needs. Nothing is written
/// until both signals have been read and accepted.
fn harden_with(
    read: impl Fn(FaultSignal) -> Result<Disposition, i32>,
    write: impl Fn(FaultSignal, Disposition) -> Result<(), i32>,
) -> Outcome {
    let (segv, bus) = match std_handlers(read) {
        Ok(found) => found,
        Err(why) => return Outcome::LeftAlone(why),
    };
    let write = |signal, found: Disposition| {
        write(
            signal,
            Disposition {
                flags: found.flags | SA_NODEFER | SA_RESETHAND,
                ..found
            },
        )
    };
    Outcome::Reinstalled {
        segv: write(FaultSignal::Segv, segv),
        bus: write(FaultSignal::Bus, bus),
    }
}

/// Re-install std's SIGSEGV and SIGBUS handler so that a fault inside it ends
/// the process. The matching flags, masks, address and image are a heuristic:
/// a statically linked handler with the same signature would also match.
///
/// Call it before anything starts a thread: a fault on another thread between
/// the two writes would meet one old and one new handler.
#[cfg(target_os = "macos")]
pub fn harden() -> Outcome {
    harden_with(sys::read, sys::write)
}

/// Log what [`harden`] did, once a subscriber exists.
pub fn log_outcome(outcome: Outcome) {
    match outcome {
        Outcome::Reinstalled {
            segv: Ok(()),
            bus: Ok(()),
        } => tracing::info!("Fault signals: a fault inside the crash handler ends the app"),
        Outcome::Reinstalled { segv, bus } => tracing::warn!(
            ?segv,
            ?bus,
            "Fault signals: the crash handler could not be re-installed for both signals; \
             a fault inside it can hang the app"
        ),
        Outcome::LeftAlone(why) => tracing::warn!(
            ?why,
            "Fault signals: the installed crash handler is not the expected one and was left \
             alone; a fault inside it can hang the app"
        ),
    }
}

/// The system calls. The only `unsafe` in the module.
#[cfg(target_os = "macos")]
#[expect(
    unsafe_code,
    reason = "std has no safe API to read or change a signal's handler"
)]
mod sys {
    use super::{Disposition, FaultSignal};
    use libc::c_int;
    use std::mem::MaybeUninit;
    use std::ptr;

    fn number(signal: FaultSignal) -> c_int {
        match signal {
            FaultSignal::Segv => libc::SIGSEGV,
            FaultSignal::Bus => libc::SIGBUS,
        }
    }

    fn last_errno() -> i32 {
        std::io::Error::last_os_error().raw_os_error().unwrap_or(0)
    }

    /// Where the binary holding `address` is mapped, or `None` when no loaded
    /// binary holds it. Reads the loader's own records, so a stripped release
    /// build answers too.
    fn image_base(address: usize) -> Option<usize> {
        let mut info = MaybeUninit::<libc::Dl_info>::zeroed();
        // SAFETY: `dladdr` only looks `address` up, whatever it is, and `info`
        // is a valid out-parameter for the call.
        let found = unsafe { libc::dladdr(ptr::without_provenance(address), info.as_mut_ptr()) };
        if found == 0 {
            return None;
        }
        // SAFETY: zeroed is a valid `Dl_info` (null pointers), and `dladdr`
        // returned success, so it filled the fields in.
        let info = unsafe { info.assume_init() };
        Some(info.dli_fbase.addr())
    }

    pub(super) fn read(signal: FaultSignal) -> Result<Disposition, i32> {
        let mut current = MaybeUninit::<libc::sigaction>::zeroed();
        // SAFETY: a null new action only reads the current one into `current`,
        // which is a valid out-parameter for the call.
        let status = unsafe { libc::sigaction(number(signal), ptr::null(), current.as_mut_ptr()) };
        if status != 0 {
            return Err(last_errno());
        }
        // SAFETY: zeroed is a valid `sigaction` (integers), and the call
        // succeeded, so it filled the fields in.
        let current = unsafe { current.assume_init() };
        let this_function: fn(FaultSignal) -> Result<Disposition, i32> = read;
        let this_binary = image_base((this_function as *const ()).addr());
        Ok(Disposition {
            handler: current.sa_sigaction,
            flags: current.sa_flags,
            blocks_nothing_else: current.sa_mask == 0,
            in_this_binary: this_binary.is_some()
                && image_base(current.sa_sigaction) == this_binary,
        })
    }

    pub(super) fn write(signal: FaultSignal, wanted: Disposition) -> Result<(), i32> {
        let action = libc::sigaction {
            sa_sigaction: wanted.handler,
            // `wanted` came from a handler that blocks nothing else.
            sa_mask: 0,
            sa_flags: wanted.flags,
        };
        // SAFETY: the handler is the one already installed for this signal with
        // the same `SA_SIGINFO` calling convention, and it stays mapped for the
        // life of the process. A null old action discards the previous one.
        let status = unsafe { libc::sigaction(number(signal), &raw const action, ptr::null_mut()) };
        if status == 0 {
            Ok(())
        } else {
            Err(last_errno())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    const STD: Disposition = Disposition {
        handler: 0x1000,
        flags: STD_FLAGS,
        blocks_nothing_else: true,
        in_this_binary: true,
    };

    /// Run the decision over a pair of dispositions; the writes it asked for.
    fn run(
        segv: Result<Disposition, i32>,
        bus: Result<Disposition, i32>,
        write_result: impl Fn(FaultSignal) -> Result<(), i32>,
    ) -> (Outcome, Vec<(FaultSignal, Disposition)>) {
        let writes = RefCell::new(Vec::new());
        let outcome = harden_with(
            |signal| match signal {
                FaultSignal::Segv => segv,
                FaultSignal::Bus => bus,
            },
            |signal, wanted| {
                writes.borrow_mut().push((signal, wanted));
                write_result(signal)
            },
        );
        (outcome, writes.into_inner())
    }

    #[test]
    fn stds_pair_is_reinstalled_with_both_flags_added() {
        let (outcome, writes) = run(Ok(STD), Ok(STD), |_| Ok(()));
        assert_eq!(
            outcome,
            Outcome::Reinstalled {
                segv: Ok(()),
                bus: Ok(())
            }
        );
        let wanted = Disposition {
            flags: SA_SIGINFO | SA_ONSTACK | SA_NODEFER | SA_RESETHAND,
            ..STD
        };
        assert_eq!(
            writes,
            [(FaultSignal::Segv, wanted), (FaultSignal::Bus, wanted)]
        );
    }

    #[test]
    fn anything_unexpected_about_either_signal_changes_neither() {
        let with = |change: fn(&mut Disposition)| {
            let mut found = STD;
            change(&mut found);
            found
        };
        type Case = (Disposition, fn(FaultSignal) -> LeftAlone);
        let cases: [Case; 6] = [
            (with(|d| d.handler = SIG_DFL), LeftAlone::NoHandler),
            (with(|d| d.handler = SIG_IGN), LeftAlone::NoHandler),
            (with(|d| d.flags = SA_ONSTACK), |s| {
                LeftAlone::OtherFlags(s, SA_ONSTACK)
            }),
            (with(|d| d.flags = SA_SIGINFO), |s| {
                LeftAlone::OtherFlags(s, SA_SIGINFO)
            }),
            (
                with(|d| d.blocks_nothing_else = false),
                LeftAlone::BlocksMore,
            ),
            (with(|d| d.in_this_binary = false), |_| {
                LeftAlone::ElsewhereInProcess
            }),
        ];
        for (found, why) in cases {
            for (segv, bus, signal) in [
                (found, STD, FaultSignal::Segv),
                (STD, found, FaultSignal::Bus),
            ] {
                let (outcome, writes) = run(Ok(segv), Ok(bus), |_| Ok(()));
                assert_eq!(outcome, Outcome::LeftAlone(why(signal)));
                assert_eq!(writes, [], "{outcome:?} must not write");
            }
        }
    }

    #[test]
    fn flags_beyond_stds_are_kept() {
        let more = Disposition {
            flags: STD_FLAGS | libc::SA_RESTART,
            ..STD
        };
        let (_, writes) = run(Ok(more), Ok(more), |_| Ok(()));
        let wanted = more.flags | SA_NODEFER | SA_RESETHAND;
        assert_eq!(writes.len(), 2);
        assert!(writes.iter().all(|(_, d)| d.flags == wanted), "{writes:?}");
    }

    #[test]
    fn two_different_handlers_are_left_alone() {
        let other = Disposition {
            handler: 0x2000,
            ..STD
        };
        let (outcome, writes) = run(Ok(STD), Ok(other), |_| Ok(()));
        assert_eq!(outcome, Outcome::LeftAlone(LeftAlone::TwoHandlers));
        assert_eq!(writes, []);
    }

    #[test]
    fn a_signal_that_cannot_be_read_stops_before_any_write() {
        for (segv, bus, signal) in [
            (Err(22), Ok(STD), FaultSignal::Segv),
            (Ok(STD), Err(22), FaultSignal::Bus),
        ] {
            let (outcome, writes) = run(segv, bus, |_| Ok(()));
            assert_eq!(
                outcome,
                Outcome::LeftAlone(LeftAlone::Unreadable(signal, 22))
            );
            assert_eq!(writes, []);
        }
    }

    #[test]
    fn one_refused_write_is_reported_and_the_other_still_happens() {
        let (outcome, writes) = run(Ok(STD), Ok(STD), |signal| match signal {
            FaultSignal::Segv => Err(1),
            FaultSignal::Bus => Ok(()),
        });
        assert_eq!(
            outcome,
            Outcome::Reinstalled {
                segv: Err(1),
                bus: Ok(())
            }
        );
        assert_eq!(writes.len(), 2);
    }
}
