import { createSecureClient, relayerApiKey, production } from '@polymarket/client';
import { privateKey } from '@polymarket/client/viem';
import type { ApiKeyCreds } from '@polymarket/clob-client-v2';
import { config } from './config.js';
import { logger } from './util/logger.js';

const log = logger.child({ mod: 'ctf' });

/**
 * Split / merge / redeem for a **Deposit Wallet (signature type 3)**.
 *
 * This is what makes a two-sided quote possible at all: you cannot rest an ASK on a token
 * you do not hold, so the maker must mint inventory first. Paper simulates it; live has to
 * actually do it, or every sell is rejected for insufficient balance and the bot silently
 * degrades into a one-sided bidder.
 *
 * WHY NOT DIRECT CONTRACT CALLS: with signature type 3 the funds are NOT held by the EOA
 * signer — they live in the Deposit Wallet, which the signer merely controls. Calling the
 * collateral adapter straight from the EOA therefore splits nothing (and reverts on an
 * empty balance). Polymarket's documented path is to ABI-encode the adapter call, wrap it
 * in a signed wallet batch, and submit through the relayer; `@polymarket/client`'s
 * SecureClient does exactly that and also picks the right adapter per market:
 *   standard  CtfCollateralAdapter        0xAdA100Db00Ca00073811820692005400218FcE1f
 *   neg-risk  NegRiskCtfCollateralAdapter 0xadA2005600Dec949baf300f4C6120000bDB6eAab
 * (The standard address matches what the target's own on-chain splits call.)
 *
 * Amounts are 6-decimal bigints — 75 pUSD is 75_000_000n.
 */
export class Ctf {
  private constructor(private readonly client: SecureClientLike) {}

  static async create(creds: ApiKeyCreds, depositWallet: string): Promise<Ctf> {
    const pk = config.livePrivateKey.trim();
    if (!pk) throw new Error('LIVE_PRIVATE_KEY required for split/merge/redeem');
    if (!config.relayerApiKey) {
      throw new Error(
        'RELAYER_API_KEY required: signature type 3 executes split/merge/redeem through ' +
        'the Polymarket relayer, not from the EOA. Without it the bot cannot mint the ' +
        'inventory it needs to quote asks.',
      );
    }
    // Field names matter and are easy to get wrong from prose docs — this is
    // `SecureClientOptions`, NOT the `SecureClientConfig` type of the same shape family:
    //   wallet?  the Deposit Wallet to trade as. THIS is what makes it signature type 3.
    //            Omitting it would silently fall back to the signer's own deterministic
    //            deposit wallet, i.e. the wrong account with a zero balance.
    //   apiKey?  where the relayer authorization goes.
    // Keep this call un-cast so the compiler checks it; an earlier version passed
    // `account:`/`authorization:` behind an `as never` and TypeScript accepted both.
    const client = (await createSecureClient({
      environment: production,
      apiKey: relayerApiKey({
        key: config.relayerApiKey,
        address: config.relayerApiKeyAddress || depositWallet,
      }),
      wallet: depositWallet,
      // clob-client-v2 types `key` as a plain string; @polymarket/client brands it as
      // `ApiKey` ({__tag:"ApiKey"}). Same value at runtime, nominally distinct — cast
      // this ONE field rather than the whole config, so the rest stays type-checked.
      credentials: creds as unknown as SecureCreds,
      signer: privateKey((pk.startsWith('0x') ? pk : '0x' + pk) as `0x${string}`),
    })) as unknown as SecureClientLike;
    log.info({ depositWallet }, 'SecureClient ready (relayer path, sig type 3)');
    return new Ctf(client);
  }

  /**
   * Mint `amount` Up+Down pairs. Awaits confirmation deliberately — the docs are explicit
   * that you must see the transaction confirmed before relying on the new balances, and
   * quoting an ask against inventory that has not landed just gets the order rejected.
   */
  async split(conditionId: string, amount: number): Promise<boolean> {
    return this.run('split', () =>
      this.client.splitPosition({ conditionId, amount: BigInt(Math.round(amount * 1e6)) }),
    );
  }

  /** Burn pairs back into pUSD. 'max' lets the SDK use the whole mergeable balance. */
  async merge(conditionId: string, amount: number | 'max' = 'max'): Promise<boolean> {
    if (amount !== 'max' && !(amount > 0)) return true;
    return this.run('merge', () =>
      this.client.mergePositions({
        conditionId,
        amount: amount === 'max' ? 'max' : BigInt(Math.round(amount * 1e6)),
      }),
    );
  }

  /** Claim the resolved side. Safe to call with nothing owed. */
  async redeem(conditionId: string): Promise<boolean> {
    return this.run('redeem', () => this.client.redeemPositions({ conditionId }));
  }

  private async run(label: string, fn: () => Promise<TxLike>): Promise<boolean> {
    try {
      const tx = await fn();
      const outcome = await tx.wait();
      log.info({ op: label, tx: String(outcome?.transactionHash ?? '').slice(0, 12) }, `${label} confirmed`);
      return true;
    } catch (e) {
      log.error({ op: label, err: (e as Error)?.message }, `${label} FAILED`);
      return false;
    }
  }
}

type SecureCreds = Parameters<typeof createSecureClient>[0]['credentials'];
interface TxLike { wait(): Promise<{ transactionHash?: string } | undefined> }
interface SecureClientLike {
  splitPosition(p: { conditionId: string; amount: bigint }): Promise<TxLike>;
  mergePositions(p: { conditionId: string; amount: bigint | 'max' }): Promise<TxLike>;
  redeemPositions(p: { conditionId: string }): Promise<TxLike>;
}
