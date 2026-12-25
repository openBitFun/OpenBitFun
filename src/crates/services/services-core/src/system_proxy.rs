//! Windows manual proxy settings and host bypass rules. HTTP clients combine
//! these with process environment settings when constructing their proxy policy.

/// A proxy for one or more destination schemes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SystemProxy {
    /// Proxy URL with an explicit scheme, for example `http://127.0.0.1:7897`.
    pub url: String,
    /// Comma-separated Windows bypass patterns, including `*` and `<local>`.
    /// These are not reqwest `NoProxy` rules; use [`Self::bypasses_host`].
    pub no_proxy: Option<String>,
}

impl SystemProxy {
    /// Match the URL host without resolving DNS. Windows wildcard patterns
    /// cannot be passed to reqwest's suffix-only `NoProxy` matcher unchanged.
    pub fn bypasses_host(&self, host: &str) -> bool {
        let host = host.trim_start_matches('[').trim_end_matches(']');
        if host.eq_ignore_ascii_case("localhost")
            || host
                .parse::<std::net::IpAddr>()
                .is_ok_and(|ip| ip.is_loopback())
        {
            return true;
        }

        self.no_proxy.as_deref().is_some_and(|list| {
            list.split(',').map(str::trim).any(|pattern| {
                if pattern.eq_ignore_ascii_case("<local>") {
                    // Windows defines <local> as a hostname without a dot,
                    // not all addresses and not arbitrary private IP ranges.
                    !host.contains('.') && !host.contains(':')
                } else {
                    !pattern.is_empty() && wildcard_matches(pattern, host)
                }
            })
        })
    }
}

/// Case-insensitive host matching with Windows `*` wildcards. Literal entries
/// stay exact: `corp.example` must not also bypass `api.corp.example`.
fn wildcard_matches(pattern: &str, host: &str) -> bool {
    let pattern = pattern.as_bytes();
    let host = host.as_bytes();
    let (mut p, mut h) = (0, 0);
    let mut star = None;
    let mut retry = 0;

    while h < host.len() {
        if p < pattern.len() && pattern[p] == b'*' {
            star = Some(p);
            p += 1;
            retry = h;
        } else if p < pattern.len() && pattern[p].eq_ignore_ascii_case(&host[h]) {
            p += 1;
            h += 1;
        } else if let Some(position) = star {
            retry += 1;
            h = retry;
            p = position + 1;
        } else {
            return false;
        }
    }

    while p < pattern.len() && pattern[p] == b'*' {
        p += 1;
    }
    p == pattern.len()
}

/// Hosts that must never be sent through a system proxy.
///
/// Local model servers (Ollama, LM Studio, llama.cpp) bind to loopback and a
/// proxy agent is not required for them; routing those through the proxy is a
/// common source of hard-to-diagnose connection failures.
#[cfg(any(windows, test))]
const LOOPBACK_NO_PROXY: &str = "localhost,127.0.0.1,::1";

/// Windows can specify different proxies for HTTP and HTTPS destinations.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct HttpProxies {
    pub http: Option<SystemProxy>,
    pub https: Option<SystemProxy>,
}

impl HttpProxies {
    fn preferred(self) -> Option<SystemProxy> {
        self.https.or(self.http)
    }
}

/// Preserve the HTTPS preference for callers that need a single proxy.
pub fn detect() -> Option<SystemProxy> {
    detect_http_proxies().preferred()
}

/// Read the manual proxy configuration without filling in missing schemes.
pub fn detect_http_proxies() -> HttpProxies {
    #[cfg(windows)]
    if let Some(proxies) = windows_registry::detect() {
        return proxies;
    }
    HttpProxies::default()
}

/// A bare address applies to both schemes. A list such as
/// `http=one:80;https=two:443` only applies to its named schemes.
#[cfg(any(windows, test))]
fn parse_proxy_server(raw: &str, no_proxy: Option<String>) -> HttpProxies {
    let proxy = |address: &str| SystemProxy {
        url: with_scheme(address),
        no_proxy: no_proxy.clone(),
    };
    let mut proxies = HttpProxies::default();
    let raw = raw.trim();
    if !raw.contains('=') {
        if !raw.is_empty() {
            proxies.http = Some(proxy(raw));
            proxies.https = proxies.http.clone();
        }
        return proxies;
    }

    for entry in raw.split(';') {
        let Some((scheme, address)) = entry.split_once('=') else {
            continue;
        };
        let address = address.trim();
        if address.is_empty() {
            continue;
        }
        if scheme.trim().eq_ignore_ascii_case("http") {
            proxies.http = Some(proxy(address));
        } else if scheme.trim().eq_ignore_ascii_case("https") {
            proxies.https = Some(proxy(address));
        }
    }
    proxies
}

