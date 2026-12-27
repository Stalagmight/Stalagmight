# macOS crash-handler hardening

`src-tauri/src/fault_signals.rs`, called as the first statement of `run()` on macOS.
It turns one kind of permanent hang into an ordinary crash.

## The hang

Rust std installs a handler for SIGSEGV and SIGBUS before `main`, to print "thread ... has
overflowed its stack". While that handler runs, its signal is blocked. If the handler
itself faults, the same signal is raised while blocked, and the kernels differ:

- Linux resets the signal to its default action and kills the process.
- macOS marks the signal pending, reports success and re-runs the faulting instruction,
  which faults again. The thread loops at 100% CPU: a beachball, a force-quit, and no
  crash report.

The handler faults on its first instruction when the page holding it cannot be read, which
happens when the volume the app runs from goes away: running Stalagmight straight from the
mounted `.dmg` and ejecting the image by force is the reproduced case. Being in memory
already does not help, because a forced detach drops the pages, and macOS refuses to lock
an app's own code in memory (`mlock` fails with `EPERM`).

## The fix

`harden()` re-installs the same handler with two more flags:

| Flag | Effect | Alone |
|---|---|---|
| `SA_RESETHAND` | the kernel restores the default action as it enters the handler | the signal is still blocked, so a second fault still loops |
| `SA_NODEFER` | the signal is not blocked while the handler runs | a second fault enters the handler again until the signal stack is used up, and the crash is reported as an unrelated SIGILL |

With both, a fault inside the handler takes the default action: the process dies of SIGBUS
or SIGSEGV. A stack overflow is still reported as before, because the handler runs normally
then. The app cannot be kept alive in this state, since its own code is gone; unsaved work
is lost either way.

`harden()` recognizes std's handler by its startup configuration. Both signals must have
the same handler address in our executable, both of std's flags and empty masks.
`dladdr` checks the image even in a stripped build. This is a heuristic. A statically
linked replacement with the same configuration could match, which is why the check runs
before Tauri starts. A mismatch leaves both alone and logs a warning. If the kernel refuses one of
the two writes, the other still stands, and that is a warning too. The result is logged once
logging runs, as a line starting `Fault signals:`.

Windows has no such signals, and Linux does not loop.

## Testing

- The decision (what is accepted, what is written, one refused write) is a pure function
  with unit tests that run on Linux and macOS.
- `src-tauri/tests/macos_fault_signals.rs` crashes real child processes on macOS and checks
  how each one ended. It has its own `main` (`harness = false`), because libtest runs tests
  on spawned threads and one case overflows the main thread's stack. One case starts the
  app itself and waits for its `Fault signals:` line, so `run()` cannot lose the call
  unnoticed. The macOS CI job runs it through `scripts/test-rust-ci.sh focused`.

  ```bash
  TELEMETRY_ENDPOINT=http://localhost/dummy cargo test --manifest-path src-tauri/Cargo.toml \
    --workspace --features telemetry --test macos_fault_signals
  ```

- Run the crash tests from a shell without an `EXIT` trap. On macOS, Bash installs
  handlers for terminating signals when it sets this trap. Across exec the handlers
  reset but their masks can survive. Rust std queries each disposition and reuses
  its mask. On the hosted Mac both masks were `0x63807efb` with the trap and zero
  without it. The focused script sets its cleanup trap only in the log reader.
  A launch with any nonempty handler mask still gets `BlocksMore` and no changes,
  because those bits can explicitly block a second fault despite `SA_NODEFER`.
- **Never check `SA_RESETHAND` by reading it back.** macOS reports `SA_NODEFER` from
  `sigaction` but leaves `SA_RESETHAND` out, so a correct install looks wrong. Only how a
  process ends is proof.
