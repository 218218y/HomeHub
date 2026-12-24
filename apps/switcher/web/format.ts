import { results, type Device } from './contracts.ts';

export const heading = (device: Device) => device.alias || device.name;
export const resultText = (reply: { result: string }) => results[reply.result] ?? reply.result;
export const showState = (state: unknown) => (state === 'on' ? 'פעיל' : state === 'off' ? 'כבוי' : 'מצב לא ידוע');
export const endpoint = (device: Device, action: string) => `devices/${device.id}/${action}`;
