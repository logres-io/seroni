//! The built-in SMTP [`MailSender`] of `mail.driver=smtp` (`docs/contracts/standalone.md` §4).
//!
//! Uses `tokio::net::TcpStream` and `tokio-rustls` with `webpki-roots`, with zero extra runtime
//! dependencies. Never logs or embeds recipient addresses or SMTP credentials in errors.

use std::collections::hash_map::RandomState;
use std::fmt;
use std::hash::{BuildHasher, Hasher};
use std::io;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context as TaskContext, Poll};
use std::time::Duration;

use rustls::pki_types::ServerName;
use rustls::{ClientConfig, RootCertStore};
use seroni_core::Secret;
use seroni_core::config::ConfigEnum;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader, ReadBuf};
use tokio::net::TcpStream;
use tokio::time::timeout;
use tokio_rustls::TlsConnector;
use tokio_rustls::client::TlsStream;

use crate::mime::{base64, format_address, parse_address, q_word, quoted_printable};
use crate::sender::{MailItem, MailItemAddress, MailSendError, MailSender, SendFuture};

const IO_TIMEOUT: Duration = Duration::from_secs(30);

/// Configured TLS mode for `mail.smtp.tls` (`docs/contracts/standalone.md` §4).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SmtpTlsMode {
    /// Opportunistic-free mandatory STARTTLS upgrade on a plain connection (default, port 587).
    StartTls,
    /// Implicit TLS immediately upon TCP connect (port 465).
    Tls,
    /// Plaintext SMTP without TLS; refused outside `APP_ENV=local|test`.
    None,
}

impl SmtpTlsMode {
    /// Lower-case configuration value (`"starttls"`, `"tls"`, or `"none"`).
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::StartTls => "starttls",
            Self::Tls => "tls",
            Self::None => "none",
        }
    }
}

impl fmt::Display for SmtpTlsMode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl ConfigEnum for SmtpTlsMode {
    const VALUES: &'static [Self] = &[Self::StartTls, Self::Tls, Self::None];

    fn name(self) -> &'static str {
        match self {
            Self::StartTls => "STARTTLS",
            Self::Tls => "TLS",
            Self::None => "NONE",
        }
    }
}

#[derive(Clone)]
pub(crate) struct SmtpConfig {
    pub(crate) host: String,
    pub(crate) port: u16,
    pub(crate) from: String,
    pub(crate) username: Option<String>,
    pub(crate) password: Option<Secret>,
    pub(crate) tls: SmtpTlsMode,
}

impl fmt::Debug for SmtpConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SmtpConfig")
            .field("host", &self.host)
            .field("port", &self.port)
            .field("from", &self.from)
            .field("has_auth", &self.username.is_some())
            .field("tls", &self.tls)
            .finish_non_exhaustive()
    }
}

/// The built-in sender of `mail.driver=smtp`: one connection for each mail.
#[derive(Debug, Clone)]
pub(crate) struct SmtpSender {
    cfg: SmtpConfig,
}

impl SmtpSender {
    pub(crate) const fn new(cfg: SmtpConfig) -> Self {
        Self { cfg }
    }
}

impl MailSender for SmtpSender {
    fn send<'a>(&'a self, item: &'a MailItem) -> SendFuture<'a> {
        Box::pin(async move { deliver(&self.cfg, item).await.map_err(MailSendError::from) })
    }
}

enum SmtpStream {
    Plain(TcpStream),
    Tls(Box<TlsStream<TcpStream>>),
}

impl AsyncRead for SmtpStream {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut TaskContext<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        match self.get_mut() {
            Self::Plain(s) => Pin::new(s).poll_read(cx, buf),
            Self::Tls(s) => Pin::new(s.as_mut()).poll_read(cx, buf),
        }
    }
}

impl AsyncWrite for SmtpStream {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut TaskContext<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        match self.get_mut() {
            Self::Plain(s) => Pin::new(s).poll_write(cx, buf),
            Self::Tls(s) => Pin::new(s.as_mut()).poll_write(cx, buf),
        }
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut TaskContext<'_>) -> Poll<io::Result<()>> {
        match self.get_mut() {
            Self::Plain(s) => Pin::new(s).poll_flush(cx),
            Self::Tls(s) => Pin::new(s.as_mut()).poll_flush(cx),
        }
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut TaskContext<'_>) -> Poll<io::Result<()>> {
        match self.get_mut() {
            Self::Plain(s) => Pin::new(s).poll_shutdown(cx),
            Self::Tls(s) => Pin::new(s.as_mut()).poll_shutdown(cx),
        }
    }
}

