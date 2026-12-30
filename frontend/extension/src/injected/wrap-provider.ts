/**
 * MAIN-world Solana provider interception (unit-testable).
 * Posts VETRA_TRANSACTION_REQUEST to the page; content script bridges to the background.
 */

import { VETRA_AWAIT_ANALYSIS } from './vetra-config';

export type VetraHookStatus = 'installed' | 'failed' | 'late_patched' | 'pending';

export const VETRA_TRANSACTION_REQUEST = 'VETRA_TRANSACTION_REQUEST' as const;

/** Legacy message types still bridged by content script */
export const LEGACY_INTERCEPT_TYPES = [
  'VETRA_TX_INTERCEPTED',
  'VETRA_TRANSACTION_INTERCEPTED',
] as const;

const SIGN_METHODS = [
  'signTransaction',
  'signAllTransactions',
  'signAndSendTransaction',
] as const;

export type SignMethod = (typeof SIGN_METHODS)[number];

type Sign = (...args: unknown[]) => Promise<unknown>;
export interface WalletProvider extends Partial<Record<SignMethod, Sign>> {
  __vetra_method_patched?: boolean;
  isPhantom?: boolean;
  isSolflare?: boolean;
  providerName?: string;
  publicKey?: { toString(): string };
  connect?: (options: { onlyIfTrusted: boolean }) => Promise<{ publicKey?: { toString(): string } }>;
}

declare global {
  interface Window {
    solana?: WalletProvider;
    phantom?: { solana?: WalletProvider };
    backpack?: WalletProvider & { solana?: WalletProvider };
    solflare?: WalletProvider;
    __VETRA_INTERCEPTOR__?: boolean;
    __VETRA_INJECTED__?: boolean;
    __VETRA_HOOK__?: VetraHookStatus;
    __VETRA_HOOK_DETAIL__?: string;
  }
  interface XMLHttpRequest {
    _vetraUrl?: string;
  }
}

interface SerializableTransaction {
  serializeMessage?: () => Uint8Array;
  serialize?: (options?: { requireAllSignatures: boolean; verifySignatures: boolean }) => Uint8Array | ArrayBuffer;
  feePayer?: { toBase58(): string };
  recentBlockhash?: string;
  message?: unknown;
}

function isSignMethod(prop: string | symbol): prop is SignMethod {
  return typeof prop === 'string' && (SIGN_METHODS as readonly string[]).includes(prop);
}

function randomId(): string {
  return Math.random().toString(36).substring(2, 11);
}

