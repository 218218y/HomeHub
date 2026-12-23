import { signWebUi, verifyWebUi } from '../platform/web-ui-release.mts';
export { readFactoryWebUi, webUiAssets as webUiPreviewAssets } from '../platform/web-ui-release.mts';

export const signWebUiPreview = (folder: string, options: Omit<Parameters<typeof signWebUi>[1], 'channel'>) =>
  signWebUi(folder, { ...options, channel: 'preview' });
export const verifyWebUiPreview = (
  folder: Parameters<typeof verifyWebUi>[0],
  options: Omit<Parameters<typeof verifyWebUi>[1], 'channel'>,
) => verifyWebUi(folder, { ...options, channel: 'preview' });
