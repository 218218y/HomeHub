use dreame_cloud::{StoredSession, TokenStore};
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard, PoisonError};

#[derive(Debug, PartialEq, Eq)]
pub enum VaultIssue {
    Missing,
    Unreadable,
    Invalid,
    Undecryptable,
    CleanupPending,
}

impl VaultIssue {
    pub fn code(&self) -> &'static str {
        match self {
            Self::Missing => "missing",
            Self::Unreadable => "unreadable",
            Self::Invalid => "invalid",
            Self::Undecryptable => "undecryptable",
            Self::CleanupPending => "cleanupPending",
        }
    }
}

enum Access {
    Active,
    Staging(Option<StoredSession>),
    Suspended,
}

pub struct Vault {
    path: PathBuf,
    access: Mutex<Access>,
}

impl Vault {
    pub fn new(path: PathBuf) -> Self {
        Self {
            path,
            access: Mutex::new(Access::Active),
        }
    }

    pub fn staged(path: PathBuf) -> Self {
        Self {
            path,
            access: Mutex::new(Access::Staging(None)),
        }
    }

    // The state is only replaced whole, and a logout is committed to disk before it, so a
    // panic elsewhere cannot leave it half changed. Refusing here would block the logout.
    fn access(&self) -> MutexGuard<'_, Access> {
        self.access.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn suspend(&self) {
        *self.access() = Access::Suspended;
    }

    fn revocation(&self) -> PathBuf {
        self.path.with_extension("dpapi.revoked")
    }

    pub fn disable(&self) -> std::io::Result<bool> {
        let mut access = self.access();
        if let Some(parent) = self.path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        // Commit the logout decision before attempting to remove the token.
        std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(false)
            .open(self.revocation())?
            .sync_all()?;
        *access = Access::Suspended;
        Ok(self.remove().is_ok())
    }

    fn remove(&self) -> std::io::Result<()> {
        match std::fs::remove_file(&self.path) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            result => result,
        }
    }

    pub fn read(&self) -> Result<StoredSession, VaultIssue> {
        use std::io::Read;
        if self
            .revocation()
            .try_exists()
            .map_err(|_| VaultIssue::Unreadable)?
        {
            return Err(match self.path.try_exists() {
                Ok(false) => VaultIssue::Missing,
                _ => VaultIssue::CleanupPending,
            });
        }
        const MAX: u64 = 128 * 1024;
        let mut bytes = Vec::new();
        std::fs::File::open(&self.path)
            .map_err(|error| {
                if error.kind() == std::io::ErrorKind::NotFound {
                    VaultIssue::Missing
                } else {
                    VaultIssue::Unreadable
                }
            })?
            .take(MAX + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| VaultIssue::Unreadable)?;
        if bytes.is_empty() || bytes.len() as u64 > MAX {
            return Err(VaultIssue::Invalid);
        }
        let clear = protect(&bytes, false).map_err(|_| VaultIssue::Undecryptable)?;
        serde_json::from_slice(&clear).map_err(|_| VaultIssue::Invalid)
    }

    fn persist(&self, session: &StoredSession) -> anyhow::Result<()> {
        write_protected(&self.path, &serde_json::to_vec(session)?)
    }

    pub fn promote(&self) -> Result<(), VaultIssue> {
        let mut access = self.access();
        let Access::Staging(Some(session)) = &*access else {
            return Err(VaultIssue::Invalid);
        };
        self.persist(session).map_err(|_| VaultIssue::Unreadable)?;
        match std::fs::remove_file(self.revocation()) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
            Err(error) => {
                // The revocation is still authoritative. Discard the inactive
                // credential where possible and require a new explicit sign-in.
                *access = Access::Suspended;
                let _ = self.remove();
                crate::activity::failed("session-revocation", &error);
                return Err(VaultIssue::CleanupPending);
            }
            Ok(()) => (),
        }
        *access = Access::Active;
        Ok(())
    }
}

impl TokenStore for Vault {
    fn load(&self) -> Option<StoredSession> {
        match &*self.access.lock().ok()? {
            Access::Active => self.read().ok(),
            Access::Staging(session) => session.clone(),
            Access::Suspended => None,
        }
    }

