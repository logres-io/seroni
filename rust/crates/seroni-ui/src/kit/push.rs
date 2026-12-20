//! Push listener (`ui-kit/components/push-listener.md`): the `<fc-push>` element that tells a
//! server-rendered page, the moment a push arrives, to ask the service for a fragment again.
//!
//! The element renders nothing visible. It is defined by the island `fc-push.js`, which the
//! document loads (`ViewsConfig::with_push_gateway` lists it for every document).

use serde::Deserialize;

use crate::html::{Html, HtmlBuf, validate_id, validate_path};

/// The name of the DOM event a push listener dispatches unless its props name another.
pub const DEFAULT_PUSH_EVENT: &str = "fc-push";

/// The Datastar expression a push listener's event runs: an ordinary request for the fragment,
/// whose path is read from the element's `data-refresh-url` attribute (the path never enters the
/// expression).
pub const PUSH_REFRESH: &str = "@get(el.dataset.refreshUrl)";

/// The most topics one push listener may name: the most a push ticket grants.
pub const MAX_PUSH_TOPICS: usize = 100;

/// The longest push topic (push contract section 1).
const MAX_TOPIC_CHARS: usize = 255;

/// Props for [`push_listener`] (`push-listener.md`, Props).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PushListenerProps {
    /// The element's id (required): a patch that finds the element by id keeps its stream.
    #[serde(default)]
    pub id: String,
    /// The push gateway's base URL, `{platform}/api` (required); see [`push_gateway_origin`].
    #[serde(default)]
    pub gateway: String,
    /// The push topics the element subscribes to: 1 to [`MAX_PUSH_TOPICS`], each once.
    #[serde(default)]
    pub topics: Vec<String>,
    /// The local path of the service's ticket route (required).
    #[serde(default)]
    pub ticket_url: String,
    /// The name of the DOM event; empty is [`DEFAULT_PUSH_EVENT`].
    #[serde(default)]
    pub event: String,
    /// The local path a Datastar `@get` fetches when the event arrives; empty leaves the element
    /// without a Datastar attribute, for an owner that listens for the event itself.
    #[serde(default)]
    pub refresh: String,
    /// Also accepts a plain-`http` `gateway` on `localhost` or `127.0.0.1`: for a platform on the
    /// developer's own machine. The application's wiring sets it from its environment, for `local`
    /// and `test` only; it changes nothing in the markup.
    #[serde(default)]
    pub allow_loopback: bool,
}

/// Checks a push gateway's base URL (`push-listener.md`, Checks) and returns its origin, the source
/// the page policy needs in `connect-src`: `https://platform.example.com` for
/// `https://platform.example.com/api`.
///
/// The URL is `https://host` or `https://host:port` (lower case, a port of 1 to 65535) followed by
/// path segments of letters, digits, `_` and `-`, and nothing else: no wildcard, user-info, query,
/// fragment or trailing `/`. `None` is anything else; a plain-`http` platform on the developer's own
/// machine is [`loopback_push_gateway_origin`].
#[must_use]
pub fn push_gateway_origin(gateway: &str) -> Option<String> {
    let rest = gateway.strip_prefix("https://")?;
    let (authority, path) = split_path(rest)?;
    let (host, port) = authority
        .rsplit_once(':')
        .map_or((authority, None), |(h, p)| (h, Some(p)));
    let host_ok = !host.is_empty()
        && host.split('.').all(|label| {
            !label.is_empty()
                && label
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        });
    let ok = host_ok && port.is_none_or(valid_port) && path_ok(path);
    ok.then(|| format!("https://{authority}"))
}

/// Checks a plain-`http` loopback gateway, which only `allowLoopback` takes (`push-listener.md`,
/// Checks): `http://localhost` or `http://127.0.0.1`, an optional port of 1 to 65535, then the same
/// path segments. Returns its origin. No other host over plain `http`, and not `[::1]`: a page
/// policy cannot name an IPv6 address, so a platform on it is written `localhost`.
#[must_use]
pub fn loopback_push_gateway_origin(gateway: &str) -> Option<String> {
    let rest = gateway.strip_prefix("http://")?;
    let (authority, path) = split_path(rest)?;
    let (host, port) = authority
        .rsplit_once(':')
        .map_or((authority, None), |(h, p)| (h, Some(p)));
    let ok =
        matches!(host, "localhost" | "127.0.0.1") && port.is_none_or(valid_port) && path_ok(path);
    ok.then(|| format!("http://{authority}"))
}

