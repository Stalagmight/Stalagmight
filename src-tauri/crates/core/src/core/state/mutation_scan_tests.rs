//! Which public methods of the `state` module can change the open survey, read
//! from what their code does.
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
//! `self.x(..)`, `state.x(..)`, `Self::x`, `AppState::x` and function calls, plain
//! or through a module (`super::undo::x(..)`). When it cannot tell which function
//! a name means it takes every one, so it may report too much. It takes the code
//! in the order it is written, so an admission inside one branch also covers the
//! code below that branch. It does not follow a method called on another value
//! (`file.x(..)`): one that writes shows up in
//! [`the_scan_sees_every_direct_writer`] instead.
//!
//! Production code is what a shipped build can compile: the modules that
//! `mod.rs` declares, without what is behind `cfg(test)` or the `test-support`
//! feature. Code behind `any(test, windows)` ships on Windows, so it is read.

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
    // These never touch the open project: they refuse to delete its copy. The scan
    // reports them because the delete they share with `delete_project` can close
    // a project, which they tell it not to do.
    ("speleodb_discard_cached_copy", "shares the delete helper"),
    ("speleodb_remove_cached_copy", "shares the delete helper"),
    ("speleodb_purge_cached_copies", "shares the delete helper"),
    ("speleodb_remove_detached_copy", "shares the delete helper"),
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

/// Methods that reach an admission only because they close the project through
/// `execute(Command::CloseProject)`, which returns before it asks for one. They
/// are not edits, so they are not in the list.
const CLOSES_THROUGH_EXECUTE: &[&str] = &["speleodb_close_releasing_lock"];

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

