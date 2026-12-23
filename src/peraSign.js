import algosdk from 'algosdk';

function base64ToBytes(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * Build the Pera Connect request for a prepared atomic group.
 *
 * Pera Wallet expects every transaction in the atomic group, even when the
 * buyer signs only some of the slots. A slot the buyer does not sign gets an
 * empty `signers` list (ARC-0001), so the wallet shows it but does not sign it.
 */
export function buildPeraSignRequest(prepared, signer, message = 'Adopt a Toke Pal NFT') {
  const source = Array.isArray(prepared)
    ? prepared
    : Array.isArray(prepared?.groupTxns)
      ? prepared.groupTxns
      : Array.isArray(prepared?.txns)
        ? prepared.txns
        : [];
  if (!source.length) throw new Error('Nothing to sign.');

  const signerIndexes = Array.isArray(prepared?.signerIndexes)
    ? prepared.signerIndexes
    : source.map((_, index) => index);
  const signers = new Set(signerIndexes);

  const items = source.map((item, index) => {
    const txn = algosdk.decodeUnsignedTransaction(base64ToBytes(item));
    if (!signers.has(index)) return { txn, signers: [] };
    return { txn, signers: [signer], ...(message ? { message } : {}) };
  });

  return { groups: [items], expected: signerIndexes.length };
}