/// Delivers one mail item over SMTP.
///
/// Errors intentionally omit recipient addresses and SMTP credentials.
async fn deliver(cfg: &SmtpConfig, payload: &MailItem) -> Result<(), String> {
    if payload.to.is_empty() {
        return Err("mail item has no 'to' recipients".to_owned());
    }
    if contains_crlf(&cfg.from) {
        return Err("mail.smtp.from contains CR or LF".to_owned());
    }
    let envelope_from =
        parse_address(&cfg.from).ok_or_else(|| "mail.smtp.from is not an address".to_owned())?;
    if contains_crlf(&payload.subject) {
        return Err("mail subject contains CR or LF".to_owned());
    }

    let mut recipients: Vec<String> =
        Vec::with_capacity(payload.to.len() + payload.cc.len() + payload.bcc.len());
    for addr in payload.to.iter().chain(&payload.cc).chain(&payload.bcc) {
        let Some(envelope) = parse_address(&addr.address).filter(|_| !contains_crlf(&addr.address))
        else {
            return Err("mail recipient address is invalid".to_owned());
        };
        if let Some(name) = &addr.name
            && contains_crlf(name)
        {
            return Err("mail recipient display name contains CR or LF".to_owned());
        }
        recipients.push(envelope);
    }
    if let Some(reply) = &payload.reply_to
        && (reply.trim().is_empty() || contains_crlf(reply))
    {
        return Err("mail reply-to address is invalid".to_owned());
    }

    let boundary = random_boundary(&[
        payload.text.as_deref().unwrap_or_default(),
        payload.html.as_deref().unwrap_or_default(),
    ]);
    let mime_body = build_mime_message(&cfg.from, payload, &boundary);

    let tcp = timeout(
        IO_TIMEOUT,
        TcpStream::connect((cfg.host.as_str(), cfg.port)),
    )
    .await
    .map_err(|_| "smtp connect timed out".to_owned())?
    .map_err(|e| format!("smtp connect failed: {e}"))?;

    let stream = match cfg.tls {
        SmtpTlsMode::Tls => {
            let tls_stream = upgrade_tls(tcp, &cfg.host).await?;
            SmtpStream::Tls(Box::new(tls_stream))
        }
        SmtpTlsMode::StartTls | SmtpTlsMode::None => SmtpStream::Plain(tcp),
    };

    let mut reader = BufReader::new(stream);
    expect_code(&mut reader, 220, "greeting").await?;

    send_cmd(&mut reader, "EHLO localhost").await?;
    expect_code(&mut reader, 250, "EHLO").await?;

    if cfg.tls == SmtpTlsMode::StartTls {
        send_cmd(&mut reader, "STARTTLS").await?;
        expect_code(&mut reader, 220, "STARTTLS").await?;
        let inner = reader.into_inner();
        let tcp = match inner {
            SmtpStream::Plain(tcp) => tcp,
            SmtpStream::Tls(_) => return Err("smtp stream already upgraded to TLS".to_owned()),
        };
        let tls_stream = upgrade_tls(tcp, &cfg.host).await?;
        reader = BufReader::new(SmtpStream::Tls(Box::new(tls_stream)));
        send_cmd(&mut reader, "EHLO localhost").await?;
        expect_code(&mut reader, 250, "EHLO after STARTTLS").await?;
    }

    if let Some(username) = cfg.username.as_deref()
        && !username.is_empty()
    {
        let password = cfg.password.as_ref().map_or("", Secret::reveal);
        let mut raw = Vec::with_capacity(username.len() + password.len() + 2);
        raw.push(0);
        raw.extend_from_slice(username.as_bytes());
        raw.push(0);
        raw.extend_from_slice(password.as_bytes());
        let encoded = base64(&raw);
        send_cmd(&mut reader, &format!("AUTH PLAIN {encoded}")).await?;
        expect_code(&mut reader, 235, "AUTH PLAIN").await?;
    }

    send_cmd(&mut reader, &format!("MAIL FROM:<{envelope_from}>")).await?;
    expect_code(&mut reader, 250, "MAIL FROM").await?;

    for rcpt in recipients {
        send_cmd(&mut reader, &format!("RCPT TO:<{rcpt}>")).await?;
        let code = read_response_code(&mut reader, "RCPT TO").await?;
        if code != 250 && code != 251 {
            return Err(format!("smtp RCPT TO rejected with status {code}"));
        }
    }

    send_cmd(&mut reader, "DATA").await?;
    expect_code(&mut reader, 354, "DATA").await?;

    write_dot_stuffed(&mut reader, &mime_body).await?;
    expect_code(&mut reader, 250, "DATA body").await?;

    if send_cmd(&mut reader, "QUIT").await.is_ok() {
        drop(read_response_code(&mut reader, "QUIT").await);
    }
    Ok(())
}

