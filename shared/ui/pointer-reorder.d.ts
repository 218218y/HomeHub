export function bindPointerReorder(grid: HTMLElement, options: {
  cardSelector: string;
  enabled: (card: HTMLElement, origin: Element) => boolean;
  floatingPreview: (card: HTMLElement) => { preview: HTMLElement; bounds: DOMRect };
  previewOrder: (order: string[], grouped: boolean) => void;
  commit: (order: string[], id: string, grouped: boolean) => void;
  restore: () => void;
  sameGroup?: (card: HTMLElement, target: HTMLElement) => boolean;
}): { cancel(): void; dispose(): void };
