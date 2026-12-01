// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {VaultFixture} from "./ArcadeVault.t.sol";

/// How much more a score can cost when it is mined than when it was simulated. The
/// relayer's gas head-room for submitScoreFor (crates/server/src/relayer.rs) must cover it.
contract ScoreGasTest is VaultFixture {
    function test_WorstCaseInsertCostsFarMoreThanAnEmptyBoardButFitsTheHeadRoom() public {
        // Simulated: a first score on an empty board.
        uint256 first = _play(alice);
        bytes memory signature = _signed(first, alice, 1);
        uint256 until = block.timestamp + 10 minutes;
        uint256 before = gasleft();
        vault.submitScoreFor(first, 1, until, signature);
        uint256 emptyBoard = before - gasleft();

        // Mined: the board is full and the new score goes to the top, shifting all ten.
        for (uint256 i = 0; i < 10; ++i) {
            address player = address(uint160(0x1000 + i));
            _fund(player, 10e6);
            _playAndScore(player, 100 + i);
        }
        address late = address(0x2000);
        _fund(late, 10e6);
        uint256 last = _play(late);
        signature = _signed(last, late, 1_000_000);
        before = gasleft();
        vault.submitScoreFor(last, 1_000_000, until, signature);
        uint256 fullBoard = before - gasleft();

        assertGt(fullBoard, emptyBoard * 13 / 10, "a 30% margin alone would not have been enough");
        assertLt(fullBoard, emptyBoard * 13 / 10 + 400_000, "the relayer's fixed head-room covers it");
        emit log_named_uint("empty board gas", emptyBoard);
        emit log_named_uint("full board gas", fullBoard);
    }
}