/// Splits `authority` from the path (`""` or `/seg/seg`).
fn split_path(rest: &str) -> Option<(&str, &str)> {
    let (authority, path) = match rest.find('/') {
        Some(i) => rest.split_at(i),
        None => (rest, ""),
    };
    (!authority.is_empty()).then_some((authority, path))
}

/// `""`, or `/segment` repeated: segments of letters, digits, `_` and `-`, no trailing `/`.
fn path_ok(path: &str) -> bool {
    path.is_empty()
        || path[1..].split('/').all(|s| {
            !s.is_empty()
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
        })
}

/// `[1-9][0-9]{0,4}`, at most 65535.
fn valid_port(port: &str) -> bool {
    !port.is_empty()
        && port.len() <= 5
        && !port.starts_with('0')
        && port.bytes().all(|b| b.is_ascii_digit())
        && port.parse::<u32>().is_ok_and(|n| n <= 65535)
}

/// Validates a push gateway's base URL before it is written into a page: `https` always, and with
/// `allow_loopback` also a plain-`http` loopback gateway ([`loopback_push_gateway_origin`]).
#[must_use]
#[expect(
    clippy::panic,
    reason = "contract section 3 rule 5: an invalid push gateway is a programming error and must panic"
)]
pub fn validate_push_gateway(gateway: &str, allow_loopback: bool) -> &str {
    if push_gateway_origin(gateway).is_some() {
        return gateway;
    }
    if loopback_push_gateway_origin(gateway).is_some() {
        if allow_loopback {
            return gateway;
        }
        panic!(
            "kit: push gateway {gateway:?} is plain http on a loopback host, which is taken only with allowLoopback (for the local and test environments)"
        );
    }
    panic!(
        "kit: invalid push gateway {gateway:?} (want https://host[:port] and path segments, for example https://platform.example.com/api)"
    );
}

/// Reports whether `topic` is a push topic (push contract section 1): an application code and one
/// or more segments (`[a-z][a-z0-9-]*(:[0-9A-Za-z_.-]+)+`), at most 255 characters, never a
/// pattern.
#[must_use]
pub fn valid_push_topic(topic: &str) -> bool {
    if topic.len() > MAX_TOPIC_CHARS {
        return false;
    }
    let mut parts = topic.split(':');
    let Some(app) = parts.next() else {
        return false;
    };
    let app_ok = app.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
        && app
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
    let mut segments = 0_usize;
    for s in parts {
        segments += 1;
        if s.is_empty()
            || !s
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
        {
            return false;
        }
    }
    app_ok && segments > 0
}

/// Validates the name of the DOM event a push listener dispatches, which becomes the key of a
/// Datastar `data-on` attribute: lower-case words joined by hyphens, at least one hyphen (so it is
/// never a browser event's name), at most 64 characters, not starting with `datastar-`.
#[must_use]
#[expect(
    clippy::panic,
    reason = "contract section 3 rule 5: an invalid event name is a programming error and must panic"
)]
pub fn validate_push_event(name: &str) -> &str {
    let words: Vec<&str> = name.split('-').collect();
    let ok = name.len() <= 64
        && !name.starts_with("datastar-")
        && words.len() >= 2
        && words.iter().enumerate().all(|(i, w)| {
            !w.is_empty()
                && w.bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
                && (i > 0 || w.as_bytes()[0].is_ascii_lowercase())
        });
    if !ok {
        panic!(
            "kit: invalid push event name {name:?} (want [a-z][a-z0-9]*(-[a-z0-9]+)+, at most 64 characters, not datastar-...)"
        );
    }
    name
}

