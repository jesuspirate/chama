// ══════════════════════════════════════════════════════════════════════════
// Chama — active-user localStorage scope
// ══════════════════════════════════════════════════════════════════════════
//
// Several stores are user-owned but browser-local: home Chama, active
// federation route, saved handles, payout destinations, payout profiles,
// and crash-recovery queues. They should follow the active npub, not the
// browser profile. First-run onboarding can still write before a signer is
// known; stores that stage visible logged-out choices can explicitly claim
// that legacy value once the pubkey is known.

let activeUserScope: string | null = null;

function normalizeScope(pubkey?: string | null): string | null {
  const clean = pubkey?.trim().toLowerCase();
  if (!clean) return null;
  return clean.replace(/[^a-z0-9_-]/g, "_");
}

export function setLocalStorageUserScope(pubkey?: string | null): void {
  activeUserScope = normalizeScope(pubkey);
}

export function getLocalStorageUserScope(): string | null {
  return activeUserScope;
}

export function scopedStorageKey(baseKey: string, scope = activeUserScope): string {
  const clean = normalizeScope(scope);
  return clean ? `${baseKey}:${clean}` : baseKey;
}

export function getScopedStorageItem(baseKey: string): string | null {
  try {
    if (typeof localStorage === "undefined") return null;
    return readScopedStorageItem(baseKey);
  } catch {
    return null;
  }
}

/** getScopedStorageItem without the catch: a storage error throws, so a
 *  caller can say it couldn't read instead of reading "nothing stored". */
export function readScopedStorageItem(baseKey: string): string | null {
  if (typeof localStorage === "undefined") throw new Error("This browser has no local storage to read.");
  const scope = getLocalStorageUserScope();
  if (!scope) return localStorage.getItem(baseKey);

  const scopedKey = scopedStorageKey(baseKey, scope);
  const scoped = localStorage.getItem(scopedKey);
  if (scoped !== null) {
    localStorage.removeItem(baseKey);
    return scoped;
  }

  const legacy = localStorage.getItem(baseKey);
  if (legacy !== null) {
    localStorage.setItem(scopedKey, legacy);
    localStorage.removeItem(baseKey);
  }
  return legacy;
}

/** Read only the active user's exact key. Unlike getScopedStorageItem this
 * never claims an old unscoped value. Money/recovery stores must use this:
 * assigning bearer notes or payout state to whichever identity signs in
 * next is unsafe. An unscoped legacy value remains quarantined for an
 * explicit, identity-aware recovery flow. */
export function getStrictScopedStorageItem(baseKey: string): string | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const scope = getLocalStorageUserScope();
    if (!scope) return null;
    return localStorage.getItem(scopedStorageKey(baseKey, scope));
  } catch {
    return null;
  }
}

/** Like getStrictScopedStorageItem, but a storage error throws. Use where
 *  "couldn't read" must never look like "nothing stored". */
export function readStrictScopedStorageItem(baseKey: string): string | null {
  if (typeof localStorage === "undefined") throw new Error("This browser has no local storage to read.");
  const scope = getLocalStorageUserScope();
  // Without a signed-in identity the only key left is the quarantined legacy
  // one, which may belong to someone else. Not knowing is not "nothing".
  if (!scope) throw new Error("Sign in to check what this device holds for you.");
  return localStorage.getItem(scopedStorageKey(baseKey, scope));
}

/** Strict counterparts preserve any quarantined legacy key. */
export function setStrictScopedStorageItem(baseKey: string, value: string): void {
  if (typeof localStorage === "undefined") return;
  const scope = getLocalStorageUserScope();
  if (!scope) throw new Error("Sign in to save recovery state for your account.");
  localStorage.setItem(scopedStorageKey(baseKey, scope), value);
}

export function removeStrictScopedStorageItem(baseKey: string): void {
  if (typeof localStorage === "undefined") return;
  const scope = getLocalStorageUserScope();
  if (!scope) return;
  localStorage.removeItem(scopedStorageKey(baseKey, scope));
}

/** Claim a pre-connect legacy value into the active user scope, even if
 *  that scope already had an older value. Use only for settings where
 *  the logged-out UI can visibly stage a new choice before the signer
 *  pubkey is known. */
export function claimLegacyStorageItem(baseKey: string): string | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const scope = getLocalStorageUserScope();
    if (!scope) return localStorage.getItem(baseKey);

    const legacy = localStorage.getItem(baseKey);
    if (legacy !== null) {
      localStorage.setItem(scopedStorageKey(baseKey, scope), legacy);
      localStorage.removeItem(baseKey);
      return legacy;
    }

    return getScopedStorageItem(baseKey);
  } catch {
    return null;
  }
}

export function setScopedStorageItem(baseKey: string, value: string): void {
  if (typeof localStorage === "undefined") return;
  const key = scopedStorageKey(baseKey);
  localStorage.setItem(key, value);
  if (key !== baseKey) localStorage.removeItem(baseKey);
}

export function removeScopedStorageItem(baseKey: string): void {
  if (typeof localStorage === "undefined") return;
  const key = scopedStorageKey(baseKey);
  localStorage.removeItem(key);
  if (key !== baseKey) localStorage.removeItem(baseKey);
}
