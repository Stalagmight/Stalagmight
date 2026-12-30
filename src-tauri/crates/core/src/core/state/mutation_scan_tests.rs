//! Which public methods of the `state` module can change the open survey, read
//! from what their code does (#275).
//!
//! The list this backs, `misc_state_tests::MUTATION_ENTRYPOINTS`, is what the
//! read-only tests run. A method that is missing from it is a method nobody
//! checked against a read-only project, and a scan of names alone only finds the
//! ones that happen to be called `execute_*`.
//!
//! What counts as a write is short, because the module keeps it so:
//! - `mark_dirty`, which every change of the open file goes through;
//! - a mutable hold on the project slot (`self.project.lock()` bound `mut`, or
//!   taken, replaced or assigned in place). The field is visible in this module
//!   and its parent only, so no other code can get a `&mut Project` of it.
//!
//! What counts as admission is `edit_admission`: a call of `begin_edit`,
//! `admit_edit` or `begin_ignore`, or an `EditPermit` argument. Only code AFTER
//! the call is admitted: a write above it is a write without a gate.
//!
//! Calls inside the module are followed, so a public method that writes through
//! private helpers is found too. The scan reads tokens, not types. It follows
//! `self.x(..)`, `state.x(..)`, `Self::x`, `AppState::x` and plain function
//! calls. It takes the code in the order it is written, so an admission inside
//! one branch also covers the code below that branch.

use std::collections::{BTreeSet, HashMap};
use std::path::Path;

use super::misc_state_tests::MUTATION_ENTRYPOINTS;

/// Public methods that change the open project WITHOUT an edit admission, on
/// purpose. None of them edits the survey: each opens, saves or closes a whole
/// project, or is the raw half of a gated method.
const NOT_AN_EDIT: &[(&str, &str)] = &[
    // The lifecycle: another project takes the slot, or it empties.
    ("execute", "its create, open, save and close commands"),
    ("do_create_project_full", "create"),
    ("do_load_project_full", "open"),
    ("do_load_project_full_binary", "open"),
    ("do_reload_project_full", "open again from disk"),
    ("do_reload_project_full_binary", "open again from disk"),
    ("save_project_overwriting", "save"),
    ("delete_project", "closes the project whose file it deletes"),
    // SpeleoDB: the open copy is replaced by a server revision, or closed.
    ("speleodb_open_project", "open"),
    ("speleodb_open_project_discarding_local", "open"),
    ("speleodb_start_editing", "takes the newest revision first"),
    (
        "speleodb_start_editing_after_open",
        "takes the newest revision first",
    ),
    ("speleodb_take_remote", "takes the newest revision"),
    ("speleodb_reload", "takes the newest revision"),
    ("speleodb_restore_revision", "takes a chosen revision"),
    ("speleodb_discard_changes", "goes back to the server's copy"),
    ("speleodb_close_releasing_lock", "close"),
    ("speleodb_close_discarding_local", "close"),
    ("speleodb_discard_cached_copy", "closes the copy it deletes"),
    ("speleodb_remove_cached_copy", "closes the copy it deletes"),
    ("speleodb_purge_cached_copies", "closes the copy it deletes"),
    (
        "speleodb_remove_detached_copy",
        "closes the copy it deletes",
    ),
    // SpeleoDB: an upload saves first.
    ("speleodb_publish", "save, then upload"),
    ("speleodb_push_only_acknowledged", "save, then upload"),
    ("speleodb_done_acknowledged", "save, then upload"),
    // The raw halves of `*_resolved_warning_gated`, which the app calls.
    ("save_resolved_warning", "raw half of the gated method"),
    ("delete_resolved_warning", "raw half of the gated method"),
];

/// Entry points in the list that only test builds have. The read-only tests
/// still run them, but there is no production code for this scan to read.
const TEST_ONLY: &[&str] = &["speleodb_set_undo_mode"];

/// The calls that admit an edit (`edit_admission`).
const ADMISSIONS: &[&str] = &["begin_edit", "admit_edit", "begin_ignore"];