/// The `data-topics` value: the topics joined by one space, each checked.
#[expect(
    clippy::panic,
    reason = "contract section 3 rule 5: invalid topics are a programming error and must panic"
)]
fn checked_topics(topics: &[String]) -> String {
    if topics.is_empty() || topics.len() > MAX_PUSH_TOPICS {
        panic!(
            "kit: a push listener names 1 to {MAX_PUSH_TOPICS} topics, not {}",
            topics.len()
        );
    }
    for (i, t) in topics.iter().enumerate() {
        if !valid_push_topic(t) {
            panic!(
                "kit: invalid push topic {t:?} (want {{application}}:{{segment}}(:{{segment}})*, push contract section 1)"
            );
        }
        if topics[..i].contains(t) {
            panic!("kit: push topic {t:?} is named twice");
        }
    }
    topics.join(" ")
}

/// Renders the `<fc-push>` element (`push-listener.md`): it listens at the push gateway from the
/// browser and dispatches one DOM event when something the page shows has changed; with `refresh`,
/// Datastar then fetches the fragment again. Nothing visible; the service holds no stream.
#[must_use]
pub fn push_listener(p: &PushListenerProps) -> Html {
    let event = if p.event.is_empty() {
        DEFAULT_PUSH_EVENT
    } else {
        p.event.as_str()
    };
    let event = validate_push_event(event);
    let mut b = HtmlBuf::new();
    b.open("fc-push")
        .attr("id", validate_id(&p.id))
        .bool_attr("hidden", true)
        .attr(
            "data-gateway",
            validate_push_gateway(&p.gateway, p.allow_loopback),
        )
        .attr("data-topics", &checked_topics(&p.topics))
        .attr("data-ticket-url", validate_path(&p.ticket_url))
        .attr("data-event", event);
    if !p.refresh.is_empty() {
        b.attr("data-refresh-url", validate_path(&p.refresh))
            .attr(&format!("data-on:{event}"), PUSH_REFRESH);
    }
    b.gt().close("fc-push");
    b.finish()
}

/// The push listener of a component that is live in one of two ways (`long-run.md`, "Two ways to
/// stay live"): over its own stream (`live`), or through the push gateway, which takes `gateway`,
/// `topic`, `ticket_url` and `refresh` together. `None` when none of the four is given. Some of
/// them without the others, or any of them with `live`, is refused: a component is live in one
/// way. The listener's id is the component's id with `-push`.
#[expect(
    clippy::panic,
    reason = "contract section 3 rule 5: an inconsistent mode is a programming error and must panic"
)]
pub(crate) fn gateway_listener(
    id: &str,
    live: &str,
    gateway: &str,
    topic: &str,
    ticket_url: &str,
    refresh: &str,
    allow_loopback: bool,
) -> Option<PushListenerProps> {
    let given = [gateway, topic, ticket_url, refresh]
        .iter()
        .filter(|v| !v.is_empty())
        .count();
    match given {
        0 => return None,
        4 => {}
        _ => panic!(
            "kit: gateway, topic, ticketUrl and refresh are given together or not at all (long-run.md, Two ways to stay live)"
        ),
    }
    if !live.is_empty() {
        panic!(
            "kit: a component is live through its stream (live) or through the push gateway, not both (long-run.md, Two ways to stay live)"
        );
    }
    let listener = PushListenerProps {
        id: format!("{}-push", validate_id(id)),
        gateway: validate_push_gateway(gateway, allow_loopback).to_owned(),
        topics: vec![topic.to_owned()],
        ticket_url: validate_path(ticket_url).to_owned(),
        event: String::new(),
        refresh: validate_path(refresh).to_owned(),
        allow_loopback,
    };
    // The topic is checked in every state, though the listener is rendered only while the run is
    // active.
    let _ = checked_topics(&listener.topics);
    Some(listener)
}

#[cfg(test)]
mod tests {
    use std::panic::{UnwindSafe, catch_unwind};

    use super::*;

    fn panics(f: impl FnOnce() + UnwindSafe) -> bool {
        catch_unwind(f).is_err()
    }

