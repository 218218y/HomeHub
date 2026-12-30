//! What the robot reports by itself: its state, and while it moves its position every few seconds.
//!
//! The library listens under the signed-in account and region. The cloud sends the reports of a shared robot
//! under its owner, and a robot can be registered in another region than the account. The broker accepts the
//! other subscription too and then stays silent, so this connection subscribes the way the app does.
use super::worker::ScopedJob;
use crate::activity::{self, Level};
use crate::mqtt::{self, take_packet};
use dreame::Event;
use dreame::robot::{ConnectionState, apply_push};
use dreame_cloud::{CloudClient, DeviceInfo};
use dreame_model::Status;
use dreame_mqtt::{MqttConfig, TokenSource, decode_message};
use rustls::pki_types::ServerName;
use serde_json::Value;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::mpsc;
use tokio::time::{Instant, interval_at, sleep, timeout, timeout_at};
use tokio_rustls::TlsConnector;

const HANDSHAKE: Duration = Duration::from_secs(20);
const RETRY: (Duration, Duration) = (Duration::from_secs(2), Duration::from_secs(120));

/// The reports of one robot. Dropping it ends the connection.
pub(super) struct Notifications {
    events: mpsc::Receiver<Event>,
    _connection: Option<ScopedJob>,
}

impl Notifications {
    /// `status`: what is known about the robot. A report changes only the fields that it carries.
    pub(super) fn listen(
        client: Arc<CloudClient>,
        device: &DeviceInfo,
        status: Status,
    ) -> anyhow::Result<Self> {
        let broker = MqttConfig::from_cloud(device, &client)?;
        let tls = TlsConnector::from(Arc::new(dreame_mqtt::client_config()?));
        let shared = owner(device).is_some_and(|owner| owner != broker.uid);
        let line = Line {
            topic: topic(device, &broker.uid),
            broker,
            shared,
        };
        let (send, events) = mpsc::channel(64);
        Ok(Self {
            events,
            _connection: ScopedJob::spawn(line.keep(tls, client, status, send)),
        })
    }

    /// The next report. Dropping the future loses none.
    pub(super) async fn next(&mut self) -> Option<Event> {
        self.events.recv().await
    }
}

/// The account that the robot belongs to, when the cloud names it.
fn owner(device: &DeviceInfo) -> Option<String> {
    match &device.raw["masterUid"] {
        Value::String(id) if !id.trim().is_empty() => Some(id.trim().to_owned()),
        Value::Number(id) => Some(id.to_string()),
        _ => None,
    }
}

fn topic(device: &DeviceInfo, account: &str) -> String {
    let owner = owner(device).unwrap_or_else(|| account.to_owned());
    format!("/status/{}/{owner}/{}/#", device.did, device.model)
}

struct Line {
    broker: MqttConfig,
    topic: String,
    shared: bool,
}

/// How a connection ended.
struct Ended {
    /// The broker did not accept the access token.
    token_refused: bool,
    subscribed: bool,
}

impl Line {
    async fn keep(
        self,
        tls: TlsConnector,
        client: Arc<CloudClient>,
        mut status: Status,
        send: mpsc::Sender<Event>,
    ) {
        let mut pause = RETRY.0;
        let mut refresh = false;
        while !send.is_closed() {
            let ended = match client.token(refresh).await {
                Ok(token) => match self.open(&tls).await {
                    Ok(stream) => self.session(stream, &token, &mut status, &send).await,
                    Err(_) => Ended {
                        token_refused: false,
                        subscribed: false,
                    },
                },
                Err(_) => Ended {
                    token_refused: false,
                    subscribed: false,
                },
            };
            refresh = ended.token_refused;
            if ended.subscribed {
                pause = RETRY.0;
            }
            let waiting = ConnectionState::Waiting {
                retry_in: pause,
                reason: String::new(),
            };
            if send.send(Event::Connection(waiting)).await.is_err() {
                return;
            }
            sleep(pause).await;
            pause = (pause * 2).min(RETRY.1);
        }
    }

