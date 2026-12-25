// India Post pincodes: district and rough location, read once from pincodes.txt when first needed.
// A location is the average of the post offices sharing the pincode, so it can be some km out.
import fs from 'node:fs';

export interface PincodePlace {
  district: string | null;
  lat: number | null;
  lng: number | null;
}
let places: Map<string, PincodePlace> | null = null;

export function pincodePlace(pin: string): PincodePlace | null {
  if (!places) {
    places = new Map();
    try {
      const [names, ...rows] = fs.readFileSync(new URL('./pincodes.txt', import.meta.url), 'utf8').split('\n').filter((l) => l && !l.startsWith('#'));
      const districts = names.split('|');
      for (const r of rows) {
        const [p, d, lat, lng] = r.split(',');
        places.set(p, { district: districts[Number(d)] || null, lat: lat ? Number(lat) / 100 : null, lng: lng ? Number(lng) / 100 : null });
      }
    } catch (err) {
      console.error('The pincode list could not be read:', err instanceof Error ? err.message : err);
    }
  }
  return places.get(pin) ?? null;
}
