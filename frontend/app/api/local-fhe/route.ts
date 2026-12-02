import { createRequire } from "node:module";
import { Contract, JsonRpcProvider, hexlify } from "ethers";
import { getAddress, isAddress, isHash, type Hex } from "viem";
import type { MockFhevmInstance } from "@fhevm/mock-utils";
import { addresses, isDeployed } from "@/lib/contracts";

const localRpc = "http://127.0.0.1:8545";
const requireFromNode = createRequire(import.meta.url);
const contracts = [addresses.lendingPool, addresses.cWETH, addresses.cUSDC];
const headers = { "Cache-Control": "no-store" };
let instance: Promise<MockFhevmInstance> | undefined;

async function connectMockRelayer() {
  const { MockFhevmInstance } = requireFromNode("@fhevm/mock-utils") as typeof import("@fhevm/mock-utils");
  const provider = new JsonRpcProvider(localRpc, 31337, { batchMaxCount: 1 });
  try {
    const metadata = await provider.send("fhevm_relayer_metadata", []);
    if (metadata.chainId !== 31337) throw new Error("Hardhat mock relayer is unavailable.");
    const readDomain = async (address: string) => {
      const verifier = new Contract(address, [
        "function eip712Domain() view returns (bytes1,string,string,uint256,address,bytes32,uint256[])",
      ], provider);
      return (await verifier.eip712Domain())[4];
    };
    const [decryption, inputVerification] = await Promise.all([
      readDomain(metadata.KMSVerifierAddress), readDomain(metadata.InputVerifierAddress),
    ]);
    return await MockFhevmInstance.create(provider, provider, {
      chainId: metadata.chainId,
      gatewayChainId: metadata.gatewayChainId,
      aclContractAddress: metadata.ACLAddress,
      kmsContractAddress: metadata.KMSVerifierAddress,
      inputVerifierContractAddress: metadata.InputVerifierAddress,
      verifyingContractAddressDecryption: decryption,
      verifyingContractAddressInputVerification: inputVerification,
    }, { inputVerifierProperties: {}, kmsVerifierProperties: {} });
  } catch (error) {
    provider.destroy();
    throw error;
  }
}

function reply(data: unknown, status = 200) {
  return new Response(JSON.stringify(data, (_, value) => typeof value === "bigint" ? value.toString() : value), {
    status, headers: { ...headers, "Content-Type": "application/json" },
  });
}

export async function POST(request: Request) {
  const host = request.headers.get("host") ?? "";
  if (!isDeployed || addresses.chainId !== 31337 ||
      !/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host) ||
      request.headers.get("origin") !== `http://${host}`) {
    return reply({ error: "The mock FHE relayer requires a local dashboard and deployment." }, 403);
  }

  try {
    const { operation, contract, account, amount, handles, signature, publicKey, startTimestamp } = await request.json();
    const validContract = typeof contract === "string" && isAddress(contract) &&
      contracts.some((address) => getAddress(address) === getAddress(contract));
    const validHandles = Array.isArray(handles) && handles.length >= 1 && handles.length <= 3 &&
      handles.every((handle) => typeof handle === "string" && isHash(handle));
    const validAccount = typeof account === "string" && isAddress(account);
    const validRequest = (
      operation === "encrypt" && validContract && validAccount &&
        typeof amount === "string" && /^\d{1,20}$/.test(amount)
    ) || (
      operation === "permit" && validContract
    ) || (
      operation === "private" && validContract && validAccount && validHandles &&
        typeof signature === "string" && /^0x[\da-f]{130}$/i.test(signature) &&
        typeof publicKey === "string" && /^(?:[\da-f]{2}){1,2048}$/i.test(publicKey) &&
        Number.isSafeInteger(startTimestamp)
    ) || (
      operation === "public" && validHandles && handles.length === 1
    );
    if (!validRequest) return reply({ error: "Invalid mock FHE request." }, 400);

    const sdk = await (instance ??= connectMockRelayer().catch((error: unknown) => {
      instance = undefined;
      throw error;
    }));
    if (operation === "encrypt") {
      const input = sdk.createEncryptedInput(contract, account);
      input.add64(BigInt(amount));
      const proof = await input.encrypt();
      return reply({ handle: hexlify(proof.handles[0]), inputProof: hexlify(proof.inputProof) });
    }
    if (operation === "permit") {
      const { publicKey } = sdk.generateKeypair();
      const startTimestamp = Math.floor(Date.now() / 1000);
      const typedData = sdk.createEIP712(publicKey, [contract], startTimestamp, 1);
      return reply({ publicKey, startTimestamp, typedData });
    }
    if (operation === "private") {
      const pairs = (handles as Hex[]).map((handle) => ({ handle, contractAddress: contract }));
      // The mock relayer returns clear values after verifying the wallet signature and ACL.
      return reply(await sdk.userDecrypt(pairs, "", publicKey, signature, [contract], account, startTimestamp, 1));
    }
    return reply(await sdk.publicDecrypt(handles));
  } catch (error) {
    return reply({ error: error instanceof Error ? error.message : "Mock FHE request failed." }, 422);
  }
}
