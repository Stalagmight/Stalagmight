//! Check the bundled SQLite used for legacy imports and tile caches (#608).
//! The release and CI workflows set LIBSQLITE3_FLAGS and run this target explicitly.

#[test]
#[ignore = "requires the CI and release SQLite flags"]
fn bundled_sqlite_omits_virtual_table_modules_and_extension_loading() -> rusqlite::Result<()> {
    let conn = rusqlite::Connection::open_in_memory()?;
    let options = conn
        .prepare("PRAGMA compile_options")?
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    for stripped in [
        "ENABLE_FTS3",
        "ENABLE_FTS4",
        "ENABLE_FTS5",
        "ENABLE_RTREE",
        "ENABLE_DBSTAT_VTAB",
    ] {
        assert!(
            !options.iter().any(|option| option == stripped),
            "{stripped} compiled in: {options:?}"
        );
    }
    assert!(
        options.iter().any(|option| option == "OMIT_LOAD_EXTENSION"),
        "extension loading compiled in: {options:?}"
    );

    for module in ["fts3", "fts4", "fts5", "rtree", "dbstat"] {
        let result = conn.execute_batch(&format!("CREATE VIRTUAL TABLE t USING {module}(x)"));
        assert!(
            matches!(&result, Err(error) if error.to_string().contains("no such module")),
            "unexpected result for {module}: {result:?}"
        );
    }
    Ok(())
}
