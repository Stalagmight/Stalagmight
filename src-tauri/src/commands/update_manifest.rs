//! The update manifest's own signature, checked before anything in it is
//! trusted.
//!
//! Each bundle is signed, but the manifest names the version, and an
//! unsigned manifest could label an older signed bundle as newer. The
//! release pipeline therefore signs the manifest with the same updater key
//! and publishes `<manifest>.sig` next to it; here both are fetched and the
//! exact manifest bytes are verified against the app's embedded public key.
//! Each signature names the file it was made for, so a track's manifest
//! cannot be served under another track's name. An older signature of the
//! same track can still be replayed; the strictly-newer version check is what
//! keeps that from being a downgrade. The plugin fetches the manifest again
//! for its own check, so its offer is accepted only when it parsed the same
//! document ([`offer_is_verified`]). docs/releasing.md (Signed manifests) has
//! the publishing side.

use std::time::Duration;

use base64::Engine as _;
use minisign_verify::{PublicKey, Signature};

/// Ceiling on the manifest and its signature as fetched here, each a few KiB
/// at most: both are read before anything has vouched for them. It does not
/// reach the plugin's second fetch of the manifest, which only its timeout
/// bounds.
const MAX_MANIFEST_BYTES: usize = 1024 * 1024;

/// What the endpoint answered, once its signature has been checked.
#[derive(Debug)]
pub(crate) enum ManifestFetch {
    /// The signature verified; the parsed document.
    Verified(serde_json::Value),
    /// No manifest is published there (a non-success status, or 204), which
    /// the plugin also reports as "no update".
    Absent,
    /// A manifest is there but its signature is missing or does not verify,
    /// so nothing in it may be used. The reason is for the log.
    Rejected(String),
}

/// `<manifest>.sig`, where the pipeline publishes the manifest's signature.
pub(crate) fn signature_url(manifest: &tauri::Url) -> tauri::Url {
    let mut url = manifest.clone();
    let path = format!("{}.sig", url.path());
    url.set_path(&path);
    url
}

/// Fetch the manifest and its signature and verify one against the other.
///
/// `Err` is a transport failure, which the caller reports as a failed check;
/// every way the signature can be wrong is [`ManifestFetch::Rejected`].
pub(crate) async fn fetch_verified_manifest(
    manifest_url: &tauri::Url,
    signature_url: &tauri::Url,
    pubkey: &str,
    timeout: Duration,
) -> Result<ManifestFetch, String> {
    let Some(file_name) = manifest_url
        .path_segments()
        .and_then(|mut segments| segments.next_back())
        .filter(|name| !name.is_empty())
    else {
        return Ok(ManifestFetch::Rejected(format!(
            "{manifest_url} names no manifest file"
        )));
    };
    let client = reqwest::Client::builder()
        .timeout(timeout)
        .build()
        .map_err(|e| format!("Could not build the update client: {e}"))?;

    let Some(manifest) = fetch_body(&client, manifest_url).await? else {
        return Ok(ManifestFetch::Absent);
    };
    let manifest = match manifest {
        Ok(bytes) => bytes,
        Err(reason) => return Ok(ManifestFetch::Rejected(reason)),
    };
    let signature = match fetch_body(&client, signature_url).await? {
        Some(Ok(bytes)) => bytes,
        Some(Err(reason)) => return Ok(ManifestFetch::Rejected(reason)),
        None => {
            return Ok(ManifestFetch::Rejected(format!(
                "no manifest signature at {signature_url}"
            )))
        }
    };
    Ok(
        match verify_manifest(&manifest, &signature, pubkey, file_name) {
            Ok(document) => ManifestFetch::Verified(document),
            Err(reason) => ManifestFetch::Rejected(reason),
        },
    )
}

