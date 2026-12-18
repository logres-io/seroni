//! The pieces of the SMTP message of `mail.driver=smtp` (`conformance/mail/smtp.json`): RFC 2047
//! encoded words, quoted-printable bodies, and the addresses of the envelope and the headers.
//!
//! Small encoders written here rather than taken from a crate: their output must equal the shared
//! vector byte for byte, so each rule is spelled out where it can be read.

/// Longest content of one encoded word: 75 less `=?utf-8?q?` and `?=`.
const WORD_CONTENT_MAX: usize = 63;
/// Most bytes of one base64 encoded word that keep it within [`WORD_CONTENT_MAX`].
const WORD_BASE64_MAX: usize = WORD_CONTENT_MAX / 4 * 3;
/// Longest quoted-printable line, with its soft break `=`.
const QP_LINE_MAX: usize = 76;

const UPPER_HEX: &[u8; 16] = b"0123456789ABCDEF";
const BASE64_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// Standard base64 with padding.
pub(crate) fn base64(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        for i in 0..4 {
            if i <= chunk.len() {
                let idx = usize::try_from((n >> (18 - 6 * i)) & 0x3f).unwrap_or(0);
                out.push(char::from(BASE64_ALPHABET[idx]));
            } else {
                out.push('=');
            }
        }
    }
    out
}

fn needs_encoding(s: &str) -> bool {
    s.chars().any(|c| !(' '..='~').contains(&c) && c != '\t')
}

/// A header value as `Q` encoded words (`=?utf-8?q?...?=`, split at 75 characters) when it holds
/// anything beyond printable ASCII and tab; unchanged otherwise.
pub(crate) fn q_word(s: &str) -> String {
    if !needs_encoding(s) {
        return s.to_owned();
    }
    let mut out = String::from("=?utf-8?q?");
    let mut current = 0usize;
    for c in s.chars() {
        let literal = (' '..='~').contains(&c) && c != '=' && c != '?' && c != '_';
        let enc_len = if literal { 1 } else { 3 * c.len_utf8() };
        if current + enc_len > WORD_CONTENT_MAX {
            out.push_str("?= =?utf-8?q?");
            current = 0;
        }
        current += enc_len;
        if c == ' ' {
            out.push('_');
        } else if literal {
            out.push(c);
        } else {
            let mut buf = [0u8; 4];
            for b in c.encode_utf8(&mut buf).bytes() {
                out.push('=');
                out.push(char::from(UPPER_HEX[usize::from(b >> 4)]));
                out.push(char::from(UPPER_HEX[usize::from(b & 0x0f)]));
            }
        }
    }
    out.push_str("?=");
    out
}

/// A header value as `B` encoded words (`=?utf-8?b?...?=`): one word when its base64 fits, else
/// words of at most 45 bytes that never split a character.
pub(crate) fn b_word(s: &str) -> String {
    let mut parts: Vec<&str> = Vec::new();
    if s.len().div_ceil(3) * 4 <= WORD_CONTENT_MAX {
        parts.push(s);
    } else {
        let mut start = 0usize;
        let mut len = 0usize;
        for (i, c) in s.char_indices() {
            if len + c.len_utf8() > WORD_BASE64_MAX {
                parts.push(&s[start..i]);
                start = i;
                len = 0;
            }
            len += c.len_utf8();
        }
        parts.push(&s[start..]);
    }
    let words: Vec<String> = parts
        .iter()
        .map(|p| format!("=?utf-8?b?{}?=", base64(p.as_bytes())))
        .collect();
    words.join(" ")
}

/// The quoted-printable writer: the bytes so far and the length of the line being written.
struct QuotedPrintable {
    out: Vec<u8>,
    col: usize,
}

impl QuotedPrintable {
    fn soft_break(&mut self) {
        self.out.extend_from_slice(b"=\r\n");
        self.col = 0;
    }

    /// A byte as itself, after a soft break when the line is full.
    fn literal(&mut self, b: u8) {
        if self.col == QP_LINE_MAX - 1 {
            self.soft_break();
        }
        self.out.push(b);
        self.col += 1;
    }

    /// A byte as `=XX`, after a soft break when the three characters would not fit.
    fn encoded(&mut self, b: u8) {
        if QP_LINE_MAX - 1 - self.col < 3 {
            self.soft_break();
        }
        self.out.push(b'=');
        self.out.push(UPPER_HEX[usize::from(b >> 4)]);
        self.out.push(UPPER_HEX[usize::from(b & 0x0f)]);
        self.col += 3;
    }

    /// A blank at the end of a line is encoded, since a transport may strip it.
    fn encode_trailing_blank(&mut self) {
        if let Some(&last) = self.out.last()
            && self.col > 0
            && (last == b' ' || last == b'\t')
        {
            self.out.pop();
            self.col -= 1;
            self.encoded(last);
        }
    }

    fn end_line(&mut self) {
        self.encode_trailing_blank();
        self.out.extend_from_slice(b"\r\n");
        self.col = 0;
    }
}

