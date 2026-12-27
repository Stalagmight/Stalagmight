//! F1: the typed cause of every way a request can fail to get its reply,
//! through the real SDK client against a loopback listener that misbehaves on
//! purpose. A read that got no reply at all (a connection that could not be
//! made, one closed or reset before the whole reply, a name that does not
//! resolve) must say so (`TransportCause::got_no_reply`), since that is what
//! lets an open fall back to the cached copy; a write fails the same way but is
//! never sent twice. Nothing leaves loopback, except one DNS lookup of a name
//! under `.invalid`, which never resolves (RFC 6761).
use super::*;

/// How the loopback listener misbehaves on every connection.
#[derive(Clone, Copy, Debug)]
enum Fault {
    /// Read the whole request, then close without a word: no reply at all.
    CloseBeforeReply,
    /// Read the request but its last byte, then close: the unread byte makes
    /// the kernel reset the connection instead of closing it.
    ResetBeforeReply,
    /// Close in the middle of the reply head, before its blank line.
    HeadCutShort,
    /// A 200 whose head promises 1000 bytes, then 10 of them and a close.
    BodyCutShort,
    /// A 200 head promising a body, part of it, then a reset (the request's
    /// last byte left unread).
    ResetInBody,
    /// Bytes that are not an HTTP reply at all, then a close.
    NotHttp,
    /// A 403 whose head promises a 120-byte body, then 40 of them and a close:
    /// a refusal whose body a proxy cut short.
    RefusalCutShort,
}

/// The head of one request, and its `Content-Length` body unless `keep_last`
/// leaves the last byte of the head unread.
fn read_request(stream: &mut std::net::TcpStream, keep_last: bool) -> String {
    stream
        .set_read_timeout(Some(Duration::from_secs(10)))
        .expect("timeout");
    let mut request = Vec::new();
    let mut byte = [0_u8; 1];
    let end = if keep_last {
        &b"\r\n\r"[..]
    } else {
        &b"\r\n\r\n"[..]
    };
    while !request.ends_with(end) {
        match stream.read(&mut byte) {
            Ok(1) => request.push(byte[0]),
            _ => break,
        }
    }
    if !keep_last {
        let head = String::from_utf8_lossy(&request).to_lowercase();
        let length = head
            .lines()
            .find_map(|h| {
                h.strip_prefix("content-length:")
                    .and_then(|v| v.trim().parse::<usize>().ok())
            })
            .unwrap_or(0);
        let mut body = vec![0_u8; length];
        let _ = stream.read_exact(&mut body);
    }
    String::from_utf8_lossy(&request)
        .lines()
        .next()
        .unwrap_or_default()
        .to_owned()
}

/// A loopback listener answering `connections` connections with `fault`, and
/// then any more that come within [`Faulty::GRACE`] of the last one, the same
/// way, before it closes (so a request after that is refused). `finish` returns
/// the request lines it saw, the extra ones too: a request sent once more than
/// expected (a replayed write, a fourth read) is counted, not hidden in the
/// listen queue (F1-transport-3). A connection that never comes ends the wait
/// after 30 s, so a client that tries fewer times fails the count instead of
/// hanging the test.
struct Faulty {
    base: String,
    worker: Option<std::thread::JoinHandle<Vec<String>>>,
}
impl Faulty {
    /// How long the listener keeps accepting after the expected connections:
    /// longer than the client's longest retry backoff (500 ms), so a request
    /// sent once more than expected is seen.
    const GRACE: Duration = Duration::from_millis(800);