/// `None` when nothing is published at `url`; `Some(Err)` for a body over
/// [`MAX_MANIFEST_BYTES`].
async fn fetch_body(
    client: &reqwest::Client,
    url: &tauri::Url,
) -> Result<Option<Result<Vec<u8>, String>>, String> {
    let mut response = client
        .get(url.as_str())
        .send()
        .await
        .map_err(|e| format!("Update check failed: {e}"))?;
    let status = response.status();
    if !status.is_success() || status == reqwest::StatusCode::NO_CONTENT {
        return Ok(None);
    }
    let mut body = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| format!("Update check failed: {e}"))?
    {
        if body.len() + chunk.len() > MAX_MANIFEST_BYTES {
            return Ok(Some(Err(format!(
                "{url} is larger than {MAX_MANIFEST_BYTES} bytes"
            ))));
        }
        body.extend_from_slice(&chunk);
    }
    Ok(Some(Ok(body)))
}

/// Verify `manifest` against `signature` (a Tauri `.sig`: one base64 line
/// wrapping a minisign signature) and the base64 public key from
/// `plugins.updater.pubkey`, then parse it.
///
/// Only the prehashed algorithm Tauri's signer writes is accepted. Tauri's
/// signer puts `file:<name>` in the trusted comment, and the global signature
/// covers that comment, so the signature must name `file_name`, the file it
/// was fetched as: a genuine Beta manifest served as `latest-stable.json` is
/// refused.
pub(crate) fn verify_manifest(
    manifest: &[u8],
    signature: &[u8],
    pubkey: &str,
    file_name: &str,
) -> Result<serde_json::Value, String> {
    let key = decode_base64_text(pubkey.as_bytes())
        .and_then(|text| PublicKey::decode(&text).map_err(|e| e.to_string()))
        .map_err(|e| format!("the updater public key is unusable: {e}"))?;
    let signature = decode_base64_text(signature)
        .and_then(|text| Signature::decode(&text).map_err(|e| e.to_string()))
        .map_err(|e| format!("the manifest signature is malformed: {e}"))?;
    key.verify(manifest, &signature, false)
        .map_err(|e| format!("the manifest signature does not verify: {e}"))?;
    let expected = format!("file:{file_name}");
    if !signature
        .trusted_comment()
        .split('\t')
        .any(|field| field == expected)
    {
        return Err(format!(
            "the manifest signature was made for another file than {file_name} ({})",
            signature.trusted_comment()
        ));
    }
    serde_json::from_slice(manifest)
        .map_err(|e| format!("the signed manifest is not valid JSON: {e}"))
}

/// Did the plugin's own fetch parse the same document that was verified?
/// The asset can be replaced between the two fetches; a different document
/// is not the one the signature vouched for.
pub(crate) fn offer_is_verified(
    plugin_json: &serde_json::Value,
    verified: &serde_json::Value,
) -> bool {
    plugin_json == verified
}

fn decode_base64_text(encoded: &[u8]) -> Result<String, String> {
    let encoded = encoded.trim_ascii();
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .map_err(|e| e.to_string())?;
    String::from_utf8(bytes).map_err(|e| e.to_string())
}

#[cfg(test)]
#[expect(clippy::expect_used, clippy::panic)]
pub(crate) mod tests {
    use super::*;
    use crate::test_http::{ok, LoopbackServer};

