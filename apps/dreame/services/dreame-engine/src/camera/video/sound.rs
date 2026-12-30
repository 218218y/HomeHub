//! The sound that the relay sends between the pictures.
//!
//! Each message holds a tag of the FLV format: one byte that names the encoding, for AAC (and mostly for
//! G.711) one that tells a description from the sound itself, and the content. A robot may hide the whole
//! message, only its content, or nothing. The G.711 tag does not tell the true rate, so it is measured.
use super::secret::Secret;
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use serde_json::{Value, json};

const A_LAW: u8 = 7;
const MU_LAW: u8 = 8;
const AAC: u8 = 10;
/// So many messages in a row must read the same way before their sound is believed.
const AGREED: u32 = 3;
const MEASURED_OVER: u32 = 400;
const AAC_RATES: [u32; 13] = [
    96_000, 88_200, 64_000, 48_000, 44_100, 32_000, 24_000, 22_050, 16_000, 12_000, 11_025, 8_000,
    7_350,
];

/// What the decoder of the page is told.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Form {
    codec: String,
    rate: u32,
    channels: u8,
    description: Option<Vec<u8>>,
}

impl Form {
    fn plain(codec: &str, rate: u32) -> Self {
        Self {
            codec: codec.into(),
            rate,
            channels: 1,
            description: None,
        }
    }

    /// Reads the description of an AAC stream (AudioSpecificConfig).
    fn aac(config: &[u8]) -> Option<Self> {
        let &[first, second, ..] = config else {
            return None;
        };
        let rate = usize::from((first & 7) << 1 | second >> 7);
        let channels = second >> 3 & 0x0f;
        Some(Self {
            codec: format!("mp4a.40.{}", first >> 3),
            rate: *AAC_RATES.get(rate)?,
            channels: (1..=2).contains(&channels).then_some(channels)?,
            description: Some(config.to_vec()),
        })
    }

    pub(super) fn for_page(&self) -> Value {
        json!({
            "codec": self.codec, "sampleRate": self.rate, "numberOfChannels": self.channels,
            "description": self.description.as_ref().map(|bytes| STANDARD.encode(bytes)),
        })
    }

    /// For the activity log, such as `sound.alaw.16000`.
    pub(super) fn code(&self) -> String {
        format!("sound.{}.{}", self.codec.replace('.', "-"), self.rate)
    }
}

struct Tag {
    format: u8,
    describes: bool,
    content: Vec<u8>,
}

fn tag(bytes: &[u8]) -> Option<Tag> {
    let (first, rest) = bytes.split_first()?;
    let format = first >> 4;
    // Sound of G.711 comes in even amounts, so an odd one more byte tells whether the second one is there.
    let (describes, content) = match format {
        A_LAW | MU_LAW if bytes.len() % 2 == 1 => (false, rest),
        A_LAW | MU_LAW | AAC => match rest.split_first()? {
            (0, description) => (true, description),
            (1, sound) => (false, sound),
            _ => return None,
        },
        _ => return None,
    };
    Some(Tag {
        format,
        describes,
        content: content.to_vec(),
    })
}

/// How many bytes at the start of a message are not hidden. `None`: the whole message is clear.
type Clear = Option<usize>;

pub(super) struct Sounds {
    secret: Option<Secret>,
    way: Clear,
    agreed: u32,
    /// Since when, and how many bytes, while the rate is measured.
    measured: Option<(u32, usize)>,
    pub(super) form: Option<Form>,
    /// The first byte of the first message, for the activity log when nothing could be read.
    first: Option<u8>,
}

impl Sounds {
    pub(super) fn new(secret: Option<Secret>) -> Self {
        Self {
            secret,
            way: None,
            agreed: 0,
            measured: None,
            form: None,
            first: None,
        }
    }

    fn opened(&self, body: &[u8], way: Clear) -> Option<Tag> {
        let Some(clear) = way else {
            return tag(body);
        };
        let (head, hidden) = body.split_at_checked(clear)?;
        tag(&[head, &self.secret?.open(hidden)?].concat())
    }

