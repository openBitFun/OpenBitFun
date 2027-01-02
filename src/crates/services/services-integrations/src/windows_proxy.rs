//! Honor Windows exceptions only for routes inherited from Windows.

use hyper_util::client::proxy::matcher::Matcher;
use openbitfun_services_core::system_proxy::{HttpProxies, SystemProxy};

#[cfg(windows)]
pub(super) fn configure(builder: reqwest::ClientBuilder) -> reqwest::ClientBuilder {
    // Leave reqwest's CGI protection and environment-only handling intact.
    if std::env::var_os("REQUEST_METHOD").is_some() {
        return builder;
    }
    let system = openbitfun_services_core::system_proxy::detect_http_proxies();
    if system.http.is_none() && system.https.is_none() {
        return builder;
    }
    let select = selector(system, |key| std::env::var(key).ok());
    builder.proxy(reqwest::Proxy::custom(select))
}

// Keep hyper-util's CIDR support for ProxyOverride without giving literal
// Windows hostnames its broader domain-suffix semantics.
fn windows_networks(proxy: &SystemProxy) -> Option<Matcher> {
    let rules = proxy.no_proxy.as_deref()?;
    if !rules.contains('/') {
        return None;
    }
    let networks = rules
        .split(',')
        .filter(|entry| entry.contains('/'))
        .collect::<Vec<_>>()
        .join(",");
    Some(Matcher::builder().all(&proxy.url).no(networks).build())
}