    // A throwaway keypair made for these tests with `tauri signer generate`;
    // its private half was discarded. MANIFEST is synthetic. SIGNATURE and
    // BETA_SIGNATURE are `tauri signer sign` over exactly those bytes, saved
    // as `latest-stable.json` and `latest-beta.json`. LEGACY_* is a second
    // throwaway key and a non-prehashed ("Ed") signature over the same bytes,
    // made with Node's Ed25519, signed as `latest-stable.json`.
    const PUBKEY: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDlFMkM0MzFEQTcxMDAyQTYKUldTbUFoQ25IVU1zbnZEQ0h5MDhWVHVxMW42dXZZSjZoek04NmovRGRBUlpkZUY0TFl5SWNZME0K";
    const OTHER_PUBKEY: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDMzQTY4RUZBNzk1MUVGQUEKUldTcTcxRjUrbzZtTS9jOGFqNUgvaUs4c2Y4Y2NLcVE4T29SZXdQTlIvaWExRWVibWl5bW5hTUMK";
    const MANIFEST: &str = concat!(
        r#"{"version":"0.6.1","notes":"Synthetic manifest for signature tests.","#,
        r#""pub_date":"2026-12-30T00:00:00.000Z","platforms":{"linux-x86_64":{"#,
        r#""url":"https://github.com/Stalagmight/Stalagmight/releases/download/v0.6.1/Stalagmight_0.6.1_amd64.AppImage","#,
        r#""signature":"c3ludGhldGlj"}}}"#,
        "\n"
    );
    const SIGNATURE: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVTbUFoQ25IVU1zbnBLOTRMUG9TNjZFTzRuWU9JM0xieHFwSitxZDQvVHFKRXhKTXcwQmE5SmJWa0JYY2RpMlA1UjcrNXdEa2VWQWFDYkVBeVA0YlFoY0dYQnRvT1gwWlFvPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk4NzAwNDc2CWZpbGU6bGF0ZXN0LXN0YWJsZS5qc29uCktwQ3J0NUF4QjlCQmI1d3lYOXBtK1djQUVyV1JFank5SkRsVmx2NXFvODRKcnltU2d4K3gwRGk4SmFIOHNlc0ZpeWNVVW90QjlreUZyMnllMXBKdER3PT0K";

    const BETA_SIGNATURE: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVTbUFoQ25IVU1zbnA0c1VKSlpERjBnWEV6ZmI1NDRveW96YjJwaW0xZ1RzY2pYNU5nMXV0b1lUb1p6OW0reU4zVWI0WnB6T2U1TmdKVEFrWStDMU8rb09yTGxaaHZ6T3c0PQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk4NzAzMDg2CWZpbGU6bGF0ZXN0LWJldGEuanNvbgpRemFwQkcwcElXYUR4VWRvTDdjaHY3SGNXKzVkTDQxb0M4dzh1dFpWYlo1MEQ3MFRaTDJnaGxwNDF1OUZzQlBCdzRNMWNsK01EcHh0MDJsVmQvaWhEUT09Cg==";
    const LEGACY_PUBKEY: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IEE0Qjc5Q0EyNThDM0NGNDkKUldSSno4TllvcHkzcE1qaUhPVlFoMXBDWGFIaTlIZzRKazViQ2E3UXFsMExpeFZRL2lUb3BCZjAK";
    const LEGACY_SIGNATURE: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUldSSno4TllvcHkzcEJtOFl3ZlY2VjJrbTBQaUJBalhmZytwd0EveGJhbEgwTGlrSFovc2Z0Y3VaSkpBWmFBWWUycDBNSi83L0NSeEpmKzUyN0l5R3hOZksvUWo2VC9zOHdBPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk4NzAwNDc2CWZpbGU6bGF0ZXN0LXN0YWJsZS5qc29uClZOMzlZV0sxR2ZoMmRjeFZjTzJ4TkpMQ1MvOGdZallGdGMwbnBwKzdJZUl0RnRjT21QOUg3OUEzWHMxQ01MZEp6bkl4RnBxQU9iSWR4aWlJYTFmOUNRPT0K";
    const STABLE: &str = "latest-stable.json";

    const NOT_FOUND: &[u8] =
        b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";

