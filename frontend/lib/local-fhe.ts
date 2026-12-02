import { zeroHash, type Address, type Hex, type WalletClient } from "viem";

type MockValues = Record<Hex, string | boolean>;
type MockPermit = {
  publicKey: string;
  startTimestamp: number;
  typedData: {
    domain: { name: string; version: string; chainId: string; verifyingContract: Address };
    types: { UserDecryptRequestVerification: { name: string; type: string }[] };
    primaryType: "UserDecryptRequestVerification";
    message: {
      publicKey: Hex; contractAddresses: Address[]; startTimestamp: string; durationDays: string; extraData: Hex;
    };
  };
};

async function mockRequest<T>(request: Record<string, unknown>): Promise<T> {
  const response = await fetch("/api/local-fhe", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(request),
    signal: AbortSignal.timeout(60_000),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(`Local FHE relayer: ${data.error}`);
  return data;
}

function decodeValues(raw: MockValues) {
  const values: Record<Hex, bigint | boolean> = {};
  for (const [handle, value] of Object.entries(raw)) {
    values[handle as Hex] = typeof value === "boolean" ? value : BigInt(value);
  }
  return values;
}

export function createLocalFhevm(wallet: WalletClient, account: Address) {
  const permits = new Map<Address, MockPermit & { signature: Hex }>();

  return {
    createEncryptedInput(contract: Address, userAddress: Address) {
      if (userAddress.toLowerCase() !== account.toLowerCase()) throw new Error("Use the connected account.");
      return {
        encrypt: (amount: bigint) => mockRequest<{ handle: Hex; inputProof: Hex }>({
          operation: "encrypt", contract, account, amount: amount.toString(),
        }),
      };
    },
    async userDecrypt(handles: Hex[], contract: Address, signer: WalletClient): Promise<Record<Hex, bigint | boolean>> {
      if (signer !== wallet || !signer.account) throw new Error("Reconnect the wallet to decrypt this position.");
      const nonzero = [...new Set(handles.filter((handle) => handle !== zeroHash))];
      if (nonzero.length === 0) return { [zeroHash]: BigInt(0) };
      let permit = permits.get(contract);
      if (!permit || Date.now() / 1000 > permit.startTimestamp + 86_300) {
        const data = await mockRequest<MockPermit>({ operation: "permit", contract });
        const { domain, types, primaryType, message } = data.typedData;
        const signature = await signer.signTypedData({
          account: signer.account, domain: { ...domain, chainId: Number(domain.chainId) },
          types: { UserDecryptRequestVerification: types.UserDecryptRequestVerification },
          primaryType,
          message: { ...message, startTimestamp: BigInt(message.startTimestamp), durationDays: BigInt(message.durationDays) },
        });
        permit = { ...data, signature };
        permits.set(contract, permit);
      }
      const { publicKey, startTimestamp, signature } = permit;
      const clearValues = await mockRequest<MockValues>({
        operation: "private", contract, account, handles: nonzero, publicKey, startTimestamp, signature,
      });
      return { ...decodeValues(clearValues), [zeroHash]: BigInt(0) };
    },
    async publicDecrypt(handles: Hex[]) {
      const { clearValues, decryptionProof } = await mockRequest<{ clearValues: MockValues; decryptionProof: Hex }>({
        operation: "public", handles,
      });
      return { clearValues: decodeValues(clearValues), decryptionProof };
    },
  };
}
