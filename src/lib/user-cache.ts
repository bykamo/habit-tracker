export const HABITS_CACHE_VERSION = 'v1';

export const LEGACY_CACHE_KEYS = {
  customAvatar: 'customAvatar',
  todayHabitOrder: 'todayHabitOrder',
  notifiedResets: 'notifiedResets',
} as const;

export type UserCacheStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export function getUserCacheKeys(uid: string) {
  return {
    customAvatar: `customAvatar:${uid}`,
    todayHabitOrder: `todayHabitOrder:${uid}`,
    notifiedResets: `notifiedResets:${uid}`,
    habits: `habit-tracker:${HABITS_CACHE_VERSION}:${uid}`,
  } as const;
}

export function getUserCacheKeyList(uid: string): string[] {
  return Object.values(getUserCacheKeys(uid));
}

function getDefaultStorage(): UserCacheStorage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/**
 * Memigrasikan key legacy global ke key per-UID untuk akun terautentikasi.
 * - Hanya berjalan untuk UID non-kosong dan bukan 'guest'.
 * - Jika key per-UID belum ada dan legacy ada: salin legacy ke per-UID lalu hapus legacy.
 * - Jika key per-UID sudah ada: jangan ditimpa, cukup hapus legacy.
 */
export function migrateLegacyUserCache(
  uid: string,
  storage: UserCacheStorage | null = getDefaultStorage(),
): boolean {
  if (!uid || uid === 'guest' || !storage) return false;

  const userKeys = getUserCacheKeys(uid);
  const migrations: ReadonlyArray<readonly [string, string]> = [
    [LEGACY_CACHE_KEYS.customAvatar, userKeys.customAvatar],
    [LEGACY_CACHE_KEYS.todayHabitOrder, userKeys.todayHabitOrder],
    [LEGACY_CACHE_KEYS.notifiedResets, userKeys.notifiedResets],
  ];

  let migrated = false;
  for (const [legacyKey, perUserKey] of migrations) {
    try {
      const legacyValue = storage.getItem(legacyKey);
      if (legacyValue === null) continue;

      const existingValue = storage.getItem(perUserKey);
      if (existingValue === null) {
        storage.setItem(perUserKey, legacyValue);
        migrated = true;
      }
      storage.removeItem(legacyKey);
    } catch {
      // Abaikan kegagalan storage; legacy tetap utuh jika setItem gagal.
    }
  }

  return migrated;
}

/**
 * Menghapus semua cache lokal milik satu UID, dan opsional membersihkan key legacy global.
 */
export function clearUserCache(
  uid: string | null | undefined,
  storage: UserCacheStorage | null = getDefaultStorage(),
  options: { includeLegacy?: boolean } = {},
): void {
  if (!storage) return;

  const keysToRemove: string[] = [];
  if (uid) {
    keysToRemove.push(...getUserCacheKeyList(uid));
  }
  if (options.includeLegacy) {
    keysToRemove.push(...Object.values(LEGACY_CACHE_KEYS));
  }

  for (const key of keysToRemove) {
    try {
      storage.removeItem(key);
    } catch {
      // Abaikan kegagalan penghapusan storage.
    }
  }
}

export function parseTodayHabitOrder(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    return [];
  }
}

export function parseNotifiedResets(raw: string | null): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'string') {
        result[key] = value;
      }
    }
    return result;
  } catch {
    return {};
  }
}
