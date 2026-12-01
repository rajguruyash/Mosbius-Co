/**
 * Locations and their rosters.
 *
 * Every location has its own boss and its own crew. The boss is one agent (the orchestrator) who is cast as the local
 * character wherever the crew is: Ted at Ted's place, Robin on the rooftop. The crew is whoever was added while that
 * location was open. Only the VIEW is per location: sessions, terminals and tasks stay global, so an agent keeps
 * working while you look somewhere else.
 *
 * Pure and Electron-free, so the main window's agent row, the Huddle and the tests all apply one rule.
 */

/** Where an agent belongs when nothing says otherwise: Ted's place, where the crew started. */
export const DEFAULT_LOCATION = 'apartment';

/** The names on the floor's location tabs, so every list says what the floor says. */
export const LOCATION_SHORT_NAMES: Readonly<Record<string, string>> = {
  rooftop: 'Rooftop', apartment: 'Ted’s place', maclarens: 'MacLaren’s', gnb: 'GNB',
  barney: 'Barney’s', columbia: 'Columbia', lasertag: 'Laser tag'
};

/** Who stands in for the boss at a location. */
export interface LocationBoss { name: string; character: string }

/** A location as the lists show it. */
export interface LocationInfo { id: string; label: string; boss: LocationBoss }

const LOCATION_ID = /^[A-Za-z0-9_-]{1,40}$/;
export const isLocationId = (v: unknown): v is string => typeof v === 'string' && LOCATION_ID.test(v);

/** The location an agent belongs to. */
export function locationOf(agentLocations: Readonly<Record<string, string>>, agentId: string): string {
  return agentLocations[agentId] || DEFAULT_LOCATION;
}

/** True when the agent is on `location`'s roster: it is the boss (who is at every location) or it was added there. */
export function belongsAt(agent: { isGod?: boolean; location?: string }, location: string): boolean {
  return agent.isGod === true || (agent.location || DEFAULT_LOCATION) === location;
}

/** The agents on one location's roster, in the order given. */
export function rosterAt<T extends { id: string; isGod?: boolean }>(
  agents: readonly T[], agentLocations: Readonly<Record<string, string>>, location: string
): T[] {
  return agents.filter((a) => a.isGod === true || locationOf(agentLocations, a.id) === location);
}

/**
 * The floor's locations with the character that is the boss at each, from the world file (`order`, `locations`, `hq`)
 * and the cast (`displayName`). The first character of a base's cast is its boss.
 */
export function buildLocationInfos(
  order: readonly string[],
  locations: Readonly<Record<string, { label?: string }>>,
  hq: Readonly<Record<string, { cast?: readonly string[] }>>,
  cast: Readonly<Record<string, { displayName?: string }>>
): LocationInfo[] {
  return order.filter(isLocationId).map((id) => {
    const character = hq[id]?.cast?.[0] ?? 'ted';
    return {
      id,
      label: LOCATION_SHORT_NAMES[id] ?? locations[id]?.label ?? id,
      boss: { name: cast[character]?.displayName ?? character, character }
    };
  });
}

/** An agent drawn as who it is at the location being looked at: the boss wears the local boss, everyone else is who they are. */
export function shownAs<T extends { isGod?: boolean; name: string; character: string }>(agent: T, boss: LocationBoss | undefined): T {
  return agent.isGod === true && boss ? { ...agent, name: boss.name, character: boss.character } : agent;
}

/** What is going on at one location. */
export interface LocationActivity { crew: number; working: number; attention: number }
export interface LocationEntry extends LocationInfo, LocationActivity {
  /** Anyone besides the boss is there. The boss is at every location, so his being there says nothing. */
  on: boolean;
}

/** What is going on at each location: who was added there, who of them is working, and who needs a person. */
export function summarizeLocations(
  infos: readonly LocationInfo[],
  members: ReadonlyArray<{ isGod?: boolean; location?: string; working: boolean; attention: boolean }>
): LocationEntry[] {
  return infos.map((l) => {
    let crew = 0;
    let working = 0;
    let attention = 0;
    for (const m of members) {
      if (m.isGod === true || (m.location || DEFAULT_LOCATION) !== l.id) continue;
      crew += 1;
      if (m.working) working += 1;
      if (m.attention) attention += 1;
    }
    return { ...l, crew, working, attention, on: crew > 0 };
  });
}

/**
 * The location the Huddle shows: the one a person picked there, else the one the main window is on. Null when neither is
 * a location that exists (a theme with no locations), which means "show everyone".
 */
export function viewedLocation(
  infos: ReadonlyArray<{ id: string }>, current: string | undefined, picked: string | null | undefined
): string | null {
  const has = (id: string | null | undefined): id is string => !!id && infos.some((l) => l.id === id);
  if (has(picked)) return picked;
  return has(current) ? current : null;
}
