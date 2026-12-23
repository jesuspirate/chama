// ══════════════════════════════════════════════════════════════════════════
// Chama — Pending Funding Stash (Fedi funding fund-loss guard)
// ══════════════════════════════════════════════════════════════════════════
//
// Sibling of pending-redemptions.ts, for the OPPOSITE direction of bearer
// notes on the Fedi (browser `generateEcash`) funding path:
//
//   1. User taps Fund on a CREATED trade.
//   2. `generateFediEcash` spends ecash OUT of the Fedi host wallet →
//      out-of-band bearer notes that live only on the JS stack.
//   3. The notes are locked into 2-of-3 SSS escrow + a LOCK is published.
//   4. App aborts / throws / closes (crash, refresh, background kill)
//      between (2) and (3) confirming.
//
// In that window the sats have already left Fedi but no LOCK exists — the
// bearer token is orphaned. (#37 correction: the SDK-wallet lock paths —
// native sidecar + browser WASM — were NEVER immune; their spend→publish
// window is guarded by the SIBLING store src/fedimint/pending-native-locks.ts.
// This store stays Fedi-ONLY.) The Fedi path spends first and locks second,
// so it needs the same crash-safety the CLAIM path got in v0.1.68 — only
// mirrored. The CLAIM stash REDEEMS its notes into the wallet; this stash
// RE-ABSORBS its notes back into Fedi via `receiveFediEcash`. The recover
// actions differ and all are money-critical, so the stores are kept
// strictly separate: a bug in one lane's recovery can never reach another.
//
// ── When an entry is written / cleared ────────────────────────────────────
//
// Written:  synchronously (localStorage) immediately AFTER generateFediEcash
//           returns and BEFORE the abort-check + lock. See
//           src/payments/fedi-fund-and-lock.ts.
// Cleared:  only on a positively-confirmed outcome — either the LOCK
//           published with our notesHash (committed), or `receiveFediEcash`
//           confirmed the notes are back in Fedi (refunded). Never cleared
//           on an unknown outcome — unknown ⇒ keep the bearer token.
//
// ── Storage strategy ──────────────────────────────────────────────────────
//
// localStorage, user-scoped, same rationale as pending-redemptions.ts:
// synchronous (no await in the critical fund path), durable across
// crashes/refreshes, well under quota for realistic queue sizes.
//
// ── Reset semantics ───────────────────────────────────────────────────────
//
// Like the redemption stash, this is deliberately NOT cleared by
// resetLocalFedimintWallet(). Ecash is a bearer token — a wallet reset must
// never discard notes the federation will still honor.

import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import {
  getStrictScopedStorageItem,
  readStrictScopedStorageItem,
  removeStrictScopedStorageItem,
  setStrictScopedStorageItem,
} from "../storage/user-scope.js";
import { EscrowStatus, type EscrowState } from "../escrow-engine/types.js";
import { defaultWithheldShareStore, type WithheldShareStore } from "../escrow-engine/withheld-share-store.js";
import { hasFediInternalReceiveEcash, receiveFediEcash } from "./fedi-internal.js";

// ── Constants ──────────────────────────────────────────────────────────────

/** localStorage key. Versioned so we can migrate the payload shape later. */
export const PENDING_FUNDINGS_KEY = "chama_pending_fundings_v1";

/**
 * After this many failed re-absorb attempts we stop retrying automatically.
 * The entry stays in the stash with `lastError` set so the bearer notes are
 * never dropped and remain visible for manual recovery.
 */
export const MAX_FUNDING_DRAIN_ATTEMPTS = 12;

// ── Types ──────────────────────────────────────────────────────────────────

export type PendingFundingStage = "spent" | "publish-attempted";