    async fn open(
        &self,
        tls: &TlsConnector,
    ) -> anyhow::Result<tokio_rustls::client::TlsStream<TcpStream>> {
        let name = ServerName::try_from(self.broker.host.clone())?;
        timeout(HANDSHAKE, async {
            let stream = TcpStream::connect((self.broker.host.as_str(), self.broker.port)).await?;
            Ok(tls.connect(name, stream).await?)
        })
        .await?
    }

    async fn session<S: AsyncRead + AsyncWrite + Unpin>(
        &self,
        stream: S,
        token: &str,
        status: &mut Status,
        send: &mpsc::Sender<Event>,
    ) -> Ended {
        let (mut input, mut output) = tokio::io::split(stream);
        let mut ended = Ended {
            token_refused: false,
            subscribed: false,
        };
        let mut buffer = Vec::with_capacity(8192);
        match timeout(
            HANDSHAKE,
            self.subscribe(&mut input, &mut output, &mut buffer, token),
        )
        .await
        {
            Ok(Ok(Answer::Accepted)) => ended.subscribed = true,
            Ok(Ok(Answer::TokenRefused)) => ended.token_refused = true,
            Ok(Ok(Answer::Refused)) => {
                activity::record(Level::Warn, "notifications", "refused", None);
            }
            Ok(Err(_)) | Err(_) => {}
        }
        if !ended.subscribed {
            return ended;
        }
        let connected = Event::Connection(ConnectionState::Connected);
        if send.send(connected).await.is_err() {
            return ended;
        }
        let mut heard = false;
        let mut ping = interval_at(Instant::now() + mqtt::PING_EVERY, mqtt::PING_EVERY);
        // The broker answers each ping, so three silent rounds mean that the line is dead.
        let mut silent_until = Instant::now() + mqtt::PING_EVERY * 3;
        loop {
            // Reading into the buffer loses nothing when the ping comes first.
            tokio::select! {
                _ = send.closed() => {
                    let _ = output.write_all(&mqtt::GOODBYE).await;
                    return ended;
                }
                _ = ping.tick() => {
                    if output.write_all(&mqtt::PING).await.is_err() {
                        return ended;
                    }
                }
                read = timeout_at(silent_until, input.read_buf(&mut buffer)) => {
                    if !matches!(read, Ok(Ok(1..))) {
                        return ended;
                    }
                    silent_until = Instant::now() + mqtt::PING_EVERY * 3;
                }
            }
            loop {
                let packet = match take_packet(&mut buffer) {
                    Ok(Some(packet)) => packet,
                    Ok(None) => break,
                    Err(_) => return ended,
                };
                let Some(message) = packet.message() else {
                    continue;
                };
                if !heard {
                    heard = true;
                    let whose = if self.shared {
                        "firstOfShared"
                    } else {
                        "first"
                    };
                    activity::record(Level::Info, "notifications", whose, None);
                }
                for push in decode_message(message).unwrap_or_default() {
                    for event in apply_push(status, push) {
                        if send.send(event).await.is_err() {
                            return ended;
                        }
                    }
                }
            }
        }
    }

    async fn subscribe(
        &self,
        input: &mut (impl AsyncRead + Unpin),
        output: &mut (impl AsyncWrite + Unpin),
        buffer: &mut Vec<u8>,
        token: &str,
    ) -> anyhow::Result<Answer> {
        let Line { broker, topic, .. } = self;
        let hello = mqtt::hello(&broker.client_id, &broker.uid, token)?;
        output.write_all(&hello).await?;
        loop {
            while let Some(packet) = take_packet(buffer)? {
                match (packet.header >> 4, packet.body.as_slice()) {
                    (2, [_, 0, ..]) => output.write_all(&mqtt::subscription(topic)?).await?,
                    (2, [_, 4 | 5, ..]) => return Ok(Answer::TokenRefused),
                    (9, [_, _, 0..=2]) => return Ok(Answer::Accepted),
                    (2 | 9, _) => return Ok(Answer::Refused),
                    _ => {}
                }
            }
            anyhow::ensure!(input.read_buf(buffer).await? > 0, "closed");
        }
    }
}

