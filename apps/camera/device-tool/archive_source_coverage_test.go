package main

import "testing"

func TestSourceCoverageUnionsOverlappingEpochsWithoutCoveringInteriorGaps(t *testing.T) {
	var coverage archiveSourceCoverage
	for _, item := range []struct{ source, presentation, duration int64 }{
		{100, 100, 40}, {140, 140, 40}, {120, 180, 40}, {160, 220, 40}, {400, 460, 40},
	} {
		coverage.add(item.source, item.presentation, item.duration)
	}
	got := coverage.receipt()
	if got.SourceStartMs != 100 || got.SourceEndMs != 440 || got.SourceUniqueMs != 140 ||
		got.SourceLargestGapMs != 200 || got.RepeatedSourceMs != 60 || got.PresentationMs != 200 ||
		got.PresentationEndMs != 500 || got.Intervals != 2 || got.Overflow {
		t.Fatalf("invalid coverage summary: %+v", got)
	}
}

func TestSourceCoverageCapsFragmentation(t *testing.T) {
	var c archiveSourceCoverage
	for i := int64(0); i <= archiveCoverageLimit; i++ {
		c.add(i*400, i*400, 40)
	}
	if got := c.receipt(); !got.Overflow || got.Intervals != archiveCoverageLimit {
		t.Fatalf("invalid fragmentation bound: %+v", got)
	}
}
