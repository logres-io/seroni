//! The service's push rules and ticket keys, synced to the Logres push gateway (push contract
//! section 18; `POST /api/applications/{app}/push/sync`).
//!
//! The gateway verifies the tickets the service mints and applies the rules the service declares,
//! so it needs both: the rules of [`seroni_push::PushModule`] and the JWKS of `push.ticket.key`
//! travel as the category `PUSH`, after the definitions, by the `sync` command (a dry run lists the
//! patterns and sends nothing) and at start-up when `flowcatalyst.sync.on-boot` is set (a failure
//! is logged and never stops start-up). The private seeds never leave the service.

use seroni_push::{GatewaySync, Pushes};

use crate::catalog::ModuleDefinitions;
use crate::definitions::{PushRuleDef, PushSyncDef};

impl From<GatewaySync> for PushSyncDef {
    fn from(sync: GatewaySync) -> Self {
        let rules = sync.rules.into_iter().map(|r| {
            if r.public {
                PushRuleDef::public(r.pattern)
            } else {
                PushRuleDef::new(r.pattern, r.requires)
            }
        });
        Self::new(rules, sync.keys)
    }
}

impl ModuleDefinitions<'_> {
    /// Declares the push rules and the public ticket keys of `pushes` for the gateway (the
    /// category `PUSH`). The catalog validates them like any definition: every pattern starts with
    /// the application code and a protected rule needs `{principal}` or a required permission.
    pub fn pushes(self, pushes: &Pushes) -> Self {
        self.push(PushSyncDef::from(pushes.gateway_sync()))
    }
}