#[cfg(any(windows, test))]
fn with_scheme(value: &str) -> String {
    if value.contains("://") {
        value.to_string()
    } else {
        format!("http://{value}")
    }
}

/// Normalize a registry `ProxyOverride` list without changing its semantics.
///
/// `<local>` means "bypass plain hostnames"; entries are separated by `;` and
/// may use `*` wildcards. Keep `<local>` intact for the host matcher.
#[cfg(any(windows, test))]
fn parse_proxy_override(raw: &str) -> Option<String> {
    let mut entries: Vec<String> = Vec::new();

    for entry in raw.split(';') {
        let entry = entry.trim();
        if entry.is_empty() {
            continue;
        }
        entries.push(entry.to_string());
    }

    (!entries.is_empty()).then(|| entries.join(","))
}

/// Combine the mandatory loopback bypass with the user's own override list.
#[cfg(any(windows, test))]
fn merged_no_proxy(override_list: Option<String>) -> Option<String> {
    match override_list {
        Some(list) if !list.is_empty() => Some(format!("{LOOPBACK_NO_PROXY},{list}")),
        _ => Some(LOOPBACK_NO_PROXY.to_string()),
    }
}

#[cfg(windows)]
mod windows_registry {
    use super::{merged_no_proxy, parse_proxy_override, parse_proxy_server, HttpProxies};
    use windows::{
        core::{w, PCWSTR},
        Win32::{
            Foundation::ERROR_SUCCESS,
            System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_DWORD, RRF_RT_REG_SZ},
        },
    };

    const INTERNET_SETTINGS: PCWSTR =
        w!("Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings");

    pub(super) fn detect() -> Option<HttpProxies> {
        if read_dword(w!("ProxyEnable"))? == 0 {
            return None;
        }

        let server = read_string(w!("ProxyServer"))?;
        let no_proxy = merged_no_proxy(
            read_string(w!("ProxyOverride")).and_then(|raw| parse_proxy_override(&raw)),
        );

        Some(parse_proxy_server(&server, no_proxy))
    }

    fn read_dword(name: PCWSTR) -> Option<u32> {
        let mut value = 0u32;
        let mut size = std::mem::size_of::<u32>() as u32;
        let status = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                INTERNET_SETTINGS,
                name,
                RRF_RT_REG_DWORD,
                None,
                Some((&mut value as *mut u32).cast()),
                Some(&mut size),
            )
        };
        (status == ERROR_SUCCESS).then_some(value)
    }

    fn read_string(name: PCWSTR) -> Option<String> {
        // A fixed buffer can discard the entire ProxyOverride list.
        let read = |buffer, size: &mut u32| unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                INTERNET_SETTINGS,
                name,
                RRF_RT_REG_SZ,
                None,
                buffer,
                Some(size),
            )
        };
        let mut size = 0;
        if read(None, &mut size) != ERROR_SUCCESS {
            return None;
        }
        let mut units = vec![0u16; (size as usize).div_ceil(2)];
        if read(Some(units.as_mut_ptr().cast()), &mut size) != ERROR_SUCCESS {
            return None;
        }
        let end = units
            .iter()
            .position(|&unit| unit == 0)
            .unwrap_or(units.len());
        Some(String::from_utf16_lossy(&units[..end]))
    }
}

#[cfg(test)]
mod tests {
    use super::{merged_no_proxy, parse_proxy_override, parse_proxy_server, SystemProxy};

    #[test]
    fn bare_host_and_port_gets_a_scheme() {
        let proxies = parse_proxy_server("127.0.0.1:7897", None);
        assert_eq!(proxies.http, proxies.https);
        assert_eq!(proxies.preferred().unwrap().url, "http://127.0.0.1:7897");
    }

