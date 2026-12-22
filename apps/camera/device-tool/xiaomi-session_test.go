package main

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/cloud"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/miss"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/miss/cs2"
)

func testKeeper(t *testing.T, now *time.Time) sessionKeeper {
	return sessionKeeper{directory: filepath.Join(t.TempDir(), "xiaomi-sessions"), now: func() time.Time { return *now },
		protect: func(data []byte, _ bool) ([]byte, error) {
			out := bytes.Clone(data)
			for i := range out {
				out[i] ^= 0x5a
			}
			return out, nil
		}}
}

func TestKeptRecordExpiresAndNeverCrossesASignIn(t *testing.T) {
	now := time.Now()
	k := testKeeper(t, &now)
	profile := cameraProfile{"123", "de", "token-a"}
	path := k.path("proof", profile, "camera")
	k.write(path, "value")
	var got string
	if !k.read(path, time.Minute, &got) || got != "value" {
		t.Fatal("the record was not kept")
	}
	raw, err := os.ReadFile(path)
	if err != nil || bytes.Contains(raw, []byte("value")) {
		t.Fatal("the record is readable without the protection")
	}
	for _, other := range []string{k.path("session", profile, "camera"), k.path("proof", profile, "other"),
		k.path("proof", cameraProfile{"123", "de", "token-b"}, "camera")} {
		if other == path || k.read(other, time.Minute, &got) {
			t.Fatal("a record answered for another scope")
		}
	}
	now = now.Add(time.Minute)
	if k.read(path, time.Minute, &got) {
		t.Fatal("an expired record was used")
	}
	now = now.Add(-2 * time.Minute)
	if k.read(path, time.Minute, &got) {
		t.Fatal("a record from the future was used")
	}
	if err := os.WriteFile(path, []byte("damaged"), 0600); err != nil || k.read(path, time.Hour, &got) {
		t.Fatal("a damaged record was used")
	}
}

func TestPruneRemovesOnlyItsOwnOldRecords(t *testing.T) {
	now := time.Now()
	k := testKeeper(t, &now)
	path := k.path("session", cameraProfile{}, "")
	k.write(path, 1)
	foreign := filepath.Join(k.directory, "notes.txt")
	if err := os.WriteFile(foreign, nil, 0600); err != nil {
		t.Fatal(err)
	}
	k.prune(time.Hour)
	if _, err := os.Stat(path); err != nil {
		t.Fatal("removed a current record")
	}
	k.prune(-time.Hour)
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("kept a record after sign-out")
	}
	if _, err := os.Stat(foreign); err != nil {
		t.Fatal("removed a file it did not write")
	}
}

type fakeCloud struct {
	signIns, vendors int
	refuse           int
	signInErr        error
}

func (f *fakeCloud) session(k sessionKeeper) *accountSession {
	key := strings.Repeat("ab", 32)
	return &accountSession{profile: cameraProfile{"123", "de", "token"}, did: "camera", keeper: k,
		signIn: func(context.Context, cameraProfile) (*cloud.Account, error) {
			f.signIns++
			if f.signInErr != nil {
				return nil, f.signInErr
			}
			return cloud.ResumeAccount("de", cloud.ServiceSession{UserID: "123", Cookies: "c", Security: []byte{1}})
		},
		vendor: func(context.Context, *cloud.Account, string) (*cloud.MissSession, error) {
			f.vendors++
			if f.refuse > 0 {
				f.refuse--
				return nil, errors.New("401 Unauthorized")
			}
			return &cloud.MissSession{Vendor: "cs2", DevicePublic: key, ClientPublic: key, ClientPrivate: key, Sign: "s"}, nil
		}}
}

func TestSecondProcessReusesSignInAndProof(t *testing.T) {
	now := time.Now()
	k := testKeeper(t, &now)
	f := &fakeCloud{}
	open := func(fresh bool) bool {
		proof, kept, err := f.session(k).proof(context.Background(), fresh)
		if err != nil || proof.Sign != "s" {
			t.Fatalf("proof: %v", err)
		}
		return kept
	}
	if open(false) || !open(false) || f.signIns != 1 || f.vendors != 1 {
		t.Fatalf("sign-ins=%d vendors=%d", f.signIns, f.vendors)
	}
	if open(true) || f.signIns != 1 || f.vendors != 2 {
		t.Fatalf("fresh proof: sign-ins=%d vendors=%d", f.signIns, f.vendors)
	}
	now = now.Add(keptProofAge)
	if open(false) || f.signIns != 1 || f.vendors != 3 {
		t.Fatalf("expired proof: sign-ins=%d vendors=%d", f.signIns, f.vendors)
	}
	f.session(k).forgetProof()
	if open(false) || f.vendors != 4 {
		t.Fatal("a forgotten proof was used")
	}
}

func TestExpiredSessionSignsInOnce(t *testing.T) {
	now := time.Now()
	k := testKeeper(t, &now)
	f := &fakeCloud{}
	if err := f.session(k).open(context.Background(), false); err != nil {
		t.Fatal(err)
	}
	f.refuse = 1
	if _, _, err := f.session(k).proof(context.Background(), false); err != nil || f.signIns != 2 || f.vendors != 2 {
		t.Fatalf("err=%v sign-ins=%d vendors=%d", err, f.signIns, f.vendors)
	}
	// A refusal right after a real sign-in is an answer, not an expired session.
	f = &fakeCloud{refuse: 5}
	now = now.Add(keptSessionAge)
	if _, _, err := f.session(k).proof(context.Background(), false); err == nil || errors.Is(err, errAccountSignIn) || f.signIns != 1 || f.vendors != 1 {
		t.Fatalf("err=%v sign-ins=%d vendors=%d", err, f.signIns, f.vendors)
	}
	f = &fakeCloud{signInErr: context.DeadlineExceeded}
	now = now.Add(keptSessionAge)
	if _, _, err := f.session(k).proof(context.Background(), false); !errors.Is(err, errAccountSignIn) || !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("sign-in failure: %v", err)
	}
}

func TestOnlyAnAnsweringCameraCanRefuseAKeptProof(t *testing.T) {
	for _, tt := range []struct {
		err         error
		fresh, kept bool
	}{
		{nil, false, false},
		{miss.ErrAuthentication, true, true},
		{cs2.ErrPeerClosed, false, true},
		{context.DeadlineExceeded, false, true},
		{&cs2.DialError{Err: errors.New("no answer")}, false, false},
	} {
		if needsFreshProof(tt.err, false) != tt.fresh || needsFreshProof(tt.err, true) != tt.kept {
			t.Fatalf("%v", tt.err)
		}
	}
}
