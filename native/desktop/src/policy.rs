use url::Url;

#[derive(Debug)]
pub struct Options {
    pub page: Url,
    pub smoke: bool,
}

impl Options {
    pub fn parse(args: &[String]) -> Option<Self> {
        let (raw, smoke) = match args {
            [url] => (url, false),
            [flag, url] if flag == "--smoke" => (url, true),
            _ => return None,
        };

        // Check the original spelling before URL canonicalization can turn e.g.
        // a shortened IPv4 address or a normalized path into the allowed URL.
        let (port, version) = raw.strip_prefix("http://127.0.0.1:")?.split_once("/?v=")?;
        let mut parts = version.split('.');
        let valid_version =
            (0..3).all(|_| parts.next().is_some_and(component)) && parts.next().is_none();
        if !component(port) || port == "0" || !valid_version {
            return None;
        }
        Some(Self {
            page: Url::parse(raw).ok()?,
            smoke,
        })
    }
}

// Match the launcher's stable Windows version components and decimal TCP port.
fn component(text: &str) -> bool {
    text.parse::<u16>().is_ok_and(|n| n.to_string() == text)
}

pub fn external(raw: &str) -> Option<Url> {
    let (scheme, rest) = raw.split_once("://")?;
    if !(scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https"))
        || rest.starts_with('/')
        || raw.contains('\\')
        || raw.chars().any(char::is_control)
    {
        return None;
    }
    let url = Url::parse(raw).ok()?;
    (url.has_host() && url.username().is_empty() && url.password().is_none()).then_some(url)
}

#[cfg(test)]
mod tests {
    use super::*;

    const WORKBENCH: &str = "http://127.0.0.1:18791/?v=0.9.0";

    #[test]
    fn exact_launch_contract() {
        let launch = Options::parse(&[WORKBENCH.into()]).unwrap();
        assert_eq!(launch.page.as_str(), WORKBENCH);
        assert!(!launch.smoke);
        let smoke = Options::parse(&["--smoke".into(), WORKBENCH.into()]).unwrap();
        assert!(smoke.smoke);
        assert_eq!(smoke.page, launch.page);
        assert!(Options::parse(&[]).is_none());
        assert!(Options::parse(&["--smoke".into()]).is_none());
        assert!(Options::parse(&[WORKBENCH.into(), "--smoke".into()]).is_none());
        assert!(Options::parse(&[WORKBENCH.into(), WORKBENCH.into()]).is_none());
    }

    #[test]
    fn rejects_other_origins_paths_and_queries() {
        for raw in [
            "https://127.0.0.1:18791/?v=0.9.0",
            "http://localhost:18791/?v=0.9.0",
            "http://127.1:18791/?v=0.9.0",
            "http://user@127.0.0.1:18791/?v=0.9.0",
            "http://127.0.0.1:18791@other.invalid/?v=0.9.0",
            "http://127.0.0.1/?v=0.9.0",
            "http://127.0.0.1:0/?v=0.9.0",
            "http://127.0.0.1:65536/?v=0.9.0",
            "http://127.0.0.1:18791/preview/../?v=0.9.0",
            "http://127.0.0.1:18791/?v=0.9.0#x",
            "http://127.0.0.1:18791/?v=0.9.0&v=0.9.1",
            "http://127.0.0.1:18791/?v=0.9",
            "http://127.0.0.1:18791/?v=0.09.0",
            "http://127.0.0.1:18791/?v=0.9.0\n",
        ] {
            assert!(Options::parse(&[raw.into()]).is_none(), "{raw:?}");
        }
    }

    #[test]
    fn external_browser_accepts_only_web_links() {
        assert!(external("https://example.org/docs?q=cmux#top").is_some());
        assert!(external("http://localhost:3000/app").is_some());
        for raw in [
            "file:///C:/work",
            "javascript:alert(1)",
            "ms-settings://appsfeatures",
            "data:text/html,example",
            "https://user:pass@example.org/",
            "http:///path",
            "http://example.org/\n",
            r"https://example.org\path",
        ] {
            assert!(external(raw).is_none(), "{raw:?}");
        }
    }
}