// ---------------------------------------------------------------------------
// Reading the source
// ---------------------------------------------------------------------------

/// A function of the production code: what the scan needs of it.
struct Function {
    file: String,
    name: String,
    /// `pub` with no restriction: the app crate can call it.
    public: bool,
    /// It takes `self`.
    method: bool,
    /// It takes an `EditPermit`: its caller was admitted.
    permit: bool,
    body: Vec<String>,
}

/// `src` as identifiers and single characters. Comments go; a string or a
/// character becomes `""`, so nothing written inside one is read as code.
fn tokens(src: &str) -> Vec<String> {
    let c: Vec<char> = src.chars().collect();
    let at = |i: usize| c.get(i).copied().unwrap_or('\0');
    let word = |ch: char| ch.is_alphanumeric() || ch == '_';
    let mut out = Vec::new();
    let mut i = 0;
    while i < c.len() {
        let ch = at(i);
        if ch.is_whitespace() {
            i += 1;
        } else if ch == '/' && at(i + 1) == '/' {
            while i < c.len() && at(i) != '\n' {
                i += 1;
            }
        } else if ch == '/' && at(i + 1) == '*' {
            // Block comments nest in Rust.
            let mut depth = 0_usize;
            loop {
                if at(i) == '/' && at(i + 1) == '*' {
                    depth += 1;
                    i += 2;
                } else if at(i) == '*' && at(i + 1) == '/' {
                    depth -= 1;
                    i += 2;
                } else {
                    i += 1;
                }
                if depth == 0 || i >= c.len() {
                    break;
                }
            }
        } else if ch == '"' {
            i = after_string(&c, i);
            out.push("\"\"".to_owned());
        } else if ch == '\'' {
            // A character ends in a quote; a lifetime does not.
            let close = if at(i + 1) == '\\' {
                (i + 3..c.len()).find(|&j| at(j) == '\'')
            } else {
                Some(i + 2).filter(|&j| at(j) == '\'')
            };
            if let Some(close) = close {
                out.push("\"\"".to_owned());
                i = close + 1;
            } else {
                i += 1;
            }
        } else if word(ch) {
            let start = i;
            while word(at(i)) {
                i += 1;
            }
            let ident: String = c.get(start..i).unwrap_or_default().iter().collect();
            let hashes = (i..c.len()).take_while(|&j| at(j) == '#').count();
            let quoted = at(i + hashes) == '"';
            if quoted && matches!(ident.as_str(), "r" | "br" | "cr") {
                // A raw string ends at a quote with as many hashes.
                let mut j = i + hashes + 1;
                while j < c.len() && !(at(j) == '"' && (1..=hashes).all(|h| at(j + h) == '#')) {
                    j += 1;
                }
                i = j + hashes + 1;
                out.push("\"\"".to_owned());
            } else if !(quoted && hashes == 0 && matches!(ident.as_str(), "b" | "c")) {
                out.push(ident);
            }
        } else {
            out.push(ch.to_string());
            i += 1;
        }
    }
    out
}

/// The index after the plain string that opens at `i`.
fn after_string(c: &[char], i: usize) -> usize {
    let mut j = i + 1;
    while let Some(ch) = c.get(j) {
        match ch {
            '\\' => j += 2,
            '"' => return j + 1,
            _ => j += 1,
        }
    }
    j
}

/// Token `i`, or `""` past the end.
fn tok(t: &[String], i: usize) -> &str {
    t.get(i).map_or("", String::as_str)
}

/// The index of the bracket that closes the one at `open`.
fn closing(t: &[String], open: usize) -> usize {
    let mut depth = 0_usize;
    for i in open..t.len() {
        match tok(t, i) {
            "(" | "[" | "{" => depth += 1,
            ")" | "]" | "}" => {
                depth -= 1;
                if depth == 0 {
                    return i;
                }
            }
            _ => {}
        }
    }
    panic!("unbalanced brackets from token {open}");
}