export interface PendingFunding {
  /** Escrow ID this funding belongs to (stash key) */
  escrowId: string;
  /** The OOB ecash notes spent out of Fedi, awaiting LOCK or re-absorb */
  oobNotes: string;
  /** Amount these notes represent, in msats */
  amountMsats: number;
  /** When the entry was first stashed (Unix ms) */
  createdAt: number;
  /** Number of re-absorb attempts (incremented only by drain) */
  attempts: number;
  /** Last re-absorb error, if any. Presence = re-absorb has failed at least once. */
  lastError?: string;
  /** Lifecycle stage: "spent" means notes never entered lockAndPublish;
   *  "publish-attempted" means a LOCK may have reached relays, so drain MUST
   *  check relay state before re-absorbing (never hollow out a live escrow). */
  stage?: PendingFundingStage;
  /** SHA-256 hex of oobNotes when known. */
  notesHash?: string;
}

export interface PendingFundingDrainDeps {
  /** Fresh relay load + replay for an escrow. Required to safely settle
   *  `publish-attempted` entries (and legacy entries without a stage). */
  loadEscrow?: (escrowId: string) => Promise<EscrowState | null>;
  /** Optional notes hasher override (defaults to SHA-256 hex). */
  hashNotes?: (oobNotes: string) => Promise<string>;
  /** Optional #43 held-back share store override (defaults to device store). */
  withheldShareStore?: WithheldShareStore;
}

export interface FundingDrainSummary {
  attempted: number;
  /** Notes confirmed back in Fedi this drain (entry cleared). */
  reabsorbed: number;
  /** Entries cleared because relay state proved our LOCK committed. */
  clearedCommitted?: number;
  /** Entries left in the stash for the next drain. */
  stillPending: number;
}

function sha256Hex(input: string): string {
  return bytesToHex(sha256(new TextEncoder().encode(input)));
}

// ── Internal: load/save the whole map ──────────────────────────────────────

type Stash = Record<string, PendingFunding>;

/** Parse the stored stash. THROWS when a value exists but is not a stash: it
 *  may hold the only copy of spent bearer notes, so it must never be read as
 *  empty by a writer and then overwritten. */
function loadStashStrict(read: (key: string) => string | null = readStrictScopedStorageItem): Stash {
  const raw = read(PENDING_FUNDINGS_KEY);
  if (!raw) return {};
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Pending-funding stash is unreadable");
  }
  return parsed as Stash;
}

/** Read-only view for listing and draining. A corrupt stash reads as empty
 *  here and stays untouched on disk. */
function loadStash(): Stash {
  try {
    return loadStashStrict(getStrictScopedStorageItem);
  } catch (e) {
    console.warn("[chama] pending-fundings: loadStash failed:", e);
    return {};
  }
}

/** Throws on failure. Swallowing a failed write here would leave spent notes
 *  with no durable copy while the funding flow carries on as if they had one. */
function saveStash(stash: Stash): void {
  setStrictScopedStorageItem(PENDING_FUNDINGS_KEY, JSON.stringify(stash));
}

// ══════════════════════════════════════════════════════════════════════════
// PUBLIC API
// ══════════════════════════════════════════════════════════════════════════

/**
 * Pre-spend probe. Throws if the stash cannot be read or written right now, so
 * the Fedi funding flow refuses BEFORE any ecash leaves Fedi rather than
 * discovering the problem with the notes already spent.
 */
export function assertPendingFundingWritable(): void {
  loadStashStrict();
  const probeKey = `${PENDING_FUNDINGS_KEY}_probe`;
  setStrictScopedStorageItem(probeKey, "1");
  try {
    removeStrictScopedStorageItem(probeKey);
  } catch {
    // Cleanup is best-effort; the write above is the load-bearing probe.
  }
}

/**
 * Pre-spend guard: throws when this trade already has a saved funding. Entries
 * are keyed by escrowId alone, so a second spend for the same trade would
 * overwrite the only copy of the first one's bearer notes. The Fedi flow calls
 * this BEFORE asking Fedi for ecash, so refusing here moves no sats.
 */
export function assertNoPendingFunding(escrowId: string): void {
  if (loadStashStrict()[escrowId]) {
    throw new Error("An earlier payment for this trade is still saved on this device.");
  }
}

