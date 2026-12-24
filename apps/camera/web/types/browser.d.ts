// Safari on iPhone offers only ManagedMediaSource, and other browsers may have neither.
interface Window {
  // Set by hand in the console, to measure how recordings arrive and play.
  homehubArchiveDiagnostics?: boolean;
  MediaSource?: typeof MediaSource;
  ManagedMediaSource?: typeof MediaSource;
}