    fn start(fault: Fault, connections: usize) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("listen");
        let base = format!("http://{}", listener.local_addr().expect("address"));
        listener.set_nonblocking(true).expect("nonblocking");
        let worker = std::thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(30);
            let mut seen = Vec::new();
            let mut last = Instant::now();
            loop {
                // Wait for the expected ones until the deadline, then for any
                // extra one until the grace after the last connection runs out.
                let until = if seen.len() < connections {
                    deadline
                } else {
                    last + Self::GRACE
                };
                let Some(mut stream) = (loop {
                    match listener.accept() {
                        Ok((stream, _)) => break Some(stream),
                        Err(_) if Instant::now() < until => {
                            std::thread::sleep(Duration::from_millis(5));
                        }
                        Err(_) => break None,
                    }
                }) else {
                    break;
                };
                stream
                    .set_nonblocking(false)
                    .expect("blocking accepted stream");
                let keep_last = matches!(fault, Fault::ResetBeforeReply | Fault::ResetInBody);
                let line = read_request(&mut stream, keep_last);
                // The type the route answers, so the SDK reads the body it expects.
                let kind = if line.contains("/download/") {
                    "application/octet-stream"
                } else {
                    "application/json"
                };
                let reply = match fault {
                    Fault::CloseBeforeReply | Fault::ResetBeforeReply => String::new(),
                    Fault::HeadCutShort => {
                        format!("HTTP/1.1 200 OK\r\nContent-Type: {kind}\r\nCont")
                    }
                    Fault::BodyCutShort | Fault::ResetInBody => format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: {kind}\r\nContent-Length: 1000\r\n\
                         Connection: close\r\n\r\n{{\"id\": \"1"
                    ),
                    Fault::NotHttp => "SSH-2.0-OpenSSH_9.6\r\nProtocol mismatch.\r\n".to_owned(),
                    Fault::RefusalCutShort => "HTTP/1.1 403 Forbidden\r\n\
                        Content-Type: application/json\r\nContent-Length: 120\r\n\
                        Connection: close\r\n\r\n{\"detail\": \"You do not have permission"
                        .to_owned(),
                };
                seen.push(line);
                let _ = stream.write_all(reply.as_bytes());
                let _ = stream.flush();
                // Give the client the bytes before the close (or the reset).
                std::thread::sleep(Duration::from_millis(50));
                last = Instant::now();
            }
            seen
        });
        Self {
            base,
            worker: Some(worker),
        }
    }
    fn finish(mut self) -> Vec<String> {
        self.worker
            .take()
            .expect("worker")
            .join()
            .expect("listener")
    }
}

fn cause_of(error: &SpeleoDbError) -> Option<TransportCause> {
    match error {
        SpeleoDbError::Transport { cause, .. } => Some(*cause),
        _ => None,
    }
}

