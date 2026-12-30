//! Reads one live stream from the relay of the video service.
//!
//! The relay speaks a changed RTMP: another version byte, no second half of the handshake, `play`
//! without `createStream`, chunks of 60,000 bytes and a status message as a sign of life.
//! Protocol: github.com/apocaliss92/nodedreame (MIT).
use aes::cipher::block_padding::Pkcs7;
use aes::cipher::{BlockDecryptMut, KeyIvInit};
use std::collections::HashMap;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::time::{Duration, Instant};

const VERSION: u8 = 4;
const HANDSHAKE: usize = 1537;
const CHUNK: usize = 60_000;
const LARGEST: usize = 8 << 20;
const SIGN_OF_LIFE: Duration = Duration::from_secs(30);
const ACKNOWLEDGE_EVERY: u32 = 250_000;

const ACKNOWLEDGE: u8 = 3;
const USER_CONTROL: u8 = 4;
const CHUNK_SIZE: u8 = 1;
const COMMAND: u8 = 20;
pub(super) const VIDEO: u8 = 9;

#[derive(Debug, PartialEq, Eq)]
pub(super) struct Address {
    host: String,
    app: String,
    play: String,
}

impl Address {
    /// The last part of the path is the stream; what is before it, with the query, is the app.
    pub(super) fn read(url: &str) -> Option<Self> {
        let (host, path) = url.strip_prefix("rtmp://")?.split_once('/')?;
        let (app, play) = path.rsplit_once('/')?;
        let host = if host.contains(':') {
            host.to_owned()
        } else {
            format!("{host}:1935")
        };
        let mut app = app.to_owned();
        if !app.contains("cacheDuration=") {
            app.push(if app.contains('?') { '&' } else { '?' });
            app.push_str("cacheDuration=3000");
        }
        Some(Self {
            host,
            app,
            play: play.to_owned(),
        })
    }
}

fn number(value: f64) -> Vec<u8> {
    [&[0][..], &value.to_be_bytes()].concat()
}

fn name(text: &str) -> Vec<u8> {
    let length = u16::try_from(text.len()).unwrap_or_default();
    let text = &text.as_bytes()[..usize::from(length)];
    [&length.to_be_bytes()[..], text].concat()
}

fn string(text: &str) -> Vec<u8> {
    [vec![2], name(text)].concat()
}

fn object(members: &[(&str, Vec<u8>)]) -> Vec<u8> {
    let mut bytes = vec![3];
    for (key, value) in members {
        bytes.extend(name(key));
        bytes.extend(value);
    }
    bytes.extend([0, 0, 9]);
    bytes
}

const NULL: u8 = 5;

/// One message in one chunk. `stream` is left out of a message that repeats the one before it.
fn message(channel: u8, stream: Option<u32>, kind: u8, body: &[u8]) -> Vec<u8> {
    let length = u32::try_from(body.len()).unwrap_or_default().to_be_bytes();
    let form = if stream.is_some() { 0 } else { 0x40 };
    let mut bytes = vec![
        form | channel,
        0,
        0,
        0,
        length[1],
        length[2],
        length[3],
        kind,
    ];
    if let Some(stream) = stream {
        bytes.extend(stream.to_le_bytes());
    }
    bytes.extend(body);
    bytes
}

fn status(count: &mut f64, code: &str, extra: Option<(&str, &str)>) -> Vec<u8> {
    *count += 1.0;
    let mut members = vec![
        ("level", string("status")),
        ("code", string(code)),
        ("description", string("desc")),
    ];
    members.extend(extra.map(|(key, value)| (key, string(value))));
    let body = [
        string("onStatus"),
        number(*count),
        vec![NULL],
        object(&members),
    ];
    message(3, None, COMMAND, &body.concat())
}

/// Everything that the app sends before it reads a byte.
fn opening(address: &Address, count: &mut f64) -> Vec<u8> {
    let connect = [
        string("connect"),
        number(1.0),
        object(&[
            ("app", string(&address.app)),
            (
                "tcUrl",
                string(&format!("rtmp://{}/{}", address.host, address.app)),
            ),
            ("fpad", vec![1, 0]),
            ("capabilities", number(15.0)),
            ("audioCodecs", number(3191.0)),
            ("videoCodecs", number(252.0)),
            ("videoFunction", number(1.0)),
        ]),
    ];
    let play = [
        string("play"),
        number(2.0),
        vec![NULL],
        string(&address.play),
        number(-1000.0),
    ];
    *count = 2.0;
    let mut bytes = vec![VERSION];
    // Any bytes do here; the relay does not send them back.
    bytes.extend([0; 8]);
    while bytes.len() < HANDSHAKE {
        bytes.extend(uuid::Uuid::new_v4().as_bytes());
    }
    bytes.truncate(HANDSHAKE);
    bytes.extend(message(3, Some(0), COMMAND, &connect.concat()));
    bytes.extend(message(8, Some(1), COMMAND, &play.concat()));
    bytes.extend(status(
        count,
        "NetStream.RequestAudioType",
        Some(("audio_type", "1")),
    ));
    bytes
}

