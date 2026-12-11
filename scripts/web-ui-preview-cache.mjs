import { openWebUiCache } from '../platform/web-ui-cache.mjs';

export const openWebUiPreviewCache = (root, policy) => openWebUiCache(root, { ...policy, channel: 'preview' });
