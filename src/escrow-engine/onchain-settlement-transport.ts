import { base64 } from "@scure/base";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import * as btc from "@scure/btc-signer";
import { tapLeafHash } from "@scure/btc-signer/payment.js";
import { schnorr } from "@noble/curves/secp256k1.js";
import { Role, type OnchainFundingTerms, type OnchainLockTerms, type ParsedEscrowEvent, type SettlementPayload } from "./types.js";
import { finalizeSettlement, verifySettlementPsbt, type SettlementExpectation } from "../bond-multisig/onchain-escrow-settle.js";
import { buildOnchainEscrow, LEAF_SPEND_VSIZE, type OnchainEscrow } from "../bond-multisig/onchain-escrow.js";
import { MAINNET, SIGNET } from "../bond-multisig/multisig.js";

/** Unsigned transaction identity: partial signatures never change it. */
export function settlementUnsignedId(psbt: string): string {
  return btc.Transaction.fromPSBT(base64.decode(psbt), {
    allowUnknown: true, allowUnknownOutputs: true,
  }).id;
}

/** Newest VERIFIED cooperative revision. Invalid wire traffic is ignored,
 *  never allowed to mask an earlier valid revision and freeze settlement. */
export function selectVerifiedCoopSettlement(
  messages: readonly ParsedEscrowEvent<SettlementPayload>[],
  expectation: SettlementExpectation,
): string | null {
  const seen = new Set<string>();
  for (const message of [...messages].reverse()) {
    if (message.payload.leaf !== "coop") continue;
    try {
      const id = settlementUnsignedId(message.payload.psbt);
      if (seen.has(id)) continue;
      seen.add(id);
      if (verifySettlementPsbt(message.payload.psbt, expectation).ok) {
        return message.payload.psbt;
      }
    } catch { /* malformed PSBT: fail closed and continue to older candidates */ }
  }
  return null;
}

/** All verified revisions for the newest valid cooperative transaction.
 *  Separate one-signature revisions are deliberately retained: two parties
 *  may sign the same unsigned transaction concurrently, and PSBTCombine is
 *  what makes those races converge. */
export function verifiedCoopSettlementGroup(
  messages: readonly ParsedEscrowEvent<SettlementPayload>[],
  expectation: SettlementExpectation,
): string[] {
  let selectedId: string | null = null;
  const revisions: string[] = [];
  for (const message of [...messages].reverse()) {
    if (message.payload.leaf !== "coop") continue;
    try {
      if (!verifySettlementPsbt(message.payload.psbt, expectation).ok) continue;
      const id = settlementUnsignedId(message.payload.psbt);
      if (selectedId === null) selectedId = id;
      if (id === selectedId) revisions.push(message.payload.psbt);
    } catch { /* malformed PSBT: fail closed and continue */ }
  }
  return revisions;
}

export function selectVerifiedArbiterSettlement(
  messages: readonly ParsedEscrowEvent<SettlementPayload>[],
  expectation: SettlementExpectation,
): string | null {
  for (const message of [...messages].reverse()) {
    if (message.payload.leaf !== "arbiter") continue;
    try {
      if (verifySettlementPsbt(message.payload.psbt, expectation).ok) return message.payload.psbt;
    } catch { /* malformed PSBT: fail closed and continue */ }
  }
  return null;
}

function verifiedSettlementGroup(
  messages: readonly ParsedEscrowEvent<SettlementPayload>[],
  expectation: SettlementExpectation,
  leaf: "coop" | "arbiter",
): string[] {
  let selectedId: string | null = null;
  const revisions: string[] = [];
  for (const message of [...messages].reverse()) {
    if (message.payload.leaf !== leaf) continue;
    try {
      if (!verifySettlementPsbt(message.payload.psbt, expectation).ok) continue;
      const id = settlementUnsignedId(message.payload.psbt);
      if (selectedId === null) selectedId = id;
      if (id === selectedId) revisions.push(message.payload.psbt);
    } catch { /* fail closed */ }
  }
  return revisions;
}

/** True only when every input carries a cryptographically valid signature for
 *  the requested committed role on the requested leaf. Metadata alone never
 *  disables another signer—the exact Taproot sighash is verified. */
