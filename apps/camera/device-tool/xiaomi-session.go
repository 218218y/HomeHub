package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/cloud"
)

// Every camera operation runs in a process of its own. Signing in to Xiaomi and
// asking it for the camera's proof took most of the time a recording needed to
// open, although neither had changed since the previous process. Both are kept
// for a while under the same Windows protection as the account itself.
const (
	keptSessionAge = 12 * time.Hour
	keptProofAge   = 10 * time.Minute
	keptSuffix     = ".dpapi"
	keptLimit      = 64 * 1024
)

type sessionKeeper struct {
	directory string
	now       func() time.Time
	protect   func([]byte, bool) ([]byte, error)
}

type keptRecord struct {
	At    int64           `json:"at"`
	Value json.RawMessage `json:"value"`
}

func newSessionKeeper() sessionKeeper {
	keeper := sessionKeeper{now: time.Now, protect: protectXiaomi}
	if path, err := vaultPath(); err == nil {
		keeper.directory = filepath.Join(filepath.Dir(path), "xiaomi-sessions")
	}
	return keeper
}

// The pass token is part of the name, so signing in again never meets state
// that belongs to the previous sign-in.
func (k sessionKeeper) path(kind string, profile cameraProfile, did string) string {
	scope, _ := json.Marshal([5]string{kind, profile.user, profile.region, profile.token, did})
	sum := sha256.Sum256(scope)
	return filepath.Join(k.directory, hex.EncodeToString(sum[:])+keptSuffix)
}

func (k sessionKeeper) read(path string, maxAge time.Duration, value any) bool {
	if k.directory == "" {
		return false
	}
	info, err := os.Stat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() == 0 || info.Size() > keptLimit {
		return false
	}
	data, err := os.ReadFile(path)
	if err != nil || len(data) == 0 {
		return false
	}
	cleartext, err := k.protect(data, false)
	if err != nil {
		return false
	}
	defer clear(cleartext)
	var record keptRecord
	if json.Unmarshal(cleartext, &record) != nil {
		return false
	}
	age := k.now().Sub(time.UnixMilli(record.At))
	return age >= 0 && age < maxAge && json.Unmarshal(record.Value, value) == nil
}

// Keeping is an optimisation: a failed write only means the next process signs in.
func (k sessionKeeper) write(path string, value any) {
	if k.directory == "" {
		return
	}
	body, err := json.Marshal(value)
	if err != nil {
		return
	}
	defer clear(body)
	cleartext, err := json.Marshal(keptRecord{k.now().UnixMilli(), body})
	if err != nil {
		return
	}
	defer clear(cleartext)
	ciphertext, err := k.protect(cleartext, true)
	if err != nil || os.MkdirAll(k.directory, 0700) != nil {
		return
	}
	k.prune(keptSessionAge)
	f, err := os.CreateTemp(k.directory, ".kept-*")
	if err != nil {
		return
	}
	defer os.Remove(f.Name())
	_, writeErr := f.Write(ciphertext)
	if errors.Join(writeErr, f.Close()) == nil {
		_ = replaceXiaomiVault(f.Name(), path)
	}
}

func (k sessionKeeper) forget(path string) {
	if k.directory != "" {
		_ = os.Remove(path)
	}
}

// prune drops this directory's own records once nothing would read them.
func (k sessionKeeper) prune(maxAge time.Duration) {
	entries, err := os.ReadDir(k.directory)
	if err != nil {
		return
	}
	for _, entry := range entries {
		name := entry.Name()
		if !strings.HasSuffix(name, keptSuffix) && !strings.HasPrefix(name, ".kept-") {
			continue
		}
		if info, err := entry.Info(); err == nil && info.Mode().IsRegular() && k.now().Sub(info.ModTime()) >= maxAge {
			_ = os.Remove(filepath.Join(k.directory, name))
		}
	}
}

func forgetXiaomiSessions() { newSessionKeeper().prune(-time.Hour) }

var errAccountSignIn = errors.New("the account could not sign in")

// accountSession answers for one account and camera inside one process.
type accountSession struct {
	profile cameraProfile
	did     string
	keeper  sessionKeeper
	signIn  func(context.Context, cameraProfile) (*cloud.Account, error)
	vendor  func(context.Context, *cloud.Account, string) (*cloud.MissSession, error)

	account *cloud.Account
	resumed bool
}

func newAccountSession(profile cameraProfile, did string) *accountSession {
	return &accountSession{profile: profile, did: did, keeper: newSessionKeeper(),
		signIn: func(ctx context.Context, profile cameraProfile) (*cloud.Account, error) {
			return cloud.NewRegistry().RestoreContext(ctx, profile.user, profile.region, profile.token)
		},
		vendor: func(ctx context.Context, account *cloud.Account, did string) (*cloud.MissSession, error) {
			return account.MissVendorContext(ctx, did)
		},
	}
}

// open continues the kept session, or signs in when there is none or when the
// caller needs an account that Xiaomi has confirmed just now.
func (s *accountSession) open(ctx context.Context, fresh bool) error {
	path := s.keeper.path("session", s.profile, "")
	if !fresh {
		if s.account != nil {
			return nil
		}
		var kept cloud.ServiceSession
		if s.keeper.read(path, keptSessionAge, &kept) && matchesCloudAccount(s.profile.user, kept.UserID) {
			if account, err := cloud.ResumeAccount(s.profile.region, kept); err == nil {
				s.account, s.resumed = account, true
				return nil
			}
		}
	}
	call, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	account, err := s.signIn(call, s.profile)
	if err != nil {
		return errors.Join(errAccountSignIn, err)
	}
	if account == nil || !matchesCloudAccount(s.profile.user, account.UserID) {
		return errAccountSignIn
	}
	s.account, s.resumed = account, false
	s.keeper.write(path, account.ServiceSession())
	return nil
}

// read runs an idempotent request. An expired session looks like any other
// refusal, so a refusal of a kept session is answered by one real sign-in.
func (s *accountSession) read(ctx context.Context, request func(*cloud.Account) error) error {
	if err := s.open(ctx, false); err != nil {
		return err
	}
	err := request(s.account)
	if err == nil || !s.resumed || ctx.Err() != nil {
		return err
	}
	if err := s.open(ctx, true); err != nil {
		return err
	}
	return request(s.account)
}

// proof returns the key material the camera authenticates, and whether it was
// kept from an earlier process rather than issued for this one.
func (s *accountSession) proof(ctx context.Context, fresh bool) (*cloud.MissSession, bool, error) {
	path := s.keeper.path("proof", s.profile, s.did)
	if !fresh {
		var kept cloud.MissSession
		if s.keeper.read(path, keptProofAge, &kept) && kept.Vendor == "cs2" &&
			validCameraProof(kept.DevicePublic, kept.ClientPublic, kept.ClientPrivate, kept.Sign) {
			return &kept, true, nil
		}
	}
	var issued *cloud.MissSession
	err := s.read(ctx, func(account *cloud.Account) error {
		call, cancel := context.WithTimeout(ctx, 6*time.Second)
		defer cancel()
		var err error
		issued, err = s.vendor(call, account, s.did)
		return err
	})
	if err != nil {
		return nil, false, err
	}
	if issued.Vendor == "cs2" && validCameraProof(issued.DevicePublic, issued.ClientPublic, issued.ClientPrivate, issued.Sign) {
		s.keeper.write(path, issued)
	}
	return issued, false, nil
}

func (s *accountSession) forgetProof() {
	s.keeper.forget(s.keeper.path("proof", s.profile, s.did))
}