/**
 * Stash spent OOB funding notes to localStorage. Called by the Fedi
 * fund orchestrator AFTER generateFediEcash returns and BEFORE the
 * abort-check + lock.
 *
 * Idempotent: re-stashing the same escrowId updates the notes but
 * preserves createdAt and attempts.
 */
export function stashPendingFunding(input: {
  escrowId: string;
  oobNotes: string;
  amountMsats: number;
  notesHash?: string;
}): void {
  const stash = loadStashStrict();
  const existing = stash[input.escrowId];
  stash[input.escrowId] = {
    escrowId: input.escrowId,
    oobNotes: input.oobNotes,
    amountMsats: input.amountMsats,
    createdAt: existing?.createdAt ?? Date.now(),
    attempts: existing?.attempts ?? 0,
    lastError: existing?.lastError,
    stage: "spent",
    notesHash: input.notesHash ?? sha256Hex(input.oobNotes),
  };
  saveStash(stash);
  console.info(
    `[fund-trace] pending-funding-stash escrowId=${input.escrowId} ` +
      `amountMsats=${input.amountMsats}`,
  );
}

/** Mark an entry as having entered LOCK publishing. From this point forward,
 *  recovery MUST verify relay state before re-absorbing so a live committed
 *  escrow is never hollowed out.
 *
 *  Throws unless the saved entry holds exactly these notes. A missing entry
 *  (another tab's drain already returned the notes to Fedi, or the account
 *  scope changed) or one holding different notes means the caller's notes
 *  have no "publish-attempted" guard, so the caller must not publish. */
export function markPendingFundingPublishAttempted(
  escrowId: string,
  notesHash?: string,
): void {
  const stash = loadStashStrict();
  const entry = stash[escrowId];
  if (!entry) {
    throw new Error("The saved copy of this funding is gone; refusing to publish its LOCK.");
  }
  const savedHash = sha256Hex(entry.oobNotes);
  if (notesHash && notesHash !== savedHash) {
    throw new Error("The saved copy of this funding holds different notes; refusing to publish its LOCK.");
  }
  entry.stage = "publish-attempted";
  entry.notesHash = savedHash;
  saveStash(stash);
}

/**
 * Remove an entry from the stash. Called only after a positively-confirmed
 * outcome: the LOCK published with our notesHash, or `receiveFediEcash`
 * confirmed the notes are back in Fedi.
 */
export function clearPendingFunding(escrowId: string): void {
  try {
    const stash = loadStashStrict();
    if (stash[escrowId]) {
      delete stash[escrowId];
      saveStash(stash);
      console.info(`[fund-trace] pending-funding-clear escrowId=${escrowId}`);
    }
  } catch (e) {
    // Clearing follows a confirmed outcome; a failure leaves the entry in
    // place, which never loses notes.
    console.error("[chama] pending-funding: clear failed (entry kept):", e);
  }
}

/** Snapshot of all current entries. For UI / debug / tests. */
export function listPendingFundings(): PendingFunding[] {
  return Object.values(loadStash());
}

/** Like listPendingFundings, but a stash that can't be read throws instead of
 *  reading as empty, so Home says it couldn't check rather than "nothing". */
export function listPendingFundingsStrict(): PendingFunding[] {
  return Object.values(loadStashStrict(readStrictScopedStorageItem));
}

/** True when replayed relay state positively proves our notes did NOT become
 *  the live LOCK for this trade (a competing LOCK won, our LOCK was refused,
 *  or the trade was cancelled before locking). */
export function fediFundingPositivelyUncommitted(
  state: EscrowState,
  expectedNotesHash: string,
): boolean {
  if (state.lock?.notesHash && state.lock.notesHash !== expectedNotesHash) {
    return true;
  }
  if (state.rejectedLocks?.some((row) => row.event.payload.notesHash === expectedNotesHash)) {
    return true;
  }
  if (state.status === EscrowStatus.CANCELLED && !state.lock?.notesHash) {
    return true;
  }
  return false;
}

