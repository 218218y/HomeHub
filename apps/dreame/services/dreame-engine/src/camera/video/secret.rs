//! The keys with which the video service hides pictures and sound on their way through its relays.
use aes::cipher::block_padding::Pkcs7;
use aes::cipher::{BlockDecryptMut, BlockEncryptMut, KeyIvInit};

/// The key and the vector of one stream (AES-128-CBC). Every message starts again from the vector.
#[derive(Clone, Copy)]
pub(super) struct Secret(pub(super) [u8; 16], pub(super) [u8; 16]);

impl Secret {
    pub(super) fn hide(&self, clear: &[u8]) -> Vec<u8> {
        cbc::Encryptor::<aes::Aes128>::new(&self.0.into(), &self.1.into())
            .encrypt_padded_vec_mut::<Pkcs7>(clear)
    }

    /// `None`: this was not hidden with these keys. By chance, one message in 256 passes all the same.
    pub(super) fn open(&self, hidden: &[u8]) -> Option<Vec<u8>> {
        cbc::Decryptor::<aes::Aes128>::new(&self.0.into(), &self.1.into())
            .decrypt_padded_vec_mut::<Pkcs7>(hidden)
            .ok()
    }
}
