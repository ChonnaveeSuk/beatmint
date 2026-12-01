// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Errors} from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";
import {ArcadeVault} from "../src/ArcadeVault.sol";
import {MockUSDT} from "../src/MockUSDT.sol";
import {VaultFixture} from "./ArcadeVault.t.sol";

/// Plays paid for and scored through a relayer: a guest with no gas coin signs, someone
/// else sends. Every test here is about what the sender must not be able to do.
contract RelayedPlayTest is VaultFixture {
    uint256 constant GUEST_KEY = 0x6E57;
    address guest = vm.addr(GUEST_KEY);
    address relayer = makeAddr("relayer");
    uint256 deadline;

    function setUp() public override {
        super.setUp();
        deadline = block.timestamp + 10 minutes;
        usdt.faucetTo(guest);
        _permit(GUEST_KEY, guest, type(uint256).max);
    }

    function _permit(uint256 key, address owner, uint256 amount) internal {
        bytes32 structHash = keccak256(
            abi.encode(
                keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)"),
                owner,
                address(vault),
                amount,
                usdt.nonces(owner),
                deadline
            )
        );
        (uint8 v, bytes32 r, bytes32 s) =
            vm.sign(key, keccak256(abi.encodePacked("\x19\x01", usdt.DOMAIN_SEPARATOR(), structHash)));
        vm.prank(relayer);
        usdt.permit(owner, address(vault), amount, deadline, v, r, s);
    }

    function _signPlay(uint256 key, ArcadeVault target, address player, uint256 level, uint256 nonce, uint256 until)
        internal
        view
        returns (bytes memory)
    {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, target.hashPlay(player, level, nonce, until));
        return abi.encodePacked(r, s, v);
    }

    function _guestIntent() internal view returns (bytes memory) {
        return _signPlay(GUEST_KEY, vault, guest, levelId, vault.playNonces(guest), deadline);
    }

    function _relayPlay() internal returns (uint256 playId) {
        bytes memory signature = _guestIntent();
        vm.prank(relayer);
        playId = vault.payToPlayFor(guest, levelId, deadline, signature);
    }

    // ---------------------------------------------------------------- paying

    function test_GuestWithNoGasPaysThroughRelayer() public {
        assertEq(guest.balance, 0);
        uint256 relayerBefore = usdt.balanceOf(relayer);

        vm.expectEmit(true, true, true, true);
        emit ArcadeVault.Played(1, levelId, guest, 0, 700_000, 300_000);
        uint256 playId = _relayPlay();

        (address player, uint64 level,, bool scored) = vault.plays(playId);
        assertEq(player, guest, "the play belongs to the guest, not the relayer");
        assertEq(level, levelId);
        assertFalse(scored);
        assertEq(usdt.balanceOf(guest), 100e6 - FEE, "the guest paid the fee");
        assertEq(usdt.balanceOf(relayer), relayerBefore, "the relayer paid nothing");
        assertEq(vault.withdrawable(creator), 700_000);
        assertEq(vault.playNonces(guest), 1);
    }

    function test_RevertWhen_SignatureIsForged() public {
        bytes memory forged = _signPlay(ATTACKER_KEY, vault, guest, levelId, 0, deadline);
        vm.prank(relayer);
        vm.expectRevert(ArcadeVault.BadSignature.selector);
        vault.payToPlayFor(guest, levelId, deadline, forged);
        assertEq(usdt.balanceOf(guest), 100e6);
    }

    function test_RevertWhen_SignatureIsReplayed() public {
        bytes memory signature = _guestIntent();
        vm.startPrank(relayer);
        vault.payToPlayFor(guest, levelId, deadline, signature);
        vm.expectRevert(ArcadeVault.BadSignature.selector);
        vault.payToPlayFor(guest, levelId, deadline, signature);
        vm.stopPrank();
        assertEq(usdt.balanceOf(guest), 100e6 - FEE, "charged once");
    }

    function test_RevertWhen_SignatureHasExpired() public {
        bytes memory signature = _guestIntent();
        vm.warp(deadline + 1);
        vm.prank(relayer);
        vm.expectRevert(ArcadeVault.SignatureExpired.selector);
        vault.payToPlayFor(guest, levelId, deadline, signature);
    }

    function test_RevertWhen_RelayerExtendsTheDeadline() public {
        bytes memory signature = _guestIntent();
        vm.warp(deadline + 1);
        vm.prank(relayer);
        vm.expectRevert(ArcadeVault.BadSignature.selector);
        vault.payToPlayFor(guest, levelId, deadline + 1 days, signature);
    }

    function test_RevertWhen_SignatureIsUsedToChargeSomeoneElse() public {
        // Alice has an allowance in place; the guest's signature must not spend her money.
        bytes memory signature = _guestIntent();
        vm.prank(relayer);
        vm.expectRevert(ArcadeVault.BadSignature.selector);
        vault.payToPlayFor(alice, levelId, deadline, signature);
        assertEq(usdt.balanceOf(alice), 100e6);
    }

    function test_RevertWhen_AttackerSignsForAVictimWithAllowance() public {
        bytes memory signature = _signPlay(ATTACKER_KEY, vault, alice, levelId, 0, deadline);
        vm.prank(vm.addr(ATTACKER_KEY));
        vm.expectRevert(ArcadeVault.BadSignature.selector);
        vault.payToPlayFor(alice, levelId, deadline, signature);
    }

    function test_RevertWhen_SignatureIsRedirectedToAnotherLevel() public {
        vm.prank(creator);
        uint256 other = levels.mint("https://beatmint.test/levels/2.json", keccak256("beatmap-2"));
        bytes memory signature = _guestIntent();
        vm.prank(relayer);
        vm.expectRevert(ArcadeVault.BadSignature.selector);
        vault.payToPlayFor(guest, other, deadline, signature);
    }

    function test_RevertWhen_SignatureIsForAnotherVault() public {
        ArcadeVault other = new ArcadeVault(IERC20(address(usdt)), levels, signer, FEE, MIN_ROUND, admin);
        bytes memory signature = _signPlay(GUEST_KEY, other, guest, levelId, 0, deadline);
        vm.prank(relayer);
        vm.expectRevert(ArcadeVault.BadSignature.selector);
        vault.payToPlayFor(guest, levelId, deadline, signature);
    }

    function test_RevertWhen_SignatureIsForAnotherChain() public {
        bytes memory signature = _guestIntent();
        vm.chainId(block.chainid + 1);
        vm.prank(relayer);
        vm.expectRevert(ArcadeVault.BadSignature.selector);
        vault.payToPlayFor(guest, levelId, deadline, signature);
    }

    function test_RevertWhen_SignatureIsMalformed() public {
        vm.startPrank(relayer);
        vm.expectRevert(ArcadeVault.BadSignature.selector);
        vault.payToPlayFor(guest, levelId, deadline, hex"");
        vm.expectRevert(ArcadeVault.BadSignature.selector);
        vault.payToPlayFor(guest, levelId, deadline, new bytes(65));
        vm.stopPrank();
    }

    function test_RevertWhen_PlayerIsZeroAddress() public {
        vm.prank(relayer);
        vm.expectRevert(ArcadeVault.BadSignature.selector);
        vault.payToPlayFor(address(0), levelId, deadline, new bytes(65));
    }

    function test_RevertWhen_GuestGaveNoAllowance() public {
        uint256 key = 0xF00D;
        address stranger = vm.addr(key);
        usdt.faucetTo(stranger);
        bytes memory signature = _signPlay(key, vault, stranger, levelId, 0, deadline);
        vm.prank(relayer);
        vm.expectRevert(
            abi.encodeWithSelector(IERC20Errors.ERC20InsufficientAllowance.selector, address(vault), 0, FEE)
        );
        vault.payToPlayFor(stranger, levelId, deadline, signature);
    }

    function test_RevertWhen_LevelDoesNotExist() public {
        bytes memory signature = _signPlay(GUEST_KEY, vault, guest, 999, 0, deadline);
        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(ArcadeVault.UnknownLevel.selector, 999));
        vault.payToPlayFor(guest, 999, deadline, signature);
    }

    function test_AFailedRelayDoesNotBurnTheNonce() public {
        bytes memory signature = _signPlay(GUEST_KEY, vault, guest, 999, 0, deadline);
        vm.prank(relayer);
        vm.expectRevert();
        vault.payToPlayFor(guest, 999, deadline, signature);
        assertEq(vault.playNonces(guest), 0);
        _relayPlay();
    }

    function test_EachPlayNeedsAFreshSignature() public {
        uint256 first = _relayPlay();
        uint256 second = _relayPlay();
        assertEq(second, first + 1);
        assertEq(vault.playNonces(guest), 2);
        assertEq(usdt.balanceOf(guest), 100e6 - 2 * FEE);
    }

    function test_DirectPayStillWorksAndDoesNotTouchNonces() public {
        _play(alice);
        assertEq(vault.playNonces(alice), 0);
    }

    function testFuzz_OnlyTheNamedPlayersKeyWorks(uint256 key, uint256 nonce) public {
        key = bound(key, 1, 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364140);
        vm.assume(vm.addr(key) != guest);
        nonce = bound(nonce, 0, 5);
        bytes memory signature = _signPlay(key, vault, guest, levelId, nonce, deadline);
        vm.prank(relayer);
        vm.expectRevert(ArcadeVault.BadSignature.selector);
        vault.payToPlayFor(guest, levelId, deadline, signature);
    }

    // ---------------------------------------------------------------- scoring

    function test_RelayerSubmitsScoreAndTheGuestGetsIt() public {
        uint256 playId = _relayPlay();
        bytes memory signature = _signed(playId, guest, 5000);
        vm.prank(relayer);
        vault.submitScoreFor(playId, 5000, block.timestamp + 10 minutes, signature);

        ArcadeVault.Entry[] memory board = vault.leaderboard(levelId, 0);
        assertEq(board.length, 1);
        assertEq(board[0].player, guest, "the score is the guest's, not the relayer's");
        assertEq(board[0].score, 5000);
    }

    function test_RevertWhen_RelayerChangesTheScore() public {
        uint256 playId = _relayPlay();
        bytes memory signature = _signed(playId, guest, 5000);
        vm.prank(relayer);
        vm.expectRevert(ArcadeVault.BadSignature.selector);
        vault.submitScoreFor(playId, 999_999, block.timestamp + 10 minutes, signature);
    }

    function test_RevertWhen_RelayedScoreIsNotFromTheScoreSigner() public {
        uint256 playId = _relayPlay();
        bytes memory forged = _sign(ATTACKER_KEY, vault, playId, guest, levelId, 999_999, block.timestamp + 10 minutes);
        vm.prank(relayer);
        vm.expectRevert(ArcadeVault.BadSignature.selector);
        vault.submitScoreFor(playId, 999_999, block.timestamp + 10 minutes, forged);
    }

    function test_RevertWhen_RelayedScoreIsSubmittedTwice() public {
        uint256 playId = _relayPlay();
        bytes memory signature = _signed(playId, guest, 5000);
        vm.startPrank(relayer);
        vault.submitScoreFor(playId, 5000, block.timestamp + 10 minutes, signature);
        vm.expectRevert(ArcadeVault.ScoreAlreadySubmitted.selector);
        vault.submitScoreFor(playId, 5000, block.timestamp + 10 minutes, signature);
        vm.stopPrank();
    }

    function test_RevertWhen_ScoreSignedForOnePlayIsRelayedForAnother() public {
        uint256 first = _relayPlay();
        uint256 second = _relayPlay();
        bytes memory signature = _signed(first, guest, 5000);
        vm.prank(relayer);
        vm.expectRevert(ArcadeVault.BadSignature.selector);
        vault.submitScoreFor(second, 5000, block.timestamp + 10 minutes, signature);
    }

    function test_RevertWhen_RelayedScoreHasExpired() public {
        uint256 playId = _relayPlay();
        uint256 until = block.timestamp + 10 minutes;
        bytes memory signature = _signed(playId, guest, 5000);
        vm.warp(until + 1);
        vm.prank(relayer);
        vm.expectRevert(ArcadeVault.SignatureExpired.selector);
        vault.submitScoreFor(playId, 5000, until, signature);
    }

    function test_RevertWhen_RelayedPlayDoesNotExist() public {
        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(ArcadeVault.UnknownPlay.selector, 42));
        vault.submitScoreFor(42, 1, block.timestamp + 10 minutes, new bytes(65));
    }

    function test_GuestCanWinAndClaimOnlyThemselves() public {
        uint256 playId = _relayPlay();
        bytes memory signature = _signed(playId, guest, 5000);
        vm.prank(relayer);
        vault.submitScoreFor(playId, 5000, block.timestamp + 10 minutes, signature);
        vm.warp(block.timestamp + MIN_ROUND);
        vm.prank(creator);
        vault.closeRound(levelId);

        vm.prank(relayer);
        vm.expectRevert(ArcadeVault.NotWinner.selector);
        vault.claimPrize(levelId, 0);

        // Relayed, the prize goes to the guest and nothing to the sender.
        uint256 before = usdt.balanceOf(guest);
        vm.prank(relayer);
        vault.claimPrizeFor(levelId, 0);
        assertEq(usdt.balanceOf(guest), before + 300_000);
        assertEq(usdt.balanceOf(relayer), 0);

        vm.prank(relayer);
        vm.expectRevert(ArcadeVault.PrizeAlreadyClaimed.selector);
        vault.claimPrizeFor(levelId, 0);
        vm.prank(guest);
        vm.expectRevert(ArcadeVault.PrizeAlreadyClaimed.selector);
        vault.claimPrize(levelId, 0);
    }

    function test_RevertWhen_RelayedClaimHasNoWinnerOrOpenRound() public {
        vm.expectRevert(ArcadeVault.RoundNotClosed.selector);
        vault.claimPrizeFor(levelId, 0);

        // A round closed with no scores has no winner; its pool moved to the next round.
        _relayPlay();
        vm.warp(block.timestamp + MIN_ROUND);
        vm.prank(creator);
        vault.closeRound(levelId);
        vm.expectRevert(ArcadeVault.NotWinner.selector);
        vault.claimPrizeFor(levelId, 0);
        assertEq(usdt.balanceOf(address(vault)), FEE);
    }
}