/// `t` without its test code: every item, statement, field or arm under a
/// `#[cfg(..)]` that names `test`.
fn without_tests(t: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < t.len() {
        if tok(t, i) == "#" && tok(t, i + 1) == "[" {
            let end = closing(t, i + 1);
            let attribute = t.get(i + 2..end).unwrap_or_default();
            let named = |word: &str| attribute.iter().any(|a| a == word);
            if tok(t, i + 2) == "cfg" && named("test") && !named("not") {
                i = after_item(t, end + 1);
                continue;
            }
        }
        out.push(tok(t, i).to_owned());
        i += 1;
    }
    out
}

/// The index after the item, statement, field or arm at `i`.
fn after_item(t: &[String], mut i: usize) -> usize {
    while tok(t, i) == "#" && tok(t, i + 1) == "[" {
        i = closing(t, i + 1) + 1;
    }
    let mut head = i;
    if tok(t, head) == "pub" {
        head += 1;
        if tok(t, head) == "(" {
            head = closing(t, head) + 1;
        }
    }
    let to_semicolon = matches!(tok(t, head), "use" | "const" | "static" | "type" | "let")
        && tok(t, head + 1) != "fn";
    let item = to_semicolon
        || matches!(
            tok(t, head),
            "fn" | "mod" | "impl" | "struct" | "enum" | "trait" | "const" | "async" | "unsafe"
        );
    while i < t.len() {
        match tok(t, i) {
            ";" => return i + 1,
            "," if !item => return i + 1,
            ")" | "]" | "}" => return i,
            "{" if !to_semicolon => return closing(t, i) + 1,
            "(" | "[" | "{" => i = closing(t, i) + 1,
            _ => i += 1,
        }
    }
    i
}

/// The functions of one source file, those of its test code left out.
fn functions_of(file: &str, src: &str) -> Vec<Function> {
    let t = without_tests(&tokens(src));
    let mut out = Vec::new();
    for i in 0..t.len() {
        let name = tok(&t, i + 1);
        let named = name.starts_with(|ch: char| ch.is_alphabetic() || ch == '_');
        if tok(&t, i) != "fn" || !named {
            continue;
        }
        let mut before = i;
        while before > 0 && matches!(tok(&t, before - 1), "const" | "async" | "unsafe") {
            before -= 1;
        }
        // The first bracket after the name opens the arguments: a generic
        // parameter's own bounds (`F: Fn(..)`) are skipped by their `<`.
        let mut j = i + 2;
        let mut angle = 0_i32;
        while !(tok(&t, j) == "(" && angle == 0) {
            match tok(&t, j) {
                "<" => angle += 1,
                ">" if tok(&t, j - 1) != "-" => angle -= 1,
                _ => {}
            }
            j += 1;
            assert!(j < t.len(), "{file}: no arguments after fn {name}");
        }
        let arguments_end = closing(&t, j);
        let arguments = t.get(j..arguments_end).unwrap_or_default();
        let mut k = arguments_end + 1;
        while !matches!(tok(&t, k), "{" | ";" | "") {
            k = if matches!(tok(&t, k), "(" | "[") {
                closing(&t, k) + 1
            } else {
                k + 1
            };
        }
        let body = if tok(&t, k) == "{" {
            t.get(k..=closing(&t, k)).unwrap_or_default().to_vec()
        } else {
            Vec::new()
        };
        out.push(Function {
            file: file.to_owned(),
            name: name.to_owned(),
            public: before > 0 && tok(&t, before - 1) == "pub",
            method: arguments.iter().take(6).any(|a| a == "self"),
            permit: arguments.iter().any(|a| a == "EditPermit"),
            body,
        });
    }
    out
}

// ---------------------------------------------------------------------------
// What the code does
// ---------------------------------------------------------------------------

/// Whether `body` itself changes the open project or marks it changed.
fn writes(body: &[String]) -> bool {
    (0..body.len()).any(|i| {
        tok(body, i) == "mark_dirty"
            || (tok(body, i) == "."
                && tok(body, i + 1) == "project"
                && tok(body, i + 2) == "."
                && matches!(tok(body, i + 3), "lock" | "try_lock" | "get_mut")
                && holds_mutably(body, i, i + 4))
    })
}

