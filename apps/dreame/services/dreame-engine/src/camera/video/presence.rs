//! The robot joins a conversation only while a phone with the app is connected to the video service. This
//! connection stands in for that phone.
//!
//! It carries the session of the account, so the server has to prove who it is: its certificate is checked
//! by Windows, with the roots that Windows knows. A network that reads encrypted connections cannot always
//! pass this check. Then nothing is sent.
//!
//! Protocol: github.com/dani811/go2rtc, branch `feat/dreame` (MIT).
use super::alibaba::{Failed, Identity, Service};
use crate::mqtt::{self, take_packet};
use rustls::ClientConfig;
use rustls::pki_types::ServerName;
use serde_json::json;
use std::io::Error;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::time::{Duration, Instant, interval_at, timeout};
use tokio_rustls::TlsConnector;
use tokio_rustls::client::TlsStream;

const PORT: u16 = 1883;
const WITHIN: Duration = Duration::from_secs(12);

pub(super) const UNVERIFIED: &str = "presenceUnverified";

/// A connection that says that somebody is there. Dropping it ends it.
pub(super) struct Presence<S = TlsStream<TcpStream>> {
    link: S,
}

/// Windows checks the certificate.
fn trust() -> Result<ClientConfig, rustls::Error> {
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let verifier = rustls_platform_verifier::Verifier::new(provider.clone())?;
    Ok(ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()?
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(verifier))
        .with_no_client_auth())
}

fn unproven(error: &Error) -> bool {
    let cause = error.get_ref().and_then(|error| error.downcast_ref());
    matches!(cause, Some(rustls::Error::InvalidCertificate(_)))
}

async fn connected(host: String) -> Result<TlsStream<TcpStream>, &'static str> {
    let unreachable = "presenceUnreachable";
    let tls = TlsConnector::from(Arc::new(trust().map_err(|_| unreachable)?));
    let link = TcpStream::connect((host.as_str(), PORT)).await;
    let name = ServerName::try_from(host).map_err(|_| unreachable)?;
    let link = tls.connect(name, link.map_err(|_| unreachable)?).await;
    link.map_err(|error| {
        if unproven(&error) {
            UNVERIFIED
        } else {
            unreachable
        }
    })
}

impl Presence {
    pub(super) async fn open(
        service: &Service<'_>,
        token: &str,
        computer: &str,
    ) -> Result<Self, Failed> {
        let identity = service.register(token, computer).await?;
        timeout(WITHIN, async {
            let link = connected(service.presence_host()).await?;
            Self::greet(link, &identity, token).await
        })
        .await
        .unwrap_or(Err("presenceTimeout"))
        .map_err(Failed::silent)
    }
}

impl<S: AsyncRead + AsyncWrite + Unpin> Presence<S> {
    async fn greet(mut link: S, identity: &Identity, token: &str) -> Result<Self, &'static str> {
        let id = identity.id();
        let client =
            format!("{id}|securemode=2,_v=0.8.0,lan=Android,os=13,signmethod=hmacsha1,ext=1|");
        let topics = format!("/sys/{}/{}/app", identity.product, identity.name);
        let lost = "presenceLost";
        let time = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default();
        let bind = json!({
            "id": "1",
            "system": { "version": "1.0", "time": time.as_millis().to_string() },
            "request": { "clientId": id },
            "params": { "iotToken": token },
        });
        let hello = mqtt::hello(&client, &id, &identity.password()).map_err(|_| lost)?;
        let listen = mqtt::subscription(&format!("{topics}/down/#")).map_err(|_| lost)?;
        let topic = format!("{topics}/up/account/bind");
        let bind = mqtt::publication(&topic, bind.to_string().as_bytes()).map_err(|_| lost)?;

        link.write_all(&hello).await.map_err(|_| lost)?;
        let mut buffer = Vec::new();
        loop {
            while let Some(packet) = take_packet(&mut buffer).map_err(|_| lost)? {
                match (packet.header >> 4, packet.body.as_slice()) {
                    (2, [_, 0]) => link.write_all(&listen).await.map_err(|_| lost)?,
                    (2, _) => return Err("presenceRefused"),
                    (9, _) => {
                        link.write_all(&bind).await.map_err(|_| lost)?;
                        return Ok(Self { link });
                    }
                    _ => {}
                }
            }
            if !matches!(link.read_buf(&mut buffer).await, Ok(1..)) {
                return Err(lost);
            }
        }
    }

    /// Keeps the connection. A robot that listens already goes on without it, so its end changes nothing.
    pub(super) async fn hold(&mut self) {
        let mut ping = interval_at(Instant::now() + mqtt::PING_EVERY, mqtt::PING_EVERY);
        let mut heard = [0; 1024];
        loop {
            let alive = tokio::select! {
                _ = ping.tick() => self.link.write_all(&mqtt::PING).await.is_ok(),
                read = self.link.read(&mut heard) => matches!(read, Ok(1..)),
            };
            if !alive {
                return std::future::pending().await;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mqtt::tests::received;
    use serde_json::Value;

    fn identity() -> Identity {
        Identity {
            name: "name".into(),
            product: "product".into(),
            secret: "secret".into(),
        }
    }

    #[tokio::test]
    async fn the_account_is_named_only_to_a_server_that_took_the_identity() {
        let (ours, mut server) = tokio::io::duplex(4096);
        let greeting =
            tokio::spawn(async move { Presence::greet(ours, &identity(), "token").await.is_ok() });
        let mut buffer = Vec::new();
        let hello = received(&mut server, &mut buffer).await;
        let text = String::from_utf8_lossy(&hello.body).into_owned();
        assert!(text.contains("name&product|securemode=2,") && !text.contains("token"));
        // HMAC-SHA1 of `clientIdname&productdeviceNamenameproductKeyproduct`, computed elsewhere.
        assert!(
            text.ends_with("727BDDC468B8246DB90C26D105AC28ED12B9AA6F"),
            "{text}"
        );
        server.write_all(&[0x20, 2, 0, 0]).await.unwrap();
        let topic = received(&mut server, &mut buffer).await;
        assert!(topic.body.ends_with(b"/sys/product/name/app/down/#\0"));
        server.write_all(&[0x90, 3, 0, 1, 0]).await.unwrap();
        let bind = received(&mut server, &mut buffer).await;
        let content: Value = serde_json::from_slice(bind.message().unwrap()).unwrap();
        assert_eq!(content["params"]["iotToken"], "token");
        assert_eq!(content["request"]["clientId"], "name&product");
        assert!(greeting.await.unwrap());

        let (ours, mut server) = tokio::io::duplex(4096);
        server.write_all(&[0x20, 2, 0, 5]).await.unwrap();
        let refused = Presence::greet(ours, &identity(), "token").await;
        assert_eq!(refused.err(), Some("presenceRefused"));
    }

    #[test]
    fn an_unproven_server_is_told_from_one_that_does_not_answer() {
        assert!(trust().is_ok());
        let certificate =
            rustls::Error::InvalidCertificate(rustls::CertificateError::UnknownIssuer);
        assert!(unproven(&Error::other(certificate)));
        assert!(!unproven(&Error::other("closed")));
    }
}
