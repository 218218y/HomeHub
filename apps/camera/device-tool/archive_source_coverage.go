package main

import (
	"slices"
	"sort"
)

const archiveCoverageLimit = 256

type archiveInterval struct {
	start, end int64
}

// archiveSourceCoverage unions emitted video intervals on the camera clock.
// Presentation coverage is kept separately, including repeated source time.
type archiveSourceCoverage struct {
	origin, presentationStart, presentationEnd, presentationMs int64
	spans                                                      []archiveInterval
	overflow                                                   bool
}

type archiveCoverageReceipt struct {
	Version             int   `json:"version"`
	SourceStartMs       int64 `json:"sourceStartMs"`
	SourceEndMs         int64 `json:"sourceEndMs"`
	SourceUniqueMs      int64 `json:"sourceUniqueMs"`
	SourceLargestGapMs  int64 `json:"sourceLargestGapMs"`
	PresentationStartMs int64 `json:"presentationStartMs"`
	PresentationEndMs   int64 `json:"presentationEndMs"`
	PresentationMs      int64 `json:"presentationMs"`
	RepeatedSourceMs    int64 `json:"repeatedSourceMs"`
	Intervals           int   `json:"intervals"`
	Overflow            bool  `json:"overflow"`
}

func (c *archiveSourceCoverage) add(source, presentation, duration int64) {
	if c.overflow {
		return
	}
	start := source - c.origin
	if start < 0 || start >= 900000 || duration <= 0 || duration > sourceVideoGapMs ||
		(c.presentationMs > 0 && presentation < c.presentationEnd) {
		c.overflow = true
		return
	}
	if c.presentationMs == 0 {
		c.presentationStart = presentation
	}
	c.presentationEnd = presentation + duration
	c.presentationMs += duration
	end := start + duration

	// The current presentation epoch may revisit an older point on the
	// source clock. Merge by source coordinates and count it only once.
	first := sort.Search(len(c.spans), func(i int) bool { return c.spans[i].end >= start })
	last := first
	for last < len(c.spans) && c.spans[last].start <= end {
		start = min(start, c.spans[last].start)
		end = max(end, c.spans[last].end)
		last++
	}
	if first == last && len(c.spans) == archiveCoverageLimit {
		c.overflow = true
		return
	}
	c.spans = slices.Replace(c.spans, first, last, archiveInterval{start, end})
}

func (c *archiveSourceCoverage) receipt() *archiveCoverageReceipt {
	r := &archiveCoverageReceipt{Version: 1, Overflow: c.overflow, Intervals: len(c.spans),
		PresentationStartMs: c.presentationStart, PresentationEndMs: c.presentationEnd,
		PresentationMs: c.presentationMs}
	if len(c.spans) == 0 {
		return r
	}
	r.SourceStartMs, r.SourceEndMs = c.spans[0].start, c.spans[len(c.spans)-1].end
	last := r.SourceStartMs
	for _, span := range c.spans {
		r.SourceLargestGapMs = max(r.SourceLargestGapMs, span.start-last)
		r.SourceUniqueMs += span.end - span.start
		last = span.end
	}
	r.RepeatedSourceMs = r.PresentationMs - r.SourceUniqueMs
	return r
}
