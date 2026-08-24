import './util/cryptoPolyfill.js'; // MUST load before clob-client-v2 HMAC signing (Node 18 webcrypto)
import { Wallet } from 'ethers';
import { ClobClient, Side, OrderType, Chain, type ApiKeyCreds, type TickSize } from '@polymarket/clob-client-v2';
import { config } from './config.js';
import { logger } from './util/logger.js';

const log = logger.child({ mod: 'liveclob' });

/** ethers v6 Wallet → clob-client-v2 EthersSigner duck-type (it detects `_signTypedData`). */
function makeClobSigner(wallet: Wallet) {
  return {
    getAddress: () => wallet.getAddress(),
    _signTypedData: (d: unknown, t: unknown, v: unknown) =>
      wallet.signTypedData(d as never, t as never, v as never),
  };
}

export interface PlacedOrder { id: string; price: number; size: number; side: 'BUY' | 'SELL' }

/**
 * Live order path for the market maker. Every order is **GTC + postOnly**.
 *
 * postOnly is not a nicety here, it is the economic foundation. Makers pay ZERO fee
 * (measured: 0 across 6,275 on-chain maker fills) while takers pay 2.15-3.50%. A single
 * crossed order costs more than four successful round trips earn. And crossing is not
 * hypothetical: measured on the live book, the far side moves through our intended price
 * within 250ms about 7.2% of the time. With postOnly the venue REJECTS those instead of
 * filling them as taker, which is exactly what the target achieves — 0 taker fills in
 * ~200,000.
 */
export class LiveClob {
  private constructor(
    readonly client: ClobClient,
    readonly address: string,
    readonly creds: ApiKeyCreds,
    private readonly tickCache = new Map<string, TickSize>(),
  ) {}

  static async create(): Promise<LiveClob> {
    const raw = config.livePrivateKey.trim();
    if (!raw) throw new Error('LIVE_PRIVATE_KEY is empty — refusing to start live mode');
    const pk = raw.startsWith('0x') ? raw : '0x' + raw;
    const wallet = new Wallet(pk);
    const address = (await wallet.getAddress()).toLowerCase();
    const signer = makeClobSigner(wallet);
    const signatureType = config.liveSignatureType as never;
    const funderAddress = config.liveFunderAddress || undefined;

    const l1 = new ClobClient({ host: config.clobApiUrl, chain: Chain.POLYGON, signer: signer as never, signatureType, funderAddress });
    const creds: ApiKeyCreds = await l1.createOrDeriveApiKey();
    const client = new ClobClient({
      host: config.clobApiUrl, chain: Chain.POLYGON, signer: signer as never,
      creds, signatureType, funderAddress, throwOnError: false,
    });
    log.info({ signer: address, funder: funderAddress, signatureType }, 'LIVE CLOB v2 client ready');
    return new LiveClob(client, address, creds);
  }

  async tickSize(tokenId: string): Promise<TickSize> {
    const c = this.tickCache.get(tokenId);
    if (c) return c;
    const t = (await this.client.getTickSize(tokenId)) as TickSize;
    this.tickCache.set(tokenId, t);
    return t;
  }

  /** Rest a post-only GTC order. Returns null if the venue rejected it (usually because
   *  it would have crossed on arrival — which is the protection working, not an error). */
  async place(tokenId: string, side: 'BUY' | 'SELL', price: number, size: number, negRisk = false): Promise<PlacedOrder | null> {
    try {
      const tick = await this.tickSize(tokenId);
      const signed = await this.client.createOrder(
        { tokenID: tokenId, price, size, side: side === 'BUY' ? Side.BUY : Side.SELL },
        { tickSize: tick, negRisk },
      );
      // postOnly=true is the third argument. deferExec=false.
      const raw = (await this.client.postOrder(signed as never, OrderType.GTC, true, false)) as unknown as Record<string, unknown>;
      const id = (raw?.orderID ?? raw?.orderId ?? raw?.id) as string | undefined;
      const err = (raw?.error ?? raw?.errorMsg) as string | undefined;
      if (!id) {
        if (err && /post ?only|would cross|crossing|marketable/i.test(err)) return null; // expected
        if (err) log.warn({ err, side, price, size }, 'order rejected');
        return null;
      }
      return { id, price, size, side };
    } catch (e) {
      log.warn({ err: (e as Error)?.message, side, price, size }, 'place threw');
      return null;
    }
  }

  async cancel(orderId: string): Promise<void> {
    try { await this.client.cancelOrder({ orderID: orderId } as never); } catch { /* best effort */ }
  }

  async cancelMany(orderIds: string[]): Promise<void> {
    if (!orderIds.length) return;
    try { await this.client.cancelOrders(orderIds as never); }
    catch { await Promise.all(orderIds.map((id) => this.cancel(id))); }
  }

  /** Pull every resting order off the book. Used by the kill switch and on shutdown —
   *  leaving orders live after the process dies is the worst possible failure mode. */
  async cancelAll(): Promise<void> {
    try { await this.client.cancelAll(); } catch (e) { log.error({ err: (e as Error)?.message }, 'cancelAll failed'); }
  }

  async openOrders(): Promise<{ id: string; price: number; size: number; side: string; tokenId: string }[]> {
    try {
      const raw = (await this.client.getOpenOrders()) as unknown as Record<string, unknown>[];
      return (raw ?? []).map((o) => ({
        id: String(o.id ?? o.orderID ?? ''),
        price: Number(o.price), size: Number(o.original_size ?? o.size),
        side: String(o.side), tokenId: String(o.asset_id ?? o.token_id ?? ''),
      }));
    } catch { return []; }
  }

  /**
   * ZERO-RISK preflight: rest a post-only BUY at half the best ask (cannot cross), confirm
   * the venue accepts it, then cancel. Validates auth, signing, funder and signature type
   * without ever being fillable. Run before arming live trading.
   */
  async probe(tokenId: string): Promise<{ ok: boolean; detail: string }> {
    try {
      const tick = await this.tickSize(tokenId);
      const t = Number(tick);
      const b = (await this.client.getOrderBook(tokenId)) as { asks?: { price: string }[] };
      const asks = (b?.asks ?? []).map((a) => Number(a.price)).filter((x) => x > 0);
      const bestAsk = asks.length ? Math.min(...asks) : 0;
      if (!bestAsk || bestAsk <= t) return { ok: false, detail: 'no usable ask to price a non-crossing probe' };
      const price = Math.max(t, +(Math.round(bestAsk / 2 / t) * t).toFixed(6));
      const size = Math.max(config.minOrderSize, 5);
      const o = await this.place(tokenId, 'BUY', price, size);
      if (!o) return { ok: false, detail: 'venue rejected the non-crossing probe order' };
      await this.cancel(o.id);
      return { ok: true, detail: `post-only GTC accepted @ ${(price * 100).toFixed(1)}c x${size} (id ${o.id}) — cancelled` };
    } catch (e) {
      return { ok: false, detail: (e as Error)?.message ?? String(e) };
    }
  }
}
