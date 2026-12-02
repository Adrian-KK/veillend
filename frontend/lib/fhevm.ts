import type { Address, Hex, PublicClient, WalletClient } from "viem";

export async function initializeFhevm(publicClient: PublicClient, walletClient: WalletClient) {
  if (!walletClient.account) throw new Error("Connect your wallet to use FHE.");
  const userAddress = walletClient.account.address;
  const chainId = publicClient.chain?.id;
  let sdk;

  try {
    if (chainId !== await walletClient.getChainId()) {
      throw new Error("Switch your wallet to the deployment network.");
    }
    if (chainId === 31337) {
      const { createLocalFhevm } = await import("./local-fhe");
      return createLocalFhevm(walletClient, userAddress);
    }
    const [{ ZamaSDK }, { createConfig }, { sepolia }, { web }] = await Promise.all([
      import("@zama-fhe/sdk"),
      import("@zama-fhe/sdk/viem"),
      import("@zama-fhe/sdk/chains"),
      import("@zama-fhe/sdk/web"),
    ]);
    if (chainId !== sepolia.id) throw new Error("Unsupported FHE network.");
    sdk = new ZamaSDK(createConfig({
      chains: [sepolia], publicClient, walletClient, relayers: { [chainId]: web() },
    }));
  } catch (error) {
    throw new Error("FHE SDK initialization failed.", { cause: error });
  }

  return {
    createEncryptedInput(contractAddress: Address, account: Address) {
      if (account.toLowerCase() !== userAddress.toLowerCase()) {
        throw new Error("Encrypted inputs must use the connected account.");
      }
      return {
        async encrypt(amount: bigint) {
          const { encryptedValues, inputProof } = await sdk.encrypt({
            contractAddress, userAddress, values: [{ type: "euint64", value: amount }],
          });
          const [handle] = encryptedValues;
          if (!handle) throw new Error("FHE SDK returned no encrypted input.");
          return { handle, inputProof };
        },
      };
    },
    async userDecrypt(handles: Hex[], contractAddress: Address, signer: WalletClient) {
      if (signer !== walletClient) throw new Error("Reconnect the wallet to decrypt this position.");
      return sdk.decryption.decryptValues(
        handles.map((encryptedValue) => ({ encryptedValue, contractAddress })),
      );
    },
    publicDecrypt(handles: Hex[]) {
      return sdk.decryption.decryptPublicValues(handles);
    },
  };
}

export type Fhevm = Awaited<ReturnType<typeof initializeFhevm>>;
