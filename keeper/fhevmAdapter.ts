import { createInstance, SepoliaConfig } from "@zama-fhe/relayer-sdk/node";
import { hexlify, JsonRpcProvider, type Wallet } from "ethers";
import type { KeeperFhevm } from "./keeper";

export async function createFhevmAdapter(signer: Wallet): Promise<KeeperFhevm> {
  const provider = signer.provider;
  if (!(provider instanceof JsonRpcProvider) ||
      (await provider.getNetwork()).chainId !== BigInt(SepoliaConfig.chainId)) {
    throw new Error("The keeper requires a Sepolia JSON-RPC provider (chain ID 11155111)");
  }

  // The SDK import and types are verified locally. Instance initialization and
  // proof generation and decryption still need an end-to-end Sepolia run.
  const instance = await createInstance({
    ...SepoliaConfig,
    network: { request: ({ method, params }) => provider.send(method, params ?? []) },
  });

  return {
    createEncryptedInput(contractAddress, userAddress) {
      if (userAddress.toLowerCase() !== signer.address.toLowerCase()) {
        throw new Error("Encrypted input must use the keeper signer address");
      }
      const input = instance.createEncryptedInput(contractAddress, signer.address);
      return {
        add64(value) {
          input.add64(value);
        },
        async encrypt() {
          const { handles, inputProof } = await input.encrypt();
          return { handles: handles.map(hexlify), inputProof: hexlify(inputProof) };
        },
      };
    },
    async publicDecrypt(handles) {
      const { clearValues, decryptionProof } = await instance.publicDecrypt(handles);
      return { clearValues, decryptionProof };
    },
  };
}
