// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MockUSDT} from "../src/MockUSDT.sol";
import {LevelNFT} from "../src/LevelNFT.sol";
import {ArcadeVault} from "../src/ArcadeVault.sol";

/// @notice Deploys BeatMint contracts. Any of MOCK_USDT_ADDRESS, LEVEL_NFT_ADDRESS and
///         ARCADE_VAULT_ADDRESS that is already set is reused instead of deployed again.
///         The vault's owner is the deployer; its score signer is the address of
///         SCORE_SIGNER_PRIVATE_KEY (the key the server signs scores with).
///         With VAULT_RELAYER set, a newly deployed vault lets that address pay play fees
///         for guests (`playFor`).
contract Deploy is Script {
    function run() external {
        uint256 deployerKey = vm.envUint("DEPLOYER_PRIVATE_KEY");
        address scoreSigner = vm.addr(vm.envUint("SCORE_SIGNER_PRIVATE_KEY"));
        address usdt = vm.envOr("MOCK_USDT_ADDRESS", address(0));
        address levels = vm.envOr("LEVEL_NFT_ADDRESS", address(0));
        address vault = vm.envOr("ARCADE_VAULT_ADDRESS", address(0));
        // 1 USDT per play; a round can be closed 60 seconds after its first play
        // (short on purpose, for the demo). Both are fixed at deploy time.
        uint256 playFee = vm.envOr("PLAY_FEE", uint256(1e6));
        uint256 minRoundDuration = vm.envOr("MIN_ROUND_DURATION", uint256(60));
        address relayer = vm.envOr("VAULT_RELAYER", address(0));

        vm.startBroadcast(deployerKey);
        if (usdt == address(0)) usdt = address(new MockUSDT());
        if (levels == address(0)) levels = address(new LevelNFT());
        if (vault == address(0)) {
            vault = address(
                new ArcadeVault(
                    IERC20(usdt), LevelNFT(levels), scoreSigner, playFee, minRoundDuration, vm.addr(deployerKey)
                )
            );
            if (relayer != address(0)) ArcadeVault(vault).setRelayer(relayer);
        }
        vm.stopBroadcast();

        console.log("MOCK_USDT_ADDRESS=%s", usdt);
        console.log("LEVEL_NFT_ADDRESS=%s", levels);
        console.log("ARCADE_VAULT_ADDRESS=%s", vault);
        console.log("score signer: %s", scoreSigner);
        console.log("vault relayer (set when a new vault is deployed): %s", relayer);
    }
}
