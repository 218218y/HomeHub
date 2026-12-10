export function createMsePlayer(Source: typeof MediaSource, layer: HTMLElement, path: string,
  visible: () => boolean, failed: (reason?: string) => void, direct?: boolean, initialSound?: boolean): {
  video: HTMLVideoElement;
  ondisconnect: () => void;
  resume: () => void;
};

export function observeLiveFrames(video: HTMLVideoElement, visible: () => boolean,
  presented: () => void, stalled: (lastPresented: number) => void): { verify: () => void; stop: () => void };