export function hasValidSettlementSignatureForRole(
  psbt: string,
  escrow: OnchainEscrow,
  role: Role.BUYER | Role.SELLER | Role.ARBITER,
  leafName: "coop" | "dispute" | "refund",
): boolean {
  try {
    const tx = btc.Transaction.fromPSBT(base64.decode(psbt), {
      allowUnknown: true, allowUnknownOutputs: true,
    });
    if (tx.inputsLength === 0) return false;
    const prevouts = Array.from({ length: tx.inputsLength }, (_, index) => tx.getInput(index).witnessUtxo);
    if (prevouts.some(output => !output)) return false;
    const scripts = prevouts.map(output => output!.script);
    const amounts = prevouts.map(output => output!.amount);
    const pubkey = role === Role.BUYER ? escrow.params.buyerXonly
      : role === Role.SELLER ? escrow.params.sellerXonly
        : escrow.params.arbiterXonly;
    const leaf = escrow.leaves[leafName];
    const leafHash = tapLeafHash(leaf);
    for (let index = 0; index < tx.inputsLength; index++) {
      const entries = tx.getInput(index).tapScriptSig ?? [];
      const message = tx.preimageWitnessV1(
        index, scripts, 0, amounts, undefined, leaf, 0xc0,
      );
      const entry = entries.find(([meta, signature]) =>
        bytesToHex(meta.pubKey) === bytesToHex(pubkey)
        && bytesToHex(meta.leafHash) === bytesToHex(leafHash)
        && signature.length === 64);
      if (!entry || !schnorr.verify(entry[1], message, pubkey)) return false;
    }
    return true;
  } catch { return false; }
}

function hasValidCoopSignatures(
  psbt: string,
  escrow: OnchainEscrow,
): boolean {
  return hasValidSettlementSignatureForRole(psbt, escrow, Role.BUYER, "coop")
    && hasValidSettlementSignatureForRole(psbt, escrow, Role.SELLER, "coop");
}

function hasValidDisputeSignatures(
  psbt: string,
  escrow: OnchainEscrow,
  winnerRole: Role.BUYER | Role.SELLER,
): boolean {
  return hasValidSettlementSignatureForRole(psbt, escrow, winnerRole, "dispute")
    && hasValidSettlementSignatureForRole(psbt, escrow, Role.ARBITER, "dispute");
}

/** Merge partial signatures without finalizing. The combined PSBT is safe to
 *  transport with final=true only after finalizeSettlement also succeeds. */
export function combineSettlementPsbts(psbts: readonly string[]): string {
  if (psbts.length === 0) throw new Error("No settlement PSBTs to combine");
  return base64.encode(btc.PSBTCombine(psbts.map(psbt => base64.decode(psbt))));
}

/** Adopt only a complete, coherent sweep. A partial or mixed spend is not the
 *  settlement transaction S7 built and must never be waved through as done. */
export function adoptedSettlementTxid(
  outspends: readonly { spent: boolean; txid?: string }[],
): string | null {
  if (outspends.length === 0 || outspends.some(out => !out.spent || !out.txid)) return null;
  const txid = outspends[0].txid!;
  return outspends.every(out => out.txid === txid) ? txid : null;
}

/** Recovery is not "some spend happened". It is adoption of the exact txid
 *  authorized by the final settlement journal, across every expected input. */
export function adoptedExpectedSettlementTxid(
  expectedTxid: string,
  outspends: readonly { spent: boolean; txid?: string }[],
): string | null {
  const observed = adoptedSettlementTxid(outspends);
  return observed === expectedTxid ? observed : null;
}

/** Find a broadcastable cooperative revision without letting one poisoned
 *  partial signature contaminate every other candidate. Singles are tried
 *  first, then pairs; a 2-of-2 leaf never needs more than two independent
 *  revisions to reach threshold. */
export function finalizableCoopSettlement(
  messages: readonly ParsedEscrowEvent<SettlementPayload>[],
  expectation: SettlementExpectation,
): { psbt: string; rawTx: string } | null {
  const group = verifiedCoopSettlementGroup(messages, expectation);
  const attempts: string[][] = group.map(psbt => [psbt]);
  for (let a = 0; a < group.length; a++) {
    for (let b = a + 1; b < group.length; b++) attempts.push([group[a], group[b]]);
  }
  for (const attempt of attempts) {
    try {
      const psbt = combineSettlementPsbts(attempt);
      if (!hasValidCoopSignatures(psbt, expectation.escrow)) {
        throw new Error("Cooperative settlement requires valid buyer and seller signatures");
      }
      return { psbt, rawTx: finalizeSettlement([psbt]) };
    } catch { /* below threshold or incompatible/poisoned revision */ }
  }
  return null;
}

