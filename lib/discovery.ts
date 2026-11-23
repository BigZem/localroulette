import { dedupe, distanceMiles, eligible } from './domain.ts';
import type { Activity, CategoryChoice, Filters } from './types.ts';
import { curatedActivities } from './providers/curated.ts';
import { demoActivities } from './providers/demo.ts';
import { resolveLocation } from './providers/geo.ts';
import { getGeoapify, searchGeoapify } from './providers/geoapify.ts';
import { TOWNS } from './providers/geo.ts';
import { getOsm, searchOsm } from './providers/osm.ts';
import { getTicketmaster, searchTicketmaster } from './providers/ticketmaster.ts';

const recent = new Map<string, Activity>();
// Four category requests protect the free-tier quota while avoiding a single
// food-heavy response swallowing the more unusual Teesside choices.
export const SURPRISE_PLACE_GROUPS = [
  ['food'], ['nightlife'], ['outdoor', 'hidden'], ['entertainment', 'sport', 'culture', 'family'],
] as const satisfies ReadonlyArray<ReadonlyArray<Exclude<CategoryChoice, 'surprise' | 'events'>>>;
export interface DiscoveryResult { activities: Activity[]; count: number; demo: boolean; warnings: string[]; searchedFrom: { lat: number; lon: number } }

export function geoapifyRequests(lat: number, lon: number, miles: number, category: CategoryChoice, apiKey: string): Promise<Activity[]>[] {
  if (category === 'events') return [];
  if (category !== 'surprise') return [searchGeoapify(lat, lon, miles, category, apiKey)];
  const requests: Promise<Activity[]>[] = SURPRISE_PLACE_GROUPS.map(group => searchGeoapify(lat, lon, miles, group, apiKey));
  // Broad single-centre queries are optimized by the provider and can miss
  // other towns inside the radius. Two nearby biases add regional variety
  // without an unbounded grid of API requests on every spin.
  if (miles >= 20 && distanceMiles(lat, lon, ...TOWNS.middlesbrough!) <= 20) {
    for (const town of [TOWNS.redcar!, TOWNS.hartlepool!]) {
      const distance = distanceMiles(lat, lon, ...town);
      if (distance >= 3 && distance <= miles) requests.push(searchGeoapify(lat, lon, miles, 'surprise', apiKey, town));
    }
  }
  return requests;
}

export async function discover(filters: Filters): Promise<DiscoveryResult> {
  const [lat, lon] = await resolveLocation(filters);
  let items: Activity[] = filters.demo ? [...demoActivities] : [...curatedActivities];
  const warnings: string[] = [];
  if (filters.demo) warnings.push('Demonstration ideas are examples. Their opening times and dates are not verified, so check details before going.');
  if (!filters.demo) {
    const providers: Array<Promise<Activity[]>> = [];
    if (filters.category !== 'events') {
      const placeKey = process.env.GEOAPIFY_API_KEY?.trim();
      if (placeKey) providers.push(...geoapifyRequests(lat, lon, filters.radius, filters.category, placeKey));
      else if (process.env.ENABLE_PUBLIC_OVERPASS === 'true') providers.push(searchOsm(lat, lon, filters.radius, filters.category));
      else warnings.push('Live place search needs a Geoapify API key. Try the clearly labelled demonstration ideas until it is configured.');
    }
    const key = process.env.TICKETMASTER_API_KEY;
    const wantsEvents = ['surprise', 'events', 'sport', 'family'].includes(filters.category);
    if (wantsEvents && key) providers.push(searchTicketmaster(lat, lon, filters.radius, key));
    else if (wantsEvents) warnings.push(filters.category === 'events'
      ? 'Live event search requires the optional Ticketmaster API key.'
      : 'Live events require the optional Ticketmaster API key. Place search can still load.');
    for (const result of await Promise.allSettled(providers)) {
      if (result.status === 'fulfilled') items.push(...result.value);
      else warnings.push(result.reason instanceof Error ? result.reason.message : 'A discovery provider failed.');
    }
  }
  items = dedupe(items.map(item => ({ ...item, distanceMiles: Math.round(distanceMiles(lat, lon, item.lat, item.lon) * 10) / 10 })));
  items = eligible(items, filters);
  if (filters.when === 'nightideas' && items.some(item => !item.openingHours && !item.startsAt && item.category === 'nightlife'))
    warnings.push('Some nightlife ideas have no listed hours and may be closed tonight. Check with the venue before setting off.');
  for (const item of items) recent.set(item.id, item);
  if (recent.size > 1000) recent.clear();
  return { activities: items, count: items.length, demo: filters.demo, warnings, searchedFrom: { lat, lon } };
}

export async function getActivity(id: string): Promise<Activity | null> {
  if (!/^[a-zA-Z0-9_-]{1,110}$/.test(id)) return null;
  if (id.startsWith('demo-')) return demoActivities.find(item => item.id === id) ?? null;
  if (id.startsWith('curated-')) return curatedActivities.find(item => item.id === id) ?? null;
  if (recent.has(id)) return recent.get(id) ?? null;
  if (id.startsWith('geo-') && process.env.GEOAPIFY_API_KEY) return getGeoapify(id, process.env.GEOAPIFY_API_KEY);
  if (id.startsWith('osm-')) return getOsm(id);
  if (id.startsWith('tm-') && process.env.TICKETMASTER_API_KEY) return getTicketmaster(id, process.env.TICKETMASTER_API_KEY);
  return null;
}