async fn upgrade_tls(tcp: TcpStream, host: &str) -> Result<TlsStream<TcpStream>, String> {
    let mut roots = RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let config = ClientConfig::builder()
        .with_root_certificates(roots)
        .with_no_client_auth();
    let connector = TlsConnector::from(Arc::new(config));
    let server_name = ServerName::try_from(host.to_owned())
        .map_err(|_| "invalid mail.smtp.host for TLS SNI".to_owned())?;
    timeout(IO_TIMEOUT, connector.connect(server_name, tcp))
        .await
        .map_err(|_| "smtp TLS handshake timed out".to_owned())?
        .map_err(|e| format!("smtp TLS handshake failed: {e}"))
}

async fn send_cmd(reader: &mut BufReader<SmtpStream>, cmd: &str) -> Result<(), String> {
    let line = format!("{cmd}\r\n");
    timeout(IO_TIMEOUT, reader.get_mut().write_all(line.as_bytes()))
        .await
        .map_err(|_| "smtp write timed out".to_owned())?
        .map_err(|e| format!("smtp write failed: {e}"))?;
    timeout(IO_TIMEOUT, reader.get_mut().flush())
        .await
        .map_err(|_| "smtp flush timed out".to_owned())?
        .map_err(|e| format!("smtp flush failed: {e}"))
}

async fn write_dot_stuffed(reader: &mut BufReader<SmtpStream>, msg: &str) -> Result<(), String> {
    let mut wire = Vec::with_capacity(msg.len() + 32);
    // The terminating "." goes on a line of its own: a message already ending in CRLF has one.
    for line in msg.strip_suffix("\r\n").unwrap_or(msg).split("\r\n") {
        if line.starts_with('.') {
            wire.push(b'.');
        }
        wire.extend_from_slice(line.as_bytes());
        wire.extend_from_slice(b"\r\n");
    }
    wire.extend_from_slice(b".\r\n");
    timeout(IO_TIMEOUT, reader.get_mut().write_all(&wire))
        .await
        .map_err(|_| "smtp DATA write timed out".to_owned())?
        .map_err(|e| format!("smtp DATA write failed: {e}"))?;
    timeout(IO_TIMEOUT, reader.get_mut().flush())
        .await
        .map_err(|_| "smtp DATA flush timed out".to_owned())?
        .map_err(|e| format!("smtp DATA flush failed: {e}"))
}

async fn expect_code(
    reader: &mut BufReader<SmtpStream>,
    expected: u16,
    stage: &str,
) -> Result<(), String> {
    let code = read_response_code(reader, stage).await?;
    if code != expected {
        return Err(format!(
            "smtp {stage} rejected with status {code} (expected {expected})"
        ));
    }
    Ok(())
}

async fn read_response_code(
    reader: &mut BufReader<SmtpStream>,
    stage: &str,
) -> Result<u16, String> {
    let mut line = String::new();
    let mut lines_read = 0usize;
    loop {
        line.clear();
        let n = timeout(IO_TIMEOUT, reader.read_line(&mut line))
            .await
            .map_err(|_| format!("smtp {stage} read timed out"))?
            .map_err(|e| format!("smtp {stage} read failed: {e}"))?;
        if n == 0 {
            return Err(format!("smtp {stage} connection closed unexpectedly"));
        }
        lines_read += 1;
        if lines_read > 64 {
            return Err(format!("smtp {stage} response exceeded 64 lines"));
        }
        let bytes = line.as_bytes();
        if bytes.len() < 3 {
            return Err(format!("smtp {stage} malformed short response"));
        }
        let code_str = line.get(..3).unwrap_or("");
        let code: u16 = code_str
            .parse()
            .map_err(|_| format!("smtp {stage} non-numeric status code"))?;
        if bytes.len() == 3 || bytes[3] == b' ' || bytes[3] == b'\r' || bytes[3] == b'\n' {
            return Ok(code);
        }
        if bytes[3] != b'-' {
            return Err(format!("smtp {stage} malformed continuation line"));
        }
    }
}