/// `src` as identifiers and single characters. Comments go. A string is one
/// token that starts with `"`, so nothing written inside it is read as code.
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
            let end = after_string(&c, i);
            out.push(string_token(&c, i + 1, end - 1));
            i = end;
        } else if ch == '\'' {
            // A character ends in a quote; a lifetime does not.
            let close = if at(i + 1) == '\\' {
                (i + 3..c.len()).find(|&j| at(j) == '\'')
            } else {
                Some(i + 2).filter(|&j| at(j) == '\'')
            };
            if let Some(close) = close {
                out.push("\"".to_owned());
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
                out.push(string_token(&c, i + hashes + 1, j));
                i = j + hashes + 1;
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

/// The token of a string whose content is `c[from..to]`.
fn string_token(c: &[char], from: usize, to: usize) -> String {
    let content = c.get(from..to).unwrap_or_default().iter();
    std::iter::once(&'"').chain(content).collect()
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

/// Whether the `cfg` predicate at `t[*i]` can hold, and whether it can fail, in a
/// build that ships: `test` and the `test-support` feature are off there, and
/// anything else may be on or off. Moves `i` past the predicate.
fn in_a_shipped_build(t: &[String], i: &mut usize) -> (bool, bool) {
    let name = tok(t, *i).to_owned();
    *i += 1;
    if tok(t, *i) == "(" {
        let end = closing(t, *i);
        *i += 1;
        let mut parts = Vec::new();
        while *i < end {
            parts.push(in_a_shipped_build(t, i));
            if tok(t, *i) == "," {
                *i += 1;
            }
        }
        *i = end + 1;
        let every = |hold: fn(&(bool, bool)) -> bool| parts.iter().all(hold);
        let some = |hold: fn(&(bool, bool)) -> bool| parts.iter().any(hold);
        return match name.as_str() {
            "all" => (every(|p| p.0), some(|p| p.1)),
            "any" => (some(|p| p.0), every(|p| p.1)),
            "not" => (some(|p| p.1), some(|p| p.0)),
            other => panic!("cfg({other}(..)): teach the scan this predicate"),
        };
    }
    let mut value = "";
    if tok(t, *i) == "=" {
        value = tok(t, *i + 1);
        *i += 2;
    }
    let off = name == "test" || (name == "feature" && value == "\"test-support");
    (!off, true)
}

/// `t` without its test code: every item, statement, field or arm under a
/// `#[cfg(..)]` that no shipped build satisfies.
fn without_tests(t: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < t.len() {
        if tok(t, i) == "#" && tok(t, i + 1) == "[" {
            let end = closing(t, i + 1);
            if tok(t, i + 2) == "cfg" && !in_a_shipped_build(t, &mut (i + 4)).0 {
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
    let start = (0..at)
        .rev()
        .find(|&i| matches!(tok(body, i), ";" | "{" | "}"))
        .map_or(0, |i| i + 1);
    let end = expression_end(body, arguments);
    let before = body.get(start..at).unwrap_or_default();
    let after = body.get(arguments..end).unwrap_or_default();
    let in_place = after.iter().any(|a| {
        matches!(
            a.as_str(),
            "mut"
                | "as_mut"
                | "as_deref_mut"
                | "take"
                | "replace"
                | "insert"
                | "get_or_insert_with"
        )
    });
    let assigned = tok(body, start) == "*" && tok(body, end) == "=" && tok(body, end + 1) != "=";
    // The patterns that bind the lock: of a `let`, or of every arm of a `match`.
    let patterns = match before.iter().position(|a| a == "match") {
        Some(i) => match_patterns(body, start + i + 1),
        None => before.to_vec(),
    };
    // `Ok(guard) => { let mut guard = guard; .. }`
    let rebound = (0..body.len()).any(|i| {
        tok(body, i) == "mut"
            && tok(body, i + 2) == "="
            && tok(body, i + 4) == ";"
            && patterns.iter().any(|name| name == tok(body, i + 3))
    });
    in_place || assigned || rebound || patterns.iter().any(|a| a == "mut")
}

/// The index of the first token from `i` on that is not part of the expression:
/// a separator, a block, an assignment, or the bracket that closes around it.
fn expression_end(t: &[String], mut i: usize) -> usize {
    while !matches!(tok(t, i), ";" | "," | "=" | "{" | "}" | ")" | "]" | "") {
        i = match tok(t, i) {
            "(" | "[" => closing(t, i) + 1,
            _ => i + 1,
        };
    }
    i
}

/// The patterns (and guards) of every arm of the `match` whose scrutinee starts
/// at `i`, one after the other.
fn match_patterns(t: &[String], mut i: usize) -> Vec<String> {
    while tok(t, i) != "{" {
        i = match tok(t, i) {
            "(" | "[" => closing(t, i) + 1,
            _ => i + 1,
        };
    }
    let end = closing(t, i);
    i += 1;
    let mut out = Vec::new();
    while i < end {
        while i < end && !(tok(t, i) == "=" && tok(t, i + 1) == ">") {
            out.push(tok(t, i).to_owned());
            i += 1;
        }
        i += 2;
        // The arm's expression ends at a comma, or after a block that nothing
        // continues: `Err(_) => { .. } Ok(guard) => ..`.
        while i < end && tok(t, i) != "," {
            let block = tok(t, i) == "{";
            i = match tok(t, i) {
                "(" | "[" | "{" => closing(t, i) + 1,
                _ => i + 1,
            };
            if block && !matches!(tok(t, i), "else" | "." | "?") {
                break;
            }
        }
        if tok(t, i) == "," {
            i += 1;
        }
    }
    out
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

    /// The module's functions that `body`, code of the file `file`, calls.
    fn calls(&self, file: &str, body: &[String]) -> BTreeSet<usize> {
        let mut out = BTreeSet::new();
        for i in 0..body.len() {
            let Some(named) = self.by_name.get(tok(body, i)) else {
                continue;
            };
            let before = |n: usize| i.checked_sub(n).map_or("", |j| tok(body, j));
            // `name(` or `name::<T>(`.
            let called =
                tok(body, i + 1) == "(" || (tok(body, i + 1) == ":" && tok(body, i + 3) == "<");
            let functions = || {
                let of = |&&f: &&usize| self.functions.get(f).map(|function| (f, function));
                named.iter().filter_map(move |f| of(&f))
            };
            // A plain or module path means one file's function when that file has
            // it, else any function of that name.
            let in_file = |wanted: &str| -> Vec<usize> {
                let plain = || functions().filter(|(_, f)| !f.method);
                let there = plain().filter(|(_, f)| f.file == wanted);
                let there: Vec<usize> = there.map(|(i, _)| i).collect();
                if there.is_empty() {
                    plain().map(|(i, _)| i).collect()
                } else {
                    there
                }
            };
            match (before(1), before(3)) {
                // A path names the function itself, called or passed on.
                (":", "Self" | "AppState") => out.extend(named),
                (":", "self") if called => out.extend(in_file(file)),
                (":", module) if called => out.extend(in_file(&format!("{module}.rs"))),
                (".", _) if called && matches!(before(2), "self" | "state") => {
                    out.extend(functions().filter(|(_, f)| f.method).map(|(i, _)| i));
                }
                (".", _) => {}
                _ if called => out.extend(in_file(file)),
                _ => {}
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
        let open = |f: &Function| before_admission(f).to_vec();
        let calls: Vec<_> = self
            .functions
            .iter()
            .map(|f| self.calls(&f.file, &open(f)))
            .collect();
        let seeds = self.which(|f| writes(&open(f)));
        self.public_names(&self.reaching(seeds, &calls))
    }

    /// The functions that ask for an edit admission, themselves or through a
    /// helper.
    fn admitted(&self) -> BTreeSet<usize> {
        let calls: Vec<_> = self
            .functions
            .iter()
            .map(|f| self.calls(&f.file, &f.body))
            .collect();
        self.reaching(self.which(|f| admission(&f.body).is_some()), &calls)
    }

    fn which(&self, holds: impl Fn(&Function) -> bool) -> BTreeSet<usize> {
        let functions = self.functions.iter().enumerate();
        functions
            .filter(|(_, f)| holds(f))
            .map(|(i, _)| i)
            .collect()
    }

    /// Whether `f` reaches an admission only through
    /// `execute(Command::CloseProject)`.
    fn only_closes_through_execute(&self, f: &Function) -> bool {
        let sent: Vec<bool> = (0..f.body.len())
            .filter(|&i| tok(&f.body, i) == "execute" && tok(&f.body, i + 1) == "(")
            .map(|i| {
                let command: Vec<&str> = (i + 2..i + 7).map(|j| tok(&f.body, j)).collect();
                command == ["Command", ":", ":", "CloseProject", ")"]
            })
            .collect();
        let execute = self.which(|f| f.name == "execute");
        let mut others = self.calls(&f.file, &f.body);
        others.retain(|i| !execute.contains(i));
        !sent.is_empty()
            && sent.iter().all(|&closes| closes)
            && admission(&f.body).is_none()
            && others.is_disjoint(&self.admitted())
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

/// The modules that `src` declares in files of their own, those a shipped build
/// cannot compile left out, each with the file its `#[path]` names, if any.
fn module_declarations(src: &str) -> Vec<(String, Option<String>)> {
    let t = without_tests(&tokens(src));
    (0..t.len())
        .filter(|&i| tok(&t, i) == "mod" && tok(&t, i + 2) == ";")
        .map(|i| {
            let path = i
                .checked_sub(6)
                .filter(|&a| {
                    [tok(&t, a), tok(&t, a + 1), tok(&t, a + 2), tok(&t, a + 3)]
                        == ["#", "[", "path", "="]
                        && tok(&t, a + 5) == "]"
                })
                .and_then(|a| tok(&t, a + 4).strip_prefix('"'))
                .map(str::to_owned);
            (tok(&t, i + 1).to_owned(), path)
        })
        .collect()
}

/// The names of the modules [`module_declarations`] finds.
fn production_modules(src: &str) -> Vec<String> {
    module_declarations(src)
        .into_iter()
        .map(|(name, _)| name)
        .collect()
}

/// The production files of the `state` module: `mod.rs`, what it declares, and
/// the files those declare through `#[path]` in the same folder.
fn state_sources() -> Vec<(String, String)> {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/core/state");
    let read = |file: &str| {
        std::fs::read_to_string(dir.join(file))
            .unwrap_or_else(|e| panic!("{file}: {e}; the scan reads one flat folder"))
    };
    let root = read("mod.rs");
    let mut out: Vec<(String, String)> = production_modules(&root)
        .into_iter()
        .map(|module| format!("{module}.rs"))
        .map(|file| (file.clone(), read(&file)))
        .collect();
    let mut nested = Vec::new();
    for (file, src) in &out {
        for (module, path) in module_declarations(src) {
            let child = path.unwrap_or_else(|| panic!("{file}: teach the scan {module:?}"));
            let child_src = read(&child);
            let deeper = production_modules(&child_src);
            assert!(deeper.is_empty(), "{child}: teach the scan {deeper:?}");
            nested.push((child, child_src));
        }
    }
    out.extend(nested);
    out.push(("mod.rs".to_owned(), root));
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
    let admitted = scan.public_names(&scan.admitted());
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
        .filter(|m| !MUTATION_ENTRYPOINTS.contains(&m.as_str()))
        .filter(|m| !CLOSES_THROUGH_EXECUTE.contains(&m.as_str()))
        .collect();
    assert!(
        missing.is_empty(),
        "route these through begin_edit and add them to MUTATION_ENTRYPOINTS: {missing:?}"
    );
    for name in CLOSES_THROUGH_EXECUTE {
        let mut found = scan.functions.iter().filter(|f| f.name == *name);
        assert!(
            found
                .next()
                .is_some_and(|f| scan.only_closes_through_execute(f)),
            "{name} does more than close the project: it belongs in MUTATION_ENTRYPOINTS"
        );
    }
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
        "match self.project.lock() { Err(_) => (), Ok(mut g) => *g = None }",
        "match self.project.lock() { Err(_) => {} Ok(mut g) => *g = None }",
        "match self.project.lock() { Err(e) => if e.x() { a() } else { b() } Ok(mut g) => c(g) }",
        "match (self.project.lock(), n) { (Err(_), _) => (), (Ok(mut g), _) => *g = None }",
        "match self.project.lock() { Ok(g) => { let mut g = g; *g = None; } Err(_) => {} }",
        "let g = self.project.lock().unwrap(); let mut h = g; *h = None;",
        "self.project.lock().map(|mut g| *g = None).ok();",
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
        "match self.project.lock() { Err(_) => f(|mut n| n), Ok(g) => { let mut n = g.len(); } }",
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
}

#[test]
fn code_a_shipped_build_can_compile_is_read() {
    let write = "{ self.with_file(|f| f.mark_dirty()); }";
    for (cfg, ships) in [
        ("not(test)", true),
        ("windows", true),
        ("any(test, windows)", true),
        (
            "any(test, all(not(feature = \"test-support\"), unix))",
            true,
        ),
        ("all(not(test), not(feature = \"test-support\"))", true),
        ("feature = \"telemetry\"", true),
        ("not(any(test, windows))", true),
        ("test", false),
        ("feature = \"test-support\"", false),
        ("any(test, feature = \"test-support\")", false),
        (
            "any(test, all(feature = \"test-support\", debug_assertions))",
            false,
        ),
        ("all(test, windows)", false),
        ("all(unix, any(test, feature = \"test-support\"))", false),
        ("not(any(not(test), windows))", false),
    ] {
        let found = ungated(&format!("#[cfg({cfg})] pub fn probe(&self) {write}"));
        assert_eq!(!found.is_empty(), ships, "{cfg}");
        let modules = production_modules(&format!("mod a; #[cfg({cfg})] mod b; mod c;"));
        let expected: &[&str] = if ships { &["a", "b", "c"] } else { &["a", "c"] };
        assert_eq!(modules, expected, "{cfg}");
    }
}

#[test]
fn the_files_read_are_the_production_modules() {
    let sources = state_sources();
    let read = |file: &str| sources.iter().any(|(name, _)| name == file);
    // A module a production file declares through `#[path]` is read too.
    for file in [
        "mod.rs",
        "commands.rs",
        "undo.rs",
        "warnings.rs",
        "dive_plan_reanchor.rs",
    ] {
        assert!(read(file), "{file}");
    }
    // Test code whose file name does not say so.
    for file in ["multi_datum_steps_fuzz.rs", "tests_support.rs"] {
        assert!(!read(file), "{file}");
    }
}

/// Every command family has an `apply`: a path means the one it names.
#[test]
fn a_module_path_names_one_function() {
    let source = |file: &str, src: &str| (file.to_owned(), src.to_owned());
    let scan = |caller: &str| {
        let public = format!("impl AppState {{ pub fn outer(&self) {{ {caller} }} }}");
        let writer = "fn apply(state: &AppState) { state.with_file(|f| f.mark_dirty()); }";
        Scan::new(&[
            source("writes.rs", writer),
            source("reads.rs", "fn apply(state: &AppState) {}"),
            source("outer.rs", &public),
        ])
        .ungated_writers()
    };
    assert!(scan("super::reads::apply(self);").is_empty());
    assert!(scan("super::writes::apply(self);").contains("outer"));
    // Imported, so the scan cannot tell: it takes both.
    assert!(scan("apply(self);").contains("outer"));
}

/// The exemption for a close must not cover a method that also edits.
#[test]
fn only_a_close_through_execute_is_exempt() {
    let closes = "self.execute(Command::CloseProject)";
    for (body, exempt) in [
        (closes.to_owned(), true),
        (format!("{closes}; self.other();"), true),
        ("self.execute(cmd)".to_owned(), false),
        (format!("{closes}; self.execute(Command::Undo)"), false),
        (format!("{closes}; self.edit();"), false),
        (format!("{closes}; self.begin_edit(\"x\");"), false),
        ("self.other();".to_owned(), false),
    ] {
        let src = format!(
            "impl AppState {{
                pub fn execute(&self, c: Command) {{ self.admit_edit(l, w); }}
                fn edit(&self) {{ self.begin_edit(\"x\"); }}
                fn other(&self) {{}}
                pub fn probe(&self) {{ {body} }}
            }}"
        );
        let scan = Scan::new(&[("probe.rs".to_owned(), src)]);
        let mut probe = scan.functions.iter().filter(|f| f.name == "probe");
        let found = probe
            .next()
            .is_some_and(|f| scan.only_closes_through_execute(f));
        assert_eq!(found, exempt, "{body}");
    }
}

/// The case a scan of names misses, against the real module.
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
    let admitted = scan.public_names(&scan.admitted());
    assert!(admitted.contains("probe_admitted"));
}
