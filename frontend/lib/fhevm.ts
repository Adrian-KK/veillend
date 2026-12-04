import type { Address, Hex, PublicClient, WalletClient } from "viem";
import { SEPOLIA_RPC_URL } from "./wagmi";

// The decrypt flow fails open-loop when its on-chain ACL precheck (the SDK's
// persistAllowed read) observes a stale `false` from a lagging RPC node, even
// though the grant exists on chain. Retry only that transient, read-path class
// of failure — never a user signature rejection or any other deterministic
// error, which we surface faithfully on the final attempt.
const DECRYPT_MAX_ATTEMPTS = 3;
const DECRYPT_RETRY_DELAY_MS = 600;

function isUserRejection(error: unknown): boolean {
  const code = (error as { code?: unknown })?.code;
  if (code === 4001) return true;
  const text = `${(error as { name?: string })?.name ?? ""} ${
    (error as { message?: string })?.message ?? ""
  }`.toLowerCase();
  return (
    text.includes("userrejected") ||
    text.includes("user rejected") ||
    text.includes("user denied") ||
    text.includes("request rejected")
  );
}

// True only for the transient precheck/RPC read-path failures worth retrying:
// a false ACL precheck read, a malformed persistAllowed result, or an RPC
// transport/timeout error. Everything else (including a user signature
// rejection) is treated as deterministic and reported as-is.
function isRetryableDecryptError(error: unknown): boolean {
  if (isUserRejection(error)) return false;
  const text = `${(error as { name?: string })?.name ?? ""} ${
    (error as { message?: string })?.message ?? ""
  } ${
    ((error as { cause?: { message?: string } })?.cause?.message ?? "")
  }`.toLowerCase();
  return (
    // ACL precheck read a `false` (stale RPC view of persistAllowed)
    text.includes("is not authorized to user decrypt") ||
    text.includes("is not authorized to decrypt") ||
    text.includes("not entitled to decrypt") ||
    text.includes("persistallowed") ||
    // RPC transport / lagging-node signals
    text.includes("httprequesterror") ||
    text.includes("timeouterror") ||
    text.includes("timed out") ||
    text.includes("rpc") ||
    text.includes("fetch failed") ||
    text.includes("failed to fetch") ||
    text.includes("network error") ||
    text.includes("request failed") ||
    text.includes(" 429") ||
    text.includes(" 502") ||
    text.includes(" 503") ||
    text.includes(" 504")
  );
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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
    // Pin the SDK's host-chain RPC explicitly instead of relying on the preset
    // default. The SDK builds its own viem client from `chain.network` for the
    // decrypt-side ACL precheck; forcing it onto the same endpoint wagmi uses
    // for position reads keeps both paths on one consistent chain view.
    const sepoliaPinned = { ...sepolia, network: SEPOLIA_RPC_URL };
    sdk = new ZamaSDK(createConfig({
      chains: [sepoliaPinned], publicClient, walletClient, relayers: { [chainId]: web() },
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
      const pairs = handles.map((encryptedValue) => ({ encryptedValue, contractAddress }));
      let lastError: unknown;
      for (let attempt = 1; attempt <= DECRYPT_MAX_ATTEMPTS; attempt += 1) {
        try {
          return await sdk.decryption.decryptValues(pairs);
        } catch (error) {
          lastError = error;
          if (attempt >= DECRYPT_MAX_ATTEMPTS || !isRetryableDecryptError(error)) throw error;
          await sleep(DECRYPT_RETRY_DELAY_MS * attempt);
        }
      }
      throw lastError;
    },
    publicDecrypt(handles: Hex[]) {
      return sdk.decryption.decryptPublicValues(handles);
    },
  };
}

export type Fhevm = Awaited<ReturnType<typeof initializeFhevm>>;
