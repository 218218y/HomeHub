import { openWebUiCache } from '../platform/web-ui-cache.mts';

export type PreviewPolicy = Omit<Parameters<typeof openWebUiCache>[1], 'channel'>;
export const openWebUiPreviewCache = (root: string, policy: PreviewPolicy) =>
  openWebUiCache(root, { ...policy, channel: 'preview' });
