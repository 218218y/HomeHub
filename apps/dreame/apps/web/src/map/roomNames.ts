import type { MapData } from '../../../../packages/api-contracts';
import type { TextKey } from '../../../../packages/i18n';
import { demoRoomKeys } from '../demo';

export function localizedRoom(room: MapData['rooms'][number], demo: boolean, t: (key: TextKey) => string) {
  const demoKey = demo && room.type !== 0 ? demoRoomKeys[room.id] : undefined;
  if (demoKey) return t(demoKey);
  const keys: Record<string, TextKey> = {
    'Living Room': 'living',
    'Primary Bedroom': 'masterBedroom',
    Study: 'study',
    Kitchen: 'kitchen',
    'Dining Hall': 'dining',
    Bathroom: 'bathroom',
    Balcony: 'balcony',
    Corridor: 'corridor',
    'Utility Room': 'utility',
    'Recreation Area': 'recreation',
    'Secondary Bedroom': 'secondaryBedroom',
    Closet: 'closet',
    Office: 'study',
  };
  const number = room.nameIndex && room.nameIndex > 0 ? ` ${room.nameIndex + 1}` : '';
  const key = room.type && keys[number ? room.name.slice(0, -number.length) : room.name];
  return key ? t(key) + number : room.name;
}
