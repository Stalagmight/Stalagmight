//! Backend-only token cache. Persistence belongs to speleodb/speleodb.conf.

/// Token contents are omitted from debug output and IPC.
#[derive(Clone, Default)]
pub struct AuthToken(pub Option<String>);

impl std::fmt::Debug for AuthToken {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("AuthToken([redacted])")
    }
}

/// The key an earlier build stored this account's plaintext token file under.
///
/// Only that file's cleanup reads it (`speleodb_logout::remove_legacy_token`), so
/// it keeps the form those builds wrote for an address they accepted: scheme, host
/// and port, never a path.
/// To compare servers use [`same_server`].
pub fn account_key(endpoint: &str, email: &str) -> String {
    let cleaned = super::clean_endpoint_input(endpoint).unwrap_or_default();
    let server = server_origin(&cleaned).map_or_else(|| unparsed_identity(&cleaned), |o| o.0);
    format!("{server}|{email}")
}

/// Whether `a` and `b` name the same SpeleoDB server, however each is spelled.
///
/// The one way to compare two endpoints: the session holds the address typed at the
/// last sign-in, a project's link and a cached copy's owner record one typed at an
/// earlier sign-in, so their text may differ for one server.
pub fn same_server(a: &str, b: &str) -> bool {
    normalize_endpoint(a) == normalize_endpoint(b)
}

/// The one spelling of the server `endpoint` names: what a cache key or a set of
/// servers is keyed by, and what [`same_server`] compares.
///
/// Scheme, host, port and path each name another deployment (the client requests
/// `<endpoint>/api/...`); everything else is spelling. The rule is in
/// `docs/SpeleoDB.md`, Server identity. `src/utils/speleoEndpoint.ts` mirrors it for
/// the UI, and both test the same table.
pub fn normalize_endpoint(endpoint: &str) -> String {
    // The same cleaning every entry point applies, so a pasted spelling with
    // invisible characters around it is the same server identity as the clean one.
    let cleaned = super::clean_endpoint_input(endpoint).unwrap_or_default();
    match server_origin(&cleaned) {
        Some((origin, path)) => format!("{origin}{}", path.trim_end_matches('/')),
        None => unparsed_identity(&cleaned),
    }
}

/// `scheme://host[:port]` and the path of a cleaned address, `None` when it does
/// not parse as one.
fn server_origin(cleaned: &str) -> Option<(String, String)> {
    let with_scheme = if cleaned.contains("://") {
        cleaned.to_owned()
    } else {
        format!("https://{cleaned}")
    };
    let uri = with_scheme.parse::<http::Uri>().ok()?;
    let host = uri.host()?;
    // `port_u16` answers `None` for a port it cannot read too, which would make
    // `host:65536` the default port's server; such an address names none.
    let port_text = uri.authority()?.as_str().rsplit('@').next()?;
    let port_text = port_text.strip_prefix(host).unwrap_or_default();
    if uri.port_u16().is_none() && !port_text.trim_start_matches(':').is_empty() {
        return None;
    }
    let host = host.to_ascii_lowercase();
    let scheme = uri.scheme_str()?.to_ascii_lowercase();
    // Drop the port when it is the scheme default so `:443`/`:80` and the
    // implicit form collapse together.
    let default_port = match scheme.as_str() {
        "http" => Some(80),
        "https" => Some(443),
        _ => None,
    };
    let origin = match uri.port_u16() {
        Some(port) if Some(port) != default_port => format!("{scheme}://{host}:{port}"),
        _ => format!("{scheme}://{host}"),
    };
    Some((origin, uri.path().to_owned()))
}

/// The identity of an address that does not parse: its text, lightly normalized.
fn unparsed_identity(cleaned: &str) -> String {
    cleaned.trim_end_matches('/').to_ascii_lowercase()
}

#[derive(Debug, Default)]
pub struct TokenStore {
    token: AuthToken,
}

impl TokenStore {
    pub fn load(&mut self, _endpoint: &str, _email: &str) -> Option<String> {
        self.token.0.clone()
    }

    pub fn store(&mut self, _endpoint: &str, _email: &str, token: &str) {
        self.token.0 = Some(token.to_owned());
    }

    pub fn clear(&mut self) {
        self.token.0 = None;
    }

    #[cfg(any(test, feature = "test-support"))]
    pub fn from_in_memory_token(token: &str) -> Self {
        Self {
            token: AuthToken(Some(token.to_owned())),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{account_key, normalize_endpoint, same_server};

    // `src/utils/__tests__/speleoEndpoint.test.ts` runs the same two tables.
    #[test]
    fn one_server_has_one_identity_however_it_is_spelled() {
        for spelled in [
            "https://survey.example",
            "https://survey.example/",
            "https://survey.example//",
            "https://SURVEY.example",
            "HTTPS://Survey.Example:443/",
            " \u{200B}https://survey.example/\u{FEFF}\r\n",
            "survey.example",
            "survey.example/",
            "SURVEY.example:443",
        ] {
            assert_eq!(
                normalize_endpoint(spelled),
                "https://survey.example",
                "{spelled:?}"
            );
        }
        for (spelled, server) in [
            ("http://LOCALHOST:80/", "http://localhost"),
            ("http://[::1]:8000/", "http://[::1]:8000"),
            (
                "https://Survey.example/Caves/",
                "https://survey.example/Caves",
            ),
        ] {
            assert_eq!(normalize_endpoint(spelled), server, "{spelled:?}");
            assert_eq!(
                normalize_endpoint(server),
                server,
                "normalizing is idempotent"
            );
        }
    }

    #[test]
    fn every_part_that_names_another_server_keeps_it_apart() {
        for (a, b) in [
            ("https://survey.example", "http://survey.example"),
            ("https://survey.example", "https://other.example"),
            ("https://survey.example", "https://survey.example:8443"),
            ("https://survey.example:8000", "https://survey.example:8443"),
            ("survey.example:8000", "survey.example:8443"),
            ("http://survey.example", "http://survey.example:443"),
            ("https://survey.example", "https://survey.example:65536"),
            ("https://survey.example", "https://survey.example.org"),
            ("https://survey.example", "https://survey.example/caves"),
            (
                "https://survey.example/caves",
                "https://survey.example/karst",
            ),
            (
                "https://survey.example/caves",
                "https://survey.example/Caves",
            ),
        ] {
            assert!(!same_server(a, b), "{a} vs {b}");
            assert!(!same_server(b, a), "{b} vs {a}");
        }
    }

    #[test]
    fn the_obsolete_token_file_keeps_the_name_it_was_written_under() {
        // The path never was part of that name: following `normalize_endpoint`
        // there would leave a plaintext credential behind on Disconnect.
        assert_eq!(
            account_key("https://Survey.example/caves/", "diver@example.com"),
            "https://survey.example|diver@example.com"
        );
    }
}
