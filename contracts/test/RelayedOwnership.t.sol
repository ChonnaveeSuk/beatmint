// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ArcadeVault} from "../src/ArcadeVault.sol";
import {VaultFixture} from "./ArcadeVault.t.sol";

/// Relayed calls carry no player signature for scores and prizes (docs/DECISIONS.md), so
/// these tests pin down what makes that safe: money and scores follow the address stored
/// with the play, never the address that sent the transaction.
contract RelayedOwnershipTest is VaultFixture {
    uint256 constant GUEST_KEY = 0x60E57;
    address guest = vm.addr(GUEST_KEY);
    address relayer = makeAddr("relayer");

    function setUp() public override {
        super.setUp();
        deal(address(usdt), guest, 100e6);
        vm.prank(guest);
        usdt.approve(address(vault), type(uint256).max);
    }

    function _relayPlay(address sender) internal returns (uint256 playId) {
        uint256 until = block.timestamp + 10 minutes;
        (uint8 v, bytes32 r, bytes32 s) =
            vm.sign(GUEST_KEY, vault.hashPlay(guest, levelId, vault.playNonces(guest), until));
        vm.prank(sender);
        playId = vault.payToPlayFor(guest, levelId, until, abi.encodePacked(r, s, v));
    }

    function _relayScore(address sender, uint256 playId, uint256 score) internal {
        bytes memory signature = _signed(playId, guest, score);
        vm.prank(sender);
        vault.submitScoreFor(playId, score, block.timestamp + 10 minutes, signature);
    }

    /// The sender is excluded when it is itself a party to the level's money.
    function _isBystander(address sender) internal view returns (bool) {
        return sender != guest && sender != creator && sender != address(vault) && sender != address(0);
    }

    function test_AWealthyRelayerWithAllowanceIsNeverCharged() public {
        // The worst case for a relayer: it holds USDT and has approved the vault.
        _fund(relayer, 50e6);

        uint256 playId = _relayPlay(relayer);

        (address player,,,) = vault.plays(playId);
        assertEq(player, guest, "the play is recorded for the signer of the intent");
        assertEq(usdt.balanceOf(relayer), 50e6, "the sender's USDT is untouched");
        assertEq(usdt.balanceOf(guest), 100e6 - FEE, "the fee came from the player");
        assertEq(vault.withdrawable(relayer), 0);
        assertEq(vault.playNonces(relayer), 0, "the sender's nonce is not the one used up");
    }

    function testFuzz_ScoreGoesToThePlayerWhoeverSendsIt(address sender, uint256 score) public {
        vm.assume(_isBystander(sender));
        score = bound(score, 1, type(uint128).max);
        uint256 playId = _relayPlay(relayer);
        uint256 senderBefore = usdt.balanceOf(sender);

        vm.expectEmit(true, true, true, true);
        emit ArcadeVault.ScoreSubmitted(playId, levelId, guest, 0, score);
        _relayScore(sender, playId, score);

        ArcadeVault.Entry[] memory board = vault.leaderboard(levelId, 0);
        assertEq(board.length, 1, "one entry: the player's");
        assertEq(board[0].player, guest);
        assertEq(board[0].score, score);
        assertEq(usdt.balanceOf(sender), senderBefore, "sending a score moves no money to the sender");
    }

    function test_RevertWhen_ScoreIsSignedForTheSenderInsteadOfThePlayer() public {
        uint256 playId = _relayPlay(relayer);
        // A score-server signature naming the relayer as the player does not fit this play.
        bytes memory signature = _signed(playId, relayer, 9000);
        vm.prank(relayer);
        vm.expectRevert(ArcadeVault.BadSignature.selector);
        vault.submitScoreFor(playId, 9000, block.timestamp + 10 minutes, signature);
        assertEq(vault.leaderboard(levelId, 0).length, 0);
    }

    function testFuzz_PrizeGoesToTheWinnerWhoeverSendsTheClaim(address sender) public {
        vm.assume(_isBystander(sender));
        uint256 playId = _relayPlay(relayer);
        _relayScore(relayer, playId, 5000);
        _closeRound();

        uint256 pool = vault.roundInfo(levelId, 0).pool;
        assertEq(pool, 300_000);
        uint256 guestBefore = usdt.balanceOf(guest);
        uint256 senderBefore = usdt.balanceOf(sender);

        vm.expectEmit(true, true, true, true);
        emit ArcadeVault.PrizeClaimed(levelId, 0, guest, pool);
        vm.prank(sender);
        vault.claimPrizeFor(levelId, 0);

        assertEq(usdt.balanceOf(guest), guestBefore + pool, "the winner got the whole pool");
        assertEq(usdt.balanceOf(sender), senderBefore, "the sender got nothing");
        assertEq(vault.withdrawable(sender), 0);
    }

    function test_TheWinnerIsThePlayerWithTheBestScoreNotTheLastSender() public {
        // Alice plays directly and scores lower; the guest's higher score arrives through the relayer.
        _playAndScore(alice, 4000);
        uint256 playId = _relayPlay(relayer);
        _relayScore(relayer, playId, 6000);
        _closeRound();

        assertEq(vault.roundInfo(levelId, 0).winner, guest);
        uint256 guestBefore = usdt.balanceOf(guest);
        uint256 aliceBefore = usdt.balanceOf(alice);
        vm.prank(alice);
        vault.claimPrizeFor(levelId, 0);
        assertEq(usdt.balanceOf(guest), guestBefore + 600_000, "both plays' pool shares go to the guest");
        assertEq(usdt.balanceOf(alice), aliceBefore, "the losing player who sent the claim got nothing");
    }

    function test_EveryUsdtOfARelayedGameIsAccountedForAndNoneReachesTheRelayer() public {
        uint256 supplyHeld = usdt.balanceOf(guest) + usdt.balanceOf(address(vault)) + usdt.balanceOf(creator);

        for (uint256 i = 0; i < 3; i++) {
            uint256 playId = _relayPlay(relayer);
            _relayScore(relayer, playId, 1000 * (i + 1));
        }
        _closeRound();
        vm.prank(relayer);
        vault.claimPrizeFor(levelId, 0);
        vm.prank(creator);
        vault.withdraw();

        assertEq(usdt.balanceOf(relayer), 0, "the relayer never holds USDT");
        assertEq(vault.withdrawable(relayer), 0);
        assertEq(usdt.balanceOf(creator), 3 * 700_000, "70% of three fees to the creator");
        assertEq(usdt.balanceOf(guest), 100e6 - 3 * FEE + 3 * 300_000, "the guest paid three fees and won the pool");
        assertEq(usdt.balanceOf(address(vault)), 0, "nothing is left behind");
        assertEq(usdt.balanceOf(guest) + usdt.balanceOf(creator), supplyHeld, "no USDT appeared or vanished");
    }

    function test_RevertWhen_RelayerTriesToWithdrawOrClaimForItself() public {
        uint256 playId = _relayPlay(relayer);
        _relayScore(relayer, playId, 5000);
        _closeRound();

        vm.startPrank(relayer);
        vm.expectRevert(ArcadeVault.NothingToWithdraw.selector);
        vault.withdraw();
        vm.expectRevert(ArcadeVault.NotWinner.selector);
        vault.claimPrize(levelId, 0);
        vm.stopPrank();
    }
}
