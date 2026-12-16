//! Framework module integration for `seroni-httpclient` (`module` feature).

use std::collections::HashMap;
use std::sync::{Arc, RwLock};

use seroni_core::health::{CheckResult, Criticality, Health};
use seroni_core::metrics::Metrics;
use seroni_core::{Boot, UnavailableError};

use crate::breaker::{CircuitChange, CircuitObserver, CircuitState};
use crate::client::{HttpClient, HttpClientConfig};
use crate::error::ClientError;

/// Framework registry managing named outbound [`HttpClient`] instances, health checks, metrics,
/// and unavailability detection.
#[derive(Clone)]
pub struct HttpClients {
    clients: Arc<RwLock<HashMap<String, HttpClient>>>,
    health: Health,
    metrics: Metrics,
}

impl HttpClients {
    /// Creates an [`HttpClients`] registry hooked into `boot` (registers the [`ClientError`]
    /// circuit-open detector on [`Boot::unavailability`]).
    pub fn new(boot: &Boot) -> Self {
        boot.unavailability().register(|err| {
            err.downcast_ref::<ClientError>()
                .and_then(UnavailableError::unavailable)
        });
        Self {
            clients: Arc::new(RwLock::new(HashMap::new())),
            health: boot.health().clone(),
            metrics: boot.metrics().clone(),
        }
    }

    /// Registers a named service client, wiring circuit metrics and informational health check
    /// `http-client:<name>`.
    pub fn register(&self, mut config: HttpClientConfig) -> Result<HttpClient, String> {
        let name = config.name.clone();
        if config.observer.is_none() {
            config.observer = Some(Arc::new(MetricsObserver {
                metrics: self.metrics.clone(),
            }));
        }
        let client = HttpClient::new(config)?;
        {
            let mut map = self.clients.write().unwrap_or_else(|e| e.into_inner());
            if map.contains_key(&name) {
                return Err(format!("http client '{name}' is already registered"));
            }
            map.insert(name.clone(), client.clone());
        }
        let health_client = client.clone();
        let check_name = format!("http-client:{name}");
        let _res = self
            .health
            .add(check_name, Criticality::Informational, move || {
                let state = health_client.circuit_breaker().state();
                async move {
                    match state {
                        CircuitState::Closed => CheckResult::Up,
                        CircuitState::Open => CheckResult::Down("circuit open".to_owned()),
                        CircuitState::HalfOpen => {
                            CheckResult::Down("circuit half-open".to_owned())
                        }
                    }
                }
            });
        drop(_res);
        Ok(client)
    }

    /// Looks up a registered client by name.
    pub fn get(&self, name: &str) -> Option<HttpClient> {
        self.clients
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .get(name)
            .cloned()
    }

    /// Removes a dynamic client and cleans up its circuit-state metric series.
    pub fn unregister(&self, name: &str) -> bool {
        let removed = self
            .clients
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .remove(name)
            .is_some();
        if removed {
            if let Ok(g) = self.metrics.gauge(
                "fw_http_client_circuit_state",
                "Circuit breaker state by service: 0 closed, 1 open, 2 half-open.",
                &["service"],
            ) {
                let _res = g.remove_series("service", name);
                drop(_res);
            }
            if let Ok(c) = self.metrics.counter(
                "fw_http_client_circuit_opened_total",
                "Transitions of a service's circuit breaker to open.",
                &["service"],
            ) {
                let _res = c.remove_series("service", name);
                drop(_res);
            }
            if let Ok(c) = self.metrics.counter(
                "fw_http_client_circuit_rejected_total",
                "Attempts refused by a service's circuit breaker.",
                &["service"],
            ) {
                let _res = c.remove_series("service", name);
                drop(_res);
            }
        }
        removed
    }

    /// Replaces an existing named client atomically.
    pub fn replace(&self, mut config: HttpClientConfig) -> Result<HttpClient, String> {
        let name = config.name.clone();
        if config.observer.is_none() {
            config.observer = Some(Arc::new(MetricsObserver {
                metrics: self.metrics.clone(),
            }));
        }
        let client = HttpClient::new(config)?;
        self.clients
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .insert(name, client.clone());
        Ok(client)
    }
}

struct MetricsObserver {
    metrics: Metrics,
}

impl CircuitObserver for MetricsObserver {
    fn on_change(&self, change: CircuitChange) {
        let val = match change.to {
            CircuitState::Closed => 0.0,
            CircuitState::Open => 1.0,
            CircuitState::HalfOpen => 2.0,
        };
        if let Ok(g) = self.metrics.gauge(
            "fw_http_client_circuit_state",
            "Circuit breaker state by service: 0 closed, 1 open, 2 half-open.",
            &["service"],
        ) && let Ok(series) = g.labels(&[change.service.as_str()])
        {
            series.set(val);
        }
        if change.to == CircuitState::Open
            && let Ok(c) = self.metrics.counter(
                "fw_http_client_circuit_opened_total",
                "Transitions of a service's circuit breaker to open.",
                &["service"],
            )
            && let Ok(series) = c.labels(&[change.service.as_str()])
        {
            series.inc();
        }
    }

    fn on_refused(&self, service: &str) {
        if let Ok(c) = self.metrics.counter(
            "fw_http_client_circuit_rejected_total",
            "Attempts refused by a service's circuit breaker.",
            &["service"],
        ) && let Ok(series) = c.labels(&[service])
        {
            series.inc();
        }
    }
}