enum Answer {
    Accepted,
    TokenRefused,
    Refused,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mqtt::tests::received;
    use serde_json::json;

    fn robot(raw: Value) -> DeviceInfo {
        DeviceInfo {
            did: "77".into(),
            model: "dreame.vacuum.x".into(),
            bind_domain: Some("10000.mt.eu.iot.dreame.tech:19973".into()),
            raw,
            ..Default::default()
        }
    }

    fn line(raw: Value) -> Line {
        let device = robot(raw);
        Line {
            topic: topic(&device, "me"),
            broker: MqttConfig::from_device(&device, "me", "eu").unwrap(),
            shared: false,
        }
    }

    #[test]
    fn a_shared_robot_is_followed_under_its_owner_in_every_region() {
        for (raw, wanted) in [
            (
                json!({"masterUid":"owner"}),
                "/status/77/owner/dreame.vacuum.x/#",
            ),
            (json!({"masterUid":42}), "/status/77/42/dreame.vacuum.x/#"),
            (json!({"masterUid":" "}), "/status/77/me/dreame.vacuum.x/#"),
            (json!({}), "/status/77/me/dreame.vacuum.x/#"),
        ] {
            assert_eq!(topic(&robot(raw), "me"), wanted);
        }
    }

    fn message(value: &Value) -> Vec<u8> {
        let topic = "/status/77/owner/dreame.vacuum.x/other/";
        mqtt::publication(topic, value.to_string().as_bytes()).unwrap()
    }

    #[tokio::test]
    async fn reports_of_the_owners_robot_reach_the_engine() {
        let (ours, mut broker) = tokio::io::duplex(4096);
        let (send, mut events) = mpsc::channel(8);
        let session = tokio::spawn(async move {
            let mut status = Status::new(Default::default());
            line(json!({"masterUid":"owner"}))
                .session(ours, "token", &mut status, &send)
                .await
        });
        let mut buffer = Vec::new();
        let hello = received(&mut broker, &mut buffer).await;
        assert_eq!(hello.header, 0x10);
        assert!(hello.body.ends_with(b"\0\x02me\0\x05token"));
        broker.write_all(&[0x20, 2, 0, 0]).await.unwrap();
        let wanted = received(&mut broker, &mut buffer).await;
        assert_eq!(wanted.header, 0x82);
        assert!(
            wanted
                .body
                .ends_with(b"/status/77/owner/dreame.vacuum.x/#\0")
        );
        broker.write_all(&[0x90, 3, 0, 1, 0]).await.unwrap();
        assert!(matches!(
            events.recv().await,
            Some(Event::Connection(ConnectionState::Connected))
        ));
        let report = message(
            &json!({"id":9,"did":77,"data":{"id":9,"method":"properties_changed",
            "params":[{"did":"77","siid":3,"piid":1,"value":64}]}}),
        );
        let (first, rest) = report.split_at(20);
        broker.write_all(first).await.unwrap();
        tokio::task::yield_now().await;
        broker.write_all(rest).await.unwrap();
        let Some(Event::Status { status, changed }) = events.recv().await else {
            panic!("no report");
        };
        assert_eq!(status.battery, Some(64));
        assert_eq!(changed.len(), 1);
        drop(broker);
        assert!(session.await.unwrap().subscribed);
    }

    #[tokio::test]
    async fn a_refused_token_is_renewed_and_a_refused_subscription_is_not_taken_for_a_connection() {
        for (answers, token_refused) in [
            (vec![vec![0x20, 2, 0, 5]], true),
            (vec![vec![0x20, 2, 0, 0], vec![0x90, 3, 0, 1, 0x80]], false),
        ] {
            let (ours, mut broker) = tokio::io::duplex(4096);
            let (send, mut events) = mpsc::channel(8);
            for answer in answers {
                broker.write_all(&answer).await.unwrap();
            }
            let mut status = Status::new(Default::default());
            let ended = line(json!({}))
                .session(ours, "token", &mut status, &send)
                .await;
            assert!(!ended.subscribed);
            assert_eq!(ended.token_refused, token_refused);
            drop(send);
            assert!(events.recv().await.is_none());
        }
    }
}
