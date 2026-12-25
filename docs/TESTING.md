# Testing Guide

How the test tiers relate, which one a given test belongs in, and the contract a
UI component has to satisfy to be testable at all.

**Looking for a command or a pattern?** See
[Testing Recipes](testing-recipes.md) - exact commands per tier, per-framework
patterns, mock/fixture conventions, and the known traps.

A feature is not complete until it has coverage at the right tier. Picking the
wrong tier is the most common source of rework here, so start with the tier
model below.

## The tiers

| Tier | Framework | Environment | Covers | Speed |
|------|-----------|-------------|--------|-------|
| Unit (logic) | Vitest | `node` | Stores, utils, selectors (`*.test.ts`) | Milliseconds |
| Component | Vitest + Testing Library | `jsdom` | Render a React component, assert handlers/wiring (`*.test.tsx`) | Milliseconds |
| Playwright E2E | Playwright | Chromium, **mocked IPC** | UI flows across views (`e2e-playwright/`) | Seconds per test; full suite ~15 min |
| Backend | Rust `#[test]` | native | Rust logic, and the **real** file I/O / persistence paths (`src-tauri/src/` + `src-tauri/crates/*/src/`) | Fast |
| Agent harness | MCP + webdriverio + tauri-driver | **real Tauri app** | Journeys (release golden flows), stress scenarios, fuzz tiers, LLM-agent exploration, bug repro (`e2e/agent/`, on-demand) - see [Agent Harness](agent-harness.md) | Slow |

### The axis that actually matters: mocked IPC vs. real backend

Every *frontend* tier - Vitest unit, Vitest component, and all of Playwright -
mocks the Tauri backend. Nothing they assert proves a file was written, a
project was reopened, or a parser accepted a byte.

The real backend is covered by the **Rust tests**, which run in CI against real
`TempDir` files and need no display and no Tauri build. The command-layer tests
in `src-tauri/src/commands/command_tests.rs` are where the save/import
persistence pipeline is pinned.

One thing drives the real webview *and* the real backend together: the agent
harness (webdriverio underneath, see [agent-harness.md](agent-harness.md)). It
runs in no automated merge gate - journeys run per release candidate
([docs/uat](uat/ledger.md)) and on demand. Do not rely on it to catch anything
a PR gate should.

**Consequence:** if your change can fail on disk, in a parser, or across an app
restart, a Playwright test cannot cover it. Write a Rust test.

### Choosing a tier

| What you changed | Where the test goes |
|------------------|---------------------|
| Frontend logic (store, util, selector) | Vitest unit test (`*.test.ts`) |
| New UI component or dialog | Component test (`*.test.tsx`) for render + handler wiring, **plus** a Playwright spec for the flow that reaches it |
| A behavior that spans views, panels, or the map | Playwright spec |
| New Tauri IPC command | Rust unit tests for the logic, **plus** a mock handler in `e2e-playwright/mocks/tauri-ipc.ts` (a vitest tripwire fails until you add one - see recipes) |
| Backend logic (parser, model, solver) | Rust unit tests |
| A survey operation or derived view (`models::survey`) | Rust test in `stalagmight-models` beside the operation, plus a case in its property test when it is a new kind of edit |
| The `.stalx` format, or how an old file converts | Rust test in `stalagmight-persistence` (`stalx_v2/`, `migrate/`) |
| Anything touching disk, persistence, or app restart | Rust command-layer test - no frontend tier can see it |
| A user-visible behaviour change of the core | Rust test; declare it (plan Status, CHANGELOG). The characterisation dump shows what changed when run on demand before and after (not a CI gate) |
| Bug fix | Regression test at the **lowest** tier that can catch it. Prefer unit/component over E2E |

Component-local behavior ("clicking X calls Y", "dialog renders Z in state W")
belongs in a component test, not a Playwright spec: it runs in milliseconds
instead of seconds, and it fails with a stack trace instead of a screenshot.
Reach for Playwright when the assertion needs the real router, the real map, or
two panels talking to each other.

### The backend tiers of the survey

The station-graph redesign put the survey, its file and its history in layers,
each tested on its own and against the one below it:

| Layer | Where | What its tests hold it to |
|---|---|---|
| Model (`models::survey`) | `crates/models/src/survey/*_tests.rs`, `edit/`, `changeset/` | `validate()` after every operation; refusals change nothing; seeds replay bit for bit; undo and redo exact to the bit; derived views deterministic under reordering |
| File (`persistence::stalx_v2`) | `crates/persistence/src/persistence/stalx_v2/format_v2_*_tests.rs`, `decode_fuzz_tests.rs` | byte fixpoint, canonical form, versioning and `requires` gating, unknown content, hostile input, limits, crash timing |
| Migration (`persistence::migrate`) | `crates/persistence/src/persistence/migrate/` | every old file converts to what the frozen 0.6.0 reader (`crates/legacy`) showed, within the declared classes; the wire payloads match 0.6.0's |
| App core (`AppState`) | `crates/core/src/core/state/*_tests.rs` | the pipeline, every command family and recipe, open and save, SpeleoDB, recovery; the undo, metamorphic, format, crash, adversarial, concurrency and saving fuzzers |
| Behaviour as a whole | `characterization_dump_tests.rs` (the K goldens) | 18 scenarios. In CI: each step succeeds or is refused as scripted, nothing panics, and a full undo/redo round trip comes back identical. The dump's contents are compared only on demand (once with 0.6.0's, plan C18); 0.6.0 parity in CI rests on the migration and wire-equivalence suites and the frozen-model cross-checks |

