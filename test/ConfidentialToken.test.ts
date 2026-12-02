import { FhevmType } from "@fhevm/mock-utils";
import type { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { expect } from "chai";
import { ethers, fhevm } from "hardhat";
import {
  ConfidentialToken__factory,
  MockERC20__factory,
  type ConfidentialToken,
} from "../typechain-types";

describe("ConfidentialToken (ERC-7984 wrapper)", function () {
  async function deployFixture() {
    const [deployer, alice, bob] = await ethers.getSigners();

    const MockERC20 = new MockERC20__factory(deployer);
    const weth = await MockERC20.deploy("Wrapped Ether", "WETH", 18);
    const usdc = await MockERC20.deploy("USD Coin", "USDC", 6);

    const ConfidentialToken = new ConfidentialToken__factory(deployer);
    const cWETH = await ConfidentialToken.deploy(await weth.getAddress(), "Confidential WETH", "cWETH");
    const cUSDC = await ConfidentialToken.deploy(await usdc.getAddress(), "Confidential USDC", "cUSDC");

    await weth.mint(alice.address, ethers.parseEther("10"));
    await usdc.mint(alice.address, 1_000_000_000n); // 1000 USDC (6 decimals)
    await weth.mint(bob.address, ethers.parseEther("5"));

    return { deployer, alice, bob, weth, usdc, cWETH, cUSDC };
  }

  async function decryptBalance(token: ConfidentialToken, signer: HardhatEthersSigner) {
    const handle = await token.confidentialBalanceOf(signer.address);
    return fhevm.userDecryptEuint(FhevmType.euint64, handle, await token.getAddress(), signer);
  }

  it("wraps WETH 1:1 into a 6-decimal confidential balance", async function () {
    const { alice, weth, cWETH } = await deployFixture();
    expect(await cWETH.decimals()).to.equal(6);
    expect(await cWETH.rate()).to.equal(10n ** 12n);
    expect(await cWETH.underlying()).to.equal(await weth.getAddress());

    await weth.connect(alice).approve(await cWETH.getAddress(), ethers.parseEther("1"));
    await cWETH.connect(alice).wrap(alice.address, ethers.parseEther("1"));

    expect(await decryptBalance(cWETH, alice)).to.equal(1_000_000n);
    expect(await weth.balanceOf(alice.address)).to.equal(ethers.parseEther("9"));
  });

  it("wraps USDC 1:1 (6-decimal underlying, rate 1)", async function () {
    const { alice, usdc, cUSDC } = await deployFixture();
    expect(await cUSDC.decimals()).to.equal(6);
    expect(await cUSDC.rate()).to.equal(1n);

    await usdc.connect(alice).approve(await cUSDC.getAddress(), 100_000_000n);
    await cUSDC.connect(alice).wrap(alice.address, 100_000_000n);

    expect(await decryptBalance(cUSDC, alice)).to.equal(100_000_000n);
    expect(await usdc.balanceOf(alice.address)).to.equal(900_000_000n);
  });

  it("rounds WETH deposits down to the nearest 6-decimal unit", async function () {
    const { alice, weth, cWETH } = await deployFixture();
    const amount = 10n ** 12n + 1n; // 0.000001 WETH + 1 wei
    await weth.connect(alice).approve(await cWETH.getAddress(), amount);
    await cWETH.connect(alice).wrap(alice.address, amount);

    expect(await decryptBalance(cWETH, alice)).to.equal(1n);
    // Only the rounded amount left Alice's wallet; the 1 wei dust stays with her.
    expect(await weth.balanceOf(alice.address)).to.equal(ethers.parseEther("10") - 10n ** 12n);
  });

  it("ciphertext balance is not readable as plaintext, and only the owner can decrypt it", async function () {
    const { alice, bob, weth, cWETH } = await deployFixture();
    await weth.connect(alice).approve(await cWETH.getAddress(), ethers.parseEther("1"));
    await cWETH.connect(alice).wrap(alice.address, ethers.parseEther("1"));

    const handle = await cWETH.confidentialBalanceOf(alice.address);
    expect(handle).to.not.equal(ethers.ZeroHash);
    // The handle is a versioned FHE ciphertext handle, not the plaintext value.
    expect(handle).to.not.equal(ethers.zeroPadValue(ethers.toBeHex(1_000_000n), 32));
    expect(await decryptBalance(cWETH, alice)).to.equal(1_000_000n);

    // Bob has no FHE permission on Alice's balance handle, so his decrypt must fail.
    await expect(
      fhevm.userDecryptEuint(FhevmType.euint64, handle, await cWETH.getAddress(), bob),
    ).to.be.rejected;
  });

  it("unwraps back to the underlying token (two-phase public decryption)", async function () {
    const { alice, weth, cWETH } = await deployFixture();
    const cWethAddress = await cWETH.getAddress();
    await weth.connect(alice).approve(await cWETH.getAddress(), ethers.parseEther("1"));
    await cWETH.connect(alice).wrap(alice.address, ethers.parseEther("1"));

    // Encrypt the unwrap amount (1_000_000 confidential units = 1 WETH).
    const input = fhevm.createEncryptedInput(cWethAddress, alice.address);
    input.add64(1_000_000n);
    const encrypted = await input.encrypt();

    const tx = await cWETH
      .connect(alice)
      ["unwrap(address,address,bytes32,bytes)"](
        alice.address,
        alice.address,
        encrypted.handles[0],
        encrypted.inputProof,
      );
    const receipt = await tx.wait();
    const requested = receipt!.logs
      .map((log) => {
        try {
          return cWETH.interface.parseLog(log);
        } catch {
          return null;
        }
      })
      .find((parsed) => parsed && parsed.name === "UnwrapRequested");
    const requestId = requested!.args.unwrapRequestId as string;

    const decrypted = await fhevm.publicDecrypt([requestId]);
    const clearAmount = BigInt(decrypted.clearValues[requestId as `0x${string}`] as unknown as string);
    expect(clearAmount).to.equal(1_000_000n);

    await cWETH.connect(alice).finalizeUnwrap(requestId, clearAmount, decrypted.decryptionProof);

    expect(await weth.balanceOf(alice.address)).to.equal(ethers.parseEther("10"));
    expect(await decryptBalance(cWETH, alice)).to.equal(0n);
  });

  it("wrap without an ERC20 approval reverts", async function () {
    const { bob, weth, cWETH } = await deployFixture();
    await expect(cWETH.connect(bob).wrap(bob.address, ethers.parseEther("1"))).to.be.revertedWithCustomError(
      weth,
      "ERC20InsufficientAllowance",
    );
  });

  it("nobody can unwrap someone else's funds", async function () {
    const { alice, bob, weth, cWETH } = await deployFixture();
    const cWethAddress = await cWETH.getAddress();
    await weth.connect(alice).approve(await cWETH.getAddress(), ethers.parseEther("1"));
    await cWETH.connect(alice).wrap(alice.address, ethers.parseEther("1"));

    const input = fhevm.createEncryptedInput(cWethAddress, bob.address);
    input.add64(1_000_000n);
    const encrypted = await input.encrypt();

    await expect(
      cWETH
        .connect(bob)
        ["unwrap(address,address,bytes32,bytes)"](
          alice.address,
          bob.address,
          encrypted.handles[0],
          encrypted.inputProof,
        ),
    ).to.be.revertedWithCustomError(cWETH, "ERC7984UnauthorizedSpender");
  });
});
