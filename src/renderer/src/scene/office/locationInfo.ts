import { buildLocationInfos, type LocationInfo } from '@shared/locationRoster';
import { HIMYM_THEME } from './themeRegistry';

let cached: LocationInfo[] | null | undefined;

/**
 * The floor's locations, each with the character that is the boss there, from the world file and the cast (the same
 * source the floor casts from, so a list can never say Robin where the floor shows Ted). Null for a theme with no
 * locations, which means every list shows every agent.
 */
export function himymLocations(): LocationInfo[] | null {
  if (cached === undefined) {
    const meta = HIMYM_THEME.world?.meta;
    cached = meta ? buildLocationInfos(meta.order, meta.locations, meta.hq, HIMYM_THEME.cast.byName) : null;
  }
  return cached;
}
