const escapeAttribute = value => value.replace(/[&"'<>]/g, character => ({
  '&': '&amp;', '"': '&quot;', "'": '&#39;', '<': '&lt;', '>': '&gt;',
})[character]);

export function catalogShell(html, catalog, labels) {
  const cameras = Array.from(catalog.cameras, ([id, { name, label, layoutId, membership }]) => ({
    id, name: label || name, layoutId, membership, ...labels.get(layoutId),
  }));
  if (!cameras.length) return html;
  const json = JSON.stringify({ cameras });
  // Very large inventories still load through the catalogue endpoint.
  if (Buffer.byteLength(json) > 48 * 1024) return html;
  return html.replace('id="camera-grid"', () => 'id="camera-grid" data-cached-catalog="' + escapeAttribute(json) + '"');
}
