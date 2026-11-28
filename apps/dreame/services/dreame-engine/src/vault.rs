use dreame_cloud::{StoredSession, TokenStore};
use std::path::PathBuf;
use std::sync::Mutex;

pub struct Vault {
    path: PathBuf,
    active: Mutex<bool>,
}

impl Vault {
    pub fn new(path: PathBuf) -> Self {
        Self {
            path,
            active: Mutex::new(true),
        }
    }

    pub fn suspend(&self) {
        *self.active.lock().unwrap() = false;
    }

    pub fn disable(&self) -> std::io::Result<()> {
        let mut active = self.active.lock().unwrap();
        *active = false;
        self.remove()
    }

    fn remove(&self) -> std::io::Result<()> {
        match std::fs::remove_file(&self.path) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            result => result,
        }
    }
}

impl TokenStore for Vault {
    fn load(&self) -> Option<StoredSession> {
        let active = self.active.lock().ok()?;
        if !*active {
            return None;
        }
        let data = std::fs::read(&self.path).ok()?;
        if data.len() > 128 * 1024 {
            return None;
        }
        let clear = protect(&data, false).ok()?;
        serde_json::from_slice(&clear).ok()
    }

    fn save(&self, session: &StoredSession) {
        let active = self.active.lock().unwrap();
        if !*active {
            return;
        }
        let save = || -> anyhow::Result<()> {
            let data = protect(&serde_json::to_vec(session)?, true)?;
            let parent = self
                .path
                .parent()
                .ok_or_else(|| anyhow::anyhow!("vault path"))?;
            std::fs::create_dir_all(parent)?;
            let draft = parent.join(format!("{}.pending", uuid::Uuid::new_v4()));
            let result =
                std::fs::write(&draft, data).and_then(|()| std::fs::rename(&draft, &self.path));
            if result.is_err() {
                let _ = std::fs::remove_file(draft);
            }
            Ok(result?)
        };
        if cfg!(windows) && save().is_err() {
            eprintln!("Could not persist the protected Dreamehome session");
        }
    }

    fn clear(&self) {
        let mut active = self.active.lock().unwrap();
        if *active {
            *active = false;
            let _ = self.remove();
        }
    }
}

#[cfg(windows)]
fn protect(input: &[u8], encrypt: bool) -> anyhow::Result<Vec<u8>> {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData, CryptUnprotectData,
    };
    let from = CRYPT_INTEGER_BLOB {
        cbData: input.len().try_into()?,
        pbData: input.as_ptr().cast_mut(),
    };
    let mut out = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: null_mut(),
    };
    let result = unsafe {
        if encrypt {
            CryptProtectData(
                &from,
                null(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            )
        } else {
            CryptUnprotectData(
                &from,
                null_mut(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            )
        }
    };
    if result == 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    let data = unsafe { std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec() };
    unsafe { LocalFree(out.pbData.cast()) };
    Ok(data)
}

#[cfg(not(windows))]
fn protect(_: &[u8], _: bool) -> anyhow::Result<Vec<u8>> {
    anyhow::bail!("persistent sessions require Windows DPAPI")
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use dreame_cloud::Region;

    #[test]
    fn suspended_attempt_cannot_clear_a_new_protected_session() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let path = dir.join("token");
        let old = Vault::new(path.clone());
        let current = Vault::new(path);
        let session = StoredSession {
            refresh_token: "synthetic-current-token".into(),
            region: Region::Eu,
            uid: "test".into(),
            tenant_id: "test".into(),
        };
        old.suspend();
        current.save(&session);
        old.clear();
        old.save(&session);
        assert_eq!(current.load(), Some(session));
        current.disable().unwrap();
        std::fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn protected_roundtrip_rotation_and_logout() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let vault = Vault::new(dir.join("token"));
        let mut session = StoredSession {
            refresh_token: "synthetic-secret".into(),
            region: Region::Eu,
            uid: "test".into(),
            tenant_id: "test".into(),
        };
        vault.save(&session);
        assert_eq!(vault.load().unwrap(), session);
        assert!(
            !std::fs::read(&vault.path)
                .unwrap()
                .windows(16)
                .any(|part| part == b"synthetic-secret")
        );
        session.refresh_token = "rotated-synthetic-secret".into();
        vault.save(&session);
        assert_eq!(vault.load().unwrap(), session);
        vault.disable().unwrap();
        vault.save(&session);
        assert!(vault.load().is_none());
        assert!(!vault.path.exists());
        std::fs::remove_dir(dir).unwrap();
    }
}
