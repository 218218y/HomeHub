package main

// Source ticks and sample counts refer to the original audio rate. A timing
// overlap is evidence about clocks, not proof that the samples are duplicates.
type archiveAudioAccounting struct {
	Rate                  uint32 `json:"rate"`
	InputPackets          uint64 `json:"inputPackets"`
	InputSamples          uint64 `json:"inputSamples"`
	WrittenPackets        uint64 `json:"writtenPackets"`
	WrittenSamples        uint64 `json:"writtenSamples"`
	BeforeOriginSamples   uint64 `json:"beforeOriginSamples"`
	InvalidClockSamples   uint64 `json:"invalidClockSamples"`
	OverlapDroppedPackets uint64 `json:"overlapDroppedPackets"`
	OverlapDroppedSamples uint64 `json:"overlapDroppedSamples"`
	OverlapTicks          uint64 `json:"overlapTicks"`
	QuantizedShiftTicks   uint64 `json:"quantizedShiftTicks"`
	GapTicks              uint64 `json:"gapTicks"`
	EncodeFailureSamples  uint64 `json:"encodeFailureSamples"`
}
