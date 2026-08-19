import { OPEN_CLOUD_BASE, request } from "./http.js";
import { cached } from "./cache.js";

const GAMES_API = "https://games.roblox.com";
const USERS_API = "https://users.roblox.com";
const GROUPS_API = "https://groups.roblox.com";

/**
 * Universe metadata from Open Cloud. Requires the API key to have universe read
 * access; analytics-only keys will get a 403 here even though queries work.
 */
export async function getUniverse(universeId: string): Promise<unknown> {
  return request(`${OPEN_CLOUD_BASE}/cloud/v2/universes/${universeId}`);
}

export async function getPlace(universeId: string, placeId: string): Promise<unknown> {
  return request(`${OPEN_CLOUD_BASE}/cloud/v2/universes/${universeId}/places/${placeId}`);
}

interface PublicGame {
  id: number;
  rootPlaceId: number;
  name: string;
  description: string | null;
  creator: { id: number; name: string; type: string };
  playing: number;
  visits: number;
  maxPlayers: number;
  created: string;
  updated: string;
  genre: string | null;
  genre_l1?: string | null;
  genre_l2?: string | null;
  favoritedCount?: number;
  isFavoritedByUser?: boolean;
  price: number | null;
}

export interface PublicStats {
  universeId: number;
  name: string;
  description: string | null;
  creator: { id: number; name: string; type: string };
  rootPlaceId: number;
  /** Players in-game right now. This is a live sample, not a historical metric. */
  playingNow: number;
  visitsAllTime: number;
  favorites: number | null;
  maxPlayersPerServer: number;
  genre: string | null;
  genreL1?: string | null;
  genreL2?: string | null;
  created: string;
  lastUpdated: string;
  votes: { up: number; down: number; total: number; likeRatioPct: number | null } | null;
  paidAccessPrice: number | null;
}

/**
 * Public storefront stats for one or more universes.
 *
 * These come from the endpoints that power the experience page, not from the
 * Analytics Query API, and they cover things analytics does not expose at all:
 * the like/dislike ratio, favourite count, lifetime visits, and live CCU. No
 * API key is involved, so this also works for experiences you do not own —
 * useful for sizing up a competitor.
 */
export async function getPublicStats(universeIds: string[]): Promise<PublicStats[]> {
  if (universeIds.length === 0) return [];
  const ids = universeIds.join(",");

  const [gamesRes, votesRes] = await Promise.all([
    request(`${GAMES_API}/v1/games?universeIds=${ids}`, { anonymous: true }) as Promise<{
      data?: PublicGame[];
    }>,
    request(`${GAMES_API}/v1/games/votes?universeIds=${ids}`, {
      anonymous: true,
    }) as Promise<{ data?: { id: number; upVotes: number; downVotes: number }[] }>,
  ]);

  const votesById = new Map(
    (votesRes?.data ?? []).map((v) => [v.id, v] as const),
  );

  // The multi-get omits favouritedCount, so fetch it per universe.
  const favorites = await Promise.all(
    universeIds.map(async (id) => {
      try {
        const res = (await request(`${GAMES_API}/v1/games/${id}/favorites/count`, {
          anonymous: true,
          retries: 1,
        })) as { favoritesCount?: number } | null;
        return [Number(id), res?.favoritesCount ?? null] as const;
      } catch {
        return [Number(id), null] as const;
      }
    }),
  );
  const favoritesById = new Map(favorites);

  return (gamesRes?.data ?? []).map((game) => {
    const vote = votesById.get(game.id);
    const total = vote ? vote.upVotes + vote.downVotes : 0;
    return {
      universeId: game.id,
      name: game.name,
      description: game.description,
      creator: game.creator,
      rootPlaceId: game.rootPlaceId,
      playingNow: game.playing,
      visitsAllTime: game.visits,
      favorites: favoritesById.get(game.id) ?? null,
      maxPlayersPerServer: game.maxPlayers,
      genre: game.genre,
      genreL1: game.genre_l1 ?? null,
      genreL2: game.genre_l2 ?? null,
      created: game.created,
      lastUpdated: game.updated,
      votes: vote
        ? {
            up: vote.upVotes,
            down: vote.downVotes,
            total,
            likeRatioPct:
              total === 0 ? null : Math.round((vote.upVotes / total) * 10000) / 100,
          }
        : null,
      paidAccessPrice: game.price,
    };
  });
}

export interface UniverseSummary {
  universeId: number;
  name: string;
  rootPlaceId: number | null;
  created: string | null;
  updated: string | null;
  visits: number | null;
}

function toSummary(entry: Record<string, any>): UniverseSummary {
  return {
    universeId: entry.id,
    name: entry.name,
    rootPlaceId: entry.rootPlace?.id ?? entry.rootPlaceId ?? null,
    created: entry.created ?? null,
    updated: entry.updated ?? null,
    visits: entry.placeVisits ?? entry.visits ?? null,
  };
}

/**
 * These legacy endpoints only accept a page size of 10, 25, or 50 and reject
 * anything else outright, so round the caller's limit up to the next allowed
 * size and trim the result locally.
 */
function pageSizeFor(limit: number): number {
  return [10, 25, 50].find((size) => size >= limit) ?? 50;
}

/** Every public experience owned by a user, so an agent can find universe IDs. */
export async function listUserUniverses(
  userId: string,
  limit = 50,
): Promise<UniverseSummary[]> {
  const res = (await request(
    `${GAMES_API}/v2/users/${userId}/games?limit=${pageSizeFor(limit)}&sortOrder=Desc`,
    { anonymous: true, retries: 5 },
  )) as { data?: Record<string, any>[] };
  return (res?.data ?? []).slice(0, limit).map(toSummary);
}

