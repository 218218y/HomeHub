export const shortcutLimit: number;
export const shortcutApps: readonly string[];
export function validShortcutId(id: unknown): id is string;
export function parseShortcuts(value: unknown): string[];
export function readShortcuts(port?: string | number): string[];
export function setShortcut(port: string | number, id: string, selected: boolean): boolean;
export function shortcutMode(): string | undefined;
export function localShortcutSettings(): boolean;
export const shortcutSizeMessage: string;
export function shortcutParentOrigin(value: unknown): string | undefined;
export function readShortcutHeight(data: unknown, id: string): number | undefined;
export function readShortcutFrameHeight(
  event: MessageEvent,
  source: Window | null | undefined,
  origin: string,
  id: string,
): number | undefined;
export function observeShortcutSize(element: Element): () => void;
export function subscribeShortcutChanges(listener: () => void): () => void;