/**
 * Re-absorb stranded Fedi funding entries back into the Fedi wallet via
 * `receiveFediEcash`. Fire-and-forget from useEscrow.initFedimint, mirroring
 * the claim-side drainPendingRedemptions.
 *
 * ── Never hollow out a live escrow ────────────────────────────────────────
 * - `stage === "spent"` (crashed before LOCK publish began): safe to re-absorb
 *   immediately.
 * - `stage === "publish-attempted"` (or legacy entry with no `stage`): a LOCK
 *   may have landed on relays before the crash. Only clear if relay replay
 *   proves our LOCK committed (`state.lock.notesHash === expectedHash`), and
 *   only re-absorb if relay replay positively proves non-commitment. Unknown
 *   or unavailable relay state keeps the entry untouched.
 */
export async function drainPendingFundings(
  deps?: PendingFundingDrainDeps,
): Promise<FundingDrainSummary> {
  const summary: FundingDrainSummary = {
    attempted: 0,
    reabsorbed: 0,
    clearedCommitted: 0,
    stillPending: 0,
  };

  if (!hasFediInternalReceiveEcash()) {
    // Not a Fedi runtime — nothing here can be re-absorbed. Leave entries
    // untouched for the next Fedi boot.
    const pending = Object.keys(loadStash()).length;
    summary.stillPending = pending;
    return summary;
  }

  const entries = Object.values(loadStash());

  for (const entry of entries) {
    // Out of retry budget — leave it visible in the stash, stop auto-retrying.
    if (entry.attempts >= MAX_FUNDING_DRAIN_ATTEMPTS) {
      summary.stillPending++;
      continue;
    }

    const requiresRelayCheck = entry.stage !== "spent";
    if (requiresRelayCheck) {
      if (!deps?.loadEscrow) {
        // Cannot rule out a committed LOCK without relay access — fail closed.
        summary.stillPending++;
        continue;
      }
      let state: EscrowState | null = null;
      try {
        state = await deps.loadEscrow(entry.escrowId);
      } catch (e) {
        console.warn(`[chama] pending funding for ${entry.escrowId}: relay check failed, kept:`, e);
        summary.stillPending++;
        continue;
      }
      if (!state) {
        summary.stillPending++;
        continue;
      }
      const expectedHash = entry.notesHash ?? (deps.hashNotes
        ? await deps.hashNotes(entry.oobNotes)
        : sha256Hex(entry.oobNotes));
      const withheldStore = deps.withheldShareStore ?? defaultWithheldShareStore();
      if (state.lock?.notesHash === expectedHash) {
        // #43: a withheld-shares LOCK is not escrow until its RELEASE. Keep the
        // saved notes: a later WITHDRAW or refusal still needs them to come back.
        if (state.lock?.withheld && !state.lock.withheld.releaseEventId) {
          summary.stillPending++;
          console.info(
            `[chama] pending funding for ${entry.escrowId}: withheld-shares LOCK awaiting release; keeping saved notes`,
          );
          continue;
        }
        // Our LOCK committed on relays — clear the stash without re-absorbing!
        clearPendingFunding(entry.escrowId);
        summary.attempted++;
        summary.clearedCommitted = (summary.clearedCommitted ?? 0) + 1;
        console.info(
          `[chama] pending funding for ${entry.escrowId}: LOCK committed on relays, cleared without re-absorb`,
        );
        continue;
      }
      const rejectedWithheld = state.rejectedLocks?.some(
        (row) => row.event.payload.notesHash === expectedHash && row.event.payload.withheldShares,
      );
      if (rejectedWithheld) {
        // #43: retire before re-absorbing so this device never releases these
        // held-back shares afterward on a stale read.
        try {
          if (!withheldStore.retire(entry.escrowId, expectedHash)) {
            summary.stillPending++;
            console.warn(
              `[chama] pending funding for ${entry.escrowId}: could not retire held-back shares; keeping saved notes`,
            );
            continue;
          }
        } catch {
          summary.stillPending++;
          console.warn(
            `[chama] pending funding for ${entry.escrowId}: held-back share store unavailable; keeping saved notes`,
          );
          continue;
        }
      }
      if (!fediFundingPositivelyUncommitted(state, expectedHash)) {
        // Held-back pieces rule: when an unconfirmed Fedi lock expires with no
        // LOCK on relays, only re-absorb if THIS device saved the two held-back
        // shares (#43), never released them, and durably retires them first so
        // it can never release them afterward. Legacy all-shares locks or
        // unreadable/missing records fail closed and keep the saved notes.
        if (state.status === EscrowStatus.EXPIRED && !state.lock?.notesHash) {
          let allowedToReabsorb = false;
          try {
            const held = withheldStore.load(entry.escrowId, expectedHash);
            if (held && held.step !== "release") {
              allowedToReabsorb = withheldStore.retire(entry.escrowId, expectedHash);
            }
          } catch {
            allowedToReabsorb = false;
          }
          if (!allowedToReabsorb) {
            summary.stillPending++;
            console.warn(
              `[chama] pending funding for ${entry.escrowId}: expired unconfirmed Fedi LOCK without retirable held-back shares; kept`,
            );
            continue;
          }
          console.info(
            `[chama] pending funding for ${entry.escrowId}: expired unconfirmed Fedi LOCK; held-back shares retired, re-absorbing`,
          );
        } else {
          // Relay absence alone cannot prove our LOCK never landed — keep entry.
          summary.stillPending++;
          console.warn(
            `[chama] pending funding for ${entry.escrowId}: publish-attempted LOCK unconfirmed on relays; kept`,
          );
          continue;
        }
      }
    }

    summary.attempted++;

    // Bump attempts BEFORE the try so attempts that crash the browser are
    // counted too, not just clean returns.
    entry.attempts += 1;
    try {
      saveStash({ ...loadStashStrict(), [entry.escrowId]: entry });
    } catch (e) {
      // Can't count this attempt durably. Leave the entry for a later boot
      // rather than retrying without a bounded budget.
      summary.stillPending++;
      console.warn(`[chama] pending funding for ${entry.escrowId}: attempt not recorded, skipped:`, e);
      continue;
    }

    try {
      // No expectedMsats: re-absorbing the exact notes we generated is exact,
      // and passing it risks a receive-then-throw-on-mismatch that would
      // double-attempt an already-consumed note on the next boot.
      await receiveFediEcash(entry.oobNotes);
      clearPendingFunding(entry.escrowId);
      summary.reabsorbed++;
      console.info(
        `[chama] re-absorbed pending funding for ${entry.escrowId} ` +
          `(${entry.amountMsats / 1000} sats)`,
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      try {
        const stash = loadStashStrict();
        const cur = stash[entry.escrowId];
        if (cur) {
          cur.lastError = msg.slice(0, 500);
          saveStash(stash);
        }
      } catch (writeErr) {
        console.warn("[chama] pending-funding: lastError not recorded:", writeErr);
      }
      summary.stillPending++;
      console.warn(
        `[chama] pending funding for ${entry.escrowId} still pending after ` +
          `attempt ${entry.attempts}: ${msg}`,
      );
    }
  }

  if (summary.attempted > 0) {
    console.info("[chama] pending-funding drain:", summary);
  }

  return summary;
}

// ── Debug helper (not called in production paths) ──────────────────────────

/**
 * Clear the entire stash. Useful for tests and for a future advanced-settings
 * action. NOT called from resetLocalFedimintWallet — see file header.
 */
export function clearAllPendingFundings(): void {
  try {
    removeStrictScopedStorageItem(PENDING_FUNDINGS_KEY);
  } catch (e) {
    console.warn("[chama] pending-fundings: clearAll failed:", e);
  }
}