function setHookFlag(w: Window, status: VetraHookStatus, detail?: string): void {
  try {
    w.__VETRA_HOOK__ = status;
    if (detail) w.__VETRA_HOOK_DETAIL__ = detail;
  } catch {
    /* ignore */
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

/**
 * Structured-clone via postMessage destroys PublicKey/Uint8Array on Transaction.
 * Serialize to base64 so the background can Transaction.from(...).
 */
function serializeTxForBridge(transaction: unknown): unknown {
  try {
    const tx = transaction as SerializableTransaction;
    if (!tx) return transaction;

    if (typeof tx.serializeMessage === 'function' && typeof tx.serialize === 'function') {
      // Legacy @solana/web3.js Transaction
      const raw = tx.serialize({
        requireAllSignatures: false,
        verifySignatures: false,
      });
      const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
      return {
        serialized: bytesToBase64(bytes),
        feePayer: tx.feePayer?.toBase58?.() || undefined,
        recentBlockhash: tx.recentBlockhash || undefined,
      };
    }

    if (typeof tx.serialize === 'function' && tx.message) {
      // VersionedTransaction
      const raw = tx.serialize();
      const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
      return { serialized: bytesToBase64(bytes), versioned: true };
    }
  } catch (e) {
    console.warn('Vetra: could not serialize tx for analysis', e);
  }
  return transaction;
}

function postIntercept(
  w: Window,
  method: string | symbol,
  transaction: unknown,
  requestId: string
): void {
  w.postMessage(
    {
      type: VETRA_TRANSACTION_REQUEST,
      id: requestId,
      payload: {
        method: String(method),
        transaction: serializeTxForBridge(transaction),
      },
    },
    '*'
  );
}

function waitForAnalysisResponse(
  w: Window,
  requestId: string,
  timeoutMs: number
): Promise<{ approved: boolean; shouldBlock: boolean }> {
  return new Promise((resolve) => {
    const timeout = w.setTimeout(() => {
      w.removeEventListener('message', listener);
      // Timeout: fail-open (allow) so the user is not stuck forever
      resolve({ approved: true, shouldBlock: false });
    }, timeoutMs);

    const listener = (event: MessageEvent) => {
      if (
        event.source === w &&
        event.data?.type === 'VETRA_TRANSACTION_RESPONSE' &&
        event.data?.id === requestId
      ) {
        w.clearTimeout(timeout);
        w.removeEventListener('message', listener);
        const response = event.data?.response || {};
        const blocked =
          response.shouldBlock === true ||
          response.blocked === true ||
          response.userApproved === false;
        resolve({
          approved: !blocked,
          shouldBlock: blocked,
        });
      }
    };

    w.addEventListener('message', listener);
  });
}

// Never install the fallback on our own proxy. Its getter already intercepts signing.
const signingProxies = new WeakSet<WalletProvider>();
const patchedMethods = new WeakSet<Sign>();

export function createSigningProxy(
  target: WalletProvider,
  w: Window,
  options: { awaitAnalysis: boolean; analysisTimeoutMs: number }
): WalletProvider {
  if (signingProxies.has(target)) return target;
  const proxy = new Proxy(target, {
    get(t, prop, receiver) {
      const original = Reflect.get(t, prop, receiver);

      if (!isSignMethod(prop) || typeof original !== 'function') {
        return original;
      }

      if (patchedMethods.has(original)) return original.bind(t);

      return async function interceptSign(this: unknown, ...args: unknown[]) {
        const requestId = randomId();
        console.log('🔐 Vetra: Intercepting', String(prop), 'id=' + requestId);
        postIntercept(w, prop, args[0], requestId);

        if (options.awaitAnalysis) {
          const decision = await waitForAnalysisResponse(w, requestId, options.analysisTimeoutMs);
          if (decision.shouldBlock || !decision.approved) {
            throw new Error('Transaction blocked by Vetra security analysis');
          }
        }

        return original.apply(t, args);
      };
    },
  });
  signingProxies.add(proxy);
  return proxy;
}

/**
 * If window.solana already exists as a plain object, patch methods in place (non-configurable property fallback).
 */
export function tryMonkeyPatchExistingProvider(
  w: Window,
  awaitAnalysis: boolean,
  analysisTimeoutMs: number
): boolean {
  const sol = w.solana;
  if (!sol || typeof sol !== 'object') return false;
  if (signingProxies.has(sol) || sol.__vetra_method_patched) return true;

  let patched = 0;
  for (const m of SIGN_METHODS) {
    const orig = sol[m];
    if (typeof orig !== 'function') continue;
    const methodName = m;
    sol[m] = async function patchedSign(this: unknown, ...args: unknown[]) {
      const requestId = randomId();
      postIntercept(w, methodName, args[0], requestId);
      if (awaitAnalysis) {
        const decision = await waitForAnalysisResponse(w, requestId, analysisTimeoutMs);
        if (decision.shouldBlock || !decision.approved) {
          throw new Error('Transaction blocked by Vetra security analysis');
        }
      }
      return orig.apply(sol, args);
    };
    patchedMethods.add(sol[m]);
    patched += 1;
  }
  if (patched > 0) {
    try {
      sol.__vetra_method_patched = true;
    } catch {
      /* ignore */
    }
  }
  return patched > 0;
}

export interface InstallSolanaInterceptorOptions {
  /** Wait for VETRA_TRANSACTION_RESPONSE before calling the wallet (default from VETRA_AWAIT_ANALYSIS env). */
  awaitAnalysis?: boolean;
  analysisTimeoutMs?: number;
}

/**
 * Installs getter/setter on window.solana so the first assignment (wallet) is wrapped with a Proxy.
 */
export function installSolanaInterceptor(
  w: Window,
  options: InstallSolanaInterceptorOptions = {}
): void {
  const awaitAnalysis = options.awaitAnalysis ?? VETRA_AWAIT_ANALYSIS;
  const analysisTimeoutMs = options.analysisTimeoutMs ?? 90_000;

  if (w.__VETRA_INTERCEPTOR__) {
    setHookFlag(w, 'installed', 'already_present');
    tryMonkeyPatchExistingProvider(w, awaitAnalysis, analysisTimeoutMs);
    tryPatchPhantom(w, awaitAnalysis, analysisTimeoutMs);
    return;
  }
  w.__VETRA_INTERCEPTOR__ = true;

  let stored: WalletProvider | null = null;
  let wrapped: WalletProvider | null = null;

  // Capture wallet if it already defined window.solana (Phantom race)
  let preexisting: WalletProvider | undefined | null = null;
  try {
    preexisting = w.solana;
  } catch {
    /* ignore */
  }

  setHookFlag(w, 'pending');

  try {
    Object.defineProperty(w, 'solana', {
      get() {
        return wrapped || stored;
      },
      set(newProvider: WalletProvider | null) {
        stored = newProvider;
        if (!newProvider) {
          wrapped = null;
          return;
        }
        wrapped = createSigningProxy(newProvider, w, { awaitAnalysis, analysisTimeoutMs });
        setHookFlag(w, 'installed');
        tryMonkeyPatchExistingProvider(w, awaitAnalysis, analysisTimeoutMs);
        tryPatchPhantom(w, awaitAnalysis, analysisTimeoutMs);
      },
      configurable: true,
      enumerable: true,
    });

    if (preexisting) {
      stored = preexisting;
      wrapped = createSigningProxy(preexisting, w, { awaitAnalysis, analysisTimeoutMs });
      tryMonkeyPatchExistingProvider(w, awaitAnalysis, analysisTimeoutMs);
    }

    setHookFlag(w, 'installed');
  } catch (e) {
    setHookFlag(w, 'failed', e instanceof Error ? e.message : String(e));
    if (tryMonkeyPatchExistingProvider(w, awaitAnalysis, analysisTimeoutMs)) {
      setHookFlag(w, 'late_patched', 'monkey_patch_existing');
    }
  }

  tryPatchPhantom(w, awaitAnalysis, analysisTimeoutMs);

  // Phantom often overwrites after first paint — keep patching briefly
  const pollUntil = Date.now() + 30_000;
  const tick = () => {
    tryMonkeyPatchExistingProvider(w, awaitAnalysis, analysisTimeoutMs);
    tryPatchPhantom(w, awaitAnalysis, analysisTimeoutMs);
    if (Date.now() < pollUntil) {
      w.setTimeout(tick, 300);
    }
  };
  w.setTimeout(tick, 0);
}

function tryPatchPhantom(
  w: Window,
  awaitAnalysis: boolean,
  analysisTimeoutMs: number
): boolean {
  try {
    const phantom = w.phantom?.solana;
    if (!phantom || typeof phantom.signTransaction !== 'function') return false;
    if (signingProxies.has(phantom) || phantom.__vetra_method_patched) return true;

    let patched = 0;
    for (const m of SIGN_METHODS) {
      const orig = phantom[m];
      if (typeof orig !== 'function') continue;
      const methodName = m;
      phantom[m] = async function patchedSign(this: unknown, ...args: unknown[]) {
        const requestId = randomId();
        postIntercept(w, methodName, args[0], requestId);
        if (awaitAnalysis) {
          const decision = await waitForAnalysisResponse(w, requestId, analysisTimeoutMs);
          if (decision.shouldBlock || !decision.approved) {
            throw new Error('Transaction blocked by Vetra security analysis');
          }
        }
        return orig.apply(phantom, args);
      };
      patchedMethods.add(phantom[m]);
      patched += 1;
    }
    if (patched > 0) {
      try {
        phantom.__vetra_method_patched = true;
      } catch {
        /* ignore */
      }
      setHookFlag(w, 'late_patched', 'phantom.solana');
    }
    return patched > 0;
  } catch {
    return false;
  }
}