export function finalizableArbiterSettlement(
  messages: readonly ParsedEscrowEvent<SettlementPayload>[],
  expectation: SettlementExpectation,
  escrow: OnchainEscrow,
  winnerRole: Role.BUYER | Role.SELLER,
): { psbt: string; rawTx: string } | null {
  const group = verifiedSettlementGroup(
    messages.filter(message => message.payload.role === winnerRole || message.payload.role === Role.ARBITER),
    expectation, "arbiter",
  );
  const attempts: string[][] = group.map(psbt => [psbt]);
  for (let a = 0; a < group.length; a++) {
    for (let b = a + 1; b < group.length; b++) attempts.push([group[a], group[b]]);
  }
  for (const attempt of attempts) {
    try {
      const psbt = combineSettlementPsbts(attempt);
      if (!hasValidDisputeSignatures(psbt, escrow, winnerRole)) {
        throw new Error("Dispute settlement requires valid winner and arbiter signatures");
      }
      return { psbt, rawTx: finalizeSettlement([psbt], { escrow, leaf: "dispute" }) };
    } catch { /* below threshold or poisoned */ }
  }
  return null;
}

/** Accept a direct payout only if the winner authored the same unsigned
 * transaction before it was finalized. A counterparty cannot redirect it. */
function authorizedDirectPayout(
  finalMessage: ParsedEscrowEvent<SettlementPayload>,
  settlements: readonly ParsedEscrowEvent<SettlementPayload>[],
  winnerRole: Role.BUYER | Role.SELLER,
  winnerPubkey?: string,
): string | null {
  if (!winnerPubkey) return null;
  const id = settlementUnsignedId(finalMessage.payload.psbt);
  for (const message of settlements) {
    try {
      if (message.pubkey === winnerPubkey && message.payload.role === winnerRole
        && message.payload.payoutAddress && settlementUnsignedId(message.payload.psbt) === id) {
        return message.payload.payoutAddress;
      }
    } catch { /* malformed proposal */ }
  }
  return null;
}

/** Replay-verifiable authorization carried by a final cooperative journal.
 *  This does not claim the transaction was mined; it proves both keys committed
 *  in the escrow cooperatively signed the exact escrow-script spend to the
 *  resolved winner. COMPLETE links to this event id separately. */
export function finalCoopSettlementProof(
  message: ParsedEscrowEvent<SettlementPayload>,
  terms: OnchainLockTerms,
  winnerRole: Role.BUYER | Role.SELLER,
  settlements: readonly ParsedEscrowEvent<SettlementPayload>[] = [],
  winnerPubkey?: string,
): { txid: string; destination: string; sats: string; inputs: Array<{ txid: string; index: number }> } | null {
  if (!message.payload.final || message.payload.leaf !== "coop") return null;
  try {
    const network = terms.network === "mainnet" ? MAINNET : SIGNET;
    const escrow = buildOnchainEscrow({
      buyerXonly: hexToBytes(terms.buyerXonly),
      sellerXonly: hexToBytes(terms.sellerXonly),
      arbiterXonly: hexToBytes(terms.arbiterXonly),
      funder: terms.funder,
      refundLockUntil: terms.refundLockUntil,
      disputeCsvBlocks: terms.disputeCsvBlocks,
      network,
    });
    if (escrow.address !== terms.address) return null;
    const tx = btc.Transaction.fromPSBT(base64.decode(message.payload.psbt), {
      allowUnknown: true, allowUnknownOutputs: true,
    });
    const utxos = Array.from({ length: tx.inputsLength }, (_, index) => {
      const input = tx.getInput(index);
      if (!input.txid || input.index === undefined || !input.witnessUtxo) throw new Error("incomplete input");
      return {
        txid: bytesToHex(input.txid), index: input.index,
        amountSats: input.witnessUtxo.amount,
      };
    });
    if (!utxos.some(utxo => utxo.txid === terms.fundingTxid
      && utxo.index === terms.fundingVout)) return null;
    const winnerXonly = winnerRole === Role.BUYER ? terms.buyerXonly : terms.sellerXonly;
    const destination = authorizedDirectPayout(message, settlements, winnerRole, winnerPubkey)
      ?? btc.p2tr(hexToBytes(winnerXonly), undefined, network).address!;
    const total = utxos.reduce((sum, utxo) => sum + utxo.amountSats, 0n);
    if (!verifySettlementPsbt(message.payload.psbt, {
      escrow, utxos, destination, maxFeeSats: total, network,
    }).ok) return null;
    if (!hasValidCoopSignatures(message.payload.psbt, escrow)) return null;
    finalizeSettlement([message.payload.psbt]);
    return {
      txid: settlementUnsignedId(message.payload.psbt), destination, sats: tx.getOutput(0).amount!.toString(),
      inputs: utxos.map(({ txid, index }) => ({ txid, index })),
    };
  } catch {
    return null;
  }
}