/// Whether the statement around the lock call (its `.project` at `at`, its
/// argument list at `arguments`) gets the slot to write to it.
fn holds_mutably(body: &[String], at: usize, arguments: usize) -> bool {
    let ends = |i: &usize| matches!(tok(body, *i), ";" | "{" | "}");
    let start = (0..at).rev().find(ends).map_or(0, |i| i + 1);
    let end = (arguments..body.len()).find(ends).unwrap_or(body.len());
    let bound_mut = body
        .get(start..at)
        .unwrap_or_default()
        .iter()
        .any(|a| a == "mut");
    // `match self.project.lock() { Ok(mut guard) => ..`
    let matched_mut =
        tok(body, end) == "{" && tok(body, end + 2) == "(" && tok(body, end + 3) == "mut";
    let in_place = body
        .get(arguments..end)
        .unwrap_or_default()
        .iter()
        .any(|a| {
            matches!(
                a.as_str(),
                "as_mut" | "as_deref_mut" | "take" | "replace" | "insert" | "get_or_insert_with"
            )
        });
    let assigned = tok(body, start) == "*"
        && (arguments..end)
            .any(|i| tok(body, i) == "=" && tok(body, i + 1) != "=" && tok(body, i - 1) != "=");
    bound_mut || matched_mut || in_place || assigned
}

/// The module's functions and who calls whom.
struct Scan {
    functions: Vec<Function>,
    by_name: HashMap<String, Vec<usize>>,
}

impl Scan {
    fn new(sources: &[(String, String)]) -> Self {
        let functions: Vec<Function> = sources
            .iter()
            .flat_map(|(file, src)| functions_of(file, src))
            .collect();
        let mut by_name: HashMap<String, Vec<usize>> = HashMap::new();
        for (i, f) in functions.iter().enumerate() {
            by_name.entry(f.name.clone()).or_default().push(i);
        }
        Self { functions, by_name }
    }

    /// The module's functions that `body` calls.
    fn calls(&self, body: &[String]) -> BTreeSet<usize> {
        let mut out = BTreeSet::new();
        for i in 0..body.len() {
            let Some(named) = self.by_name.get(tok(body, i)) else {
                continue;
            };
            let before = |n: usize| i.checked_sub(n).map_or("", |j| tok(body, j));
            // `name(` or `name::<T>(`.
            let called =
                tok(body, i + 1) == "(" || (tok(body, i + 1) == ":" && tok(body, i + 3) == "<");
            let path = before(1) == ":" && matches!(before(3), "Self" | "AppState");
            let on_state = before(1) == "." && matches!(before(2), "self" | "state");
            for &f in named {
                let method = self.functions.get(f).is_some_and(|f| f.method);
                // A path names the function itself, called or passed on.
                let reached = path
                    || (called && on_state && method)
                    || (called && before(1) != "." && !method);
                if reached {
                    out.insert(f);
                }
            }
        }
        out
    }

    /// Every function in `seeds`, or that reaches one through `calls`.
    fn reaching(&self, seeds: BTreeSet<usize>, calls: &[BTreeSet<usize>]) -> BTreeSet<usize> {
        let mut reached = seeds;
        loop {
            let more: Vec<usize> = (0..self.functions.len())
                .filter(|i| !reached.contains(i))
                .filter(|&i| calls.get(i).is_some_and(|c| !c.is_disjoint(&reached)))
                .collect();
            if more.is_empty() {
                return reached;
            }
            reached.extend(more);
        }
    }

    fn public_names(&self, found: &BTreeSet<usize>) -> BTreeSet<String> {
        found
            .iter()
            .filter_map(|&i| self.functions.get(i))
            .filter(|f| f.public)
            .map(|f| f.name.clone())
            .collect()
    }

    /// Public methods that can change the open project with no admission
    /// before the change.
    fn ungated_writers(&self) -> BTreeSet<String> {
        let open: Vec<&[String]> = self.functions.iter().map(before_admission).collect();
        let calls: Vec<_> = open.iter().map(|body| self.calls(body)).collect();
        let seeds = (0..open.len())
            .filter(|&i| open.get(i).is_some_and(|body| writes(body)))
            .collect();
        self.public_names(&self.reaching(seeds, &calls))
    }