/// Every read the open path makes (the project, its history, the download at
/// HEAD and at a revision) under `fault`, retried twice as a safe read is, and
/// the cause each comes back with.
fn reads_under(fault: Fault) -> Vec<(&'static str, Option<TransportCause>)> {
    type Read = fn(&str) -> Result<(), SpeleoDbError>;
    let reads: [(&'static str, Read); 4] = [
        ("project", |base| {
            get_project(base, "t", false, ID).map(drop)
        }),
        ("revisions", |base| {
            get_revisions(base, "t", false, ID).map(drop)
        }),
        ("download", |base| {
            download_stalx(base, "t", false, ID).map(drop)
        }),
        ("download at a revision", |base| {
            download_stalx_at_hash(base, "t", false, ID, SHA).map(drop)
        }),
    ];
    reads
        .into_iter()
        .map(|(name, read)| {
            let server = Faulty::start(fault, 3);
            let error = read(&server.base).expect_err("every attempt fails");
            let seen = server.finish();
            assert_eq!(seen.len(), 3, "{name}: a read is tried three times");
            assert!(seen.iter().all(|line| line.starts_with("GET ")), "{seen:?}");
            (name, cause_of(&error))
        })
        .collect()
}

#[test]
fn a_connection_closed_before_the_reply_is_dropped() {
    // The fuzzer's trace (seed 900366): every GET under /api/v2/projects/
    // dropped before any reply. hyper reports an incomplete message with no
    // I/O error under it, which read as `Unknown` and so never fell back.
    for (read, cause) in reads_under(Fault::CloseBeforeReply) {
        assert_eq!(cause, Some(TransportCause::Dropped), "{read}");
    }
}

#[test]
fn a_connection_reset_before_the_reply_is_dropped() {
    // A reset of the SDK's send was `Unknown`: only a body read was walked for
    // its I/O error.
    for (read, cause) in reads_under(Fault::ResetBeforeReply) {
        assert_eq!(cause, Some(TransportCause::Dropped), "{read}");
    }
}

#[test]
fn a_reply_cut_short_is_dropped() {
    // A head cut short is an incomplete message; a body shorter than its
    // length is an early end of file, which read as `Unknown` too.
    for fault in [Fault::HeadCutShort, Fault::BodyCutShort] {
        for (read, cause) in reads_under(fault) {
            assert_eq!(cause, Some(TransportCause::Dropped), "{fault:?}: {read}");
        }
    }
}

#[test]
fn a_reset_while_the_reply_is_read_is_dropped_not_refused() {
    // A connection that answered is not one that could not be made: this read
    // as `Refused` ("could not connect"). It still has no reply to act on.
    for (read, cause) in reads_under(Fault::ResetInBody) {
        assert_eq!(cause, Some(TransportCause::Dropped), "{read}");
    }
}

#[test]
fn a_connection_that_cannot_be_made_is_refused() {
    // Nothing listens on the port: the SDK's send fails to connect, which read
    // as `Unknown` because only a body read was walked for its I/O error.
    let listener = TcpListener::bind("127.0.0.1:0").expect("listen");
    let base = format!("http://{}", listener.local_addr().expect("address"));
    drop(listener);
    let error = get_project(&base, "t", false, ID).expect_err("nothing listens");
    assert_eq!(cause_of(&error), Some(TransportCause::Refused), "{error:?}");
    assert!(error.nothing_sent(), "{error:?}");
    let error = download_stalx(&base, "t", false, ID).expect_err("nothing listens");
    assert_eq!(cause_of(&error), Some(TransportCause::Refused), "{error:?}");
}

#[test]
fn an_https_name_that_does_not_resolve_is_a_dns_failure() {
    // An https host is resolved by the SDK's send (an http one is resolved by
    // the transport policy first, `tls::enforce`), so its DNS failure came back
    // through the send's own classifier, which knew only timeouts and TLS.
    let base = "https://speleodb-offline.invalid";
    let error = get_project(base, "t", false, ID).expect_err("never resolves");
    assert_eq!(cause_of(&error), Some(TransportCause::Dns), "{error:?}");
    assert!(error.nothing_sent(), "{error:?}");
}

#[test]
fn a_reply_that_is_not_http_stays_unknown() {
    // The server said something, just not HTTP: not a failure to reach it, so
    // not a reason to open the cached copy.
    for (read, cause) in reads_under(Fault::NotHttp) {
        assert_eq!(cause, Some(TransportCause::Unknown), "{read}");
        assert!(cause.is_some_and(|c| !c.got_no_reply()), "{read}");
    }
}

#[test]
fn only_a_failure_without_any_reply_counts_as_no_reply() {
    for (cause, no_reply) in [
        (TransportCause::Refused, true),
        (TransportCause::Dropped, true),
        (TransportCause::Timeout, true),
        (TransportCause::Dns, true),
        (TransportCause::Tls, false),
        (TransportCause::Unknown, false),
    ] {
        assert_eq!(cause.got_no_reply(), no_reply, "{cause:?}");
    }
}

#[test]
fn a_write_whose_reply_is_lost_is_dropped_and_never_sent_again() {
    // The same lost reply on a write: classified alike, and never replayed (a
    // write may have landed). The caller keeps the outcome as unknown.
    let file = tempfile::NamedTempFile::new().expect("file");
    std::fs::write(file.path(), b"{\"format\":\"stalx\",\"version\":2}").expect("write");
    let path = file.path().to_owned();
    type Write = Box<dyn Fn(&str) -> Result<(), SpeleoDbError>>;
    let writes: [(&str, Write); 5] = [
        (
            "acquire",
            Box::new(|base: &str| acquire_lock(base, "t", false, ID).map(drop)),
        ),
        (
            "release",
            Box::new(|base: &str| release_lock(base, "t", false, ID).map(drop)),
        ),
        (
            "create",
            Box::new(|base: &str| {
                create_project_with(
                    base,
                    "t",
                    false,
                    &json!({"name":"Synthetic","description":"Test","country":"US",
                        "type":"STALAGMIGHT"})
                    .to_string(),
                )
                .map(drop)
            }),
        ),
        (
            "patch",
            Box::new(|base: &str| patch_project(base, "t", false, ID, r#"{"name":"R"}"#).map(drop)),
        ),
        (
            "upload",
            Box::new(move |base: &str| {
                upload_stalx(base, "t", false, ID, &path, "Synthetic").map(drop)
            }),
        ),
    ];
    for fault in [Fault::CloseBeforeReply, Fault::BodyCutShort] {
        for (name, write) in &writes {
            let server = Faulty::start(fault, 1);
            let error = write(&server.base).expect_err("the reply is lost");
            assert_eq!(server.finish().len(), 1, "{fault:?}: {name} is sent once");
            assert_eq!(
                cause_of(&error),
                Some(TransportCause::Dropped),
                "{fault:?}: {name}: {error:?}"
            );
            assert!(
                !error.nothing_sent(),
                "{fault:?}: {name} may have arrived: {error:?}"
            );
        }
    }
}

#[test]
fn a_write_sent_twice_is_counted_twice() {
    // The count behind "sent once" must be able to fail. The listener used to
    // accept exactly the connections it expected and drop the rest from its
    // queue, so a second send of a write came back `Dropped` too and the count
    // still read 1 (F1-transport-3). Two sends, the second while the first is
    // in flight: both are seen.
    let server = Faulty::start(Fault::CloseBeforeReply, 1);
    let base = server.base.clone();
    let second = std::thread::spawn(move || acquire_lock(&base, "t", false, ID));
    std::thread::sleep(Duration::from_millis(10));
    let first = acquire_lock(&server.base, "t", false, ID).expect_err("lost");
    let other = second.join().expect("second send").expect_err("lost too");
    assert_eq!(server.finish().len(), 2, "both sends are seen");
    assert_eq!(cause_of(&first), Some(TransportCause::Dropped));
    assert_eq!(cause_of(&other), Some(TransportCause::Dropped));
}

#[test]
fn a_refusal_cut_short_is_a_reply_to_the_download_only() {
    // A 403 whose body is cut short. The SDK reads the body of every status
    // before it branches on the status, so the status is lost with the body.
    // The download's request step can still tell: the SDK reads a body there
    // only for a status that is not 200, so the server answered, and an open
    // must not fall back over it. A JSON read cannot tell a cut refusal from
    // a cut 200 and stays `Dropped` (F1-transport-2, documented in
    // SpeleoDB.md). Injection: the download mapped through `api_error` again
    // makes both downloads `Dropped`.
    for (read, cause) in reads_under(Fault::RefusalCutShort) {
        let expected = if read.starts_with("download") {
            TransportCause::Unknown
        } else {
            TransportCause::Dropped
        };
        assert_eq!(cause, Some(expected), "{read}");
    }
    assert!(!TransportCause::Unknown.got_no_reply());
}

/// An error that wraps another, standing in for the layers between reqwest and
/// the error under them (hyper-util's client error, hyper's `Io` error), which
/// no test can construct.
#[derive(Debug)]
struct Layer(
    &'static str,
    Box<dyn std::error::Error + Send + Sync + 'static>,
);
impl std::fmt::Display for Layer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0)
    }
}
impl std::error::Error for Layer {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        Some(self.1.as_ref())
    }
}
fn layered(inner: impl std::error::Error + Send + Sync + 'static) -> Layer {
    Layer(
        "client error (SendRequest)",
        Box::new(Layer("connection error", Box::new(inner))),
    )
}

