// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { Connection, PublicKey, SystemProgram, Transaction } from '@solana/web3.js';
import { checkDangerousPermissions } from '../risk-analyzer/heuristics/dangerous-permissions';
import { TOKEN_PROGRAM_ID } from './token-program';

describe('Solana dependency compatibility', () => {
  it('recognizes the original token program and distinguishes other programs', async () => {
    const program = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
    expect(TOKEN_PROGRAM_ID.equals(program)).toBe(true);
    const transaction = (programId: PublicKey) =>
      new Transaction().add({ programId, keys: [], data: Buffer.from([9]) });
    expect((await checkDangerousPermissions(transaction(program))).hasCloseAccount).toBe(true);
    expect((await checkDangerousPermissions(transaction(SystemProgram.programId))).hasCloseAccount).toBe(false);
  });

  it('round-trips a JSON-RPC request through the web3 client without network access', async () => {
    const connection = new Connection('http://localhost:8899', {
      fetch: async (_url, init) => {
        const request = JSON.parse(String(init?.body));
        expect(request.method).toBe('getSlot');
        expect(request.id).toEqual(expect.any(String));
        return Response.json({ jsonrpc: '2.0', id: request.id, result: 42 });
      },
    });
    await expect(connection.getSlot()).resolves.toBe(42);
  });
});