/** Every public experience owned by a group. */
export async function listGroupUniverses(
  groupId: string,
  limit = 50,
): Promise<UniverseSummary[]> {
  const res = (await request(
    `${GAMES_API}/v2/groups/${groupId}/gamesV2?limit=${pageSizeFor(limit)}&sortOrder=Desc`,
    { anonymous: true, retries: 5 },
  )) as { data?: Record<string, any>[] };
  return (res?.data ?? []).slice(0, limit).map(toSummary);
}

/** Resolve a Roblox username to a user ID. */
export async function resolveUsername(username: string): Promise<{
  id: number;
  name: string;
  displayName: string;
} | null> {
  const res = (await request(`${USERS_API}/v1/usernames/users`, {
    method: "POST",
    anonymous: true,
    json: { usernames: [username], excludeBannedUsers: false },
  })) as { data?: { id: number; name: string; displayName: string }[] };
  return res?.data?.[0] ?? null;
}

export interface DiscoveredExperience extends UniverseSummary {
  owner: { type: "User" | "Group"; id: number; name: string };
  /** The key owner's role, when the experience belongs to one of their groups. */
  role?: string;
}

export interface DiscoveryResult {
  experiences: DiscoveredExperience[];
  scanned: { ownAccount: boolean; groups: number };
  /** Sources that could not be read. Never silently dropped — a throttled group
   *  scan that reports "no games" is indistinguishable from a group with none. */
  errors: { source: string; error: string }[];
  truncated?: string;
}

/** Run `worker` over `items` at bounded concurrency, keeping every failure. */
async function mapWithErrors<T, R>(
  items: T[],
  label: (item: T) => string,
  worker: (item: T) => Promise<R[]>,
  errors: { source: string; error: string }[],
  concurrency = 4,
): Promise<R[]> {
  const out: R[] = [];
  let cursor = 0;

  async function pump(): Promise<void> {
    for (;;) {
      const index = cursor++;
      if (index >= items.length) return;
      try {
        out.push(...(await worker(items[index])));
      } catch (err) {
        errors.push({
          source: label(items[index]),
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, pump));
  return out;
}

/**
 * Find every experience a creator can plausibly query — their own plus each of
 * their groups'.
 *
 * Roblox has no "experiences this API key can read" endpoint, so this rebuilds
 * that list from the key owner's identity. Group games matter most in practice:
 * studio work usually lives under a group the developer merely belongs to, so
 * scanning only the personal account misses the real titles entirely.
 */
export async function discoverExperiences(opts: {
  userId: number | string;
  groups?: { groupId: number; name: string; role: string }[];
  includeOwnGames?: boolean;
  search?: string;
  perOwnerLimit?: number;
  maxResults?: number;
}): Promise<DiscoveryResult> {
  const {
    userId,
    groups = [],
    includeOwnGames = true,
    search,
    perOwnerLimit = 50,
    maxResults = 200,
  } = opts;

  const errors: DiscoveryResult["errors"] = [];
  const experiences: DiscoveredExperience[] = [];

  if (includeOwnGames) {
    try {
      const own = await cached(`user-games:${userId}`, () =>
        listUserUniverses(String(userId), perOwnerLimit),
      );
      const profile = await cached(`user-profile:${userId}`, async () =>
        (await request(`${USERS_API}/v1/users/${userId}`, { anonymous: true })) as {
          id: number;
          name: string;
        },
      );
      experiences.push(
        ...own.map((u) => ({
          ...u,
          owner: { type: "User" as const, id: profile.id, name: profile.name },
        })),
      );
    } catch (err) {
      errors.push({
        source: `user:${userId}`,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  experiences.push(
    ...(await mapWithErrors(
      groups,
      (g) => `group:${g.groupId} (${g.name})`,
      async (g) => {
        const games = await cached(`group-games:${g.groupId}`, () =>
          listGroupUniverses(String(g.groupId), perOwnerLimit),
        );
        return games.map((u) => ({
          ...u,
          owner: { type: "Group" as const, id: g.groupId, name: g.name },
          role: g.role,
        }));
      },
      errors,
      // Roblox throttles these public endpoints hard. Three at a time finishes
      // sooner than a wider fan-out that spends its time backing off from 429s.
      3,
    )),
  );

  const needle = search?.trim().toLowerCase();
  let filtered = needle
    ? experiences.filter((e) => e.name.toLowerCase().includes(needle))
    : experiences;

  // Busiest first: the experience someone means by name is almost always the
  // one with the traffic, not a test place that happens to share a word.
  filtered.sort((a, b) => (b.visits ?? 0) - (a.visits ?? 0));

  let truncated: string | undefined;
  if (filtered.length > maxResults) {
    truncated = `${filtered.length} experiences matched; showing the ${maxResults} most visited.`;
    filtered = filtered.slice(0, maxResults);
  }

  return {
    experiences: filtered,
    scanned: { ownAccount: includeOwnGames, groups: groups.length },
    errors,
    ...(truncated ? { truncated } : {}),
  };
}

export async function searchGroups(query: string, limit = 10): Promise<unknown> {
  return request(
    `${GROUPS_API}/v1/groups/search/lookup?groupName=${encodeURIComponent(query)}`,
    { anonymous: true },
  ).then((res: any) => (res?.data ?? []).slice(0, limit));
}
