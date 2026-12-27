//! What a fault does to the process once `fault_signals::harden` has run, on a
//! real macOS kernel.
//!
//! Each case crashes a child: this binary runs itself again with [`CASE_ENV`]
//! set, and the parent judges how the child ended. The kernel never reports
//! `SA_RESETHAND` back, so how the child ends is the only proof there is.
//! Without libtest, because libtest runs tests on spawned threads and one case
//! has to overflow the main thread's stack.
//!
//! The last case starts the app itself, to prove that it makes the call.

fn main() {
    #[cfg(target_os = "macos")]
    macos::main();
}

#[cfg(target_os = "macos")]
#[expect(
    unsafe_code,
    clippy::expect_used,
    clippy::print_stdout,
    reason = "the cases crash on purpose, and the parent is a small test runner"
)]
mod macos {
    use std::io::{BufRead, BufReader};
    use std::os::unix::process::ExitStatusExt;
    use std::process::{Command, ExitStatus, Stdio};
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    use stalagmight_lib::fault_signals::{harden, FaultSignal, LeftAlone, Outcome};

    const CASE_ENV: &str = "STALAGMIGHT_FAULT_CASE";

    /// A child that loops never ends, so this only has to be longer than a slow
    /// runner needs to write a crash report.
    const DEADLINE: Duration = Duration::from_mins(1);

    struct Case {
        name: &'static str,
        /// Runs in the child, on its main thread, and must not return.
        crash: fn(),
        /// Judges how the child ended, from its status and stderr.
        expect: fn(ExitStatus, &str) -> Result<(), String>,
    }

    const CASES: [Case; 6] = [
        Case {
            name: "a_plain_bad_write_still_ends_in_sigsegv",
            crash: || {
                harden_as_the_app_does();
                write_to_null();
            },
            expect: |status, _| died_of(status, libc::SIGSEGV),
        },
        Case {
            name: "a_fault_the_handler_cannot_run_for_ends_the_process",
            crash: fault_with_an_unreadable_handler,
            expect: |status, _| died_of(status, libc::SIGBUS),
        },
        Case {
            name: "a_main_thread_stack_overflow_is_still_reported",
            crash: || {
                harden_as_the_app_does();
                overflow(0);
            },
            expect: |status, stderr| reported_overflow(status, stderr, "main"),
        },
        Case {
            name: "a_worker_thread_stack_overflow_is_still_reported",
            crash: || {
                harden_as_the_app_does();
                let worker = std::thread::Builder::new().name("worker".into());
                let running = worker.spawn(|| overflow(0)).expect("spawn the worker");
                let _ = running.join();
            },
            expect: |status, stderr| reported_overflow(status, stderr, "worker"),
        },
        Case {
            name: "a_library_handler_is_left_alone",
            crash: keep_a_library_handler,
            // The library handler is `_exit`, which gets the signal's number.
            expect: |status, _| match status.code() {
                Some(libc::SIGSEGV) => Ok(()),
                _ => Err(format!("the library handler did not run: {status}")),
            },
        },
        Case {
            name: "a_handler_that_blocks_other_signals_is_left_alone",
            crash: keep_a_handler_with_a_mask,
            expect: |status, _| died_of(status, libc::SIGSEGV),
        },
    ];

    pub(super) fn main() {
        if let Ok(name) = std::env::var(CASE_ENV) {
            let case = CASES.iter().find(|case| case.name == name);
            (case.expect("a known case").crash)();
            // Not a signal and not a code any case expects.
            std::process::exit(99);
        }
        if !parent() {
            std::process::exit(1);
        }
    }

    /// The part of libtest's command line that cargo, nextest and
    /// `scripts/test-rust-ci.sh` use: name filters, `--skip` and `--list`.
    /// Returns whether every selected case passed.
    fn parent() -> bool {
        let mut filters = Vec::new();
        let mut skips = Vec::new();
        let mut args = std::env::args().skip(1);
        let (mut list, mut ignored) = (false, false);
        while let Some(arg) = args.next() {
            match arg.as_str() {
                "--list" => list = true,
                "--ignored" => ignored = true,
                "--skip" => skips.extend(args.next()),
                "--format" | "--color" | "--test-threads" => drop(args.next()),
                flag if flag.starts_with('-') => {}
                _ => filters.push(arg),
            }
        }
        let selected = |name: &str| {
            !ignored
                && (filters.is_empty() || filters.iter().any(|f| name.contains(f.as_str())))
                && !skips.iter().any(|s| name.contains(s.as_str()))
        };
        let mut passed = true;
        let mut test = |name: &str, run: &dyn Fn() -> Result<String, String>| {
            if !selected(name) {
                return;
            }
            if list {
                println!("{name}: test");
                return;
            }
            match run() {
                Ok(how) => println!("test {name} ... ok ({how})"),
                Err(why) => {
                    passed = false;
                    println!("test {name} ... FAILED\n{why}");
                }
            }
        };
        for case in &CASES {
            test(case.name, &|| run(case));
        }
        test(
            "the_app_hardens_its_handler_as_it_starts",
            &app_hardens_on_start,
        );
        passed
    }