export function finalArbiterSettlementProof(
  message: ParsedEscrowEvent<SettlementPayload>,
  terms: OnchainLockTerms,
  winnerRole: Role.BUYER | Role.SELLER,
  settlements: readonly ParsedEscrowEvent<SettlementPayload>[] = [],
  winnerPubkey?: string,
): { txid: string; destination: string; sats: string; inputs: Array<{ txid: string; index: number }> } | null {
  if (!message.payload.final || message.payload.leaf !== "arbiter") return null;
  try {
    const network = terms.network === "mainnet" ? MAINNET : SIGNET;
    const escrow = buildOnchainEscrow({
      buyerXonly: hexToBytes(terms.buyerXonly), sellerXonly: hexToBytes(terms.sellerXonly),
      arbiterXonly: hexToBytes(terms.arbiterXonly), funder: terms.funder,
      refundLockUntil: terms.refundLockUntil, disputeCsvBlocks: terms.disputeCsvBlocks, network,
    });
    if (escrow.address !== terms.address) return null;
    const tx = btc.Transaction.fromPSBT(base64.decode(message.payload.psbt), {
      allowUnknown: true, allowUnknownOutputs: true,
    });
    const utxos = Array.from({ length: tx.inputsLength }, (_, index) => {
      const input = tx.getInput(index);
      if (!input.txid || input.index === undefined || !input.witnessUtxo) throw new Error("incomplete input");
      return { txid: bytesToHex(input.txid), index: input.index, amountSats: input.witnessUtxo.amount };
    });
    if (!utxos.some(u => u.txid === terms.fundingTxid && u.index === terms.fundingVout)) return null;
    const winnerXonly = winnerRole === Role.BUYER ? terms.buyerXonly : terms.sellerXonly;
    const destination = authorizedDirectPayout(message, settlements, winnerRole, winnerPubkey)
      ?? btc.p2tr(hexToBytes(winnerXonly), undefined, network).address!;
    const total = utxos.reduce((sum, u) => sum + u.amountSats, 0n);
    if (!verifySettlementPsbt(message.payload.psbt, {
      escrow, utxos, destination, maxFeeSats: total, network, leaf: "dispute",
    }).ok) return null;
    if (!hasValidDisputeSignatures(message.payload.psbt, escrow, winnerRole)) return null;
    finalizeSettlement([message.payload.psbt], { escrow, leaf: "dispute" });
    return { txid: settlementUnsignedId(message.payload.psbt), destination, sats: tx.getOutput(0).amount!.toString(), inputs: utxos.map(({ txid, index }) => ({ txid, index })) };
  } catch { return null; }
}


/** Actual build fee for the measured leaf plus every additional P2TR input. */
export function settlementBuildFeeSats(
  feeRateSatsPerVb: bigint,
  numInputs: number,
  leaf: "coop" | "dispute" | "refund" = "coop",
): bigint {
  if (numInputs < 1) throw new Error("Settlement requires at least one input");
  const extraInputs = BigInt(numInputs - 1) * 58n;
  return (BigInt(LEAF_SPEND_VSIZE[leaf]) + extraInputs) * feeRateSatsPerVb;
}

/** A recovered/changed seed must never emit a useless signature for a key
 *  different from the one committed in the funded Taproot tree. */
