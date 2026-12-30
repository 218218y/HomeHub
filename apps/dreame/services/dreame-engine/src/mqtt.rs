//! The part of MQTT 3.1.1 that the engine speaks: with the robot's broker (`device_runtime/notifications.rs`)
//! and with the video service (`camera/video/presence.rs`).
use tokio::time::Duration;

const KEEP_ALIVE_SECONDS: u16 = 60;
/// A broker answers each ping, so three silent rounds mean that the line is dead.
pub(crate) const PING_EVERY: Duration = Duration::from_secs(30);
pub(crate) const PING: [u8; 2] = [0xc0, 0];
pub(crate) const GOODBYE: [u8; 2] = [0xe0, 0];
/// The broker of the robot cuts its messages at 4 KB.
const MAX_PACKET: usize = 256 * 1024;

/// One MQTT 3.1.1 packet.
pub(crate) struct Packet {
    pub(crate) header: u8,
    pub(crate) body: Vec<u8>,
}

impl Packet {
    /// The content of a published message.
    pub(crate) fn message(&self) -> Option<&[u8]> {
        if self.header >> 4 != 3 {
            return None;
        }
        let (length, rest) = self.body.split_first_chunk::<2>()?;
        let id = if self.header & 0b110 == 0 { 0 } else { 2 };
        rest.get(usize::from(u16::from_be_bytes(*length)) + id..)
    }
}

/// Takes the first whole packet out of the buffer.
pub(crate) fn take_packet(buffer: &mut Vec<u8>) -> anyhow::Result<Option<Packet>> {
    let mut length = 0;
    let mut start = 1;
    loop {
        let Some(&byte) = buffer.get(start) else {
            return Ok(None);
        };
        length |= usize::from(byte & 0x7f) << (7 * (start - 1));
        start += 1;
        if byte & 0x80 == 0 {
            break;
        }
        anyhow::ensure!(start <= 4, "packet length");
    }
    anyhow::ensure!(length <= MAX_PACKET, "packet too large");
    if buffer.len() < start + length {
        return Ok(None);
    }
    let packet: Vec<u8> = buffer.drain(..start + length).collect();
    Ok(Some(Packet {
        header: packet[0],
        body: packet[start..].to_vec(),
    }))
}

pub(crate) fn packet(header: u8, body: &[u8]) -> Vec<u8> {
    let mut packet = vec![header];
    let mut length = body.len();
    loop {
        let more = if length > 0x7f { 0x80 } else { 0 };
        packet.push((length & 0x7f) as u8 | more);
        length >>= 7;
        if length == 0 {
            break;
        }
    }
    packet.extend_from_slice(body);
    packet
}

fn text(body: &mut Vec<u8>, text: &str) -> anyhow::Result<()> {
    body.extend_from_slice(&u16::try_from(text.len())?.to_be_bytes());
    body.extend_from_slice(text.as_bytes());
    Ok(())
}

/// CONNECT: a clean session with a user name and a password.
pub(crate) fn hello(client: &str, user: &str, password: &str) -> anyhow::Result<Vec<u8>> {
    let mut body = Vec::new();
    text(&mut body, "MQTT")?;
    body.extend_from_slice(&[4, 0xc2]);
    body.extend_from_slice(&KEEP_ALIVE_SECONDS.to_be_bytes());
    for part in [client, user, password] {
        text(&mut body, part)?;
    }
    Ok(packet(0x10, &body))
}

pub(crate) fn subscription(topic: &str) -> anyhow::Result<Vec<u8>> {
    let mut body = vec![0, 1];
    text(&mut body, topic)?;
    body.push(0);
    Ok(packet(0x82, &body))
}

/// PUBLISH without an acknowledgement.
pub(crate) fn publication(topic: &str, content: &[u8]) -> anyhow::Result<Vec<u8>> {
    let mut body = Vec::new();
    text(&mut body, topic)?;
    body.extend_from_slice(content);
    Ok(packet(0x30, &body))
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, DuplexStream};

    #[test]
    fn packets_are_taken_whole_and_an_endless_length_is_refused() {
        let body = vec![7; 300];
        let whole = packet(0x30, &body);
        let mut buffer = whole[..200].to_vec();
        assert!(take_packet(&mut buffer).unwrap().is_none());
        buffer.extend_from_slice(&whole[200..]);
        buffer.push(0xd0);
        assert_eq!(take_packet(&mut buffer).unwrap().unwrap().body, body);
        assert_eq!(buffer, [0xd0]);
        assert!(take_packet(&mut vec![0x30, 0xff, 0xff, 0xff, 0xff, 1]).is_err());
        assert!(take_packet(&mut vec![0x30, 0xff, 0xff, 0xff, 0x7f]).is_err());
    }

    /// The next packet that a broker of a test gets.
    pub(crate) async fn received(broker: &mut DuplexStream, buffer: &mut Vec<u8>) -> Packet {
        loop {
            if let Some(packet) = take_packet(buffer).unwrap() {
                return packet;
            }
            assert!(broker.read_buf(buffer).await.unwrap() > 0);
        }
    }
}