#[derive(Debug, PartialEq, Eq)]
pub(super) struct Message {
    pub(super) kind: u8,
    /// Milliseconds on the clock of the robot.
    pub(super) time: u32,
    pub(super) body: Vec<u8>,
}

#[derive(Default)]
struct Channel {
    time: u32,
    step: u32,
    length: usize,
    kind: u8,
    extended: bool,
    body: Vec<u8>,
}

/// Puts messages together from the chunks of the stream.
struct Chunks {
    size: usize,
    waiting: Vec<u8>,
    channels: HashMap<u32, Channel>,
}

impl Chunks {
    fn new() -> Self {
        Self {
            size: CHUNK,
            waiting: Vec::new(),
            channels: HashMap::new(),
        }
    }

    /// The next whole message, `None` while more bytes are needed, or an error if this is no such stream.
    fn next(&mut self) -> Result<Option<Message>, &'static str> {
        while let Some((used, message)) = self.chunk()? {
            self.waiting.drain(..used);
            if message.is_some() {
                return Ok(message);
            }
        }
        Ok(None)
    }

    fn chunk(&mut self) -> Result<Option<(usize, Option<Message>)>, &'static str> {
        let bytes = &self.waiting;
        let Some(&first) = bytes.first() else {
            return Ok(None);
        };
        let (id, mut at) = match (first & 0x3f, bytes.get(1), bytes.get(2)) {
            (0, Some(&low), _) => (64 + u32::from(low), 2),
            (1, Some(&low), Some(&high)) => (64 + u32::from(low) + u32::from(high) * 256, 3),
            (0 | 1, ..) => return Ok(None),
            (id, ..) => (u32::from(id), 1),
        };
        let form = first >> 6;
        let header = [11, 7, 3, 0][usize::from(form)];
        let Some(fields) = bytes.get(at..at + header) else {
            return Ok(None);
        };
        let three = |at: usize| u32::from_be_bytes([0, fields[at], fields[at + 1], fields[at + 2]]);
        let channel = self.channels.entry(id).or_default();
        let begins = channel.body.is_empty();
        let (mut length, mut kind, mut extended) = (channel.length, channel.kind, channel.extended);
        let mut time = None;
        if form <= 2 {
            time = Some(three(0));
            extended = three(0) == 0xff_ffff;
        }
        if form <= 1 {
            length = three(3) as usize;
            kind = fields[6];
        }
        if length > LARGEST {
            return Err("messageTooLarge");
        }
        at += header;
        if extended {
            let Some(four) = bytes.get(at..at + 4) else {
                return Ok(None);
            };
            let long = u32::from_be_bytes([four[0], four[1], four[2], four[3]]);
            time = time.map(|_| long);
            at += 4;
        }
        let take = self.size.min(length - channel.body.len().min(length));
        let Some(part) = bytes.get(at..at + take) else {
            return Ok(None);
        };
        (channel.length, channel.kind, channel.extended) = (length, kind, extended);
        if begins {
            match (form, time) {
                (0, Some(time)) => (channel.time, channel.step) = (time, 0),
                (_, Some(step)) => {
                    channel.step = step;
                    channel.time = channel.time.wrapping_add(step);
                }
                _ => channel.time = channel.time.wrapping_add(channel.step),
            }
        }
        channel.body.extend(part);
        let message = (channel.body.len() >= length).then(|| Message {
            kind,
            time: channel.time,
            body: std::mem::take(&mut channel.body),
        });
        Ok(Some((at + take, message)))
    }
}

pub(super) struct Relay {
    link: TcpStream,
    chunks: Chunks,
    greeted: bool,
    count: f64,
    received: u32,
    acknowledged: u32,
    signed: Option<Instant>,
}

impl Relay {
    pub(super) async fn open(address: &Address) -> std::io::Result<Self> {
        let mut link = TcpStream::connect(&address.host).await?;
        link.set_nodelay(true)?;
        let mut count = 0.0;
        link.write_all(&opening(address, &mut count)).await?;
        Ok(Self {
            link,
            chunks: Chunks::new(),
            greeted: false,
            count,
            received: 0,
            acknowledged: 0,
            signed: None,
        })
    }