    /// Public methods that ask for an edit admission, themselves or through a
    /// helper: the entry points of an edit.
    fn admitted(&self) -> BTreeSet<String> {
        let calls: Vec<_> = self.functions.iter().map(|f| self.calls(&f.body)).collect();
        let seeds = (0..self.functions.len())
            .filter(|&i| {
                self.functions
                    .get(i)
                    .is_some_and(|f| admission(&f.body).is_some())
            })
            .collect();
        self.public_names(&self.reaching(seeds, &calls))
    }
}

/// Where `body` asks for its admission.
fn admission(body: &[String]) -> Option<usize> {
    (0..body.len()).find(|&i| ADMISSIONS.contains(&tok(body, i)) && tok(body, i + 1) == "(")
}

/// The part of `f` that runs without an admission.
fn before_admission(f: &Function) -> &[String] {
    if f.permit {
        return &[];
    }
    let end = admission(&f.body).unwrap_or(f.body.len());
    f.body.get(..end).unwrap_or_default()
}

/// The production files of the `state` module.
fn state_sources() -> Vec<(String, String)> {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/core/state");
    let mut out = Vec::new();
    for entry in std::fs::read_dir(&dir).expect("state dir") {
        let path = entry.expect("entry").path();
        assert!(
            !path.is_dir(),
            "{}: the scan reads one flat folder; teach it this one",
            path.display()
        );
        let name = path
            .file_name()
            .expect("file name")
            .to_string_lossy()
            .into_owned();
        let test_file = name == "tests.rs"
            || name == "tests_support.rs"
            || name.ends_with("_tests.rs")
            || name.ends_with("_kit.rs")
            || name.ends_with("_fixtures.rs");
        if name.ends_with(".rs") && !test_file {
            let src = std::fs::read_to_string(&path).expect("source");
            out.push((name, src));
        }
    }
    out
}

// ---------------------------------------------------------------------------
// The tripwires
// ---------------------------------------------------------------------------

/// A public method that changes the open project asks for an edit admission
/// first, or is on [`NOT_AN_EDIT`] with the reason it does not need one.
#[test]
fn every_public_method_that_writes_the_project_is_admitted_first() {
    let found = Scan::new(&state_sources()).ungated_writers();
    let known: BTreeSet<String> = NOT_AN_EDIT.iter().map(|(n, _)| (*n).to_owned()).collect();
    let new: Vec<_> = found.difference(&known).collect();
    assert!(
        new.is_empty(),
        "these change the open project with no `begin_edit` before the change. An edit \
         must call it first; anything else goes on NOT_AN_EDIT with its reason: {new:?}"
    );
    let stale: Vec<_> = known.difference(&found).collect();
    assert!(
        stale.is_empty(),
        "no longer write without an admission; remove from NOT_AN_EDIT: {stale:?}"
    );
}

/// Every public method that asks for an edit admission is in
/// [`MUTATION_ENTRYPOINTS`], so the read-only tests run it; and every name in
/// that list still is one.
#[test]
fn every_public_mutation_method_is_enumerated() {
    let scan = Scan::new(&state_sources());
    let admitted = scan.admitted();
    let not_an_edit = |name: &str| NOT_AN_EDIT.iter().any(|(n, _)| *n == name);
    // The names say what the code cannot when a recipe only forwards to one
    // this scan does not follow.
    let named_like_one = scan
        .functions
        .iter()
        .filter(|f| f.public)
        .map(|f| f.name.clone())
        .filter(|m| {
            m.starts_with("execute_")
                || m.starts_with("track_")
                || (m.starts_with("set_") && m.ends_with("_for_path"))
                || m.ends_with("_gated")
        });
    let missing: BTreeSet<String> = admitted
        .iter()
        .cloned()
        .chain(named_like_one)
        .filter(|m| !MUTATION_ENTRYPOINTS.contains(&m.as_str()) && !not_an_edit(m))
        .collect();
    assert!(
        missing.is_empty(),
        "route these through begin_edit and add them to MUTATION_ENTRYPOINTS: {missing:?}"
    );
    let stale: Vec<_> = MUTATION_ENTRYPOINTS
        .iter()
        .filter(|m| !admitted.contains(**m) && !TEST_ONLY.contains(m))
        .collect();
    assert!(stale.is_empty(), "no longer an edit entry point: {stale:?}");
    let shipped: Vec<_> = TEST_ONLY
        .iter()
        .filter(|m| scan.by_name.contains_key(**m))
        .collect();
    assert!(
        shipped.is_empty(),
        "no longer test-only: route it through begin_edit and remove it from TEST_ONLY: \
         {shipped:?}"
    );
}