    /// The sound of one message, once it is known how to read it.
    pub(super) fn read(&mut self, time: u32, body: &[u8]) -> Option<Vec<u8>> {
        self.first.get_or_insert(*body.first()?);
        let (way, tag) = if self.agreed >= AGREED {
            (self.way, self.opened(body, self.way)?)
        } else {
            [Some(0), Some(2), Some(1), None]
                .into_iter()
                .find_map(|way| Some((way, self.opened(body, way)?)))?
        };
        if tag.describes {
            if tag.format == AAC {
                self.form = Form::aac(&tag.content).or(self.form.take());
            }
            return None;
        }
        if self.agreed < AGREED {
            self.agreed = if way == self.way { self.agreed + 1 } else { 1 };
            self.way = way;
            return None;
        }
        if self.form.is_none() && tag.format != AAC {
            let (since, bytes) = *self.measured.get_or_insert((time, 0));
            let passed = time.wrapping_sub(since);
            if passed < MEASURED_OVER {
                self.measured = Some((since, bytes + tag.content.len()));
                return None;
            }
            let rate = bytes as u64 * 1000 / u64::from(passed);
            let codec = if tag.format == A_LAW { "alaw" } else { "ulaw" };
            self.form = Some(Form::plain(
                codec,
                if rate < 12_000 { 8_000 } else { 16_000 },
            ));
        }
        self.form.is_some().then_some(tag.content)
    }

    /// Why the page heard nothing, for the activity log.
    pub(super) fn missing(&self) -> Option<String> {
        match (&self.form, self.first) {
            (Some(_), _) => None,
            (None, Some(first)) => Some(format!("soundUnknown.{first:02x}")),
            (None, None) => Some("soundAbsent".into()),
        }
    }
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use crate::camera::video::relay::tests::KEY;

    const SOUND: [u8; 640] = [0xd5; 640];

    /// A message with sound as a robot may send it, hidden after its first bytes.
    pub(crate) fn sound(head: &[u8], content: &[u8], way: Clear) -> Vec<u8> {
        let whole = [head, content].concat();
        match way {
            None => whole,
            Some(clear) => [&whole[..clear], &KEY.hide(&whole[clear..])].concat(),
        }
    }

    #[test]
    fn sound_is_read_however_it_was_hidden_and_its_rate_is_measured() {
        for (way, step, rate) in [
            (None, 40, 16_000),
            (Some(0), 40, 16_000),
            (Some(2), 80, 8_000),
        ] {
            let mut sounds = Sounds::new(Some(KEY));
            let mut heard = 0;
            for n in 0..40 {
                if let Some(content) = sounds.read(n * step, &sound(&[0x72, 1], &SOUND, way)) {
                    assert_eq!(content, SOUND);
                    heard += 1;
                }
            }
            assert_eq!(sounds.form, Some(Form::plain("alaw", rate)), "{way:?}");
            assert!(heard > 20, "{heard}");
            assert_eq!(sounds.missing(), None);
        }
        // A tag of one byte, as in the FLV format itself.
        let mut sounds = Sounds::new(Some(KEY));
        for n in 0..20 {
            sounds.read(n * 40, &sound(&[0x82], &SOUND[..320], Some(1)));
        }
        assert_eq!(sounds.form, Some(Form::plain("ulaw", 8_000)));
    }

    #[test]
    fn aac_is_described_to_the_page() {
        let mut sounds = Sounds::new(Some(KEY));
        assert!(
            sounds
                .read(0, &sound(&[0xaf, 0], &[0x14, 0x08], None))
                .is_none()
        );
        let content = vec![0x21; 90];
        let read: Vec<_> = (0..5)
            .filter_map(|n| sounds.read(n * 64, &sound(&[0xaf, 1], &content, Some(2))))
            .collect();
        assert_eq!(read, [content.clone(), content]);
        let form = sounds.form.unwrap();
        assert_eq!(
            form.for_page(),
            json!({ "codec": "mp4a.40.2", "sampleRate": 16000, "numberOfChannels": 1, "description": "FAg=" })
        );
        assert_eq!(form.code(), "sound.mp4a-40-2.16000");
    }

    #[test]
    fn what_is_no_known_sound_is_named_and_not_played() {
        let mut sounds = Sounds::new(None);
        assert_eq!(sounds.missing().as_deref(), Some("soundAbsent"));
        for n in 0..20 {
            assert!(sounds.read(n * 40, &[0x2a; 90]).is_none());
        }
        assert_eq!(sounds.missing().as_deref(), Some("soundUnknown.2a"));
    }
}
