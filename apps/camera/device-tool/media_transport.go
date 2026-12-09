package main

// A HLC7 live connection may retry once using the documented UDP transport
// when TCP cannot open or the camera explicitly rejects the first proof.
// The caller must close the failed connection and obtain fresh cloud proof
// before dialing again. Archive and talk retain their existing policy.
func retryMediaTransport(model, operation string, review, talk bool, current string, rejected, transportFailed bool) (string, bool) {
	if model == "isa.camera.hlc7" && operation == "session" && !review && !talk && current == "tcp" && (rejected || transportFailed) {
		return "udp", true
	}
	return current, rejected
}