export function signingKeyMatchesRole(
  derivedXonly: Uint8Array,
  role: Role,
  terms: Pick<OnchainLockTerms, "buyerXonly" | "sellerXonly"> & { arbiterXonly?: string },
): boolean {
  const committed = role === Role.BUYER ? terms.buyerXonly
    : role === Role.SELLER ? terms.sellerXonly
      : role === Role.ARBITER ? (terms.arbiterXonly ?? null) : null;
  return committed !== null && bytesToHex(derivedXonly).toLowerCase() === committed.toLowerCase();
}

/** A refund COMPLETE is advisory until its transaction is observed on-chain.
 * Replay verifies the funder's signature and exact CLTV/destination, never a
 * counterparty's assertion that the timeout moved anybody else's money. */
export function finalRefundSettlementProof(message: ParsedEscrowEvent<SettlementPayload>, terms: OnchainFundingTerms) {
  if (!message.payload.final || message.payload.leaf !== "refund" || message.payload.role !== terms.funder) return null;
  try {
    const network = terms.network === "mainnet" ? MAINNET : SIGNET;
    const escrow = buildOnchainEscrow({ ...terms, buyerXonly: hexToBytes(terms.buyerXonly),
      sellerXonly: hexToBytes(terms.sellerXonly), arbiterXonly: hexToBytes(terms.arbiterXonly), network });
    if (escrow.address !== terms.address) return null;
    const tx = btc.Transaction.fromPSBT(base64.decode(message.payload.psbt), { allowUnknown: true, allowUnknownOutputs: true });
    const utxos = Array.from({ length: tx.inputsLength }, (_, i) => {
      const input = tx.getInput(i);
      if (!input.txid || input.index === undefined || !input.witnessUtxo) throw new Error("Incomplete input");
      return { txid: bytesToHex(input.txid), index: input.index, amountSats: input.witnessUtxo.amount };
    });
    const role = terms.funder === "buyer" ? Role.BUYER : Role.SELLER;
    const destination = btc.p2tr(hexToBytes(terms[`${terms.funder}Xonly`]), undefined, network).address!;
    if (!verifySettlementPsbt(message.payload.psbt, { escrow, utxos, destination, network,
      leaf: "refund", tipHeight: terms.refundLockUntil,
      maxFeeSats: utxos.reduce((s, u) => s + u.amountSats, 0n) }).ok) return null;
    if (!hasValidSettlementSignatureForRole(message.payload.psbt, escrow, role, "refund")) return null;
    const rawTx = finalizeSettlement([message.payload.psbt], { escrow, leaf: "refund" });
    return { txid: tx.id, rawTx, inputs: utxos.map(({ txid, index }) => ({ txid, index })) };
  } catch { return null; }
}

/** Signed refund journals alone are not proof of a spend: a funder can sign
 * the future CLTV transaction immediately. Observe every input spent by the
 * exact journaled txid and that transaction confirmed before saying done. */
export async function observedRefundSpend(
  terms: OnchainFundingTerms,
  messages: readonly ParsedEscrowEvent<SettlementPayload>[],
  fetchJson: (path: string) => Promise<any>,
): Promise<{ txid: string; confirmed: boolean } | null> {
  const seen = new Set<string>();
  for (const message of [...messages].reverse()) {
    const proof = finalRefundSettlementProof(message, terms);
    if (!proof || seen.has(proof.txid)) continue;
    seen.add(proof.txid);
    const outspends = await Promise.all(proof.inputs.map(input => fetchJson(`/tx/${input.txid}/outspend/${input.index}`)));
    if (adoptedExpectedSettlementTxid(proof.txid, outspends) !== proof.txid) continue;
    const tx = await fetchJson(`/tx/${proof.txid}`);
    if (typeof tx?.status?.confirmed === "boolean") return { txid: proof.txid, confirmed: tx.status.confirmed };
  }
  return null;
}

export async function confirmedRefundTxid(
  terms: OnchainFundingTerms, messages: readonly ParsedEscrowEvent<SettlementPayload>[],
  fetchJson: (path: string) => Promise<any>,
): Promise<string | null> {
  const spend = await observedRefundSpend(terms, messages, fetchJson);
  return spend?.confirmed ? spend.txid : null;
}
