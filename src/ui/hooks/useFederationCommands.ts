// ══════════════════════════════════════════════════════════════════════════
// useFederationCommands — community-tap + custom-invite-paste handlers
// ══════════════════════════════════════════════════════════════════════════
//
// The shell's two federation-mutating dispatchers, factored out of
// App.tsx so the orchestrator stays an orchestrator. Both handlers
// route through the same data-layer primitives (initFedimint /
// switchFederation), but each has its own routing/revert/error UX:
//
//   - handleSelectCommunity: a tap on a community pill. Decision logic
//     is the pure decideCommunityTapEffect; this dispatches the side
//     effects (setCommunity, switchFederation/initFedimint) and
//     handles failure-revert so a flaky federation can't strand the
//     user with no working client.
//
//   - handlePasteCustomInvite: BrowseView's first-time "advanced:
//     paste custom invite" affordance. Sandbox mode is the canonical
//     home for this; the inline affordance just makes it discoverable
//     for first-timers who'd otherwise be stuck on a federation that
//     doesn't have a registry community.
//
// The hook takes the shell's actions + state + setters and returns the
// two handlers. Pure plumbing — all decisions live in the pure helpers
// in src/ui/decisions.ts.

import { createElement, Fragment, type ReactNode } from "react";
import type { FedimintState, UseEscrowActions } from "../../hooks/useEscrow.js";
import { getCommunityBySlug, DEFAULT_COMMUNITY_SLUG } from "../../communities/registry.js";
import { getUserCommunitySlugRaw } from "../../communities/storage.js";
import { getActiveInvite } from "../../fedimint/index.js";
import {
  decideCommunityTapEffect,
  keepFirstCommunityChoiceAfterWalletFailure,
} from "../decisions.js";

export interface FederationCommandsDeps {
  fedimint: FedimintState;
  walletAvailable?: boolean;
  actions: UseEscrowActions;
  /** V3 #72: live buyer/seller commitments — a manual switch is blocked
   *  while any are open (balance alone is blind during LOCKED). */
  activeCommitmentCount: number;
  /** A locked arbiter bond enables per-federation preserved storage, so an
   *  earnings balance is not a reason to force a Lightning withdrawal. */
  preservesFederationBalances?: boolean;
  setToast: (t: {
    message: ReactNode; type: "success" | "error" | "info"; sticky?: boolean;
  }) => void;
  setBrowseCommunity: (slug: string) => void;
  setPendingDestroyConfirm: (
    p: {
      invite: string;
      label: string;
      balanceMsats: number;
      activeInvite: string;
      restoreCommunitySlug?: string | null;
    } | null,
  ) => void;
}

export interface FederationCommands {
  handleSelectCommunity: (slug: string) => Promise<void>;
  handlePasteCustomInvite: (invite: string) => Promise<void>;
}