#[test]
fn a_tls_connection_closed_before_the_reply_is_dropped() {
    // Every production SpeleoDB is https, and there a close before the reply is
    // not hyper's incomplete message: rustls reports an early end of file with
    // no `close_notify`, tokio-rustls passes it on, and hyper wraps it as an
    // I/O error (F1-transport-4; rustls 0.23 `Reader::check_no_bytes_state`).
    // No loopback test here serves TLS, so the shape is built by hand.
    // Injection: `UnexpectedEof` taken out of the dropped kinds fails it.
    let closed = layered(std::io::Error::new(
        std::io::ErrorKind::UnexpectedEof,
        "peer closed connection without sending TLS close_notify",
    ));
    assert_eq!(
        cause_of_tree(&closed, TransportFlags::default()),
        TransportCause::Dropped
    );
    // A TLS failure tokio-rustls wraps in an I/O error is still TLS.
    let alert = layered(std::io::Error::new(
        std::io::ErrorKind::InvalidData,
        rustls::Error::General("synthetic alert".to_owned()),
    ));
    assert_eq!(
        cause_of_tree(&alert, TransportFlags::default()),
        TransportCause::Tls
    );
}

#[test]
fn refused_is_only_a_connection_that_was_never_made() {
    // `Refused` says nothing was sent. An unreachable or refused error the
    // network reports on a connection already made (an ICMP error surfaced on
    // a read or write) followed a request that may have reached the server, so
    // it is `Dropped` (F1-transport-6). Injection: the refused and unreachable
    // kinds read anywhere in the tree as `Refused` again fails it.
    for kind in [
        std::io::ErrorKind::ConnectionRefused,
        std::io::ErrorKind::NetworkUnreachable,
        std::io::ErrorKind::HostUnreachable,
    ] {
        let established = layered(std::io::Error::new(kind, "synthetic"));
        assert_eq!(
            cause_of_tree(&established, TransportFlags::default()),
            TransportCause::Dropped,
            "{kind:?} after the connection was made"
        );
        let connecting = TransportFlags {
            connect: true,
            ..TransportFlags::default()
        };
        assert_eq!(
            cause_of_tree(&established, connecting),
            TransportCause::Refused,
            "{kind:?} while connecting"
        );
    }
    // A timeout still wins over everything, as on a real request.
    let timed_out = layered(std::io::Error::new(std::io::ErrorKind::TimedOut, "t"));
    assert_eq!(
        cause_of_tree(&timed_out, TransportFlags::default()),
        TransportCause::Timeout
    );
}

