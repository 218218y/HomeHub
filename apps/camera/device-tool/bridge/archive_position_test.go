package stream

import (
	"testing"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/recordings"
)

func TestArchiveOpenDefaultProtocolIsStable(t *testing.T) {
	for _, lens := range [][]int{nil, {0}, {10}, {0, 10}} {
		got, err := encodeArchiveOpen(7, 1700000000, 1700000060, 0, 1, lens, ArchiveOpenPolicy{})
		if want := recordings.PlaybackRequest(7, 1700000000, 1700000060, lens); err != nil || got != want {
			t.Fatalf("changed protocol: got %q, want %q, error %v", got, want, err)
		}
	}
	got, err := encodeArchiveOpen(7, 1700000000, 1700000060, 9, 16, []int{0, 10}, ArchiveOpenPolicy{})
	const want = `{"sessionid":7,"autoswitchtolive":1,"avchannelmerge":1,"starttime":[1700000000,1700000000],"endtime":[1700000060,1700000060],"offset":[9,9],"speed":[16,16],"channel":[0,10]}`
	if err != nil || got != want {
		t.Fatalf("invalid dual-lens speed request: %q, %v", got, err)
	}
}

func TestArchiveOpenTrialsChangeOnlyTheSelectedField(t *testing.T) {
	for _, trial := range []struct {
		policy ArchiveOpenPolicy
		want   string
	}{
		{ArchiveOpenPolicy{OpenEnded: true}, `{"sessionid":7,"autoswitchtolive":1,"avchannelmerge":1,"starttime":1700000000,"endtime":0,"offset":0,"speed":1}`},
		{ArchiveOpenPolicy{StayInArchive: true}, `{"sessionid":7,"autoswitchtolive":0,"avchannelmerge":1,"starttime":1700000000,"endtime":1700000060,"offset":0,"speed":1}`},
	} {
		got, err := encodeArchiveOpen(7, 1700000000, 1700000060, 0, 1, nil, trial.policy)
		if err != nil || got != trial.want {
			t.Fatalf("changed more than one field: %q, %v", got, err)
		}
	}
	if _, err := encodeArchiveOpen(7, 1700000000, 1700000060, 0, 1, []int{10}, ArchiveOpenPolicy{OpenEnded: true}); err == nil {
		t.Fatal("unvalidated lens accepted for trial")
	}
}

func TestArchiveSpeedProbeUsesObservedRequest(t *testing.T) {
	body, err := encodeRateProbe(16)
	if err != nil || body != `{"sessionid":0,"speed":16}` {
		t.Fatalf("unexpected rate probe %q, %v", body, err)
	}
	if _, err := encodeRateProbe(2); err == nil {
		t.Fatal("unsupported rate accepted")
	}
	body, err = encodeArchiveOpen(1, 1700000000, 1700000060, 0, 1, nil, ArchiveOpenPolicy{ProbeSessionZero: true})
	if err != nil || body != `{"sessionid":0,"autoswitchtolive":1,"avchannelmerge":1,"starttime":1700000000,"endtime":1700000060,"offset":0,"speed":1}` {
		t.Fatalf("unexpected probe session open %q, %v", body, err)
	}
}