    /// Run one case in a child and judge it. `Ok` says how the child ended.
    fn run(case: &Case) -> Result<String, String> {
        let started = Instant::now();
        let Some((status, stderr)) = crash_child(case.name) else {
            return Err(format!(
                "still running after {}s: the fault loops instead of ending the process",
                DEADLINE.as_secs()
            ));
        };
        (case.expect)(status, &stderr)
            .map(|()| format!("{status}, {:.1}s", started.elapsed().as_secs_f32()))
            .map_err(|why| format!("{why}\n--- child stderr ---\n{stderr}"))
    }

    /// How the child for `name` ended and what it wrote to stderr, or `None`
    /// when it was still running at the deadline.
    fn crash_child(name: &str) -> Option<(ExitStatus, String)> {
        let started = Instant::now();
        let mut child = Command::new(std::env::current_exe().expect("this binary's path"))
            .env(CASE_ENV, name)
            .stderr(Stdio::piped())
            .spawn()
            .expect("start the child");
        while child.try_wait().expect("poll the child").is_none() {
            if started.elapsed() > DEADLINE {
                child.kill().expect("kill the looping child");
                child.wait().expect("reap the looping child");
                return None;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        let ended = child.wait_with_output().expect("collect the child");
        let stderr = String::from_utf8_lossy(&ended.stderr).into_owned();
        Some((ended.status, stderr))
    }

    /// Start the real app in an empty home folder and wait for the line it logs
    /// about its handler, which comes before it opens a window.
    fn app_hardens_on_start() -> Result<String, String> {
        let home = tempfile::tempdir().map_err(|e| e.to_string())?;
        let mut app = Command::new(env!("CARGO_BIN_EXE_stalagmight"))
            .env("HOME", home.path())
            .env_remove("RUST_LOG")
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| e.to_string())?;
        let stderr = app.stderr.take().ok_or("no stderr")?;
        let (send, lines) = mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                if line.contains("Fault signals:") && send.send(line).is_err() {
                    return;
                }
            }
        });
        let line = lines.recv_timeout(DEADLINE);
        // Its home folder is thrown away with it.
        app.kill().map_err(|e| e.to_string())?;
        app.wait().map_err(|e| e.to_string())?;
        match line {
            Ok(line) if line.contains("ends the app") => Ok("logged".to_owned()),
            Ok(line) => Err(format!("the app did not harden its handler: {line}")),
            Err(_) => Err("the app never said what it did about its handler".to_owned()),
        }
    }

    fn died_of(status: ExitStatus, signal: i32) -> Result<(), String> {
        if status.signal() == Some(signal) {
            Ok(())
        } else {
            Err(format!("expected signal {signal}, got: {status}"))
        }
    }

    fn reported_overflow(status: ExitStatus, stderr: &str, thread: &str) -> Result<(), String> {
        died_of(status, libc::SIGABRT)?;
        let named = stderr.contains(&format!("thread '{thread}'"));
        if named && stderr.contains("has overflowed its stack") {
            Ok(())
        } else {
            Err(format!("no overflow message for thread '{thread}'"))
        }
    }

    fn harden_as_the_app_does() {
        let outcome = harden();
        let both = Outcome::Reinstalled {
            segv: Ok(()),
            bus: Ok(()),
        };
        assert_eq!(
            outcome,
            both,
            "std's handler must be recognised (sa_mask: SIGSEGV={:#x}, SIGBUS={:#x})",
            installed(libc::SIGSEGV).sa_mask,
            installed(libc::SIGBUS).sa_mask,
        );
    }

    #[inline(never)]
    fn write_to_null() {
        // SAFETY: address zero is unmapped on macOS. A single store in this
        // disposable child faults without touching Rust memory. The instruction
        // changes neither the stack nor flags. A Rust volatile store, in
        // contrast, requires that the access cannot trap.
        unsafe {
            #[cfg(target_arch = "aarch64")]
            std::arch::asm!("str xzr, [{addr}]", addr = in(reg) 0usize, options(nostack, preserves_flags));
            #[cfg(target_arch = "x86_64")]
            std::arch::asm!("mov byte ptr [{addr}], 0", addr = in(reg) 0usize, options(nostack, preserves_flags));
        }
    }

    #[inline(never)]
    fn overflow(depth: u64) -> u64 {
        let frame = std::hint::black_box([depth; 64]);
        if depth == u64::MAX {
            return 0;
        }
        overflow(depth + 1).wrapping_add(frame[1])
    }

    fn installed(signal: i32) -> libc::sigaction {
        // SAFETY: zeroed is a valid `sigaction`, and a null new action only
        // reads the current one into it.
        unsafe {
            let mut current = std::mem::zeroed();
            assert_eq!(
                libc::sigaction(signal, std::ptr::null(), &raw mut current),
                0
            );
            current
        }
    }

    fn install(signal: i32, action: &libc::sigaction) {
        // SAFETY: every caller passes a handler that is valid for the process's
        // life, with flags that match its calling convention.
        let status = unsafe { libc::sigaction(signal, action, std::ptr::null_mut()) };
        assert_eq!(status, 0, "sigaction({signal})");
    }

    /// Stand in for an unreadable app binary: the handler's own page loses its
    /// execute permission, so the kernel cannot run the handler's first
    /// instruction. That is the same fetch failure a detached disk image causes.
    fn fault_with_an_unreadable_handler() {
        harden_as_the_app_does();
        let page = usize::try_from(
            // SAFETY: `sysconf` has no preconditions.
            unsafe { libc::sysconf(libc::_SC_PAGESIZE) },
        )
        .expect("page size");
        let page_of = |address: usize| address & !(page - 1);
        let handler_page = page_of(installed(libc::SIGSEGV).sa_sigaction);
        // The fault has to come from code that can still run, or the test would
        // not reach the handler through an ordinary bad access.
        let fault: fn() = write_to_null;
        let here: fn() = fault_with_an_unreadable_handler;
        for code in [fault, here] {
            assert_ne!(
                page_of((code as *const ()).addr()),
                handler_page,
                "the linker put the handler beside the test's own code; move one of them"
            );
        }
        // SAFETY: one page of this binary's own code, which nothing but the
        // handler runs from here on.
        let status = unsafe {
            libc::mprotect(
                std::ptr::without_provenance_mut(handler_page),
                page,
                libc::PROT_READ,
            )
        };
        assert_eq!(status, 0, "mprotect the handler's page");
        write_to_null();
    }

    /// Both dispositions, as far as the kernel reports them, before and after.
    fn assert_untouched(before: [libc::sigaction; 2]) {
        for (signal, before) in [libc::SIGSEGV, libc::SIGBUS].into_iter().zip(before) {
            let after = installed(signal);
            assert_eq!(after.sa_sigaction, before.sa_sigaction);
            assert_eq!(after.sa_flags, before.sa_flags);
            assert_eq!(after.sa_mask, before.sa_mask);
        }
    }

    fn keep_a_library_handler() {
        let exit: unsafe extern "C" fn(i32) -> ! = libc::_exit;
        let action = libc::sigaction {
            sa_sigaction: (exit as *const ()).addr(),
            sa_mask: 0,
            // _exit accepts the signal number only. harden checks the image
            // before flags, so this still exercises the library guard.
            sa_flags: libc::SA_ONSTACK,
        };
        install(libc::SIGSEGV, &action);
        install(libc::SIGBUS, &action);
        let before = [installed(libc::SIGSEGV), installed(libc::SIGBUS)];
        assert_eq!(harden(), Outcome::LeftAlone(LeftAlone::ElsewhereInProcess));
        assert_untouched(before);
        write_to_null();
    }

    fn keep_a_handler_with_a_mask() {
        let mut bus = installed(libc::SIGBUS);
        bus.sa_mask = 1 << (libc::SIGTERM - 1);
        install(libc::SIGBUS, &bus);
        let before = [installed(libc::SIGSEGV), installed(libc::SIGBUS)];
        assert_eq!(
            harden(),
            Outcome::LeftAlone(LeftAlone::BlocksMore(FaultSignal::Bus))
        );
        assert_untouched(before);
        write_to_null();
    }
}