    #[test]
    fn explicit_scheme_is_preserved() {
        let proxies = parse_proxy_server("socks5://127.0.0.1:1080", None);
        assert_eq!(proxies.preferred().unwrap().url, "socks5://127.0.0.1:1080");
    }

    #[test]
    fn per_protocol_list_keeps_both_routes_and_prefers_https_for_single_proxy_callers() {
        let proxies = parse_proxy_server(
            "http=127.0.0.1:7890;https=127.0.0.1:7891",
            parse_proxy_override("*.example.test;<local>"),
        );
        let http = proxies.http.as_ref().unwrap();
        assert_eq!(http.url, "http://127.0.0.1:7890");
        assert!(http.bypasses_host("api.example.test"));
        let preferred = proxies.preferred().unwrap();
        assert_eq!(preferred.url, "http://127.0.0.1:7891");
        assert!(preferred.bypasses_host("intranet"));

        let http_only = parse_proxy_server("http=127.0.0.1:7890", None);
        assert!(http_only.https.is_none());
        assert_eq!(http_only.preferred().unwrap().url, "http://127.0.0.1:7890");
    }

    #[test]
    fn empty_server_value_is_not_a_proxy() {
        assert_eq!(parse_proxy_server("   ", None).preferred(), None);
        assert_eq!(parse_proxy_server("http=;https=", None).preferred(), None);
    }

    #[test]
    fn override_list_keeps_explicit_entries() {
        assert_eq!(
            parse_proxy_override("*.internal;10.*").as_deref(),
            Some("*.internal,10.*")
        );
    }

    #[test]
    fn override_list_preserves_local_marker() {
        assert_eq!(parse_proxy_override("<local>").as_deref(), Some("<local>"));
        assert_eq!(
            parse_proxy_override("<local>;*.corp.example").as_deref(),
            Some("<local>,*.corp.example")
        );
        assert_eq!(parse_proxy_override("  "), None);
    }

    #[test]
    fn loopback_always_bypasses_the_proxy() {
        assert_eq!(
            merged_no_proxy(None).as_deref(),
            Some("localhost,127.0.0.1,::1")
        );
        assert_eq!(
            merged_no_proxy(Some("*.corp".to_string())).as_deref(),
            Some("localhost,127.0.0.1,::1,*.corp")
        );
    }

    fn proxy_with_overrides(raw: &str) -> SystemProxy {
        SystemProxy {
            url: "http://127.0.0.1:7897".into(),
            no_proxy: merged_no_proxy(parse_proxy_override(raw)),
        }
    }

    #[test]
    fn windows_wildcards_match_hosts_without_broadening_literal_entries() {
        let proxy = proxy_with_overrides("*.corp.example;10.*;exact.internal;build-*-api.*");
        for host in [
            "model.corp.example",
            "nested.model.CORP.EXAMPLE",
            "10.23.45.67",
            "EXACT.internal",
            "build-one-api.internal",
        ] {
            assert!(proxy.bypasses_host(host), "should bypass {host}");
        }
        for host in [
            "corp.example",
            "model.corp.example.attacker.test",
            "notcorp.example",
            "110.23.45.67",
            "child.exact.internal",
            "build-one-web.internal",
            "public.example",
        ] {
            assert!(!proxy.bypasses_host(host), "must proxy {host}");
        }
    }

    #[test]
    fn local_marker_only_bypasses_plain_hostnames() {
        let proxy = proxy_with_overrides("<LoCaL>;*.corp.example");
        for host in ["intranet", "model.corp.example"] {
            assert!(proxy.bypasses_host(host));
        }
        for host in [
            "public.example",
            "other.internal",
            "10.23.45.67",
            "[fd00::1]",
        ] {
            assert!(!proxy.bypasses_host(host), "must proxy {host}");
        }
    }

    #[test]
    fn explicit_star_bypasses_all_hosts_but_empty_list_only_bypasses_loopback() {
        let empty = proxy_with_overrides(" ;  ");
        for host in [
            "localhost",
            "LOCALHOST",
            "127.0.0.1",
            "127.0.0.2",
            "::1",
            "[::1]",
        ] {
            assert!(empty.bypasses_host(host), "should bypass {host}");
        }
        for host in ["public.example", "intranet", "192.168.1.2", "[fd00::1]"] {
            assert!(!empty.bypasses_host(host));
            assert!(proxy_with_overrides("*").bypasses_host(host));
        }
    }
}
