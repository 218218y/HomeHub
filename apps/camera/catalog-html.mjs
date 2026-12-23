const escapeAttribute = value =>
  value.replace(
    /[&"'<>]/g,
    character =>
      ({
        '&': '&amp;',
        '"': '&quot;',
        "'": '&#39;',
        '<': '&lt;',
        '>': '&gt;',
      })[character],
  );

export function catalogShell(html, catalog, labels, shortcut) {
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