export function useFederationCommands(deps: FederationCommandsDeps): FederationCommands {
  const {
    fedimint, actions, activeCommitmentCount, preservesFederationBalances = false, walletAvailable = true,
    setToast, setBrowseCommunity, setPendingDestroyConfirm,
  } = deps;

  const handleSelectCommunity: (slug: string) => Promise<void> = async (slug) => {
    if (!walletAvailable) {
      actions.setCommunity(slug);
      setBrowseCommunity(slug);
      actions.setCustomInvite("");
      return;
    }
    // Capture previous state BEFORE any mutation so we can revert on
    // switch failure. We track the RAW community (null for first-timers)
    // separately from the resolution-flavored fallback — without that
    // distinction, the revert path would write the default Global USD
    // route to localStorage for a first-timer whose first switch failed,
    // permanently parking them on a community they never picked
    // (Bug A regression seen in v0.1.85 smoke testing).
    const previousInvite = getActiveInvite();
    const previousCommunityRaw = getUserCommunitySlugRaw();
    const previousCommunityName = previousCommunityRaw
      ? (getCommunityBySlug(previousCommunityRaw)?.displayName ?? previousCommunityRaw)
      : "your previous community";

    const effect = decideCommunityTapEffect({
      slug,
      currentInvite: previousInvite,
      balanceMsats: preservesFederationBalances ? 0 : (fedimint.balanceMsats ?? 0),
      activeCommitmentCount,
    });

    // V3 #72: live trades anchor the user to their current fed. Block BEFORE
    // any identity/filter mutation — a blocked tap must leave zero trace.
    if (effect.kind === "blocked-active-commitment") {
      const n = effect.activeCommitmentCount;
      setToast({
        message: n === 1
          ? "⚡ A live trade needs you on this Chama. Finish or resolve it, then switch."
          : `⚡ ${n} live trades need you on this Chama. Finish or resolve them, then switch.`,
        type: "error",
      });
      return;
    }

    // Every tap is an identity choice (v0.1.87: filter-only kind retired
    // along with the "All communities" pill). Update community + Browse
    // filter, and clear any earlier custom-invite override so future
    // resolutions honor the community's pinned invite.
    actions.setCommunity(effect.slug);
    setBrowseCommunity(effect.slug);
    actions.setCustomInvite("");

    if (effect.kind === "identity-only") return;

    if (effect.kind === "switch-silent") {
      try {
        setToast({ message: `Switching to ${effect.displayName}…`, type: "info" });
        if (fedimint.federationId) {
          await actions.switchFederation(effect.targetInvite, { persistCustom: false });
        } else {
          await actions.initFedimint(effect.targetInvite, { persistCustom: false });
        }
        setToast({ message: `On ${effect.displayName}.`, type: "success" });
      } catch (e: any) {
        if (e?.code === "RECONCILE_REFUSED_NONZERO_BALANCE"
          || e?.code === "SWITCH_REFUSED_NONZERO_BALANCE") {
          // Race: balance was zero at decision time, became non-zero
          // before the switch landed. Surface the modal anyway.
          setPendingDestroyConfirm({
            invite: effect.targetInvite,
            label: effect.displayName,
            balanceMsats: e.balanceMsats || 0,
            activeInvite: e.previousActiveInvite || previousInvite || "",
          });
          return;
        }

        // A REFUSED RUNTIME LEASE IS NOT A REACHABILITY PROBLEM. The
        // community is fine; this browser already has the wallet open
        // somewhere else — or a tab that never closed cleanly is still
        // holding the slot until the lease TTL expires. Reverting here is
        // what bounced a first-timer out of Browse and back to the picker
        // seconds after landing, under a message ("Couldn't reach X") that
        // sent them looking for a network fault that was never there.
        // Keep the pick, say what actually happened, and offer the takeover.
        if (e?.code === "FEDIMINT_RUNTIME_IN_OTHER_TAB") {
          console.warn("[chama] runtime lease refused for", effect.displayName, e);
          setToast({
            type: "error",
            sticky: true,
            message: createElement(
              Fragment,
              null,
              "Your wallet is open in another Chama tab. ",
              createElement(
                "button",
                {
                  type: "button",
                  onClick: () => {
                    void (async () => {
                      const { armBrowserRuntimeTakeover } = await import(
                        "../../fedimint/browser-runtime-lease.js"
                      );
                      armBrowserRuntimeTakeover();
                      await handleSelectCommunity(slug);
                    })();
                  },
                  style: {
                    background: "none", border: "none", padding: 0,
                    color: "inherit", font: "inherit", fontWeight: 800,
                    textDecoration: "underline", cursor: "pointer",
                  },
                },
                "Use it here",
              ),
            ),
          });
          return;
        }

        // Switch failed for a non-balance reason (relay startup, iroh
        // unreachable, timeout, etc.). A first home choice is AUTH identity;
        // wallet availability is a separate capability. Never turn a wallet
        // initialization failure into a logout loop by clearing that choice.
        // The main shell can render safely with fedimint.joined=false and its
        // Chama bar is the explicit retry surface.
        //
        // A previous wallet route still requires the older revert behavior:
        // restore its identity/filter (or the visual default when legacy data
        // has an invite but no scoped community), then rejoin that route.
        console.warn("[chama] community-tap switch failed, reverting:", e);
        if (keepFirstCommunityChoiceAfterWalletFailure(previousCommunityRaw, previousInvite)) {
          setToast({
            message: `Signed in to ${effect.displayName}. Your Chama wallet did not start yet; tap Reconnect in the Chama bar.`,
            type: "error",
            sticky: true,
          });
          return;
        }

        if (previousCommunityRaw) {
          actions.setCommunity(previousCommunityRaw);
          setBrowseCommunity(previousCommunityRaw);
        } else {
          actions.setCommunity("");
          setBrowseCommunity(DEFAULT_COMMUNITY_SLUG);
        }

        if (!previousInvite) {
          // A previously stored identity without an active wallet has nothing
          // to rejoin. Keep the earlier identity restoration above and surface
          // the wallet retry rather than pretending the country is unreachable.
          setToast({
            message: `Your Chama wallet could not start on ${effect.displayName}. Tap Reconnect in the Chama bar.`,
            type: "error",
          });
          return;
        }
        try {
          await actions.switchFederation(previousInvite);
          setToast({
            message: `Couldn't reach ${effect.displayName}. Stayed on ${previousCommunityName}.`,
            type: "error",
          });
        } catch (revertErr: any) {
          console.error("[chama] revert also failed:", revertErr);
          // Both switch and revert failed — restore the previous invite
          // as the custom override so the FedimintBar Reconnect button
          // (which calls initFedimint() with no args) attempts the right
          // fed instead of falling through to the BP default.
          actions.setCustomInvite(previousInvite);
          setToast({
            message: `Couldn't reach ${effect.displayName}. Tap Reconnect in the Chama bar to retry ${previousCommunityName}.`,
            type: "error",
          });
        }
      }
      return;
    }

    // effect.kind === "destroy-confirm" — funds at risk, surface modal.
    setPendingDestroyConfirm({
      invite: effect.targetInvite,
      label: effect.displayName,
      balanceMsats: effect.balanceMsats,
      activeInvite: effect.currentInvite,
      restoreCommunitySlug: previousCommunityRaw,
    });
  };

  const handlePasteCustomInvite = async (invite: string) => {
    const trimmed = invite.trim();
    if (!trimmed.startsWith("fed1")) {
      setToast({ message: "Invite must start with fed1...", type: "error" });
      return;
    }
    if (activeCommitmentCount > 0) {
      const n = activeCommitmentCount;
      setToast({
        message: n === 1
          ? "⚡ A live trade needs you on this Chama. Finish or resolve it, then switch."
          : `⚡ ${n} live trades need you on this Chama. Finish or resolve them, then switch.`,
        type: "error",
      });
      return;
    }
    const previousInvite = getActiveInvite();
    try {
      setToast({ message: "Joining custom Chama...", type: "info" });
      if (fedimint.federationId) {
        await actions.switchFederation(trimmed, { persistCustom: false });
      } else {
        await actions.initFedimint(trimmed, { persistCustom: false });
      }
      // Persist only after the switch/init succeeds so a failed or refused
      // invite never corrupts localStorage for the next reconnect.
      actions.setCustomInvite(trimmed);
      setToast({ message: "Joined custom Chama!", type: "success" });
    } catch (e: any) {
      if (e?.code === "RECONCILE_REFUSED_NONZERO_BALANCE"
        || e?.code === "SWITCH_REFUSED_NONZERO_BALANCE") {
        setPendingDestroyConfirm({
          invite: trimmed,
          label: `custom Chama (${trimmed.slice(4, 12)}…)`,
          balanceMsats: e.balanceMsats || 0,
          activeInvite: e.previousActiveInvite || previousInvite || "",
        });
      } else {
        setToast({ message: e?.message || "Join failed", type: "error" });
      }
    }
  };

  return { handleSelectCommunity, handlePasteCustomInvite };
}
