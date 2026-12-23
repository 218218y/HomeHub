import { openWebUiCache } from '../platform/web-ui-cache.mts';

export const openWebUiPreviewCache = (root, policy) => openWebUiCache(root, { ...policy, channel: 'preview' });
