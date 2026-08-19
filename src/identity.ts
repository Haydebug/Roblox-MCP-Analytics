import { resolveApiKey } from "./config.js";
import { MissingKeyError, OPEN_CLOUD_BASE, request } from "./http.js";

const GROUPS_API = "https://groups.roblox.com";
const USERS_API = "https://users.roblox.com";

export interface KeyScope {
  name: string;
  operations: string[];
  universeIds?: string[];
  groupIds?: string[];
  userIds?: string[];
}

export interface KeyIntrospection {
  keyName: string;
  /** The Roblox user who created the key — the only identity signal a key carries. */
  authorizedUserId: number;
  scopes: KeyScope[];
  enabled: boolean;
  expired: boolean;
  expirationTimeUtc?: string;
}

/**
 * Ask Roblox who this API key belongs to.
 *
 * Open Cloud keys are otherwise anonymous: no analytics endpoint reveals the
 * caller, so without this the server knows a key works but not whose it is or
 * which experiences it covers. Note the key travels in the request *body* here,
 * not the `x-api-key` header, and the call needs no scope of its own — any
 * valid key can introspect itself.
 */
export async function introspectKey(): Promise<KeyIntrospection> {
  const resolved = resolveApiKey();
  if (!resolved) throw new MissingKeyError();

  const raw = (await request(`${OPEN_CLOUD_BASE}/api-keys/v1/introspect`, {
    method: "POST",
    anonymous: true, // the key goes in the body; sending the header too is redundant
    json: { apiKey: resolved.key },
  })) as Record<string, any> | null;

  if (!raw || typeof raw.authorizedUserId !== "number") {
    throw new Error(
      "API key introspection returned no authorizedUserId. The key may be malformed " +
        `or revoked. Raw response: ${JSON.stringify(raw)?.slice(0, 300)}`,
    );
  }

  return {
    keyName: raw.name ?? "(unnamed)",
    authorizedUserId: raw.authorizedUserId,
    scopes: (raw.scopes ?? []).map((s: Record<string, any>) => ({
      name: s.name,
      operations: s.operations ?? [],
      ...(s.universeIds ? { universeIds: s.universeIds } : {}),
      ...(s.groupIds ? { groupIds: s.groupIds } : {}),
      ...(s.userIds ? { userIds: s.userIds } : {}),
    })),
    enabled: raw.enabled !== false,
    expired: raw.expired === true,
    ...(raw.expirationTimeUtc ? { expirationTimeUtc: raw.expirationTimeUtc } : {}),
  };
}

/** Whether the key can actually run analytics queries, and against what. */
export function analyticsAccess(key: KeyIntrospection): {
  hasAnalyticsRead: boolean;
  universeIds: string[];
  allUniverses: boolean;
  problems: string[];
} {
  const scope = key.scopes.find(
    (s) => s.name === "universe.analytics" && s.operations.includes("read"),
  );
  const universeIds = scope?.universeIds ?? [];
  const problems: string[] = [];

  if (!key.enabled) problems.push("The API key is disabled.");
  if (key.expired) problems.push("The API key has expired.");
  if (!scope) {
    problems.push(
      "The key does not grant universe.analytics:read. Add the 'universe-analytics' " +
        "system with the 'read' operation at https://create.roblox.com/dashboard/credentials.",
    );
  }

  return {
    hasAnalyticsRead: Boolean(scope),
    universeIds,
    // "*" means every experience the owner can access, rather than a fixed list.
    allUniverses: universeIds.includes("*"),
    problems,
  };
}

export interface UserProfile {
  userId: number;
  name: string;
  displayName: string;
  description?: string | null;
  created?: string;
}

export async function getUserProfile(userId: number | string): Promise<UserProfile> {
  const raw = (await request(`${USERS_API}/v1/users/${userId}`, {
    anonymous: true,
  })) as Record<string, any>;
  return {
    userId: raw.id,
    name: raw.name,
    displayName: raw.displayName,
    description: raw.description ?? null,
    created: raw.created,
  };
}

export interface GroupMembership {
  groupId: number;
  name: string;
  role: string;
  /** 0–255; 255 is the owner. Higher ranks are likelier to hold the dev games. */
  rank: number;
  memberCount: number;
  owner: { userId: number; username: string } | null;
}

/** Every group the user belongs to, with their role in each. */
export async function listUserGroups(userId: number | string): Promise<GroupMembership[]> {
  const raw = (await request(`${GROUPS_API}/v1/users/${userId}/groups/roles`, {
    anonymous: true,
  })) as { data?: Record<string, any>[] };

  return (raw?.data ?? []).map((entry) => ({
    groupId: entry.group.id,
    name: entry.group.name,
    role: entry.role?.name ?? "(unknown)",
    rank: entry.role?.rank ?? 0,
    memberCount: entry.group.memberCount ?? 0,
    owner: entry.group.owner
      ? { userId: entry.group.owner.userId, username: entry.group.owner.username }
      : null,
  }));
}