    /// The next message of the stream. The error is a word for the activity log.
    pub(super) async fn next(&mut self) -> Result<Message, &'static str> {
        loop {
            if !self.greeted && self.chunks.waiting.len() >= HANDSHAKE {
                self.chunks.waiting.drain(..HANDSHAKE);
                self.greeted = true;
            }
            if self.greeted
                && let Some(message) = self.chunks.next()?
            {
                self.answer(&message).await.map_err(|_| "linkLost")?;
                return Ok(message);
            }
            let read = self.link.read_buf(&mut self.chunks.waiting).await;
            let read = read.map_err(|_| "linkLost")?;
            if read == 0 {
                return Err("closedByRelay");
            }
            self.received = self
                .received
                .wrapping_add(u32::try_from(read).unwrap_or_default());
        }
    }

    async fn answer(&mut self, message_read: &Message) -> std::io::Result<()> {
        let mut reply = Vec::new();
        match (message_read.kind, message_read.body.as_slice()) {
            (CHUNK_SIZE, &[a, b, c, d]) => {
                let size = u32::from_be_bytes([a & 0x7f, b, c, d]) as usize;
                self.chunks.size = size.clamp(1, LARGEST);
            }
            (USER_CONTROL, [0, 6, time @ ..]) => {
                reply = message(2, Some(0), USER_CONTROL, &[&[0, 7], time].concat());
            }
            _ => {}
        }
        if self.signed.is_none_or(|at| at.elapsed() >= SIGN_OF_LIFE) {
            self.signed = Some(Instant::now());
            reply.extend(status(&mut self.count, "NetStream.Ping.Start", None));
        }
        if self.received.wrapping_sub(self.acknowledged) >= ACKNOWLEDGE_EVERY {
            self.acknowledged = self.received;
            let received = self.received.to_be_bytes();
            reply.extend(message(2, Some(0), ACKNOWLEDGE, &received));
        }
        if reply.is_empty() {
            return Ok(());
        }
        self.link.write_all(&reply).await
    }
}

const START: [u8; 4] = [0, 0, 0, 1];

/// Turns the video messages into pictures that a decoder reads (H.264, Annex B).
pub(super) struct Pictures {
    key: Option<([u8; 16], [u8; 16])>,
    /// The codec and the parameter sets, which come before the first picture.
    header: Option<(String, Vec<u8>)>,
}

pub(super) struct Picture {
    /// The codec, of a picture that does not need the one before it.
    pub(super) whole: Option<String>,
    pub(super) data: Vec<u8>,
}

fn units(data: &[u8]) -> Option<Vec<u8>> {
    let (mut at, mut out) = (0, Vec::with_capacity(data.len() + 16));
    while at < data.len() {
        let length = data.get(at..at + 4)?;
        let length = u32::from_be_bytes([length[0], length[1], length[2], length[3]]) as usize;
        let unit = data.get(at + 4..(at + 4).checked_add(length)?)?;
        // The first bit of a unit is always zero.
        if unit.first().is_none_or(|first| first & 0x80 != 0) {
            return None;
        }
        out.extend(START);
        out.extend(unit);
        at += 4 + length;
    }
    (!out.is_empty()).then_some(out)
}

/// The codec name and the parameter sets of the header that comes before the pictures.
fn parameters(record: &[u8]) -> Option<(String, Vec<u8>)> {
    if *record.first()? != 1 || record.get(4)? & 3 != 3 {
        return None;
    }
    let codec = record.get(1..4)?;
    let codec = format!("avc1.{:02x}{:02x}{:02x}", codec[0], codec[1], codec[2]);
    let (mut at, mut out) = (5, Vec::new());
    for mask in [0x1f, 0xff] {
        let count = record.get(at)? & mask;
        at += 1;
        for _ in 0..count {
            let length = usize::from(u16::from_be_bytes([*record.get(at)?, *record.get(at + 1)?]));
            out.extend(START);
            out.extend(record.get(at + 2..at + 2 + length)?);
            at += 2 + length;
        }
    }
    (!out.is_empty()).then_some((codec, out))
}

impl Pictures {
    pub(super) fn new(key: Option<([u8; 16], [u8; 16])>) -> Self {
        Self { key, header: None }
    }

    /// Reads `data` as it is, or decrypted when only that makes sense.
    fn opened<T>(&self, data: &[u8], read: impl Fn(&[u8]) -> Option<T>) -> Option<T> {
        read(data).or_else(|| {
            let (key, iv) = self.key?;
            let cipher = cbc::Decryptor::<aes::Aes128>::new(&key.into(), &iv.into());
            read(&cipher.decrypt_padded_vec_mut::<Pkcs7>(data).ok()?)
        })
    }

    pub(super) fn read(&mut self, body: &[u8]) -> Option<Picture> {
        let (&[kind, packet, _, _, _], data) = body.split_first_chunk::<5>()?;
        if kind & 0x0f != 7 {
            return None;
        }
        if packet == 0 {
            self.header = Some(self.opened(data, parameters)?);
            return None;
        }
        let units = (packet == 1).then(|| self.opened(data, units))??;
        let (codec, parameters) = self.header.as_ref()?;
        Some(if kind >> 4 == 1 {
            Picture {
                whole: Some(codec.clone()),
                data: [&parameters[..], &units].concat(),
            }
        } else {
            Picture {
                whole: None,
                data: units,
            }
        })
    }
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use aes::cipher::BlockEncryptMut;