    #[test]
    fn https_gateway_origins() {
        for (url, origin) in [
            (
                "https://platform.example.com/api",
                "https://platform.example.com",
            ),
            (
                "https://platform.example.com",
                "https://platform.example.com",
            ),
            (
                "https://a-b.example.com:8443/tenants/acme_1/api",
                "https://a-b.example.com:8443",
            ),
            ("https://localhost:65535/api", "https://localhost:65535"),
        ] {
            assert_eq!(push_gateway_origin(url).as_deref(), Some(origin), "{url}");
        }
        for bad in [
            "",
            "platform.example.com/api",
            "https://",
            "https:///api",
            "https://Platform.example.com/api",
            "https://*.example.com/api",
            "https://user@example.com/api",
            "https://example.com/api/",
            "https://example.com/",
            "https://example.com//api",
            "https://example.com/api?x=1",
            "https://example.com/api#f",
            "https://example.com/a.b",
            "https://example.com:0/api",
            "https://example.com:08/api",
            "https://example.com:65536/api",
            "https://example.com:/api",
            "https://example.com./api",
            "https://exa mple.com/api",
            "http://platform.example.com/api",
            "http://localhost:8080/api",
            "ftp://example.com/api",
            " https://example.com/api",
        ] {
            assert_eq!(push_gateway_origin(bad), None, "{bad:?}");
        }
    }

    // The lists of Go's `TestLoopbackPushGatewayOrigin`, which `push-listener.md` says the other
    // languages copy.
    #[test]
    fn loopback_gateway_origins() {
        for (url, origin) in [
            ("http://localhost/api", "http://localhost"),
            ("http://localhost:8080/api", "http://localhost:8080"),
            ("http://localhost:8080", "http://localhost:8080"),
            ("http://127.0.0.1:8080/api", "http://127.0.0.1:8080"),
            ("http://127.0.0.1/api", "http://127.0.0.1"),
            (
                "http://localhost:65535/tenants/acme_1/api",
                "http://localhost:65535",
            ),
            ("http://localhost:1/api", "http://localhost:1"),
        ] {
            assert_eq!(
                loopback_push_gateway_origin(url).as_deref(),
                Some(origin),
                "{url}"
            );
            // never a gateway without the choice
            assert_eq!(push_gateway_origin(url), None, "{url}");
            assert!(
                panics(|| {
                    let _checked = validate_push_gateway(url, false);
                }),
                "{url}"
            );
            assert_eq!(validate_push_gateway(url, true), url);
            let props = PushListenerProps {
                id: "live".to_owned(),
                gateway: url.to_owned(),
                topics: vec!["orders:board".to_owned()],
                ticket_url: "/ui/push/ticket".to_owned(),
                ..PushListenerProps::default()
            };
            assert!(
                panics(|| {
                    let _checked = push_listener(&props);
                }),
                "{url}"
            );
            let allowed = PushListenerProps {
                allow_loopback: true,
                ..props
            };
            assert!(
                push_listener(&allowed)
                    .as_str()
                    .contains(&format!(" data-gateway=\"{url}\" ")),
                "{url}"
            );
        }
        for bad in [
            "",
            "http://",
            "http:///api",
            "localhost:8080/api",
            "//localhost:8080/api",
            "https://localhost:8080/api",
            "http://[::1]:8080/api",
            "http://[::1]/api",
            "http://::1/api",
            "http://[0:0:0:0:0:0:0:1]:8080/api",
            "http://platform.example.com/api",
            "http://localhost.example.com/api",
            "http://sub.localhost:8080/api",
            "http://127.0.0.2:8080/api",
            "http://127.1:8080/api",
            "http://0.0.0.0:8080/api",
            "http://10.0.0.1:8080/api",
            "http://2130706433:8080/api",
            "http://0x7f.0.0.1:8080/api",
            "http://127.0.0.1.example.com/api",
            "http://Localhost:8080/api",
            "HTTP://localhost:8080/api",
            "http://LOCALHOST/api",
            "http://localhost:0/api",
            "http://localhost:65536/api",
            "http://localhost:99999/api",
            "http://localhost:/api",
            "http://localhost:80a/api",
            "http://localhost:8080/",
            "http://localhost:8080/api/",
            "http://localhost:8080//api",
            "http://localhost:8080/api?x=1",
            "http://localhost:8080/api#x",
            "http://localhost:8080/a.b",
            "http://localhost:8080/a b",
            "http://user@localhost:8080/api",
            "http://user:pw@localhost:8080/api",
            "http://localhost@evil.example/api",
            "http://localhost:8080/api http://evil.example",
            "http://localhost:8080/api'; script-src *",
            " http://localhost:8080/api",
            "http://localhost:8080/api\n",
            "ws://localhost:8080/api",
        ] {
            assert_eq!(loopback_push_gateway_origin(bad), None, "{bad:?}");
            if push_gateway_origin(bad).is_some() {
                continue; // an https gateway is rendered with or without the choice
            }
            assert!(
                panics(|| {
                    let _checked = validate_push_gateway(bad, true);
                }),
                "{bad:?}"
            );
        }
        // the choice takes nothing away: an https gateway is still a gateway
        assert_eq!(
            validate_push_gateway("https://platform.example.com/api", true),
            "https://platform.example.com/api"
        );
    }

