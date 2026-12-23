// The build writes site-config.js from config/cloud-web.local.json (scripts/cloud-web-artifact.mts).
export type Path = 'local' | 'remote';
export const cloudOrigin: string;
export const gateways: Readonly<Partial<Record<Path, string>>>;
export const preferredOrder: readonly Path[];
export const localHome: string;
