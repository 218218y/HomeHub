package stream

import (
	"context"
	"time"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/recordings"
)

// ArchiveTransaction excludes payloads and device identifiers. A UDP CS2
// acknowledgement proves receipt of a command frame, not application to media.
type ArchiveTransaction struct {
	Command uint32 `json:"command"`
	Stage   string `json:"stage"`
	Code    string `json:"code,omitempty"`
	WriteMS *int64 `json:"writeMs,omitempty"`
}

func archiveWrite(protocol string, command uint32, sent time.Time) ArchiveTransaction {
	stage := "transport-write"
	if protocol == "cs2+udp" {
		stage = "transport-ack"
	}
	ms := time.Since(sent).Milliseconds()
	return ArchiveTransaction{Command: command, Stage: stage, WriteMS: &ms}
}

func archiveReplyCode(status recordings.Status) string {
	switch status.Status {
	case "filefound", "filenotfound":
		return status.Status
	default:
		return "other"
	}
}

func (s *Session) ArchiveDiagnosticTransport() string { return s.mediaClient().Protocol() }

// OpenArchiveDiagnostic is used by a sole reader on a disposable connection.
func (s *Session) OpenArchiveDiagnostic(ctx context.Context, start, end int64, speed int, policy ArchiveOpenPolicy, observe func(ArchiveTransaction)) (recordings.Status, error) {
	return s.playArchive(ctx, start, end, 0, speed, nil, policy, observe)
}

func (s *Session) SetArchiveDiagnosticRate(ctx context.Context, rate int, observe func(ArchiveTransaction)) error {
	sent := time.Now()
	if err := s.ProbeArchiveRate(ctx, rate); err != nil {
		return err
	}
	observe(archiveWrite(s.ArchiveDiagnosticTransport(), missPlaybackSetSpeed, sent))
	return nil
}

// The response code and correlation for 0x10F are unknown. Preserve command
// types seen in this isolated observation window without claiming a match.
func (s *Session) DrainArchiveDiagnosticReplies(observe func(ArchiveTransaction)) {
	for range cap(s.replyFeed) {
		select {
		case reply := <-s.replyFeed:
			observe(ArchiveTransaction{Command: reply.cmd, Stage: "application-reply-unmatched"})
		default:
			return
		}
	}
}
