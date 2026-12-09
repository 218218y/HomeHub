package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"testing"
	"time"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/miss"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/miss/cs2"
)

func TestManagedPipeCancelsPendingOpen(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	child := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestManagedPipeChild$")
	child.Env = append(os.Environ(), "HOMEHUB_TEST_OPEN_WORKER=1")
	input, err := child.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	output, err := child.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err = child.Start(); err != nil {
		t.Fatal(err)
	}
	defer child.Wait()
	defer input.Close()
	_ = json.NewEncoder(input).Encode(request{Operation: "session", Managed: true})
	decoder := json.NewDecoder(output)
	var phase string
	if err = decoder.Decode(&phase); err != nil || phase != "opening" {
		t.Fatalf("opening: %q %v", phase, err)
	}
	_ = input.Close()
	if err = decoder.Decode(&phase); err != nil || phase != "cameraCancelled" {
		t.Fatalf("cancel: %q %v", phase, err)
	}
}

func TestManagedPipeChild(t *testing.T) {
	if os.Getenv("HOMEHUB_TEST_OPEN_WORKER") != "1" {
		return
	}
	input := json.NewDecoder(os.Stdin)
	var req request
	if err := input.Decode(&req); err != nil || !req.Managed {
		t.Fatal("missing managed request")
	}
	lifetime, cancel := context.WithCancel(context.Background())
	defer cancel()
	readCommands(lifetime, cancel, input)
	opening, finish := requestContext(lifetime, req)
	defer finish()
	_ = json.NewEncoder(os.Stdout).Encode("opening")
	<-opening.Done()
	_ = json.NewEncoder(os.Stdout).Encode(openingIssue(opening, nil, "profileSignIn"))
}

func TestOpeningCodesDistinguishTransportFromTotalDeadline(t *testing.T) {
	err := &cs2.DialError{Err: fmt.Errorf("handshake: %w", context.DeadlineExceeded)}
	if got := openingIssue(context.Background(), err, "cameraUnavailable"); got != "transport" {
		t.Fatal(got)
	}
	deadline, cancel := context.WithTimeout(context.Background(), 0)
	defer cancel()
	if got := openingIssue(deadline, err, "cameraUnavailable"); got != "timedOut" {
		t.Fatal(got)
	}
	ctx, finish := requestContext(context.Background(), request{Operation: "step", TimeoutMS: 1})
	defer finish()
	<-ctx.Done()
	if !errors.Is(ctx.Err(), context.DeadlineExceeded) {
		t.Fatal(ctx.Err())
	}
}

func TestOpeningCodesDistinguishAuthenticationReplies(t *testing.T) {
	for _, tt := range []struct {
		err  error
		want string
	}{
		{miss.ErrAuthentication, "deviceAuthentication"},
		{miss.ErrAuthenticationResponse, "deviceAuthResponse"},
		{errFreshCameraCredentials, "profileUnavailable"},
	} {
		if got := openingIssue(context.Background(), fmt.Errorf("open: %w", tt.err), "cameraUnavailable"); got != tt.want {
			t.Fatalf("got %s, want %s", got, tt.want)
		}
	}
}
