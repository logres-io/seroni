//! Standalone direct SMTP delivery for `mail.driver=smtp` (`docs/contracts/standalone.md` §4).
//!
//! Uses `tokio::net::TcpStream` and `tokio-rustls` with `webpki-roots` so standalone deployments
//! deliver transactional mail from the `outbox_messages` table (`type = 'MAIL'`) with zero extra
//! runtime dependencies. Never logs or embeds recipient addresses or SMTP credentials in errors.

use std::fmt;
use std::io;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context as TaskContext, Poll};
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use rustls::pki_types::ServerName;
use rustls::{ClientConfig, RootCertStore};
use serde::Deserialize;
use seroni_core::Secret;
use seroni_core::config::ConfigEnum;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader, ReadBuf};
use tokio::net::TcpStream;
use tokio::time::timeout;
use tokio_rustls::TlsConnector;
use tokio_rustls::client::TlsStream;

const IO_TIMEOUT: Duration = Duration::from_secs(30);
const BOUNDARY_PREFIX: &str = "seroni-mail-part-";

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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OutboxAddress {
    address: String,
    #[serde(default)]
    name: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OutboxMailPayload {
    #[serde(default)]
    id: String,
    #[serde(default)]
    to: Vec<OutboxAddress>,
    #[serde(default)]
    cc: Vec<OutboxAddress>,
    #[serde(default)]
    bcc: Vec<OutboxAddress>,
    #[serde(default)]
    reply_to: Option<OutboxAddress>,
    #[serde(default)]
    subject: String,
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    html: Option<String>,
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

/// Delivers one serialized `MAIL` outbox JSON payload over SMTP.
///
/// Errors intentionally omit recipient addresses and SMTP credentials.
pub(crate) async fn deliver_outbox_json(
    cfg: &SmtpConfig,
    payload_json: &str,
) -> Result<(), String> {
    let payload: OutboxMailPayload = serde_json::from_str(payload_json)
        .map_err(|_| "malformed mail outbox payload".to_owned())?;
    if payload.to.is_empty() {
        return Err("mail outbox payload has no 'to' recipients".to_owned());
    }
    if contains_crlf(&cfg.from) {
        return Err("mail.smtp.from contains CR or LF".to_owned());
    }
    if contains_crlf(&payload.subject) {
        return Err("mail subject contains CR or LF".to_owned());
    }

    let mut recipients =
        Vec::with_capacity(payload.to.len() + payload.cc.len() + payload.bcc.len());
    for addr in payload.to.iter().chain(&payload.cc).chain(&payload.bcc) {
        if addr.address.trim().is_empty() || contains_crlf(&addr.address) {
            return Err("mail recipient address is invalid".to_owned());
        }
        if let Some(name) = &addr.name
            && contains_crlf(name)
        {
            return Err("mail recipient display name contains CR or LF".to_owned());
        }
        recipients.push(addr.address.as_str());
    }
    if let Some(reply) = &payload.reply_to {
        if reply.address.trim().is_empty() || contains_crlf(&reply.address) {
            return Err("mail reply-to address is invalid".to_owned());
        }
        if let Some(name) = &reply.name
            && contains_crlf(name)
        {
            return Err("mail reply-to display name contains CR or LF".to_owned());
        }
    }

    let mime_body = build_mime_message(&cfg.from, &payload);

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
        let encoded = BASE64.encode(&raw);
        send_cmd(&mut reader, &format!("AUTH PLAIN {encoded}")).await?;
        expect_code(&mut reader, 235, "AUTH PLAIN").await?;
    }

    send_cmd(&mut reader, &format!("MAIL FROM:<{}>", cfg.from)).await?;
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
    for line in msg.split("\r\n") {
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

fn build_mime_message(from: &str, payload: &OutboxMailPayload) -> String {
    let mut out = String::new();
    out.push_str("From: <");
    out.push_str(from);
    out.push_str(">\r\n");

    out.push_str("To: ");
    format_addresses(&mut out, &payload.to);
    out.push_str("\r\n");

    if !payload.cc.is_empty() {
        out.push_str("Cc: ");
        format_addresses(&mut out, &payload.cc);
        out.push_str("\r\n");
    }
    if let Some(reply) = &payload.reply_to {
        out.push_str("Reply-To: ");
        format_address(&mut out, reply);
        out.push_str("\r\n");
    }

    out.push_str("Subject: ");
    encode_header_value(&mut out, &payload.subject);
    out.push_str("\r\n");

    if !payload.id.is_empty() && !contains_crlf(&payload.id) {
        out.push_str("Message-ID: <");
        out.push_str(&payload.id);
        out.push_str("@standalone.invalid>\r\n");
    }
    out.push_str("MIME-Version: 1.0\r\n");

    match (payload.text.as_deref(), payload.html.as_deref()) {
        (Some(text), Some(html)) => {
            let boundary = format!("{BOUNDARY_PREFIX}{}", sanitize_boundary(&payload.id));
            out.push_str("Content-Type: multipart/alternative; boundary=\"");
            out.push_str(&boundary);
            out.push_str("\"\r\n\r\n");

            out.push_str("--");
            out.push_str(&boundary);
            out.push_str("\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n");
            write_wrapped_base64(&mut out, text.as_bytes());
            out.push_str("\r\n");

            out.push_str("--");
            out.push_str(&boundary);
            out.push_str("\r\nContent-Type: text/html; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n");
            write_wrapped_base64(&mut out, html.as_bytes());
            out.push_str("\r\n--");
            out.push_str(&boundary);
            out.push_str("--");
        }
        (Some(text), None) => {
            out.push_str("Content-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n");
            write_wrapped_base64(&mut out, text.as_bytes());
        }
        (None, Some(html)) => {
            out.push_str("Content-Type: text/html; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n");
            write_wrapped_base64(&mut out, html.as_bytes());
        }
        (None, None) => {
            out.push_str("Content-Type: text/plain; charset=UTF-8\r\n\r\n");
        }
    }
    out
}

fn format_addresses(out: &mut String, addrs: &[OutboxAddress]) {
    for (i, addr) in addrs.iter().enumerate() {
        if i > 0 {
            out.push_str(", ");
        }
        format_address(out, addr);
    }
}

fn format_address(out: &mut String, addr: &OutboxAddress) {
    if let Some(name) = addr.name.as_deref()
        && !name.trim().is_empty()
    {
        encode_header_value(out, name);
        out.push_str(" <");
        out.push_str(&addr.address);
        out.push('>');
    } else {
        out.push('<');
        out.push_str(&addr.address);
        out.push('>');
    }
}

fn encode_header_value(out: &mut String, value: &str) {
    if value.is_ascii() && !value.contains('"') && !value.contains('\\') {
        out.push_str(value);
    } else {
        out.push_str("=?UTF-8?B?");
        out.push_str(&BASE64.encode(value.as_bytes()));
        out.push_str("?=");
    }
}

fn write_wrapped_base64(out: &mut String, bytes: &[u8]) {
    let encoded = BASE64.encode(bytes);
    let raw = encoded.as_bytes();
    let mut offset = 0;
    while offset < raw.len() {
        if offset > 0 {
            out.push_str("\r\n");
        }
        let end = (offset + 76).min(raw.len());
        if let Some(chunk) = encoded.get(offset..end) {
            out.push_str(chunk);
        }
        offset = end;
    }
}

fn sanitize_boundary(id: &str) -> String {
    let clean: String = id
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .take(32)
        .collect();
    if clean.is_empty() {
        "default".to_owned()
    } else {
        clean
    }
}

pub(crate) fn contains_crlf(s: &str) -> bool {
    s.contains('\r') || s.contains('\n')
}
