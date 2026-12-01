// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";

/// @notice Testnet stand-in for USDT (6 decimals). Anyone can mint from the faucet.
///         It has `permit`, so a wallet with no gas coin can still approve a spender by
///         signing a message that someone else sends.
contract MockUSDT is ERC20, ERC20Permit {
    uint256 public constant FAUCET_AMOUNT = 100e6;
    uint256 public constant FAUCET_COOLDOWN = 1 hours;

    mapping(address => uint256) public nextFaucetAt;

    error FaucetCooldown(uint256 availableAt);

    constructor() ERC20("Mock USDT", "USDT") ERC20Permit("Mock USDT") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    /// @notice Mint 100 USDT to the caller, at most once per hour.
    function faucet() external {
        _faucet(msg.sender);
    }

    /// @notice Mint 100 USDT to `to`, at most once per hour per recipient. Lets a relayer
    ///         fund a wallet that cannot pay for its own transaction.
    function faucetTo(address to) external {
        _faucet(to);
    }

    function _faucet(address to) private {
        uint256 availableAt = nextFaucetAt[to];
        if (block.timestamp < availableAt) revert FaucetCooldown(availableAt);
        nextFaucetAt[to] = block.timestamp + FAUCET_COOLDOWN;
        _mint(to, FAUCET_AMOUNT);
    }
}
