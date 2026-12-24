# Plan: ending a person's sessions everywhere

Status: **proposed 2026-12-24, potential future work. Nothing is built or scheduled.** When it is taken
up, the owner rules on section 8 first, then the
[sessions and login contract](contracts/sessions-and-login.md) is amended (6.3, 6.4, a new section
for the event), then the code follows.

## 1. The problem

A browser session keeps the identity and roles of its sign-in. Logout deletes one session, the one
whose cookie is presented. Nothing can end a person's other sessions, so:

| Event | Today |
|---|---|
| A laptop is lost or a session cookie is stolen | that session works until it is idle for 30 minutes, or for 8 hours at most (the defaults) |
| A person is deactivated on the platform | the same: an open session keeps its access |
| A password or second factor is reset because of a suspected takeover | the same: the intruder's session in the application goes on |

This is ruling 1 of the contract (no platform token in the session, no refresh), taken knowingly; it
is a row in the known gaps of [`STATUS.md`](STATUS.md). Until this plan is built, an application that
needs a shorter exposure sets shorter idle and absolute timeouts.

## 2. What exists already

- **The platform solves this for its own sessions** (read in the platform's source, 2026-12-24).
  Each principal has `sessions_valid_after`; a platform session or refresh token issued before it is
  refused. It is set on a password change or reset, a second-factor reset, a deactivation and a
  change of the person's client association.
- **The platform does not tell applications.** `platform:iam:user:deactivated` exists, but an
  application may not subscribe to it: only the types in the platform's `platformevents.Bindable` can
  be bound.
- **There is a pattern to copy.** A field worker's suspension is written once more for each
  application it concerns, addressed to that application, and reaches it through
  `OnFieldRevocation` (contract 15.7).
- **Open push streams can be ended** for a principal: `EndStreams` (push contract, amendment 7).
- The session record has all that is needed to decide: `principal.id`, `createdAt`, `authTime`.

## 3. Ending sessions in one application is not enough

If only the application's sessions end, the person at the stolen laptop opens the application again,
is redirected to the platform, and is signed in without a password, because the **platform's** session
in that browser is still live.

So the two halves have different uses:

| Half | Covers |
|---|---|
| Seroni: end every session of a principal in this application | the application's own reasons, and the mechanism the other half needs |
| Platform: end the principal's platform sessions and tell the applications | a lost laptop, a takeover, a deactivation |

A "sign out everywhere" button for people therefore belongs on the platform. An application links to it.

## 4. Proposal: a cutoff per principal

Store one row per principal that says "sessions from before this moment are over", and check it when a
session is read.

| | Cutoff (proposed) | Delete by principal | Refresh tokens (contract 6.4) |
|---|---|---|---|
| Work to end N sessions | one write | find and delete N | none, noticed at the next refresh |
| Sessions made before the upgrade | covered | not covered in Redis, which has no index by principal | not covered |
| A session created during the operation | decided by its times | can be missed | not affected |
| Takes effect | next request | next request | up to the refresh interval |
| Cost per request | one more read by key | none | none, but refreshes must be serialised across replicas |
| Also picks up changed roles | no | no | yes |

The cutoff is also what the platform does, so both sides follow one idea. Listing a person's sessions
("your devices") needs an index by principal and is a separate feature.

### 4.1 The rule

A cutoff has two optional moments, because the two halves know different things:

| Field | Set by | A session is over when | Why this time |
|---|---|---|---|
| `createdUntil` | the application | `createdAt` <= `createdUntil` | after an application-only sign-out, a new sign-in through a live platform session has an old `authTime` and must still be accepted |
| `authenticatedFrom` | the platform's event | `authTime` < `authenticatedFrom` | both are the platform's clock; a sign-in after the event is accepted even when the event arrives late, and a sign-in already in progress with the old authentication is refused |

`authenticatedFrom` is compared in whole seconds, and the same second counts as valid, as on the
platform. A cutoff only ever moves forward. A session that is over is treated like an expired one:
deleted, then `401` or the sign-in redirect.

The callback applies the rule too, before it creates a session: a sign-in that is already over is
answered as `LOGIN_FAILED`.

### 4.2 Storage

Sessions stay as they are. The cutoff is a new record next to them:

```sql
CREATE TABLE fw_session_cutoff (
    principal_id       text        PRIMARY KEY,
    created_until      timestamptz,
    authenticated_from timestamptz,
    expires_at         timestamptz NOT NULL
);
CREATE INDEX fw_session_cutoff_expires_at ON fw_session_cutoff (expires_at);
```

- **`database`**: written with `INSERT ... ON CONFLICT DO UPDATE` and `GREATEST`, so two writers cannot
  move it back. Read in the session's own query with a `LEFT JOIN`, so there is no second round trip.
- **`redis`**: key `fw:sess:cutoff:{base64url(SHA-256(principal id))}`, written by a one-key Lua script
  that keeps the later moments. Read with a second `GET` after the session.
- **`memory`**: a map, for tests and one process.
- **`cookie`**: not supported. Ending sessions is refused with an error that says so, and registering the
  event receiver fails start-up. It never appears to succeed.

A cutoff is kept for 30 days, or the absolute timeout if that is longer. No older session can exist
after that. The existing purge loop removes expired rows.

If the cutoff cannot be read, the request fails as for any store failure (`500`). It is never "no cutoff".

### 4.3 What an application uses

Names follow each language's idiom; these are the operations:

| Operation | Effect |
|---|---|
| end all sessions of a principal | sets `createdUntil` to now, then ends the principal's push streams where the push module is installed |
| end the others, keep this one | the same, and the current session gets a new handle and a `createdAt` one millisecond after the cutoff. Its `absoluteExpiresAt` does not change, so this cannot extend a session |

The first is what an administration page or a job calls, after its own permission check. No new public
endpoint is proposed: see decision 3.

## 5. The platform's half

Work in `logres-io/logres`, needed before the feature helps with a lost laptop or a deactivation:

1. A new event, `platform:iam:user:sessions-ended`, with data `{principalId, validAfter}`, written in the
   same transaction that sets `sessions_valid_after`. Several places set it today, some with their own
   SQL; each needs the event. One copy for each application the person can use,
   addressed to it, as for field workers.
2. The type added to `Bindable`.
3. An action that sets `sessions_valid_after` without a password change: "sign out everywhere" on the
   person's own account page, and for an administrator on the user page.

The event has no reason, so an application does not learn that somebody was deactivated or reset a
password. An application that lost its access to the person in the same change must still get its
copy: the list of applications is read before the change.

In Seroni, a receiver in the integration module (next to `OnFieldRevocation`) sets
`authenticatedFrom` = `validAfter`. It is on whenever the application has receivers and a store that
can revoke; the definition sync declares the subscription. A repeated or late event changes nothing,
because the cutoff only moves forward.

If the application is down, delivery is retried by the platform. If the event never arrives, today's limit
still holds: the absolute timeout.

## 6. Limits to state in the documentation

- It takes effect on the next request. A request already running finishes.
- `createdUntil` compares clocks of the application's replicas. A session made by a replica whose clock
  is ahead can survive by that difference. Replicas need synchronised clocks, as they do already.
- **All replicas, in every language that shares the store, must have the new version** before it can be
  relied on: an older one does not read the cutoff.
- Bearer tokens are not sessions and are not affected. They end at their own expiry.
- Role changes alone do not end sessions (decision 4).
- Field workers keep their own mechanism (contract section 15).

## 7. Order of work

Each step is useful or harmless without the next.

1. Amend the contract; add conformance vectors for the rule of 4.1 (each side of each comparison, both
   fields together, absent fields) and for the stored forms.
2. Seroni, Go first, then Java, Rust and TypeScript: the three stores, the check on read and in the
   callback, the two operations. The shared store contract tests get the cutoff cases.
3. Platform: the event and the allowlist entry.
4. Seroni: the receiver, tested against a real platform and not only a fake one.
5. Platform: the two "sign out everywhere" actions.
6. The docs page "Sessions and login", the agent skills, and the `STATUS.md` row.

Tests that matter most, each checked by breaking the code on purpose: a session from before the cutoff is
refused by every driver; a new sign-in after an application-only cutoff works while the platform's session
is live; a late event does not end a newer sign-in; a sign-in in progress when the event arrives is
refused; the cutoff never moves back under concurrent writers; `cookie` refuses.

The Blood port follows the contract if it is still wanted by then.

## 8. Decisions for the owner

| # | Question | Recommendation |
|---|---|---|
| 1 | Build it at all, or keep short timeouts as the answer? | Build it when an application holds data for which 8 hours of access after a deactivation is too long. Until then, set shorter timeouts there. |
| 2 | Seroni only, or with the platform's half? | Both. Seroni alone does not solve the lost laptop (section 3). |
| 3 | Should Seroni have its own "sign out everywhere" endpoint for people? | No. It would promise more than it does. Link to the platform's action. |
| 4 | Should a role change end sessions too? | Not at first. It would sign people out during ordinary administration. If roles must be current, build the refresh option of contract 6.4 instead. |
| 5 | May every application the person can use learn that their sessions ended? | Yes, with the id and the moment only, no reason. |
