// Safari on iPhone offers only ManagedMediaSource, and other browsers may have neither.
interface Window {
  MediaSource?: typeof MediaSource;
  ManagedMediaSource?: typeof MediaSource;
}
