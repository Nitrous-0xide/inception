use once_cell::sync::Lazy;
use std::sync::Arc;

fn tls_connector() -> Option<Arc<native_tls::TlsConnector>> {
    static CONNECTOR: Lazy<Option<Arc<native_tls::TlsConnector>>> =
        Lazy::new(|| native_tls::TlsConnector::new().ok().map(Arc::new));
    CONNECTOR.clone()
}

/// ureq 2.x only exposes the `native-tls` adapter as a feature; it is never
/// picked up implicitly, so every agent must be given a connector explicitly.
pub fn agent_builder() -> ureq::AgentBuilder {
    let builder = ureq::AgentBuilder::new();
    match tls_connector() {
        Some(connector) => builder.tls_connector(connector),
        None => builder,
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn agent_builder_has_tls() {
        let _agent = super::agent_builder().build();
        assert!(super::tls_connector().is_some());
    }

    #[test]
    #[ignore]
    fn https_smoke() {
        let agent = super::agent_builder().timeout(std::time::Duration::from_secs(15)).build();
        let resp = agent
            .get("https://example.com/")
            .set("User-Agent", "inception-test")
            .call()
            .expect("https request should succeed with native-tls");
        assert_eq!(resp.status(), 200);
    }
}
