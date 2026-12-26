/**
 * T-1093 (GENLAYER-PHASE3-1222 ruling-1): the one switch of the public GenLayer pages.
 *
 * `live: false` means that no page offers a wallet action or sends a GenLayer request. A redeploy
 * card sets it back together with the RPC host and the contract addresses. `measured` is the date of
 * the reading that the off state rests on.
 */
export const GENLAYER_STATE = Object.freeze({ live: false, measured: '2026-12-22' });

export type GenlayerState = Readonly<{ live: boolean; measured: string }>;
