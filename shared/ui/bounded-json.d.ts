export const readerSource: string;
export function readJson(response: Response, signal: AbortSignal, limit: number, legacy?: boolean): Promise<unknown>;
export function lostRole(status: number, value: unknown): 'view' | 'unknown' | undefined;