/// The functions that write the slot or the dirty flag themselves. Pinned so
/// that a change which blinds the scan (a renamed field, a new spelling)
/// shows here instead of passing in silence.
#[test]
fn the_scan_sees_every_direct_writer() {
    let scan = Scan::new(&state_sources());
    let direct: BTreeSet<(&str, &str)> = scan
        .functions
        .iter()
        .filter(|f| writes(&f.body))
        .map(|f| (f.file.as_str(), f.name.as_str()))
        .collect();
    let expected: BTreeSet<(&str, &str)> = [
        ("commands.rs", "run_recorded_from"),
        ("project_create.rs", "commit_new_project"),
        ("project_io.rs", "close_project"),
        ("project_io.rs", "save_with"),
        ("project_load.rs", "commit_opened"),
        ("project_load.rs", "open_project_download"),
        ("recent_projects.rs", "delete_project_impl"),
        ("recent_projects.rs", "rename_open_project"),
        ("speleodb_cache_install.rs", "replace_cache_as_agreed"),
        ("speleodb_project.rs", "speleodb_fold_local_name"),
        ("speleodb_pull.rs", "close_given_up_session"),
        ("undo.rs", "step_history"),
        ("warnings.rs", "delete_resolved_warning"),
        ("warnings.rs", "save_resolved_warning"),
    ]
    .into_iter()
    .collect();
    assert_eq!(
        direct, expected,
        "a function started or stopped writing the open project itself; check its gate, \
         then update this list"
    );
}

// ---------------------------------------------------------------------------
// The scanner's own tests
// ---------------------------------------------------------------------------

/// The ungated public writers of `code`, inside an `impl AppState`.
fn ungated(code: &str) -> Vec<String> {
    let src = format!("impl AppState {{ {code} }}");
    Scan::new(&[("probe.rs".to_owned(), src)])
        .ungated_writers()
        .into_iter()
        .collect()
}

#[test]
fn a_write_is_found_whatever_the_method_is_called() {
    for body in [
        "let mut g = self.project.lock().unwrap(); g.as_mut();",
        "let Ok(mut g) = self.project.lock() else { return; };",
        "if let Ok(mut g) = self.project.lock() { *g = None; }",
        "match self.project.lock() { Ok(mut g) => { *g = None; } Err(_) => {} }",
        "self.project.lock().unwrap().as_mut().map(|p| p.touch());",
        "let old = self\n    .project\n    .lock()\n    .unwrap()\n    .take();",
        "*self.project.lock().unwrap() = None;",
        "change(&mut self.project.lock().unwrap());",
        "self.with_file(|file| file.mark_dirty());",
        "self.with_file(super::open_file::FileState::mark_dirty);",
    ] {
        let found = ungated(&format!("pub fn update_probe(&self) {{ {body} }}"));
        assert_eq!(found, ["update_probe"], "{body}");
    }
}

