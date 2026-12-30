import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  installSolanaInterceptor,
  tryMonkeyPatchExistingProvider,
  VETRA_TRANSACTION_REQUEST,
} from './wrap-provider';

describe('wrap-provider', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  function makeWindow() {
    const frame = document.createElement('iframe');
    document.body.appendChild(frame);
    const w = frame.contentWindow;
    if (!w) throw new Error('Missing test window');
    const post = vi.spyOn(w, 'postMessage').mockImplementation(() => {});
    return { w, post };
  }

  afterEach(() => {
    document.body.replaceChildren();
  });

  it('installSolanaInterceptor: assignment triggers postMessage on signTransaction', async () => {
    const { w, post } = makeWindow();
    installSolanaInterceptor(w, { awaitAnalysis: false });

    const inner = vi.fn(async (tx: unknown) => tx);
    w.solana = { isPhantom: true, signTransaction: inner };

    const client = w.solana;
    expect(client).toBeTruthy();
    await client.signTransaction!({ x: 1 });

    expect(post).toHaveBeenCalledTimes(1);
    const call = post.mock.calls.find(
      (c) => c[0]?.type === VETRA_TRANSACTION_REQUEST
    );
    expect(call).toBeTruthy();
    expect(call?.[0].payload.method).toBe('signTransaction');
    expect(inner).toHaveBeenCalledTimes(1);
    expect(inner).toHaveBeenCalledWith({ x: 1 });
  });

  it('does not intercept twice when Phantom exposes the same provider', async () => {
    const { w, post } = makeWindow();
    const signTransaction = vi.fn(async (tx: unknown) => tx);
    const provider = { signTransaction };
    w.phantom = { solana: provider };
    installSolanaInterceptor(w, { awaitAnalysis: false });
    w.solana = provider;
    await w.solana.signTransaction!({ shared: true });
    expect(post).toHaveBeenCalledTimes(1);
    expect(signTransaction).toHaveBeenCalledTimes(1);
  });

  it('tryMonkeyPatchExistingProvider patches in place when awaitAnalysis is false', async () => {
    const { w, post } = makeWindow();
    const inner = vi.fn(async (tx: unknown) => tx);
    w.solana = { signTransaction: inner };

    const ok = tryMonkeyPatchExistingProvider(w, false, 5000);
    expect(ok).toBe(true);

    await w.solana.signTransaction!({ y: 2 });

    expect(post).toHaveBeenCalledTimes(1);
    const msg = post.mock.calls.find(
      (c) => c[0]?.type === VETRA_TRANSACTION_REQUEST
    )?.[0];
    expect(msg?.payload?.transaction).toEqual({ y: 2 });
    expect(inner).toHaveBeenCalled();
  });
});
