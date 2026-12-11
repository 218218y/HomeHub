import { signWebUi, verifyWebUi } from '../platform/web-ui-release.mjs';
export { readFactoryWebUi, webUiAssets as webUiPreviewAssets } from '../platform/web-ui-release.mjs';

export const signWebUiPreview = (folder, options) => signWebUi(folder, { ...options, channel: 'preview' });
export const verifyWebUiPreview = (folder, options) => verifyWebUi(folder, { ...options, channel: 'preview' });
