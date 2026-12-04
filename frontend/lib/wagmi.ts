// wagmi v2 configuration. The dashboard targets a local Hardhat node (31337)
// first; Sepolia (11155111) is supported for the later deployment step.
import { createConfig, http } from "wagmi";
import { hardhat, sepolia } from "wagmi/chains";
import { injected } from "wagmi/connectors";

// Single source of truth for the Sepolia RPC. Both the wagmi transport used for
// on-chain position reads and the Zama SDK's decrypt-side ACL precheck
// (see lib/fhevm.ts) must point at this same endpoint, so the handle reads and
// the persistAllowed precheck observe one consistent chain view.
export const SEPOLIA_RPC_URL = "https://ethereum-sepolia-rpc.publicnode.com";

export const wagmiConfig = createConfig({
  chains: [hardhat, sepolia],
  connectors: [injected()],
  transports: {
    [hardhat.id]: http("http://127.0.0.1:8545"),
    [sepolia.id]: http(SEPOLIA_RPC_URL),
  },
  ssr: true,
});

export const SUPPORTED_CHAINS: Record<number, string> = {
  [hardhat.id]: "Local 31337",
  [sepolia.id]: "Sepolia",
};

declare module "wagmi" {
  interface Register {
    config: typeof wagmiConfig;
  }
}
