use dreame_cloud::Error;
use std::time::Duration;

pub fn failure(error: &Error) -> &'static str {
    match error {
        Error::Http(message) if !message.contains("HTTP ") => "network",
        Error::Auth(message) => {
            let message = message.to_ascii_lowercase();
            if [
                "invalid_grant",
                "invalid_refresh_token",
                "invalid refresh token",
                "refresh token expired",
                "refresh_token expired",
                "invalid_user",
                "http 401:",
                "http 403:",
            ]
            .iter()
            .any(|code| message.contains(code))
            {
                "authorization"
            } else {
                "cloud"
            }
        }
        _ => "cloud",
    }
}

pub fn delay(attempt: u32, entropy: u16) -> Duration {
    let base = (5_000_u64 << attempt.min(6)).min(240_000);
    Duration::from_millis(base + u64::from(entropy) % (base / 4 + 1))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recovery_is_bounded_and_only_known_rejections_require_sign_in() {
        assert_eq!(delay(0, 0), Duration::from_secs(5));
        assert!(delay(1, 10_001) > delay(1, 0));
        assert!(delay(1000, u16::MAX) <= Duration::from_secs(300));
        assert_eq!(
            failure(&Error::Auth("HTTP 400: invalid_grant".into())),
            "authorization"
        );
        assert_eq!(
            failure(&Error::Auth("missing access_token".into())),
            "cloud"
        );
    }
}