    fn save(&self, session: &StoredSession) {
        match &mut *self.access() {
            Access::Active if cfg!(windows) => {
                if let Err(error) = self.persist(session) {
                    crate::activity::failed("session-save", error.as_ref());
                }
            }
            Access::Staging(staged) => *staged = Some(session.clone()),
            _ => {}
        }
    }

    fn clear(&self) {
        let mut access = self.access();
        if matches!(*access, Access::Active) {
            let _ = self.remove();
        }
        *access = Access::Suspended;
    }
}

/// Replaces a file whole, readable only by this Windows account.
pub fn write_protected(path: &std::path::Path, clear: &[u8]) -> anyhow::Result<()> {
    use std::io::Write;
    let data = protect(clear, true)?;
    let parent = path.parent().ok_or_else(|| anyhow::anyhow!("vault path"))?;
    std::fs::create_dir_all(parent)?;
    let draft = parent.join(format!("{}.pending", uuid::Uuid::new_v4()));
    let result = (|| {
        let mut file = std::fs::File::create_new(&draft)?;
        file.write_all(&data)?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(&draft, path)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(draft);
    }
    Ok(result?)
}

/// Reads a small file of `write_protected`.
pub fn read_protected(path: &std::path::Path) -> anyhow::Result<Vec<u8>> {
    protect(&std::fs::read(path)?, false)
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
    fn revocation_cleanup_failure_keeps_sign_in_uncommitted_and_allows_a_new_attempt() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir(&dir).unwrap();
        let path = dir.join("session.dpapi");
        let vault = Vault::staged(path.clone());
        let marker = vault.revocation();
        let locked = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .share_mode(1 | 2) // Allow reads and writes. Deny deletion.
            .open(&marker)
            .unwrap();
        let session = StoredSession {
            refresh_token: "synthetic-after-logout".into(),
            region: Region::Eu,
            uid: "test".into(),
            tenant_id: "test".into(),
        };
        vault.save(&session);
        assert_eq!(vault.promote(), Err(VaultIssue::CleanupPending));
        assert!(marker.is_file());
        assert!(!path.exists());
        assert!(vault.load().is_none());
        assert!(Vault::new(path.clone()).load().is_none());
        drop(locked);
        let retry = Vault::staged(path.clone());
        retry.save(&session);
        retry.promote().unwrap();
        assert_eq!(Vault::new(path).read().unwrap(), session);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn diagnostics_and_tentative_login_preserve_the_last_committed_session() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir(&dir).unwrap();
        let path = dir.join("token");
        let active = Vault::new(path.clone());
        assert_eq!(active.read().unwrap_err(), VaultIssue::Missing);
        std::fs::write(&path, []).unwrap();
        assert_eq!(active.read().unwrap_err(), VaultIssue::Invalid);
        std::fs::write(&path, b"not-encrypted").unwrap();
        assert_eq!(active.read().unwrap_err(), VaultIssue::Undecryptable);
        let mut session = StoredSession {
            refresh_token: "old".into(),
            region: Region::Eu,
            uid: "test".into(),
            tenant_id: "test".into(),
        };
        active.save(&session);
        let failed = Vault::staged(path.clone());
        session.refresh_token = "new".into();
        failed.save(&session);
        failed.clear();
        assert_eq!(active.read().unwrap().refresh_token, "old");
        let next = Vault::staged(path);
        next.save(&session);
        next.promote().unwrap();
        assert_eq!(active.read().unwrap(), session);
        next.disable().unwrap();
        std::fs::remove_dir_all(dir).unwrap();
    }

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
        std::fs::remove_dir_all(dir).unwrap();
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
        assert_eq!(
            Vault::new(vault.path.clone()).read().unwrap_err(),
            VaultIssue::Missing
        );
        let next = Vault::staged(vault.path.clone());
        next.save(&session);
        next.promote().unwrap();
        assert_eq!(Vault::new(vault.path.clone()).read().unwrap(), session);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