fn selector(
    system: HttpProxies,
    env: impl Fn(&str) -> Option<String>,
) -> impl Fn(&reqwest::Url) -> Option<String> {
    // Installing a custom proxy replaces automatic discovery for both schemes.
    // Keep reqwest's precedence: HTTP(S)_PROXY, Windows, then ALL_PROXY.
    let route = |key, system: Option<SystemProxy>| {
        if let Some(url) = env(key).filter(|s| !s.is_empty()) {
            (url, None)
        } else if let Some(proxy) = system {
            let networks = windows_networks(&proxy);
            (proxy.url.clone(), Some((proxy, networks)))
        } else {
            (String::new(), None)
        }
    };
    let (http, windows_http) = route("HTTP_PROXY", system.http);
    let (https, windows_https) = route("HTTPS_PROXY", system.https);

    // reqwest 0.13.4 ignores Proxy::no_proxy on custom proxies. Use its
    // underlying matcher for NO_PROXY suffixes, IPs and CIDRs.
    let no_proxy = env("NO_PROXY").unwrap_or_default();
    let matcher = Matcher::builder()
        .http(&http)
        .https(&https)
        .no(&no_proxy)
        .build();
    let fallback = env("ALL_PROXY").map(|url| {
        let matcher = Matcher::builder().all(&url).no(no_proxy).build();
        (url, matcher)
    });

    move |url| {
        let (target, system) = match url.scheme() {
            "http" => (&http, &windows_http),
            "https" => (&https, &windows_https),
            _ => return None,
        };
        let uri = url.as_str().parse().ok()?;
        if matcher.intercept(&uri).is_none() {
            // A missing or malformed per-scheme proxy falls back to ALL_PROXY.
            let (all, fallback) = fallback.as_ref()?;
            fallback.intercept(&uri)?;
            return Some(all.clone());
        }
        if let Some((proxy, networks)) = system {
            // A Windows exclusion means direct, even when ALL_PROXY is set.
            if proxy.bypasses_host(url.host_str()?)
                || networks
                    .as_ref()
                    .is_some_and(|m| m.intercept(&uri).is_none())
            {
                return None;
            }
        }
        // Matcher separates credentials from the URI. Preserve the original URL.
        Some(target.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn system() -> HttpProxies {
        let proxy = |port| SystemProxy {
            url: format!("http://127.0.0.1:{port}"),
            no_proxy: Some("*.example.test,exact.test,<local>".into()),
        };
        HttpProxies {
            http: Some(proxy(8001)),
            https: Some(proxy(8002)),
        }
    }

    #[test]
    fn loopback_no_proxy_keeps_windows_exceptions() {
        for list in [None, Some("localhost,127.0.0.1,::1")] {
            let select = selector(system(), |key| match key {
                "NO_PROXY" => list.map(str::to_owned),
                _ => None,
            });
            for host in [
                "api.example.test",
                "nested.api.example.test",
                "exact.test",
                "printer",
            ] {
                assert_eq!(
                    select(&format!("https://{host}/mcp").parse().unwrap()),
                    None,
                    "{host}"
                );
            }
            for host in [
                "example.test",
                "api.example.test.other",
                "child.exact.test",
                "outside.test",
            ] {
                assert_eq!(
                    select(&format!("https://{host}/mcp").parse().unwrap()).as_deref(),
                    Some("http://127.0.0.1:8002"),
                    "{host}"
                );
            }
        }
    }

    #[test]
    fn no_proxy_adds_domain_and_network_exclusions() {
        let select = selector(system(), |key| {
            (key == "NO_PROXY").then(|| ".env.test,192.0.2.0/24,2001:db8::/32".into())
        });
        for host in [
            "api.example.test",
            "api.env.test",
            "192.0.2.7",
            "[2001:db8::7]",
        ] {
            assert_eq!(
                select(&format!("http://{host}/").parse().unwrap()),
                None,
                "{host}"
            );
        }
        assert_eq!(
            select(&"http://outside.test/".parse().unwrap()).as_deref(),
            Some("http://127.0.0.1:8001")
        );
    }

    #[test]
    fn windows_networks_only_bypass_inherited_routes() {
        for no_proxy in [None, Some("localhost,127.0.0.1,::1")] {
            let mut proxies = system();
            for proxy in [&mut proxies.http, &mut proxies.https]
                .into_iter()
                .flatten()
            {
                proxy.no_proxy = Some("192.168.0.0/16,2001:db8::/32,exact.test".into());
            }
            let select = selector(proxies, |key| match key {
                "HTTP_PROXY" => Some("http://explicit.test:3128".into()),
                "ALL_PROXY" => Some("http://fallback.test:3128".into()),
                "NO_PROXY" => no_proxy.map(str::to_owned),
                _ => None,
            });
            for host in ["192.168.1.2", "[2001:db8::7]"] {
                assert_eq!(select(&format!("https://{host}/").parse().unwrap()), None);
                assert_eq!(
                    select(&format!("http://{host}/").parse().unwrap()).as_deref(),
                    Some("http://explicit.test:3128")
                );
            }
            for host in ["192.169.1.2", "[2001:db9::7]", "child.exact.test"] {
                assert_eq!(
                    select(&format!("https://{host}/").parse().unwrap()).as_deref(),
                    Some("http://127.0.0.1:8002")
                );
            }
        }
    }

    #[test]
    fn explicit_proxy_overrides_windows_only_for_its_scheme() {
        let select = selector(system(), |key| match key {
            "HTTP_PROXY" => Some("http://user:pass@proxy.test:3128".into()),
            "NO_PROXY" => Some(".env.test".into()),
            _ => None,
        });
        assert_eq!(
            select(&"http://api.example.test/".parse().unwrap()).as_deref(),
            Some("http://user:pass@proxy.test:3128")
        );
        assert_eq!(select(&"http://api.env.test/".parse().unwrap()), None);
        assert_eq!(select(&"https://api.example.test/".parse().unwrap()), None);
    }

    #[test]
    fn all_proxy_only_fills_missing_or_invalid_routes() {
        for https in [None, Some("invalid://proxy.test:3128")] {
            let mut proxies = system();
            proxies.https = None;
            let select = selector(proxies, |key| match key {
                "HTTPS_PROXY" => https.map(str::to_owned),
                "ALL_PROXY" => Some("http://fallback.test:3128".into()),
                "NO_PROXY" => Some(".env.test".into()),
                _ => None,
            });
            assert_eq!(select(&"http://api.example.test/".parse().unwrap()), None);
            assert_eq!(select(&"https://api.env.test/".parse().unwrap()), None);
            assert_eq!(
                select(&"http://outside.test/".parse().unwrap()).as_deref(),
                Some("http://127.0.0.1:8001")
            );
            assert_eq!(
                select(&"https://outside.test/".parse().unwrap()).as_deref(),
                Some("http://fallback.test:3128")
            );
        }
    }
}