    pub(crate) const AUDIO: u8 = 8;

    pub(crate) const KEY: ([u8; 16], [u8; 16]) = (*b"0123456789abcdef", *b"fedcba9876543210");

    fn hidden(data: &[u8]) -> Vec<u8> {
        cbc::Encryptor::<aes::Aes128>::new(&KEY.0.into(), &KEY.1.into())
            .encrypt_padded_vec_mut::<Pkcs7>(data)
    }

    pub(crate) fn video(kind: u8, packet: u8, data: &[u8], encrypted: bool) -> Vec<u8> {
        let data = if encrypted { hidden(data) } else { data.into() };
        [&[kind, packet, 0, 0, 0][..], &data].concat()
    }

    pub(crate) const HEADER: &[u8] = &[
        1, 0x64, 0x10, 0x28, 0xff, 0xe1, 0, 4, 0x67, 0x64, 0x10, 0x28, 1, 0, 2, 0x68, 0xee,
    ];

    /// A picture of one unit, as long as `fill` says.
    pub(crate) fn unit(first: u8, fill: usize) -> Vec<u8> {
        let length = u32::try_from(fill + 1).unwrap().to_be_bytes();
        [&length[..], &[first], &vec![0x55; fill]].concat()
    }

    /// A message as the relay sends it, cut into chunks of its size.
    pub(crate) fn sent(kind: u8, time: u32, body: &[u8]) -> Vec<u8> {
        let time = time.to_be_bytes();
        let mut bytes = message(6, Some(1), kind, &[]);
        bytes[1..4].copy_from_slice(&time[1..]);
        bytes[4..7].copy_from_slice(&u32::try_from(body.len()).unwrap().to_be_bytes()[1..]);
        for (at, part) in body.chunks(CHUNK).enumerate() {
            if at > 0 {
                bytes.push(0xc0 | 6);
            }
            bytes.extend(part);
        }
        bytes
    }

    #[test]
    fn an_address_is_split_as_the_app_does() {
        let address = Address::read("rtmp://relay.invalid:8000/live?token=a&session=b/c_0");
        let expected = Address {
            host: "relay.invalid:8000".into(),
            app: "live?token=a&session=b&cacheDuration=3000".into(),
            play: "c_0".into(),
        };
        assert_eq!(address, Some(expected));
        assert_eq!(Address::read("rtmps://relay.invalid/live/c"), None);
    }

    #[test]
    fn messages_come_out_whole_however_the_bytes_arrive() {
        let large: Vec<u8> = (0..130_000).map(|n| (n % 251) as u8).collect();
        let stream = [sent(VIDEO, 40, &large), sent(AUDIO, 80, b"sound")].concat();
        for step in [1, 7, 4096, stream.len()] {
            let (mut chunks, mut read) = (Chunks::new(), Vec::new());
            for part in stream.chunks(step) {
                chunks.waiting.extend(part);
                while let Some(message) = chunks.next().unwrap() {
                    read.push(message);
                }
            }
            assert_eq!(read.len(), 2, "{step}");
            assert_eq!((read[0].kind, read[0].time), (VIDEO, 40));
            assert!(read[0].body == large);
            assert_eq!((read[1].time, &read[1].body[..]), (80, &b"sound"[..]));
        }
        let mut endless = Chunks::new();
        endless.waiting = vec![6, 0, 0, 0, 0xff, 0xff, 0xff, 9, 1, 0, 0, 0];
        assert_eq!(endless.next(), Err("messageTooLarge"));
    }

    #[test]
    fn whole_pictures_are_decrypted_and_the_others_read_as_they_are() {
        let mut pictures = Pictures::new(Some(KEY));
        assert!(
            pictures
                .read(&video(0x27, 1, &unit(0x41, 9), false))
                .is_none()
        );
        assert!(pictures.read(&video(0x17, 0, HEADER, true)).is_none());
        let whole = pictures
            .read(&video(0x17, 1, &unit(0x65, 90), true))
            .unwrap();
        assert_eq!(whole.whole.as_deref(), Some("avc1.641028"));
        assert!(whole.data.starts_with(&[0, 0, 0, 1, 0x67]));
        assert_eq!(whole.data.len(), 4 + 4 + 4 + 2 + 4 + 91);
        let next = pictures
            .read(&video(0x27, 1, &unit(0x41, 9), false))
            .unwrap();
        assert!(next.whole.is_none() && next.data.starts_with(&[0, 0, 0, 1, 0x41]));
        assert!(pictures.read(&video(0x17, 1, &[0x9b; 64], false)).is_none());
    }
}