/// An upload of a small synthetic file to `base`.
fn upload_to(base: &str) -> SpeleoDbError {
    let file = tempfile::NamedTempFile::new().expect("file");
    std::fs::write(file.path(), b"{\"format\":\"stalx\",\"version\":2}").expect("write");
    upload_stalx(base, "t", false, ID, file.path(), "Synthetic").expect_err("no server")
}

#[test]
fn an_upload_that_never_connected_says_nothing_was_sent() {
    // S8, through the real client: a refused connection, a name that does not
    // resolve, and a TLS handshake that fails (a plaintext peer, which sees the
    // hello and no request). The last is `Tls`, a cause that also follows a
    // request already sent, so only the error itself can say it.
    // Injection: `never_connected` answering from the cause alone (`Refused` or
    // `Dns`) fails the handshake.
    let closed = TcpListener::bind("127.0.0.1:0").expect("listen");
    let refused = format!("http://{}", closed.local_addr().expect("address"));
    drop(closed);
    let error = upload_to(&refused);
    assert_eq!(cause_of(&error), Some(TransportCause::Refused), "{error:?}");
    assert!(error.nothing_sent(), "{error:?}");

    let error = upload_to("https://speleodb-offline.invalid");
    assert_eq!(cause_of(&error), Some(TransportCause::Dns), "{error:?}");
    assert!(error.nothing_sent(), "{error:?}");

    let listener = TcpListener::bind("127.0.0.1:0").expect("listen");
    let base = format!("https://{}", listener.local_addr().expect("address"));
    let worker = std::thread::spawn(move || {
        if let Ok((mut stream, _)) = listener.accept() {
            let _ = stream.write_all(b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n");
            let _ = stream.flush();
            std::thread::sleep(Duration::from_millis(200));
        }
    });
    let error = upload_to(&base);
    worker.join().expect("server");
    assert_eq!(cause_of(&error), Some(TransportCause::Tls), "{error:?}");
    assert!(error.nothing_sent(), "{error:?}");
}

#[test]
fn only_a_timeout_while_connecting_says_nothing_was_sent() {
    // S8: both are `Timeout`. One ran out before there was a connection (the name
    // lookup never answers, inside the connect timeout: an unplugged network, a
    // blackholed address); the other after the server had the whole request.
    struct NeverResolves;
    impl reqwest::dns::Resolve for NeverResolves {
        fn resolve(&self, _name: reqwest::dns::Name) -> reqwest::dns::Resolving {
            Box::pin(std::future::pending())
        }
    }
    let connecting = runtime().expect("runtime").block_on(async {
        reqwest::Client::builder()
            .no_proxy()
            .connect_timeout(Duration::from_millis(50))
            .dns_resolver(Arc::new(NeverResolves))
            .build()
            .expect("client")
            .put("http://synthetic.invalid/")
            .body("synthetic")
            .send()
            .await
            .expect_err("never connects")
    });
    let connecting = network_error(connecting);
    assert_eq!(cause_of(&connecting), Some(TransportCause::Timeout));
    assert!(connecting.nothing_sent(), "{connecting:?}");

    let listener = TcpListener::bind("127.0.0.1:0").expect("listen");
    let base = format!("http://{}", listener.local_addr().expect("address"));
    let worker = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().expect("accept");
        let line = read_request(&mut stream, false);
        std::thread::sleep(Duration::from_millis(900));
        line
    });
    let _settings = TestSettings::install(Settings {
        timeout: Some(Duration::from_millis(400)),
        ..Settings::default()
    });
    let waiting = upload_to(&base);
    assert!(worker.join().expect("server").contains("/upload/"));
    assert_eq!(cause_of(&waiting), Some(TransportCause::Timeout));
    assert!(!waiting.nothing_sent(), "it has the request: {waiting:?}");
}