    #[test]
    fn topics_and_events() {
        assert!(valid_push_topic("orders:board"));
        assert!(valid_push_topic("fulfil:store:12:dock"));
        for bad in [
            "",
            "orders",
            "orders:",
            "Orders:board",
            "orders:{id}",
            "orders:*",
            "orders:a b",
            "1orders:board",
        ] {
            assert!(!valid_push_topic(bad), "{bad}");
        }
        assert!(!valid_push_topic(&format!("orders:{}", "x".repeat(249))));
        assert!(valid_push_topic(&format!("orders:{}", "x".repeat(248))));
        for ok in ["fc-push", "dock-changed", "a-b-c1"] {
            assert_eq!(validate_push_event(ok), ok);
        }
        for bad in [
            "click",
            "Fc-push",
            "fc--push",
            "-fc",
            "fc-",
            "datastar-x",
            "fc_push",
        ] {
            assert!(
                panics(|| {
                    let _checked = validate_push_event(bad);
                }),
                "{bad}"
            );
        }
        let long = format!("a-{}", "b".repeat(63));
        assert!(panics(|| {
            let _checked = validate_push_event(&long);
        }));
    }

    #[test]
    fn a_listener_refuses_what_it_cannot_write_safely() {
        let good = PushListenerProps {
            id: "live".to_owned(),
            gateway: "https://platform.example.com/api".to_owned(),
            topics: vec!["orders:board".to_owned()],
            ticket_url: "/ui/push/ticket".to_owned(),
            ..PushListenerProps::default()
        };
        assert!(!push_listener(&good).as_str().contains("data-refresh-url"));
        let many: Vec<String> = (0..=MAX_PUSH_TOPICS)
            .map(|i| format!("orders:t{i}"))
            .collect();
        let cases = [
            PushListenerProps {
                id: "1x".to_owned(),
                ..good.clone()
            },
            PushListenerProps {
                topics: Vec::new(),
                ..good.clone()
            },
            PushListenerProps {
                topics: many,
                ..good.clone()
            },
            PushListenerProps {
                topics: vec!["orders:a".to_owned(), "orders:a".to_owned()],
                ..good.clone()
            },
            PushListenerProps {
                topics: vec!["orders:{id}".to_owned()],
                ..good.clone()
            },
            PushListenerProps {
                ticket_url: "https://evil.example/t".to_owned(),
                ..good.clone()
            },
            PushListenerProps {
                ticket_url: "//evil.example".to_owned(),
                ..good.clone()
            },
            PushListenerProps {
                refresh: "/a?b=c".to_owned(),
                ..good.clone()
            },
            PushListenerProps {
                event: "click".to_owned(),
                ..good.clone()
            },
        ];
        for (i, c) in cases.into_iter().enumerate() {
            assert!(
                panics(|| {
                    let _checked = push_listener(&c);
                }),
                "case {i}"
            );
        }
        let hundred: Vec<String> = (0..MAX_PUSH_TOPICS)
            .map(|i| format!("orders:t{i}"))
            .collect();
        let ok = PushListenerProps {
            topics: hundred,
            ..good
        };
        assert!(
            push_listener(&ok)
                .as_str()
                .contains("data-topics=\"orders:t0 orders:t1")
        );
    }
}
