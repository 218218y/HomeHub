export function bindPointerReorder(
  grid: HTMLElement,
  options: {
    cardSelector: string;
    enabled: (card: HTMLElement, origin: Element) => boolean;
    floatingPreview: (card: HTMLElement) => { preview: HTMLElement; bounds: DOMRect };
    commit: (order: string[], id: string, grouped: boolean) => void;
    sameGroup?: (card: HTMLElement, target: HTMLElement) => boolean;
  } & (
    | { deferPreview: true; previewOrder?: never; restore?: never }
    | {
        deferPreview?: false;
        previewOrder: (order: string[], grouped: boolean) => void;
        restore: () => void;
      }
  ),
): { cancel(): void; dispose(): void };
