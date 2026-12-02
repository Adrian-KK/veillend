// wagmi v2 configuration. The dashboard targets a local Hardhat node (31337)
// first; Sepolia (11155111) is supported for the later deployment step.
import { createConfig, http } from "wagmi";
import { hardhat, sepolia } from "wagmi/chains";
import { injected } from "wagmi/connectors";

export const wagmiConfig = createConfig({
  chains: [hardhat, sepolia],
  connectors: [injected()],
  transports: {
    [hardhat.id]: http("http://127.0.0.1:8545"),
    [sepolia.id]: http("https://ethereum-sepolia-rpc.publicnode.com"),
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
