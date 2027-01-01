import type { z } from 'zod';
import type { positionSchema } from '../shared';
import type { Prisma } from '../generated/prisma/client';
import { HttpError } from './http';

const EARTH = 6_371_000;
const rad = (deg: number) => (deg * Math.PI) / 180;

// Meters between two points.
export function distance(a: { latitude: number; longitude: number }, b: { latitude: number; longitude: number }) {
  const h = Math.sin(rad(b.latitude - a.latitude) / 2) ** 2
    + Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(rad(b.longitude - a.longitude) / 2) ** 2;
  return 2 * EARTH * Math.asin(Math.min(1, Math.sqrt(h)));
}

type Place = { name: string; latitude: Prisma.Decimal | null; longitude: Prisma.Decimal | null; radiusMeters: number; maxAccuracyMeters: number };

// The same rules as the workforce system: a fresh and exact position, inside the circle of the location.
export function checkPosition(position: z.output<typeof positionSchema>, place: Place, now = new Date()) {
  if (!place.latitude || !place.longitude) throw new HttpError(409, 'The admin must first set this location on the map');
  const age = now.getTime() - Date.parse(position.capturedAt);
  if (age > 5 * 60_000 || age < -2 * 60_000) throw new HttpError(422, 'The position is not fresh. Check the clock of your phone and try again.');
  const accuracy = Math.round(position.accuracy);
  if (position.accuracy > place.maxAccuracyMeters) throw new HttpError(422, `The position is not exact enough, about ${accuracy} m. Go near a window or outside and try again.`);
  const meters = distance(position, { latitude: Number(place.latitude), longitude: Number(place.longitude) });
  if (meters > place.radiusMeters) throw new HttpError(422, `You are ${Math.round(meters)} m away from ${place.name}. Come within ${place.radiusMeters} m.`);
  return { distance: Math.round(meters), accuracy };
}