    /// The rollback this guards against: an older signed bundle relabelled
    /// as a newer version by editing the manifest after it was signed.
    fn relabelled() -> String {
        assert!(MANIFEST.contains(r#""version":"0.6.1""#));
        MANIFEST.replacen(r#""version":"0.6.1""#, r#""version":"9.9.9""#, 1)
    }

    #[test]
    fn a_manifest_signed_by_the_updater_key_is_accepted() {
        let document = verify_manifest(MANIFEST.as_bytes(), SIGNATURE.as_bytes(), PUBKEY, STABLE)
            .expect("a genuine signature verifies");
        assert_eq!(document["version"], "0.6.1");
    }

    #[test]
    fn a_manifest_edited_after_signing_is_refused() {
        let err = verify_manifest(
            relabelled().as_bytes(),
            SIGNATURE.as_bytes(),
            PUBKEY,
            STABLE,
        )
        .expect_err("an edited version must not verify");
        assert!(err.contains("does not verify"), "{err}");
    }

    #[test]
    fn a_signature_from_another_key_is_refused() {
        assert!(verify_manifest(
            MANIFEST.as_bytes(),
            SIGNATURE.as_bytes(),
            OTHER_PUBKEY,
            STABLE
        )
        .is_err());
    }

    #[test]
    fn an_empty_or_malformed_signature_is_refused() {
        for signature in ["", "not base64", "dW50cnVzdGVkIGNvbW1lbnQ6"] {
            assert!(
                verify_manifest(MANIFEST.as_bytes(), signature.as_bytes(), PUBKEY, STABLE).is_err(),
                "{signature:?}"
            );
        }
    }

    #[test]
    fn a_signature_made_for_another_track_is_refused() {
        let err = verify_manifest(
            MANIFEST.as_bytes(),
            BETA_SIGNATURE.as_bytes(),
            PUBKEY,
            STABLE,
        )
        .expect_err("a Beta signature must not vouch for the Stable manifest");
        assert!(err.contains("another file"), "{err}");
        verify_manifest(
            MANIFEST.as_bytes(),
            BETA_SIGNATURE.as_bytes(),
            PUBKEY,
            "latest-beta.json",
        )
        .expect("the same signature is fine for the file it names");
    }

    #[test]
    fn a_name_that_only_contains_the_signed_one_is_refused() {
        // The signed comment names `latest-stable.json`; a file whose name
        // ends with it is a different file.
        assert!(verify_manifest(
            MANIFEST.as_bytes(),
            SIGNATURE.as_bytes(),
            PUBKEY,
            "stable.json"
        )
        .is_err());
    }

    #[test]
    fn a_legacy_non_prehashed_signature_is_refused() {
        let err = verify_manifest(
            MANIFEST.as_bytes(),
            LEGACY_SIGNATURE.as_bytes(),
            LEGACY_PUBKEY,
            STABLE,
        )
        .expect_err("only the prehashed algorithm Tauri's signer writes is accepted");
        assert!(err.contains("does not verify"), "{err}");
    }

    #[test]
    fn the_signature_is_published_next_to_the_manifest() {
        let manifest = tauri::Url::parse(
            "https://github.com/Stalagmight/Stalagmight/releases/download/updater/latest-stable.json",
        )
        .expect("url");
        assert_eq!(
            signature_url(&manifest).as_str(),
            "https://github.com/Stalagmight/Stalagmight/releases/download/updater/latest-stable.json.sig"
        );
    }

    #[test]
    fn the_plugin_offer_must_be_the_verified_document() {
        let verified: serde_json::Value = serde_json::from_str(MANIFEST).expect("json");
        let same: serde_json::Value = serde_json::from_str(MANIFEST).expect("json");
        let other: serde_json::Value = serde_json::from_str(&relabelled()).expect("json");
        assert!(offer_is_verified(&same, &verified));
        assert!(!offer_is_verified(&other, &verified));
    }

    /// Fetch `latest-stable.json` from a server answering `manifest`, and its
    /// signature from one answering `signature`.
    pub(crate) fn fetch_with(manifest: Vec<u8>, signature: Vec<u8>) -> ManifestFetch {
        let manifest = LoopbackServer::start(manifest);
        let signature = LoopbackServer::start(signature);
        fetch(&manifest, &signature)
    }

    /// A manifest signed as `latest-stable.json` whose signature is 404.
    pub(crate) fn unsigned_manifest() -> ManifestFetch {
        fetch_with(
            ok("application/json", MANIFEST.as_bytes()),
            NOT_FOUND.to_vec(),
        )
    }

    fn fetch(manifest: &LoopbackServer, signature: &LoopbackServer) -> ManifestFetch {
        let manifest_url =
            tauri::Url::parse(&format!("{}/latest-stable.json", manifest.url())).expect("url");
        let signature_url =
            tauri::Url::parse(&format!("{}/latest-stable.json.sig", signature.url())).expect("url");
        tauri::async_runtime::block_on(fetch_verified_manifest(
            &manifest_url,
            &signature_url,
            PUBKEY,
            Duration::from_secs(10),
        ))
        .expect("loopback transport")
    }

    #[test]
    fn a_fetched_manifest_with_a_valid_signature_is_verified() {
        let manifest = LoopbackServer::start(ok("application/json", MANIFEST.as_bytes()));
        let signature = LoopbackServer::start(ok("application/octet-stream", SIGNATURE.as_bytes()));
        match fetch(&manifest, &signature) {
            ManifestFetch::Verified(document) => assert_eq!(document["version"], "0.6.1"),
            other => panic!("expected Verified, got {other:?}"),
        }
    }

    #[test]
    fn a_fetched_manifest_without_a_signature_is_rejected() {
        let manifest = LoopbackServer::start(ok("application/json", MANIFEST.as_bytes()));
        let signature = LoopbackServer::start(NOT_FOUND.to_vec());
        assert!(matches!(
            fetch(&manifest, &signature),
            ManifestFetch::Rejected(_)
        ));
    }

    #[test]
    fn a_fetched_manifest_edited_after_signing_is_rejected() {
        let manifest = LoopbackServer::start(ok("application/json", relabelled().as_bytes()));
        let signature = LoopbackServer::start(ok("application/octet-stream", SIGNATURE.as_bytes()));
        assert!(matches!(
            fetch(&manifest, &signature),
            ManifestFetch::Rejected(_)
        ));
    }

    #[test]
    fn a_fetched_manifest_signed_for_beta_is_rejected_at_the_stable_url() {
        assert!(matches!(
            fetch_with(
                ok("application/json", MANIFEST.as_bytes()),
                ok("application/octet-stream", BETA_SIGNATURE.as_bytes()),
            ),
            ManifestFetch::Rejected(_)
        ));
    }

    #[test]
    fn a_signature_answered_with_a_server_error_is_rejected() {
        let error =
            b"HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
        assert!(matches!(
            fetch_with(ok("application/json", MANIFEST.as_bytes()), error.to_vec()),
            ManifestFetch::Rejected(_)
        ));
    }

    #[test]
    fn a_manifest_over_the_cap_is_rejected() {
        let oversized = vec![b' '; MAX_MANIFEST_BYTES + 1];
        let at_cap = vec![b' '; MAX_MANIFEST_BYTES];
        let signature = || ok("application/octet-stream", SIGNATURE.as_bytes());
        match fetch_with(ok("application/json", &oversized), signature()) {
            ManifestFetch::Rejected(reason) => assert!(reason.contains("larger than"), "{reason}"),
            other => panic!("expected Rejected, got {other:?}"),
        }
        // At the cap the body is read and judged by its signature instead.
        match fetch_with(ok("application/json", &at_cap), signature()) {
            ManifestFetch::Rejected(reason) => {
                assert!(reason.contains("does not verify"), "{reason}");
            }
            other => panic!("expected Rejected, got {other:?}"),
        }
    }

    #[test]
    fn a_manifest_answered_with_no_content_is_absent() {
        let no_content = b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n";
        assert!(matches!(
            fetch_with(
                no_content.to_vec(),
                ok("application/octet-stream", SIGNATURE.as_bytes())
            ),
            ManifestFetch::Absent
        ));
    }

    #[test]
    fn no_manifest_is_absent_without_asking_for_a_signature() {
        let manifest = LoopbackServer::start(NOT_FOUND.to_vec());
        let signature = LoopbackServer::start(ok("application/octet-stream", SIGNATURE.as_bytes()));
        assert!(matches!(
            fetch(&manifest, &signature),
            ManifestFetch::Absent
        ));
        assert!(signature.requests().is_empty());
    }
}