/// A body as quoted-printable: every line break is CRLF (a lone CR or LF too), trailing blanks are
/// encoded, and lines are at most 76 characters with `=` soft breaks.
pub(crate) fn quoted_printable(body: &str) -> String {
    let mut w = QuotedPrintable {
        out: Vec::with_capacity(body.len() + body.len() / 8),
        col: 0,
    };
    let mut after_cr = false;
    for &b in body.as_bytes() {
        match b {
            b'\n' | b'\r' => {
                if after_cr && b == b'\n' {
                    after_cr = false;
                    continue;
                }
                after_cr = b == b'\r';
                w.end_line();
                continue;
            }
            b'!'..=b'<' | b'>'..=b'~' | b' ' | b'\t' => w.literal(b),
            _ => w.encoded(b),
        }
        after_cr = false;
    }
    w.encode_trailing_blank();
    // Every byte written is ASCII.
    String::from_utf8_lossy(&w.out).into_owned()
}

/// An RFC 5322 `atext` character other than the dot: not a control, blank or special.
fn is_atext(c: char) -> bool {
    c > ' ' && c != '\u{7f}' && !"()<>[]:;@\\,\".".contains(c)
}

/// Reads a quoted string at the start of `s`; returns its text and what follows the closing quote.
fn quoted_string(s: &str) -> Option<(String, &str)> {
    let mut chars = s.char_indices();
    if chars.next()?.1 != '"' {
        return None;
    }
    let mut text = String::new();
    while let Some((i, c)) = chars.next() {
        match c {
            '"' => return Some((text, &s[i + 1..])),
            '\\' => text.push(chars.next()?.1),
            c if c == '\r' || c == '\n' => return None,
            c => text.push(c),
        }
    }
    None
}

/// The bare `local@domain` of one mailbox (`a@b`, `<a@b>` or `Name <a@b>`), or `None` when `raw`
/// is not exactly one. Dots in the local part are accepted wherever they stand (as `net/mail`
/// does), and a quoted local part is returned unquoted.
pub(crate) fn parse_address(raw: &str) -> Option<String> {
    let s = raw.trim_matches([' ', '\t']);
    if s.is_empty() {
        return None;
    }
    // The first `<` outside a quoted string opens the angle address.
    let mut angle = None;
    let mut rest = s;
    let mut offset = 0usize;
    while !rest.is_empty() {
        if rest.starts_with('"') {
            let (_, after) = quoted_string(rest)?;
            offset += rest.len() - after.len();
            rest = after;
            continue;
        }
        let c = rest.chars().next()?;
        if c == '<' {
            angle = Some(offset);
            break;
        }
        offset += c.len_utf8();
        rest = &rest[c.len_utf8()..];
    }
    let Some(open) = angle else {
        return addr_spec(s);
    };
    let phrase = &s[..open];
    let mut p = phrase;
    while !p.is_empty() {
        if p.starts_with('"') {
            p = quoted_string(p)?.1;
        } else {
            let c = p.chars().next()?;
            if !(is_atext(c) || c == '.' || c == ' ' || c == '\t') {
                return None;
            }
            p = &p[c.len_utf8()..];
        }
    }
    let inner = s[open + 1..].strip_suffix('>')?;
    if inner.contains(['<', '>']) {
        return None;
    }
    addr_spec(inner.trim_matches([' ', '\t']))
}

fn addr_spec(t: &str) -> Option<String> {
    let (local, after) = if t.starts_with('"') {
        let (local, after) = quoted_string(t)?;
        (local, after.strip_prefix('@')?)
    } else {
        let at = t.find('@')?;
        let local = &t[..at];
        if !local.chars().all(|c| is_atext(c) || c == '.') {
            return None;
        }
        (local.to_owned(), &t[at + 1..])
    };
    if local.is_empty() || after.is_empty() {
        return None;
    }
    let domain_ok = after.chars().all(|c| is_atext(c) || c == '.')
        || (after.starts_with('[')
            && after.ends_with(']')
            && !after[1..after.len() - 1].contains(['[', ']', ' ', '\t', '\\']));
    domain_ok.then(|| format!("{local}@{after}"))
}

fn quote_string(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for c in s.chars() {
        if c == '"' || c == '\\' {
            out.push('\\');
        }
        out.push(c);
    }
    out.push('"');
    out
}

/// One address of a `To` or `Cc` header: `<local@domain>` (the local part quoted when it holds
/// more than atoms joined by single dots), preceded by the display name: quoted when it is
/// printable ASCII, else an encoded word.
pub(crate) fn format_address(address: &str, name: Option<&str>) -> String {
    let (local, domain) = address
        .rfind('@')
        .map_or((address, ""), |at| (&address[..at], &address[at + 1..]));
    let bytes = local.as_bytes();
    let quote_local = local.char_indices().any(|(i, c)| {
        if is_atext(c) {
            return false;
        }
        !(c == '.' && i > 0 && bytes[i - 1] != b'.' && i + 1 < bytes.len() && bytes[i + 1] != b'.')
    });
    let local = if quote_local {
        quote_string(local)
    } else {
        local.to_owned()
    };
    let spec = format!("<{local}@{domain}>");
    let Some(name) = name.filter(|n| !n.is_empty()) else {
        return spec;
    };
    if name
        .chars()
        .all(|c| (c > ' ' && c <= '~') || c == ' ' || c == '\t')
    {
        return format!("{} {spec}", quote_string(name));
    }
    if name.contains(|c| "\"#$%&'(),.:;<>@[]^`{|}~".contains(c)) {
        format!("{} {spec}", b_word(name))
    } else {
        format!("{} {spec}", q_word(name))
    }
}