contract MockUSDTRelayTest is VaultFixture {
    function test_FaucetToFundsTheRecipientOncePerHour() public {
        address guest = makeAddr("guest");
        vm.prank(alice);
        usdt.faucetTo(guest);
        assertEq(usdt.balanceOf(guest), 100e6);
        assertEq(usdt.balanceOf(alice), 100e6, "the sender gets nothing");

        uint256 availableAt = block.timestamp + 1 hours;
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(MockUSDT.FaucetCooldown.selector, availableAt));
        usdt.faucetTo(guest);

        // The cooldown is the recipient's: it also blocks their own faucet call.
        vm.prank(guest);
        vm.expectRevert(abi.encodeWithSelector(MockUSDT.FaucetCooldown.selector, availableAt));
        usdt.faucet();

        vm.warp(availableAt);
        usdt.faucetTo(guest);
        assertEq(usdt.balanceOf(guest), 200e6);
    }

    function test_PermitSignedBySomeoneElseIsRejected() public {
        address guest = makeAddr("guest2");
        bytes32 structHash = keccak256(
            abi.encode(
                keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)"),
                guest,
                address(vault),
                type(uint256).max,
                0,
                block.timestamp + 1
            )
        );
        (uint8 v, bytes32 r, bytes32 s) =
            vm.sign(ATTACKER_KEY, keccak256(abi.encodePacked("\x19\x01", usdt.DOMAIN_SEPARATOR(), structHash)));
        vm.expectRevert();
        usdt.permit(guest, address(vault), type(uint256).max, block.timestamp + 1, v, r, s);
        assertEq(usdt.allowance(guest, address(vault)), 0);
    }
}
