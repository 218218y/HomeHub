const entities: Record<string, string> = {
  '&': '&amp;',
  '"': '&quot;',
  "'": '&#39;',
  '<': '&lt;',
  '>': '&gt;',
};
const escapeAttribute = (value: string) => value.replace(/[&"'<>]/g, character => entities[character]!);

interface CatalogCamera {
  name: string;
  label?: string | undefined;
  layoutId?: string;
  membership?: unknown;
}

export function catalogShell(
  html: string,
  catalog: { cameras: Map<string, CatalogCamera> },
  labels: Map<string | undefined, object>,
  shortcut?: string,
) {
  const cameras = [];
  for (const [id, { name, label, layoutId, membership }] of catalog.cameras) {
    if (shortcut && (layoutId ?? id) !== shortcut) continue;
    cameras.push({ id, name: label || name, layoutId, membership, ...labels.get(layoutId) });
  }
  if (!cameras.length) return html;
  const json = JSON.stringify({ cameras });
  // Very large inventories still load through the catalogue endpoint.
  if (Buffer.byteLength(json) > 48 * 1024) return html;
  return html.replace('id="camera-grid"', () => 'id="camera-grid" data-cached-catalog="' + escapeAttribute(json) + '"');
}