/// The DATA of one mail before dot-stuffing (`conformance/mail/smtp.json`): `From` is the setting
/// verbatim, `Bcc` is in no header, a text and an HTML body make a `multipart/alternative` of the
/// two in that order, and every body is quoted-printable.
fn build_mime_message(from: &str, payload: &MailItem, boundary: &str) -> String {
    let addresses = |list: &[MailItemAddress]| {
        list.iter()
            .map(|a| format_address(&a.address, a.name.as_deref()))
            .collect::<Vec<_>>()
            .join(", ")
    };
    let text = payload.text.as_deref().unwrap_or_default();
    let html = payload.html.as_deref().unwrap_or_default();

    let mut out = format!("From: {from}\r\nTo: {}\r\n", addresses(&payload.to));
    if !payload.cc.is_empty() {
        out.push_str(&format!("Cc: {}\r\n", addresses(&payload.cc)));
    }
    if let Some(reply) = payload.reply_to.as_deref().filter(|r| !r.is_empty()) {
        out.push_str(&format!("Reply-To: {reply}\r\n"));
    }
    out.push_str(&format!(
        "Subject: {}\r\nMIME-Version: 1.0\r\n",
        q_word(&payload.subject)
    ));

    if !text.is_empty() && !html.is_empty() {
        out.push_str(&format!(
            "Content-Type: multipart/alternative; boundary=\"{boundary}\"\r\n\r\n"
        ));
        for (i, (content_type, body)) in [("text/plain", text), ("text/html", html)]
            .into_iter()
            .enumerate()
        {
            if i > 0 {
                out.push_str("\r\n");
            }
            out.push_str(&format!(
                "--{boundary}\r\nContent-Transfer-Encoding: quoted-printable\r\nContent-Type: {content_type}; charset=utf-8\r\n\r\n{}",
                quoted_printable(body)
            ));
        }
        out.push_str(&format!("\r\n--{boundary}--\r\n"));
    } else {
        let (content_type, body) = if html.is_empty() {
            ("text/plain", text)
        } else {
            ("text/html", html)
        };
        out.push_str(&format!(
            "Content-Type: {content_type}; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n{}",
            quoted_printable(body)
        ));
    }
    out
}

/// A multipart boundary no part can hold: random hex, fresh for each mail.
fn random_boundary(parts: &[&str]) -> String {
    loop {
        let mut boundary = String::with_capacity(48);
        for _ in 0..3 {
            let word = RandomState::new().build_hasher().finish();
            boundary.push_str(&format!("{word:016x}"));
        }
        if !parts.iter().any(|p| p.contains(&boundary)) {
            return boundary;
        }
    }
}

pub(crate) fn contains_crlf(s: &str) -> bool {
    s.contains('\r') || s.contains('\n')
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::PathBuf;

    use serde_json::Value;

    use super::*;

    fn vector() -> Value {
        let path =
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../conformance/mail/smtp.json");
        let raw = fs::read_to_string(&path).expect("read conformance/mail/smtp.json");
        serde_json::from_str(&raw).expect("parse conformance/mail/smtp.json")
    }

    /// `conformance/mail/smtp.json`: the envelope address and the DATA of every case, byte for byte,
    /// and every `invalidFrom` refused.
    #[test]
    fn smtp_messages_are_the_shared_vectors() {
        let v = vector();
        let cases = v["cases"].as_array().expect("cases");
        assert!(!cases.is_empty(), "smtp.json has no cases");
        for case in cases {
            let name = case["name"].as_str().expect("name");
            let from = case["from"].as_str().expect("from");
            assert_eq!(
                parse_address(from).as_deref(),
                case["envelope"].as_str(),
                "envelope of {name}"
            );
            let item: MailItem = serde_json::from_value(case["payload"].clone()).expect("payload");
            let got = build_mime_message(from, &item, "BOUNDARY");
            assert_eq!(
                got,
                case["message"].as_str().expect("message"),
                "message of {name}"
            );
        }
        let invalid = v["invalidFrom"].as_array().expect("invalidFrom");
        assert!(!invalid.is_empty(), "smtp.json has no invalidFrom");
        for from in invalid {
            let from = from.as_str().expect("invalidFrom value");
            assert_eq!(
                parse_address(from),
                None,
                "the from address {from:?} is accepted"
            );
        }
    }

    #[test]
    fn a_boundary_is_random_and_in_no_part() {
        let a = random_boundary(&["x"]);
        let b = random_boundary(&["x"]);
        assert_ne!(a, b);
        assert_eq!(a.len(), 48);
    }
}