#[test]
fn a_read_is_not_a_write() {
    for body in [
        "let g = self.project.lock().unwrap(); g.as_ref().map(|p| p.name.clone());",
        "let Ok(g) = self.project.lock() else { return; };",
        "let mut n = 0; let g = self.project.lock(); n += 1;",
        "match self.project.lock() { Ok(g) => { let mut n = 1; n += 1; } Err(_) => {} }",
        "if let Some(g) = self.project.lock().ok() { let mut n = 1; n += 1; }",
        "let same = *self.project.lock().unwrap() == other;",
        "let mut c = self.cache.lock().unwrap(); c.take();",
        "// self.with_file(|f| f.mark_dirty())\n",
        "/* a /* nested */ mark_dirty */",
        "log(\"mark_dirty\"); log(r#\"say \"mark_dirty\" \"#); let q = '\"';",
    ] {
        let found = ungated(&format!("pub fn read_probe(&self) {{ {body} }}"));
        assert!(found.is_empty(), "{body}: {found:?}");
    }
}

#[test]
fn an_admission_covers_what_comes_after_it() {
    let write = "self.with_file(|f| f.mark_dirty());";
    let admitted = format!("pub fn a(&self) {{ let _permit = self.begin_edit(\"x\")?; {write} }}");
    assert!(ungated(&admitted).is_empty());
    let held = format!("pub fn a(&self, permit: &EditPermit<'_>) {{ {write} }}");
    assert!(ungated(&held).is_empty());
    let late = format!("pub fn a(&self) {{ {write} let _permit = self.begin_edit(\"x\")?; }}");
    assert_eq!(ungated(&late), ["a"]);
    let only_named = format!("pub fn a(&self) {{ let begin_edit = 1; {write} }}");
    assert_eq!(ungated(&only_named), ["a"]);
}

#[test]
fn a_write_is_followed_through_helpers() {
    let helpers = "fn inner(&self) { self.with_file(|f| f.mark_dirty()); }
         fn middle(state: &AppState) { state.inner(); }
         pub(super) fn sibling(&self) { self.inner(); }";
    for call in [
        "self.inner();",
        "middle(self);",
        "super::probe::middle(self);",
        "self.sibling();",
        "Self::inner(self);",
        "run(AppState::inner);",
    ] {
        let found = ungated(&format!("{helpers} pub fn outer(&self) {{ {call} }}"));
        assert_eq!(found, ["outer"], "{call}");
    }
    let gated = format!(
        "{helpers} pub fn outer(&self) {{ let p = self.begin_edit(\"x\")?; self.inner(); }}"
    );
    assert!(ungated(&gated).is_empty());
}

#[test]
fn test_code_is_left_out_and_the_code_after_it_is_not() {
    let write = "{ self.with_file(|f| f.mark_dirty()); }";
    for test_code in [
        format!("#[cfg(test)] pub fn t(&self) {write}"),
        format!("#[cfg(any(test, feature = \"test-support\"))] #[must_use] pub fn t<A, B>(&self) {write}"),
        "#[cfg(test)] use super::kit::{a, b};".to_owned(),
        "#[cfg(test)] const T: [u8; 2] = [1, 2];".to_owned(),
        format!("#[cfg(test)] mod tests {{ impl AppState {{ pub fn t(&self) {write} }} }}"),
    ] {
        let found = ungated(&format!("{test_code} pub fn after(&self) {write}"));
        assert_eq!(found, ["after"], "{test_code}");
    }
    let field = format!(
        "}} struct S {{ #[cfg(test)] hook: Option<u8>, n: u8 }} \
         impl AppState {{ pub fn after(&self) {write}"
    );
    assert_eq!(ungated(&field), ["after"]);
    let production = format!("#[cfg(not(test))] pub fn real(&self) {write}");
    assert_eq!(ungated(&production), ["real"]);
}

/// The case the name scan missed (#275), against the real module.
#[test]
fn a_new_ungated_method_in_the_real_module_is_reported() {
    let mut sources = state_sources();
    let known = Scan::new(&sources).ungated_writers();
    sources.push((
        "probe.rs".to_owned(),
        "impl AppState {
            pub fn update_probe(&self) { self.save_resolved_warning(&w).ok(); }
            pub fn probe_admitted(&self) { self.undo(); }
        }"
        .to_owned(),
    ));
    let scan = Scan::new(&sources);
    let now = scan.ungated_writers();
    let new: Vec<&String> = now.difference(&known).collect();
    assert_eq!(new, ["update_probe"]);
    assert!(scan.admitted().contains("probe_admitted"));
}