Tests never read or commit a project file they did not write: surveys are built
with the model's API or through `AppState` commands and saved into a `TempDir`;
an old-format file is written at run time with the frozen 0.6.0 save (the legacy
crate's `writer` feature) or copied from the tracked `e2e/fixtures/`. The
commands and knobs for each gate are in
[Testing Recipes](testing-recipes.md#the-rust-fuzz-and-property-gates).

## Smoke vs. full (Playwright only)

The Playwright suite is split so timing-sensitive specs cannot block everyday
work:

| Tier | What | When it runs |
|------|------|--------------|
| **Smoke** | tests tagged `@smoke` (count them with `--grep @smoke`) | `e2e-smoke.yml`, on every PR/push its `paths-ignore` does not skip |
| **Full** | the entire Playwright suite | `nightly-e2e.yml`, 07:00 UTC daily, skipped when nothing merged in the last 2 days; upstream repo only (it needs the self-hosted runner - on a fork, run `pnpm test:ui` locally) |

- **Tag `@smoke` only if the test covers a critical path *and* is reliable.**
  Append the tag to the test title: `test('does X @smoke', ...)`. Selection is
  `playwright test --grep @smoke`; the convention here is to tag individual
  tests, not `describe` blocks, so the tagged set stays explicit.
- A valuable but timing-sensitive test stays **untagged**. It still runs
  nightly.
- **Do not sleep.** A hard `page.waitForTimeout()` is the single biggest flake
  source. Use the shared waiters in `e2e-playwright/helpers/app.ts`, or
  web-first assertions / `expect.poll`.
- Retries are configured in `playwright.config.ts` (2 in CI, 1 locally), so one
  blip does not abort a push. `PW_RETRIES=0` to fail fast while hunting a flake.

The agent harness is **on-demand plus per-RC** and is in no gated tier above.
The retired WDIO suite's residual coverage lives in the journeys
(`pnpm agent:journeys`) and the `fractal-stress` scenario (#549).

## What CI gates

The authoritative list of commands to run before pushing is the **Pre-Push
Checklist in [`CLAUDE.md`](../CLAUDE.md)** - it is kept in sync with the
workflows, and is not repeated here.

Three workflows gate `master` (and `release/**`):

- **`ci.yml` (`check`)** - the Rust and TypeScript gate: `cargo fmt --check`
  (root package + every workspace member), `tsc`, `lint:test-ids`, the
  agent-harness typecheck, `./scripts/test-release.sh`, the Rust/TS file-size
  ratchets and read-only-gating tripwire (each running its own `:test` fixture
  first), the Vitest suite, `cargo test --workspace --features telemetry`, a
  cleanliness check that `src-tauri/bindings/` matches the generated `ts-rs`
  output (no modified or untracked files), `--locked` tests for both excluded
  vendored crates (`compass_data` and `igrf`), `cargo clippy --workspace` at
  deny level, a release-profile `cargo check`, and `cargo package --no-verify`
  for `stalx-reader` and its internal crates. (Note: `ci.yml` still contains a
  `Bundled SQLite compile options` step targeting the removed
  `persistence::sqlite` module, so that exact filter currently matches 0 tests
  until the test is restored, #889.)
- **`e2e-smoke.yml` (`smoke`)** - in order: `pnpm lint:e2e-parallel` (the
  Playwright parallel-safety scanner), `pnpm typecheck:playwright`,
  `pnpm test:mock-contract`, `pnpm lint:pw-timing:test`, then the `@smoke`
  subset, Chromium-only against a built bundle served by `vite preview`. All
  four checks run before the browser install, so a cheap failure never pays for
  Chromium. Any of the five can fail the job. The typecheck and mock-contract
  steps live here rather than in `check` because `check` path-ignores
  `e2e-playwright/**` - the very changes they guard.
- **`leak-scan.yml`** - `lint:private-leaks` + `lint:no-em-dash` over the whole
  tracked tree, `lint:third-party` (`THIRD-PARTY-LICENSES.md` against the
  hashes of the two lockfiles, the generator and its cargo-about config),
  `lint:updater-pubkey` (updater public-key/endpoint guard), and
  `gen:updater-manifest:test` (updater manifest generator fixtures), with every
  guard running its `:test` fixture suite first. It is
  the one workflow with **no** `paths-ignore`, because `check` and `smoke` both
  skip `**/*.md` and `docs/**` - exactly where a leak, a Unicode dash or a stale
  attribution bundle lands.

`check` and `smoke` use blocklist-style `paths-ignore`, so a new or unlisted path
defaults to *running*. Two edges are load-bearing and must not be widened:

- `check` must **not** ignore all of `e2e/**`. Rust tests read
  `e2e/fixtures/*.dmp`, so a fixture edit has to run `check`.
- `check` must **not** ignore `e2e/agent/**`. `pnpm typecheck:agent` is the
  harness's only automated gate.

The full Playwright suite runs nightly, not on every change.

## Test conventions

- **Name the behavior, not the number.** `should display error when project name
  is empty`, not `test1`.
- **Each test sets up its own state** and depends on no other test. Playwright
  runs `fullyParallel` at multiple workers; a spec that leaks shared state (its
  own server, a fixed-path disk write, forced serial mode) fails
  `pnpm lint:e2e-parallel`. See the recipes for the full rule set.
- **Assert something specific.** `await expect(page.locator('h1')).toHaveText('Stalagmight')`,
  not `expect(true).toBeTruthy()`.
- **Wait for a condition, never for a duration.**
- **Put context in the assertion** so a failure message is readable on its own.

## UI component testability requirements

Tests locate elements through `data-testid` and ARIA. A component that ships
without them is untestable at the E2E tier, so these are requirements, not
suggestions.

### Checklist for a new component

- [ ] Dialogs have `role="dialog"` and `aria-modal="true"`
- [ ] Dialog titles have an `id` referenced by the dialog's `aria-labelledby`
- [ ] Every interactive control has a stable, unique `data-testid`
- [ ] Controls rendered in a loop include a stable item key in the test ID
- [ ] Icon-only buttons have `aria-label`

`pnpm lint:test-ids:test && pnpm lint:test-ids` gates the statically provable
parts of these requirements. The scanner rejects interactive JSX without a test
ID, duplicate literal sibling IDs, and literal IDs inside `map`, `flatMap`, and
`Array.from` render callbacks. Dynamic expressions and helper-component reuse
still require review because static analysis cannot prove their runtime identity.

### Dialogs (mandatory shape)

```tsx
<div
  role="dialog"
  aria-modal="true"
  aria-labelledby="dialog-title-id"
  data-testid="example-dialog"
>
  <h2 id="dialog-title-id">Dialog Title</h2>
</div>
```

`data-testid` is what E2E targets; the ARIA attributes are what screen readers
and the focus trap need. Both are required.

### `data-testid` naming

| Element type | Convention | Example |
|--------------|------------|---------|
| Main views | `<view>-view` | `global-view` |
| Buttons | `<action>-button` | `new-project-button` |
| Dialogs | `<name>-dialog` | `new-project-dialog` |
| Form inputs | `<field>-input` | `project-name-input` |
| Statistics | `stats-<metric>` | `stats-total-length` |
| Detail panel links | `<type>-<lineId>-<position>-link` | `station-2-5-link`, `shot-2-3-link` |
| Line links | `line-<lineId>-link` | `line-2-link` |
| Center-map buttons | `center-<type>-button` | `center-station-button` |
| Detail views | `<type>-detail` | `station-detail`, `line-detail` |

Keep an id stable once a test uses it. Renaming one is a breaking change to the
suite.

### ARIA

| Attribute | Use for |
|-----------|---------|
| `role="dialog"` | Modal dialogs (required) |
| `aria-modal="true"` | Dialogs that block interaction |
| `aria-labelledby` | Connecting a dialog to its title |
| `aria-label` | Icon-only buttons, and any container whose meaning is visual (stats, links, center buttons) |
| `aria-expanded` | Collapsible panels |
| `aria-disabled="true"` | A control that renders but cannot be activated (e.g. a link to a missing target) |

Containers whose meaning is carried by layout - stats blocks, detail-panel
links, center buttons - carry a descriptive `aria-label` spelling out the value
("Center map on station 2:5"). Tests read those labels, so they double as a
stable assertion surface.

### Selector priority

1. `data-testid` - most reliable
2. `role` + `aria-*`
3. Semantic elements (`button:has-text("New Project")`)
4. CSS classes - least reliable, avoid

## Coverage

Every tier can be instrumented, and the raw output merges into one report under
`docs/coverage/` (gitignored). The commands are in the
[recipes](testing-recipes.md#coverage).
