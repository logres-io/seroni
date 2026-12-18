# Push listener (a page that updates the moment a push arrives)

**Source:** new (2026-12-18; `docs/contracts/server-rendered-ui.md` section 21)  
**Mechanism:** (d) island (`<fc-push>` web element, `fc-push.js`); (c) a Datastar `@get` that re-renders a fragment  

## Purpose

Tells a server-rendered page that something it shows has changed, the moment the push arrives, so the page can ask the server for that part again. The service holds no stream: the element listens at the platform's push gateway from the browser, with a ticket the service mints for the signed-in reader. A push is only the signal. What the page shows always comes from the server, through an ordinary request that applies the normal access checks.

The element renders nothing visible. It is one part of three:

1. this element, which turns pushes into one DOM event;
2. a Datastar attribute that reacts to the event and fetches a fragment (on the element itself when `refresh` is given, or on an owner that listens for the bubbling event);
3. the service's ticket route (`POST {prefix}/push/ticket`, contract section 21 rule 4).

When the gateway cannot be used (it is not reachable, the page's origin is not one of its allowed origins, it refuses the subscription), the element still does its job, slower: it dispatches the event every 15 seconds.

## Structure

```html
<fc-push id="orders-live" hidden data-gateway="https://platform.example.com/api" data-topics="orders:board" data-ticket-url="/ui/push/ticket" data-event="fc-push" data-refresh-url="/orders" data-on:fc-push="@get(el.dataset.refreshUrl)"></fc-push>
```

Several topics, and an event of the page's own that an owner listens for (no `refresh`):

```html
<fc-push id="dock-live" hidden data-gateway="https://platform.example.com/api" data-topics="fulfil:store:12:dock fulfil:announcements" data-ticket-url="/ui/push/ticket" data-event="dock-changed"></fc-push>
```

## Parts

| Part | Element | Classes / attributes | Role |
|---|---|---|---|
| Root | `<fc-push>` | `id`; `hidden`; no classes, no children | custom element; never shown |
| Gateway | on the root | `data-gateway` = `gateway` | the push gateway's base URL, `{platform}/api` |
| Topics | on the root | `data-topics` = the topics joined by one space | what the element subscribes to |
| Ticket path | on the root | `data-ticket-url` = `ticketUrl` | where the element asks the service for a ticket |
| Event | on the root | `data-event` = `event`, `fc-push` when absent | the name of the DOM event the element dispatches |
| Refresh hook | on the root, only with `refresh` | `data-refresh-url` = `refresh`; `data-on:{event}="@get(el.dataset.refreshUrl)"` | (c) fetches the fragment; the path never enters the expression |

## Props

Language-neutral parameters (see `_conventions.md`, Props). Fixtures, from the ui-kit root: `fixtures/push-listener`.

| Prop | Type | Default | Notes |
|---|---|---|---|
| `id` | string | - | required (`[A-Za-z][A-Za-z0-9_-]*`). A patch keeps an element it finds by id, so the stream is not opened again |
| `gateway` | string | - | required; the gateway's base URL, see "Checks" |
| `topics` | list<string> | - | required; 1 to 100 push topics, each once |
| `ticketUrl` | string | - | required; the local path of the service's ticket route |
| `event` | string | `fc-push` | the name of the event |
| `refresh` | string | - | the local path a Datastar `@get` fetches when the event arrives; without it the element only dispatches the event |
| `allowLoopback` | bool | `false` | also accepts a plain-http `gateway` on `localhost` or `127.0.0.1`, see "Checks". For a platform on the developer's own machine; changes nothing in the markup |

### Checks

Anything else is refused, as an unknown variant is (a programming error, while rendering):

| Value | Rule |
|---|---|
| `gateway` | `https://host`, `https://host:port`, then optional path segments: `^https://[a-z0-9-]+(\.[a-z0-9-]+)*(:[1-9][0-9]{0,4})?(/[A-Za-z0-9_-]+)*$` with a port of at most 65535. Lower case, no wildcard, no user-info, no query, no fragment, no trailing `/`. Its origin (the part before the path) is the source the page policy needs in `connect-src` (contract section 6 rule 1) |
| `gateway` with `allowLoopback` | the rule above, or plain http on a loopback host: `^http://(localhost\|127\.0\.0\.1)(:[1-9][0-9]{0,4})?(/[A-Za-z0-9_-]+)*$` with a port of at most 65535. No other host over plain http, and not `[::1]`: a page policy cannot name an IPv6 address, so write such a platform as `localhost` |
| `gateway` on a loopback host without `allowLoopback` | refused. The message says that `allowLoopback` would take it, and that it is for local and test |
| a topic | a push topic (push contract section 1): `[a-z][a-z0-9-]*(:[0-9A-Za-z_.-]+)+`, at most 255 characters. Never a pattern: no `{placeholder}`, no `*` |
| `topics` | at least 1, at most 100, none repeated |
| `ticketUrl`, `refresh` | local paths (`/[A-Za-z0-9/_-]*`, not `//`), as `path` is for `autocomplete.md` |
| `event` | `[a-z][a-z0-9]*(-[a-z0-9]+)+`, at most 64 characters, not starting with `datastar-`. The hyphen is required, so the name is never a browser event's (`click`, `error`) |

`allowLoopback` is a choice the application's wiring makes from its environment, for the `local` and `test` environments only (contract section 21 rules 5 and 6; Go `fwui` sets it from `APP_ENV`). The kit does not read the environment, and a template never sets the prop from request input. The page policy must take the same origin by the same choice (Go `views.WithLoopbackConnectSources`).

The fixtures hold the accepted cases: `loopback`, `loopback-ip` and `loopback-https` (an https gateway with `allowLoopback` renders as without it). A fixture cannot express a refusal, so each implementation tests the refusals itself (Go: `TestLoopbackPushGatewayOrigin` in `go/ui/kit/push_test.go`, whose lists the other languages copy).

## Accessibility

The element has the `hidden` attribute and no content: it is not in the accessibility tree and not in the Tab order. What changes on the page is the fragment a patch morphs; give a region that should be announced its own `role="status"`, as `long-run.md` does for the state.

## Behaviour

`fc-push.js` (loaded by the page, once: section 6 rule 5) defines the element. Without the script, or before it loads, the element does nothing and the page shows what the server rendered.

- **(d) Ticket.** When it is connected the element posts `{"topics": [...]}` as JSON to `data-ticket-url`, same-origin, with the session cookie (`credentials: "same-origin"`, redirects refused). There is no CSRF token to send: the service's rule for a same-origin `fetch` with a JSON body applies (contract section 8, sessions contract 7.2). The answer is `{"ticket": "..."}`. The element never stores a ticket: it asks for a new one before every subscribe.
- **(d) Subscribe and listen.** It subscribes at `{gateway}/push/subscriptions` with the topics and the ticket and listens at `{gateway}/push/stream`, with the push reader core (`ui/packages/push/src/core.ts`, bundled unchanged). The gateway is another origin: the requests carry no cookie (`credentials: "omit"`).
- **(d) The event.** The element dispatches a `CustomEvent` named by `data-event` on itself. It bubbles and carries no data. It is dispatched on a push on one of the topics, when the stream reports `subscribed` (so state that was read before the stream opened is read again) and on `reset`. Events are coalesced: the first cause starts a 150 ms timer, the event is dispatched when it ends, and causes in between add nothing. A burst gives one event.
- **(d) Renewal.** When the gateway ends the stream with `auth-expired`, or no longer accepts the stream token, the reader subscribes again, with a new ticket. A stream that drops is resumed with the same token and the last id. All of this is the reader's.
- **(d) Fallback.** The element is in its fallback when the ticket request fails, the gateway cannot be reached (a network error, a refused cross-origin request, a `connect-src` that does not name the gateway), the gateway refuses the subscription (any `4xx`), the stream breaks, the stream is not open ten seconds after the element started or the stream last was, or the gateway granted only some of the topics. In its fallback it dispatches the event at once and then every 15 seconds; while the document is hidden an interval's event is skipped, and one is dispatched when the document is shown again. It keeps trying the gateway with the reader's backoff (3 seconds doubling to at most 60, with jitter); a reader that gave up after `403 NO_TOPICS` is started again after 60 seconds. It leaves the fallback when the stream reports `subscribed` with every topic granted.
- **(d) What is logged.** One `console.warn` for each distinct reason, per element: `fc-push: {reason}; refreshing every 15 seconds instead`. The reason is built from an HTTP status and a code of letters, digits and `_` only. A ticket, a stream token, a URL and a server's message are never logged.
- **(d) Removal.** When the element leaves the document it ends its stream and its timers and dispatches nothing more. A move inside the document (a morph that reorders) keeps the stream. A change of `data-gateway`, `data-topics`, `data-ticket-url` or `data-event` subscribes again.
- **(c) The re-render.** With `refresh`, `data-on:{event}` runs `@get(el.dataset.refreshUrl)`: an ordinary Datastar request. The server answers one render as a patch and closes the response; it holds no connection. The usual target is the page itself, whose handler answers a Datastar request with the `#fw-page` fragment (contract section 5 rule 2). A request that is still in flight when the next event arrives is cancelled by the new one (Datastar's rule for the same element and method).

## Notes for a template author

- The gateway address is the application's configuration, handed to the kit by the application (Go `fwui.WithPushGateway`), and so is `allowLoopback`. Do not render the element when there is none: a page without a gateway uses the polling bridge (`fwui.Live`, `PushLive.stream`, `seroni_ui::live_stream`) or does not update by itself.
- The topics are the server's choice for this reader, and the ticket route checks each against the declared push rules for the signed-in Context. Never build a topic from request input without that.
- A patch that contains the element must keep its `id` and its attributes unchanged while the page should stay live, and leave the element out when it should stop (`long-run.md` does this when the run ends).
- Every element holds one stream. A page with several live parts uses one element with all the topics and one fragment to refresh, not one element for each part.
- The page lists the island: `fc-push.js` (Go `views.WithScripts("fc-push.js")`).
- Not built: one stream shared by the elements of a page; passing the push's data to the page (by design: a push is a signal, the server is the truth).
