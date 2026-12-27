// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "../../contracts/PummelSettlement.sol";

/// @dev Minimal cheatcode interface so the tests do not depend on forge-std.
interface Vm {
    function prank(address msgSender) external;
    function deal(address who, uint256 newBalance) external;
    function expectRevert(bytes4 revertData) external;
    function expectRevert(bytes calldata revertData) external;
    function warp(uint256 newTimestamp) external;
    function chainId(uint256 newChainId) external;
    function addr(uint256 privateKey) external returns (address);
    function sign(uint256 privateKey, bytes32 digest) external returns (uint8 v, bytes32 r, bytes32 s);
    function recordLogs() external;
    struct Log { bytes32[] topics; bytes data; address emitter; }
    function getRecordedLogs() external returns (Log[] memory);
}

contract RejectingReceiver {
    receive() external payable {
        revert("reject");
    }

    function callWithdraw(PummelSettlement target) external {
        target.withdraw();
    }
}

/// @notice Foundry tests for PummelSettlement (spec: docs/evm-l2-settlement.md).
///         Points-escrow mode: the contract holds no ETH and escrows internal point balances.
///         Run: forge test --match-path "test/foundry/*" -vvv
contract PummelSettlementTest {
    Vm internal constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    uint256 internal constant SECP256K1N =
        0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;

    address internal constant OWNER = address(0xA11CE);
    address internal constant ARBITER = address(0xB0B);
    address internal constant TREASURY = address(0x7EA5);
    address internal constant HOST = address(0x1111);
    address internal constant PLAYER1 = address(0x2222);
    address internal constant PLAYER2 = address(0x5555);
    address internal constant CHALLENGER = address(0x3333);
    address internal constant RELAYER = address(0x4444);

    uint256 internal constant VK0 = 0xA001;
    uint256 internal constant VK1 = 0xA002;
    uint256 internal constant VK2 = 0xA003;
    uint256 internal constant VK3 = 0xA004;

    uint128 internal constant REWARD_BUDGET = 3e16; // points (demo magnitude)
    uint128 internal constant STAKE = 1e16; // per human seat; two seats => PRIZE
    uint128 internal constant PRIZE = 2e16; // == playerPool for a two-human session
    uint128 internal constant FEE_CREATE = 10;
    uint128 internal constant FEE_JOIN = 5;
    uint128 internal constant SMALL_STAKE = 1000;
    uint128 internal constant SMALL_RB = 400;
    uint128 internal constant SMALL_FC = 10;
    uint128 internal constant SMALL_FJ = 7;
    uint256 internal constant BOND = 1e16; // points
    uint256 internal constant HOST_MINT = 100e18;
    uint256 internal constant PLAYER1_MINT = 10e18;
    uint256 internal constant CHALLENGER_MINT = 10e18;
    uint32 internal constant WINDOW = 3600;

    bytes16 internal constant SID = bytes16(keccak256("session-1"));

    error AssertFailed();

    PummelSettlement internal app;
    address[4] internal VAL;

    function setUp() public {
        VAL[0] = vm.addr(VK0);
        VAL[1] = vm.addr(VK1);
        VAL[2] = vm.addr(VK2);
        VAL[3] = vm.addr(VK3);

        vm.warp(1_700_000_000);

        app = new PummelSettlement(OWNER, ARBITER, TREASURY);
        vm.prank(OWNER);
        app.setValidators(VAL);
        vm.prank(OWNER);
        app.mintPoints(HOST, HOST_MINT);
        vm.prank(OWNER);
        app.mintPoints(PLAYER1, PLAYER1_MINT);
        vm.prank(OWNER);
        app.mintPoints(PLAYER2, PLAYER1_MINT);
        vm.prank(OWNER);
        app.mintPoints(CHALLENGER, CHALLENGER_MINT);
    }

    // ------------------------------------------------------------------
    // Helpers
    // ------------------------------------------------------------------

    function _eq(uint256 a, uint256 b) internal pure {
        if (a != b) revert AssertFailed();
    }

    function _eq(uint256 a, uint256 b, string memory _note) internal pure {
        if (a != b) revert AssertFailed();
    }

    function _ok(bool cond) internal pure {
        if (!cond) revert AssertFailed();
    }

    function _state(bytes16 sid) internal view returns (uint8) {
        return uint8(app.getSession(sid).state);
    }

    function _totalCredit() internal view returns (uint256 total) {
        total += app.credit(VAL[0]) + app.credit(VAL[1]) + app.credit(VAL[2]) + app.credit(VAL[3]);
        total += app.credit(TREASURY) + app.credit(HOST) + app.credit(PLAYER1) + app.credit(PLAYER2);
        total += app.credit(CHALLENGER);
    }

    function _seats2(address second) internal pure returns (address[8] memory seats) {
        seats[0] = HOST;
        seats[1] = second;
    }

    function _seats3(address second, address third) internal pure returns (address[8] memory seats) {
        seats[0] = HOST;
        seats[1] = second;
        seats[2] = third;
    }

    /// @dev Legacy v3-shaped helper mapped to v4: host + player1 seats with per-seat stake
    ///      equal to half the old pool `prize` (so two joined seats produce the same PRIZE).
    function _open(
        bytes16 sid,
        address p1,
        uint32 deadline,
        uint128 rb,
        uint128 prize,
        uint128 fc,
        uint128 fj
    ) internal {
        address[8] memory seats = _seats2(p1);
        uint128 stake = prize / 2;
        vm.prank(HOST);
        app.open(sid, seats, rb, stake, fc, fj, deadline, keccak256("rules"), keccak256("genesis"));
    }

    function _openDefault() internal returns (bytes16 sid) {
        sid = SID;
        _open(sid, PLAYER1, uint32(block.timestamp + 1 hours), REWARD_BUDGET, PRIZE, FEE_CREATE, FEE_JOIN);
    }

    function _joinDefault(bytes16 sid) internal {
        vm.prank(PLAYER1);
        app.join(sid);
    }

    function _defaultSettlement(bytes16 sid, uint128 playerPool)
        internal
        pure
        returns (PummelSettlement.Settlement memory s)
    {
        s.sessionId = sid;
        s.lastEpoch = 120;
        s.lastBlockHash = keccak256("last-block");
        s.stateRoot = keccak256("state-root");
        s.headerRoot = keccak256("header-root");
        s.rewards[0] = 1e16;
        s.rewards[1] = 1e16;
        s.rewards[2] = 5e15;
        s.rewards[3] = 0;
        s.prize = playerPool;
        s.totalFee = uint128(uint256(FEE_CREATE) + uint256(FEE_JOIN));
        s.winner = 1;
        s.result = 0;
    }

    function _defaultSettlement(bytes16 sid)
        internal
        pure
        returns (PummelSettlement.Settlement memory s)
    {
        return _defaultSettlement(sid, PRIZE);
    }

    function _sign(uint256 pk, bytes32 digest) internal returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    function _sigs3(bytes32 digest) internal returns (bytes[] memory sigs) {
        sigs = new bytes[](3);
        sigs[0] = _sign(VK0, digest);
        sigs[1] = _sign(VK1, digest);
        sigs[2] = _sign(VK2, digest);
    }

    function _sigs4(bytes32 digest) internal returns (bytes[] memory sigs) {
        sigs = new bytes[](4);
        sigs[0] = _sign(VK0, digest);
        sigs[1] = _sign(VK1, digest);
        sigs[2] = _sign(VK2, digest);
        sigs[3] = _sign(VK3, digest);
    }

    function _pendingSetup()
        internal
        returns (bytes16 sid, PummelSettlement.Settlement memory st)
    {
        vm.prank(OWNER);
        app.setChallengeConfig(WINDOW, BOND);
        sid = _openDefault();
        _joinDefault(sid);
        st = _defaultSettlement(sid);
        bytes32 digest = app.settlementDigest(st);
        bytes[] memory sigs = _sigs3(digest);
        vm.prank(RELAYER);
        app.settle(sid, st, sigs);
    }

    function _disputedSetup()
        internal
        returns (bytes16 sid, PummelSettlement.Settlement memory st)
    {
        (sid, st) = _pendingSetup();
        vm.prank(CHALLENGER);
        app.challenge(sid, keccak256("evidence"));
    }

    // ------------------------------------------------------------------
    // Happy path
    // ------------------------------------------------------------------

    function testHappyPathSettleAndWithdraw() public {
        bytes16 sid = _openDefault();
        _joinDefault(sid);
        _eq(
            app.escrowOf(sid),
            uint256(REWARD_BUDGET) + uint256(PRIZE) + uint256(FEE_CREATE) + uint256(FEE_JOIN)
        );

        PummelSettlement.Settlement memory st = _defaultSettlement(sid);
        bytes32 digest = app.settlementDigest(st);
        bytes[] memory sigs = _sigs3(digest);

        vm.prank(RELAYER);
        app.settle(sid, st, sigs);

        _eq(_state(sid), uint8(PummelSettlement.State.Settled));
        _eq(app.credit(VAL[0]), 1e16);
        _eq(app.credit(VAL[1]), 1e16);
        _eq(app.credit(VAL[2]), 5e15);
        _eq(app.credit(VAL[3]), 0);
        _eq(app.credit(TREASURY), 15);
        _eq(app.credit(PLAYER1), PRIZE);
        _eq(app.credit(HOST), 5e15);

        uint256 p1PointsBefore = app.points(PLAYER1);
        vm.prank(PLAYER1);
        app.withdraw();
        _eq(app.points(PLAYER1) - p1PointsBefore, PRIZE);
        _eq(app.credit(PLAYER1), 0);
        _eq(address(app).balance, 0);

        vm.prank(PLAYER1);
        vm.expectRevert(PummelSettlement.NoCredit.selector);
        app.withdraw();
    }

    function testFourSignaturesAccepted() public {
        bytes16 sid = _openDefault();
        _joinDefault(sid);
        PummelSettlement.Settlement memory st = _defaultSettlement(sid);
        bytes32 digest = app.settlementDigest(st);
        bytes[] memory sigs = _sigs4(digest);

        vm.prank(RELAYER);
        app.settle(sid, st, sigs);

        _eq(_state(sid), uint8(PummelSettlement.State.Settled));
        _eq(app.credit(VAL[3]), 0);
    }

    function testOpenStoresSession() public {
        bytes16 sid = _openDefault();
        PummelSettlement.Session memory s = app.getSession(sid);
        _eq(uint256(uint160(s.host)), uint256(uint160(HOST)));
        _eq(uint256(uint160(s.seatWallets[0])), uint256(uint160(HOST)));
        _eq(uint256(uint160(s.seatWallets[1])), uint256(uint160(PLAYER1)));
        for (uint256 i = 2; i < 8; ++i) {
            _ok(s.seatWallets[i] == address(0));
        }
        _eq(s.joinedMask, 1);
        _eq(s.nonzeroMask, 3);
        _eq(s.rewardBudget, REWARD_BUDGET);
        _eq(s.stakePerPlayer, STAKE);
        _eq(s.playerPool, STAKE);
        _eq(s.feeCreate, FEE_CREATE);
        _eq(s.feeJoin, FEE_JOIN);
        _eq(s.deadline, uint32(1_700_000_000 + 1 hours));
        _eq(s.valEpoch, 1);
        _eq(uint8(s.state), uint8(PummelSettlement.State.Opened));
    }

    function testOpenZeroJoinFeeStillWaitsForOtherSeatAndSingleHumanAutoActive() public {
        bytes16 sid = bytes16(keccak256("session-zero-join"));
        _open(sid, PLAYER1, uint32(block.timestamp + 1 hours), REWARD_BUDGET, PRIZE, FEE_CREATE, 0);
        // v4: feeJoin == 0 no longer auto-joins; a second human wallet must still call join().
        _eq(_state(sid), uint8(PummelSettlement.State.Opened));
        _joinDefault(sid);
        _eq(_state(sid), uint8(PummelSettlement.State.Active));
        _eq(app.escrowOf(sid), uint256(REWARD_BUDGET) + uint256(PRIZE) + uint256(FEE_CREATE));

        PummelSettlement.Settlement memory st = _defaultSettlement(sid);
        st.totalFee = uint128(FEE_CREATE);
        bytes32 digest = app.settlementDigest(st);
        bytes[] memory sigs = _sigs3(digest);
        vm.prank(RELAYER);
        app.settle(sid, st, sigs);
        _eq(_state(sid), uint8(PummelSettlement.State.Settled));
        _eq(app.credit(TREASURY), FEE_CREATE);

        // humanCount == 1 becomes Active immediately at open.
        bytes16 solo = bytes16(keccak256("session-solo"));
        address[8] memory one;
        one[0] = HOST;
        vm.prank(HOST);
        app.open(solo, one, REWARD_BUDGET, STAKE, FEE_CREATE, FEE_JOIN, uint32(block.timestamp + 1 hours), keccak256("rules"), keccak256("genesis"));
        _eq(_state(solo), uint8(PummelSettlement.State.Active));
        _eq(app.escrowOf(solo), uint256(REWARD_BUDGET) + uint256(STAKE) + uint256(FEE_CREATE));
    }

    // ------------------------------------------------------------------
    // open / join guards
    // ------------------------------------------------------------------

    function testOpenRevertsOnInsufficientPoints() public {
        // Points mode is non-payable: sending ETH to open() reverts.
        address[8] memory seats = _seats2(PLAYER1);
        (bool sent, ) = address(app).call{value: 1}(
            abi.encodeCall(
                PummelSettlement.open,
                (
                    SID,
                    seats,
                    REWARD_BUDGET,
                    STAKE,
                    FEE_CREATE,
                    FEE_JOIN,
                    uint32(block.timestamp + 100),
                    keccak256("rules"),
                    keccak256("genesis")
                )
            )
        );
        _ok(!sent);
        _eq(address(app).balance, 0);

        // An address with zero spendable points cannot fund the escrow.
        address broke = address(0xBEEF);
        address[8] memory brokeSeats;
        brokeSeats[0] = broke;
        brokeSeats[1] = PLAYER1;
        vm.prank(broke);
        vm.expectRevert(PummelSettlement.InsufficientPoints.selector);
        app.open(
            SID,
            brokeSeats,
            REWARD_BUDGET,
            STAKE,
            FEE_CREATE,
            FEE_JOIN,
            uint32(block.timestamp + 100),
            keccak256("rules"),
            keccak256("genesis")
        );
    }

    function testOpenRevertsOnDuplicateSession() public {
        _openDefault();
        address[8] memory seats = _seats2(PLAYER1);
        vm.prank(HOST);
        vm.expectRevert(PummelSettlement.SessionExists.selector);
        app.open(
            SID,
            seats,
            REWARD_BUDGET,
            STAKE,
            FEE_CREATE,
            FEE_JOIN,
            uint32(block.timestamp + 100),
            keccak256("rules"),
            keccak256("genesis")
        );
    }

    function testOpenRevertsOnBadSeatWallets() public {
        address[8] memory seats = _seats2(PLAYER1);

        // Host must be one of the non-zero seat wallets.
        address[8] memory withoutHost = _seats2(PLAYER1);
        withoutHost[0] = PLAYER2;
        vm.prank(HOST);
        vm.expectRevert(PummelSettlement.BadSeatWallets.selector);
        app.open(SID, withoutHost, REWARD_BUDGET, STAKE, FEE_CREATE, FEE_JOIN, uint32(block.timestamp + 100), keccak256("rules"), keccak256("genesis"));

        // All-zero wallet array is rejected.
        address[8] memory empty;
        vm.prank(HOST);
        vm.expectRevert(PummelSettlement.BadSeatWallets.selector);
        app.open(SID, empty, REWARD_BUDGET, STAKE, FEE_CREATE, FEE_JOIN, uint32(block.timestamp + 100), keccak256("rules"), keccak256("genesis"));

        // Duplicate non-zero wallets are rejected.
        address[8] memory dup = _seats2(HOST);
        vm.prank(HOST);
        vm.expectRevert(PummelSettlement.BadSeatWallets.selector);
        app.open(SID, dup, REWARD_BUDGET, STAKE, FEE_CREATE, FEE_JOIN, uint32(block.timestamp + 100), keccak256("rules"), keccak256("genesis"));

        // stakePerPlayer * 8 must stay strictly below 2^128.
        address[8] memory one;
        one[0] = HOST;
        vm.prank(HOST);
        vm.expectRevert(PummelSettlement.BadSeatWallets.selector);
        app.open(SID, one, REWARD_BUDGET, uint128(uint256(1) << 127), FEE_CREATE, FEE_JOIN, uint32(block.timestamp + 100), keccak256("rules"), keccak256("genesis"));
        // Keep `seats` used to avoid unused-local warnings in legacy solc.
        _ok(seats[0] == HOST);
    }

    function testOpenRevertsOnExpiredDeadline() public {
        address[8] memory seats = _seats2(PLAYER1);
        vm.prank(HOST);
        vm.expectRevert(PummelSettlement.BadDeadline.selector);
        app.open(
            SID,
            seats,
            REWARD_BUDGET,
            STAKE,
            FEE_CREATE,
            FEE_JOIN,
            uint32(block.timestamp),
            keccak256("rules"),
            keccak256("genesis")
        );
    }

    function testOpenRevertsOnZeroSessionId() public {
        address[8] memory seats = _seats2(PLAYER1);
        vm.prank(HOST);
        vm.expectRevert(PummelSettlement.BadSessionId.selector);
        app.open(
            bytes16(0),
            seats,
            REWARD_BUDGET,
            STAKE,
            FEE_CREATE,
            FEE_JOIN,
            uint32(block.timestamp + 100),
            keccak256("rules"),
            keccak256("genesis")
        );
    }

    function testOpenRevertsWithoutValidators() public {
        PummelSettlement fresh = new PummelSettlement(OWNER, ARBITER, TREASURY);
        address[8] memory seats = _seats2(PLAYER1);
        vm.prank(HOST);
        vm.expectRevert(PummelSettlement.NoValidators.selector);
        fresh.open(
            SID,
            seats,
            REWARD_BUDGET,
            STAKE,
            FEE_CREATE,
            FEE_JOIN,
            uint32(block.timestamp + 100),
            keccak256("rules"),
            keccak256("genesis")
        );
    }

    function testJoinRevertsForWrongCaller() public {
        bytes16 sid = _openDefault();
        vm.prank(HOST);
        vm.expectRevert(PummelSettlement.BadPlayer.selector);
        app.join(sid);
    }

    function testJoinRevertsOnInsufficientPoints() public {
        address broke = address(0xBEEF); // no points minted
        _open(SID, broke, uint32(block.timestamp + 1 hours), REWARD_BUDGET, PRIZE, FEE_CREATE, FEE_JOIN);
        vm.prank(broke);
        vm.expectRevert(PummelSettlement.InsufficientPoints.selector);
        app.join(SID);
    }

    function testJoinRevertsWhenAlreadyActive() public {
        bytes16 sid = _openDefault();
        _joinDefault(sid);
        vm.prank(PLAYER1);
        vm.expectRevert(
            abi.encodeWithSelector(
                PummelSettlement.BadState.selector,
                uint8(PummelSettlement.State.Active)
            )
        );
        app.join(sid);
    }

    // ------------------------------------------------------------------
    // Signature validation
    // ------------------------------------------------------------------

    function testQuorumTwoReverts() public {
        bytes16 sid = _openDefault();
        _joinDefault(sid);
        PummelSettlement.Settlement memory st = _defaultSettlement(sid);
        bytes32 digest = app.settlementDigest(st);
        bytes[] memory sigs = new bytes[](2);
        sigs[0] = _sign(VK0, digest);
        sigs[1] = _sign(VK1, digest);

        vm.prank(RELAYER);
        vm.expectRevert(PummelSettlement.QuorumNotMet.selector);
        app.settle(sid, st, sigs);
    }

    function testDuplicateSignerReverts() public {
        bytes16 sid = _openDefault();
        _joinDefault(sid);
        PummelSettlement.Settlement memory st = _defaultSettlement(sid);
        bytes32 digest = app.settlementDigest(st);
        bytes[] memory sigs = new bytes[](3);
        sigs[0] = _sign(VK0, digest);
        sigs[1] = _sign(VK0, digest);
        sigs[2] = _sign(VK1, digest);

        vm.prank(RELAYER);
        vm.expectRevert(PummelSettlement.DuplicateSigner.selector);
        app.settle(sid, st, sigs);
    }

    function testNonValidatorSignerReverts() public {
        bytes16 sid = _openDefault();
        _joinDefault(sid);
        PummelSettlement.Settlement memory st = _defaultSettlement(sid);
        bytes32 digest = app.settlementDigest(st);
        bytes[] memory sigs = new bytes[](3);
        sigs[0] = _sign(0xBEEF, digest);
        sigs[1] = _sign(VK1, digest);
        sigs[2] = _sign(VK2, digest);

        vm.prank(RELAYER);
        vm.expectRevert(PummelSettlement.InvalidSignature.selector);
        app.settle(sid, st, sigs);
    }

    function testHighSSignatureReverts() public {
        bytes16 sid = _openDefault();
        _joinDefault(sid);
        PummelSettlement.Settlement memory st = _defaultSettlement(sid);
        bytes32 digest = app.settlementDigest(st);

        (uint8 v, bytes32 r, bytes32 s) = vm.sign(VK0, digest);
        bytes32 highS = bytes32(SECP256K1N - uint256(s));
        uint8 flippedV = v == 27 ? 28 : 27;

        bytes[] memory sigs = new bytes[](3);
        sigs[0] = abi.encodePacked(r, highS, flippedV);
        sigs[1] = _sign(VK1, digest);
        sigs[2] = _sign(VK2, digest);

        vm.prank(RELAYER);
        vm.expectRevert(PummelSettlement.SignatureMalleable.selector);
        app.settle(sid, st, sigs);
    }

    function testMalformedSignatureLengthReverts() public {
        bytes16 sid = _openDefault();
        _joinDefault(sid);
        PummelSettlement.Settlement memory st = _defaultSettlement(sid);
        bytes32 digest = app.settlementDigest(st);
        bytes[] memory sigs = new bytes[](3);
        sigs[0] = hex"deadbeef";
        sigs[1] = _sign(VK1, digest);
        sigs[2] = _sign(VK2, digest);

        vm.prank(RELAYER);
        vm.expectRevert(PummelSettlement.BadSignatureLength.selector);
        app.settle(sid, st, sigs);
    }

    function testEmptyAndOverflowSigListsRevert() public {
        bytes16 sid = _openDefault();
        _joinDefault(sid);
        PummelSettlement.Settlement memory st = _defaultSettlement(sid);

        vm.prank(RELAYER);
        vm.expectRevert(PummelSettlement.BadSignatureLength.selector);
        app.settle(sid, st, new bytes[](0));

        bytes[] memory tooMany = new bytes[](5);
        vm.prank(RELAYER);
        vm.expectRevert(PummelSettlement.BadSignatureLength.selector);
        app.settle(sid, st, tooMany);
    }

    // ------------------------------------------------------------------
    // Settlement payload validation
    // ------------------------------------------------------------------

    function testPayloadSessionMismatchReverts() public {
        bytes16 sid = _openDefault();
        _joinDefault(sid);
        PummelSettlement.Settlement memory st = _defaultSettlement(sid);
        st.sessionId = bytes16(keccak256("other-session"));
        bytes32 digest = app.settlementDigest(st);
        bytes[] memory sigs = _sigs3(digest);

        vm.prank(RELAYER);
        vm.expectRevert(PummelSettlement.PayloadSessionMismatch.selector);
        app.settle(sid, st, sigs);
    }

    function testRewardsAboveRewardBudgetRevertsBeforeOverdrawBound() public {
        bytes16 sid = _openDefault();
        _joinDefault(sid);
        PummelSettlement.Settlement memory st = _defaultSettlement(sid);
        st.rewards[0] = REWARD_BUDGET + 1; // sum exceeds rewardBudget (and escrow)
        bytes32 digest = app.settlementDigest(st);
        bytes[] memory sigs = _sigs3(digest);

        vm.prank(RELAYER);
        vm.expectRevert(PummelSettlement.RewardsExceedBudget.selector);
        app.settle(sid, st, sigs);
    }

    function testBadFeeTotalReverts() public {
        bytes16 sid = _openDefault();
        _joinDefault(sid);
        PummelSettlement.Settlement memory st = _defaultSettlement(sid);
        st.totalFee = 14;
        bytes32 digest = app.settlementDigest(st);
        bytes[] memory sigs = _sigs3(digest);

        vm.prank(RELAYER);
        vm.expectRevert(PummelSettlement.BadFeeTotal.selector);
        app.settle(sid, st, sigs);
    }

    function testBadPrizePoolReverts() public {
        bytes16 sid = _openDefault();
        _joinDefault(sid);
        PummelSettlement.Settlement memory st = _defaultSettlement(sid);
        st.prize = PRIZE + 1; // must equal sess.playerPool in every result branch
        bytes32 digest = app.settlementDigest(st);
        bytes[] memory sigs = _sigs3(digest);

        vm.prank(RELAYER);
        vm.expectRevert(PummelSettlement.BadPrizePool.selector);
        app.settle(sid, st, sigs);
    }

    function testBadResultReverts() public {
        bytes16 sid = _openDefault();
        _joinDefault(sid);
        PummelSettlement.Settlement memory st = _defaultSettlement(sid);
        st.result = 3;
        bytes32 digest = app.settlementDigest(st);
        bytes[] memory sigs = _sigs3(digest);

        vm.prank(RELAYER);
        vm.expectRevert(PummelSettlement.BadResult.selector);
        app.settle(sid, st, sigs);
    }

    function testBadWinnerReverts() public {
        bytes16 sid = _openDefault();
        _joinDefault(sid);

        PummelSettlement.Settlement memory st = _defaultSettlement(sid);
        st.winner = 8; // normal result winner must be a seat 0..7
        bytes32 digest = app.settlementDigest(st);
        vm.prank(RELAYER);
        vm.expectRevert(PummelSettlement.BadWinner.selector);
        app.settle(sid, st, _sigs3(digest));

        PummelSettlement.Settlement memory draw = _defaultSettlement(sid);
        draw.result = 2;
        draw.winner = 1; // non-normal results must use winner == 255
        bytes32 drawDigest = app.settlementDigest(draw);
        vm.prank(RELAYER);
        vm.expectRevert(PummelSettlement.BadWinner.selector);
        app.settle(sid, draw, _sigs3(drawDigest));

        PummelSettlement.Settlement memory normalNoWinner = _defaultSettlement(sid);
        normalNoWinner.winner = 255;
        bytes32 normalDigest = app.settlementDigest(normalNoWinner);
        vm.prank(RELAYER);
        vm.expectRevert(PummelSettlement.BadWinner.selector);
        app.settle(sid, normalNoWinner, _sigs3(normalDigest));
    }

    function testSettleTwiceReverts() public {
        bytes16 sid = _openDefault();
        _joinDefault(sid);
        PummelSettlement.Settlement memory st = _defaultSettlement(sid);
        bytes32 digest = app.settlementDigest(st);
        bytes[] memory sigs = _sigs3(digest);

        vm.prank(RELAYER);
        app.settle(sid, st, sigs);

        vm.prank(RELAYER);
        vm.expectRevert(
            abi.encodeWithSelector(
                PummelSettlement.BadState.selector,
                uint8(PummelSettlement.State.Settled)
            )
        );
        app.settle(sid, st, sigs);
    }

    function testSettleAfterExpiryReverts() public {
        bytes16 sid = _openDefault();
        _joinDefault(sid);
        vm.warp(uint256(block.timestamp) + 1 hours + 1 days + 1);

        PummelSettlement.Settlement memory st = _defaultSettlement(sid);
        bytes32 digest = app.settlementDigest(st);
        bytes[] memory sigs = _sigs3(digest);

        vm.prank(RELAYER);
        vm.expectRevert(PummelSettlement.Expired.selector);
        app.settle(sid, st, sigs);
    }

    function testDrawSettlementRefundsEachJoinedSeatStake() public {
        bytes16 sid = _openDefault();
        _joinDefault(sid);
        PummelSettlement.Settlement memory st = _defaultSettlement(sid);
        st.result = 2;
        st.winner = 255; // v4: draw uses 255, not legacy 2
        st.prize = PRIZE;
        bytes32 digest = app.settlementDigest(st);
        bytes[] memory sigs = _sigs3(digest);

        vm.prank(RELAYER);
        app.settle(sid, st, sigs);

        _eq(_state(sid), uint8(PummelSettlement.State.Settled));
        _eq(app.credit(PLAYER1), STAKE);
        // Host receives own stake refund + unused miner reward budget.
        _eq(app.credit(HOST), STAKE + 5e15);
        _eq(app.credit(TREASURY), 15);
        _eq(app.credit(VAL[0]), 1e16);
        uint256 esc = app.escrowOf(sid);
        _eq(
            app.credit(VAL[0]) + app.credit(VAL[1]) + app.credit(VAL[2]) + app.credit(VAL[3]) +
                app.credit(TREASURY) + app.credit(PLAYER1) + app.credit(HOST),
            esc
        );
    }

    // ------------------------------------------------------------------
    // expire
    // ------------------------------------------------------------------

    function testExpireRefundsHostActive() public {
        bytes16 sid = _openDefault();
        _joinDefault(sid);
        uint256 esc = app.escrowOf(sid);
        _eq(esc, uint256(REWARD_BUDGET) + uint256(PRIZE) + uint256(FEE_CREATE) + uint256(FEE_JOIN));

        vm.warp(uint256(block.timestamp) + 1 hours + 1 days + 1);
        vm.prank(RELAYER);
        app.expire(sid);

        _eq(_state(sid), uint8(PummelSettlement.State.Cancelled));
        // Cancelled session refunds each joined seat its stake + fee and host its budget.
        _eq(app.credit(PLAYER1), uint256(STAKE) + uint256(FEE_JOIN));
        _eq(app.credit(HOST), esc - uint256(STAKE) - uint256(FEE_JOIN));

        vm.prank(HOST);
        app.withdraw();
        vm.prank(PLAYER1);
        app.withdraw();
        // host paid rewardBudget + own stake + feeCreate and gets everything back on expiry
        // (feeCreate is refunded on cancel); player1 gets stake + feeJoin back: nothing burned.
        _eq(app.points(HOST), uint256(HOST_MINT));
        _eq(app.points(PLAYER1), uint256(PLAYER1_MINT));
        _eq(app.credit(HOST), 0);
        _eq(app.credit(PLAYER1), 0);
        _eq(address(app).balance, 0);
    }

    function testExpireRefundsHostOpened() public {
        bytes16 sid = _openDefault(); // no join
        uint256 esc = app.escrowOf(sid);
        _eq(esc, uint256(REWARD_BUDGET) + uint256(STAKE) + uint256(FEE_CREATE));

        vm.warp(uint256(block.timestamp) + 1 hours + 1 days + 1);
        vm.prank(RELAYER);
        app.expire(sid);

        _eq(_state(sid), uint8(PummelSettlement.State.Cancelled));
        _eq(app.credit(HOST), esc);
    }

    function testExpireBeforeDeadlineReverts() public {
        bytes16 sid = _openDefault();
        _joinDefault(sid);

        vm.prank(RELAYER);
        vm.expectRevert(PummelSettlement.NotExpired.selector);
        app.expire(sid);
    }

    function testExpireRejectsSettledSession() public {
        bytes16 sid = _openDefault();
        _joinDefault(sid);
        PummelSettlement.Settlement memory st = _defaultSettlement(sid);
        bytes32 digest = app.settlementDigest(st);
        bytes[] memory sigs = _sigs3(digest);
        vm.prank(RELAYER);
        app.settle(sid, st, sigs);

        vm.warp(uint256(block.timestamp) + 1 hours + 1 days + 1);
        vm.prank(RELAYER);
        vm.expectRevert(
            abi.encodeWithSelector(
                PummelSettlement.BadState.selector,
                uint8(PummelSettlement.State.Settled)
            )
        );
        app.expire(sid);
    }

    // ------------------------------------------------------------------
    // Challenge window / disputes
    // ------------------------------------------------------------------

    function testChallengeWindowTwoPhaseFlow() public {
        (bytes16 sid, PummelSettlement.Settlement memory st) = _pendingSetup();
        _eq(_state(sid), uint8(PummelSettlement.State.Pending));
        _eq(app.credit(TREASURY), 0);

        vm.prank(RELAYER);
        vm.expectRevert(PummelSettlement.PendingNotMature.selector);
        app.settle(sid, st, new bytes[](0));

        vm.warp(uint256(block.timestamp) + WINDOW);
        vm.prank(RELAYER);
        app.settle(sid, st, new bytes[](0));

        _eq(_state(sid), uint8(PummelSettlement.State.Settled));
        _eq(app.credit(TREASURY), 15);
        _eq(app.credit(PLAYER1), PRIZE);
        _eq(app.credit(VAL[0]), 1e16);
    }

    function testPendingDigestMismatchReverts() public {
        (bytes16 sid, PummelSettlement.Settlement memory st) = _pendingSetup();
        st.rewards[0] += 1;
        vm.warp(uint256(block.timestamp) + WINDOW);

        vm.prank(RELAYER);
        vm.expectRevert(PummelSettlement.PendingDigestMismatch.selector);
        app.settle(sid, st, new bytes[](0));
    }

    function testChallengeUpheldCancelsAndRefunds() public {
        (bytes16 sid, PummelSettlement.Settlement memory st) = _disputedSetup();
        _eq(_state(sid), uint8(PummelSettlement.State.Disputed));

        vm.prank(ARBITER);
        app.resolveDispute(sid, true, st);

        _eq(_state(sid), uint8(PummelSettlement.State.Cancelled));
        // cancelled Active session: host gets rewardBudget + own stake + feeCreate;
        // player1 gets stake + feeJoin; challenger bond returned; nothing paid to treasury.
        _eq(
            app.credit(HOST),
            uint256(REWARD_BUDGET) + uint256(STAKE) + uint256(FEE_CREATE)
        );
        _eq(app.credit(PLAYER1), uint256(STAKE) + uint256(FEE_JOIN));
        _eq(app.credit(CHALLENGER), BOND);
        _eq(app.credit(TREASURY), 0);
    }

    function testChallengeRejectedSettlesAndForfeitsBond() public {
        (bytes16 sid, PummelSettlement.Settlement memory st) = _disputedSetup();

        vm.prank(ARBITER);
        app.resolveDispute(sid, false, st);

        _eq(_state(sid), uint8(PummelSettlement.State.Settled));
        _eq(app.credit(HOST), 5e15 + BOND);
        _eq(app.credit(CHALLENGER), 0);
        _eq(app.credit(PLAYER1), PRIZE);
        _eq(app.credit(TREASURY), 15);
        _eq(app.credit(VAL[0]), 1e16);
    }

    function testChallengeRevertsAfterWindow() public {
        (bytes16 sid, ) = _pendingSetup();
        vm.warp(uint256(block.timestamp) + WINDOW);

        vm.prank(CHALLENGER);
        vm.expectRevert(PummelSettlement.ChallengeClosed.selector);
        app.challenge(sid, keccak256("evidence"));
    }

    function testChallengeRevertsOnInsufficientPoints() public {
        (bytes16 sid, ) = _pendingSetup();
        address broke = address(0xCAFE); // no points minted
        vm.prank(broke);
        vm.expectRevert(PummelSettlement.InsufficientPoints.selector);
        app.challenge(sid, keccak256("evidence"));
    }

    function testChallengeRevertsOnZeroEvidence() public {
        (bytes16 sid, ) = _pendingSetup();

        vm.prank(CHALLENGER);
        vm.expectRevert(PummelSettlement.BadEvidenceHash.selector);
        app.challenge(sid, bytes32(0));
    }

    function testChallengeRevertsWhenNotPending() public {
        bytes16 sid = _openDefault();
        _joinDefault(sid);

        vm.prank(CHALLENGER);
        vm.expectRevert(
            abi.encodeWithSelector(
                PummelSettlement.BadState.selector,
                uint8(PummelSettlement.State.Active)
            )
        );
        app.challenge(sid, keccak256("evidence"));
    }

    function testChallengeOnlyOnce() public {
        (bytes16 sid, ) = _disputedSetup();

        vm.prank(CHALLENGER);
        vm.expectRevert(
            abi.encodeWithSelector(
                PummelSettlement.BadState.selector,
                uint8(PummelSettlement.State.Disputed)
            )
        );
        app.challenge(sid, keccak256("evidence-2"));
    }

    function testResolveDisputeOnlyArbiter() public {
        (bytes16 sid, PummelSettlement.Settlement memory st) = _disputedSetup();

        vm.prank(OWNER); // owner is not arbiter
        vm.expectRevert(PummelSettlement.NotArbiter.selector);
        app.resolveDispute(sid, true, st);
    }

    function testResolveDisputeRejectsWrongState() public {
        bytes16 sid = _openDefault();
        _joinDefault(sid);
        PummelSettlement.Settlement memory st = _defaultSettlement(sid);

        vm.prank(ARBITER);
        vm.expectRevert(
            abi.encodeWithSelector(
                PummelSettlement.BadState.selector,
                uint8(PummelSettlement.State.Active)
            )
        );
        app.resolveDispute(sid, true, st);
    }

    function testResolveDisputeRejectsDigestMismatch() public {
        (bytes16 sid, PummelSettlement.Settlement memory st) = _disputedSetup();
        st.rewards[0] += 1;

        vm.prank(ARBITER);
        vm.expectRevert(PummelSettlement.PendingDigestMismatch.selector);
        app.resolveDispute(sid, false, st);
    }

    // ------------------------------------------------------------------
    // Frozen (AUDIT_FREEZE)
    // ------------------------------------------------------------------

    function testFrozenResultThenArbiterResolves() public {
        bytes16 sid = _openDefault();
        _joinDefault(sid);
        PummelSettlement.Settlement memory st = _defaultSettlement(sid);
        // result=1 (audit-freeze): certificate still carries playerPool and winner=255;
        // the arbiter distributes via resolveFrozen(sid, rewards, winner).
        st.result = 1;
        st.prize = PRIZE;
        st.winner = 255;
        bytes32 digest = app.settlementDigest(st);
        bytes[] memory sigs = _sigs3(digest);

        vm.prank(RELAYER);
        app.settle(sid, st, sigs);

        _eq(_state(sid), uint8(PummelSettlement.State.Frozen));
        _eq(app.credit(TREASURY), 0);
        _eq(app.credit(VAL[0]), 0);
        _eq(app.getSession(sid).pendingValidSigs, 3);

        uint128[4] memory rw = [uint128(1e16), uint128(1e16), uint128(5e15), uint128(0)];

        vm.prank(OWNER);
        vm.expectRevert(PummelSettlement.NotArbiter.selector);
        app.resolveFrozen(sid, rw, 1);

        vm.prank(ARBITER);
        app.resolveFrozen(sid, rw, 1);

        _eq(_state(sid), uint8(PummelSettlement.State.Settled));
        _eq(app.credit(VAL[0]), 1e16);
        _eq(app.credit(VAL[1]), 1e16);
        _eq(app.credit(VAL[2]), 5e15);
        _eq(app.credit(TREASURY), 15);
        _eq(app.credit(PLAYER1), PRIZE);
        _eq(app.credit(HOST), 5e15);
    }

    function testResolveFrozenValidation() public {
        bytes16 sid = _openDefault();
        _joinDefault(sid);
        PummelSettlement.Settlement memory st = _defaultSettlement(sid);
        st.result = 1;
        st.prize = PRIZE;
        st.winner = 255;
        bytes32 digest = app.settlementDigest(st);
        bytes[] memory sigs = _sigs3(digest);
        vm.prank(RELAYER);
        app.settle(sid, st, sigs);

        // rewards above the host's rewardBudget are rejected even though they fit in escrow
        uint128[4] memory big = [uint128(REWARD_BUDGET + 1), uint128(0), uint128(0), uint128(0)];
        vm.prank(ARBITER);
        vm.expectRevert(PummelSettlement.RewardsExceedBudget.selector);
        app.resolveFrozen(sid, big, 1);

        uint128[4] memory ok = [uint128(0), uint128(0), uint128(0), uint128(0)];
        vm.prank(ARBITER);
        vm.expectRevert(PummelSettlement.BadWinner.selector);
        app.resolveFrozen(sid, ok, 8);

        // wrong state (Opened) revert
        bytes16 sid2 = _openDefault2();
        vm.prank(ARBITER);
        vm.expectRevert(
            abi.encodeWithSelector(
                PummelSettlement.BadState.selector,
                uint8(PummelSettlement.State.Opened)
            )
        );
        app.resolveFrozen(sid2, ok, 0);
    }

    function _openDefault2() internal returns (bytes16 sid) {
        sid = bytes16(keccak256("session-open-default2"));
        _open(sid, PLAYER1, uint32(block.timestamp + 1 hours), REWARD_BUDGET, PRIZE, FEE_CREATE, FEE_JOIN);
    }

    // ------------------------------------------------------------------
    // Validator rotation / governance
    // ------------------------------------------------------------------

    function testValidatorRotationUsesSnapshot() public {
        bytes16 sid = _openDefault();
        _joinDefault(sid);

        address[4] memory next;
        for (uint256 i; i < 4; ++i) next[i] = vm.addr(0xB000 + i);
        vm.prank(OWNER);
        app.setValidators(next);
        _eq(app.valEpoch(), 2);

        // Old session still settles against the epoch-1 snapshot.
        PummelSettlement.Settlement memory st = _defaultSettlement(sid);
        bytes32 digest = app.settlementDigest(st);
        bytes[] memory sigs = _sigs3(digest);
        vm.prank(RELAYER);
        app.settle(sid, st, sigs);
        _eq(_state(sid), uint8(PummelSettlement.State.Settled));

        // New session rejects old validator keys.
        bytes16 sid2 = bytes16(keccak256("session-2"));
        _open(sid2, PLAYER1, uint32(block.timestamp + 1 hours), REWARD_BUDGET, PRIZE, FEE_CREATE, FEE_JOIN);
        _joinDefault(sid2);
        PummelSettlement.Settlement memory st2 = _defaultSettlement(sid2);
        bytes32 d2 = app.settlementDigest(st2);
        bytes[] memory oldSigs = _sigs3(d2);

        vm.prank(RELAYER);
        vm.expectRevert(PummelSettlement.InvalidSignature.selector);
        app.settle(sid2, st2, oldSigs);

        // New validator keys pass.
        bytes[] memory newSigs = new bytes[](3);
        newSigs[0] = _sign(0xB000, d2);
        newSigs[1] = _sign(0xB001, d2);
        newSigs[2] = _sign(0xB002, d2);
        vm.prank(RELAYER);
        app.settle(sid2, st2, newSigs);
        _eq(_state(sid2), uint8(PummelSettlement.State.Settled));
        _eq(app.credit(vm.addr(0xB000)), 1e16);
    }

    function testSetValidatorsAccessAndValidation() public {
        address[4] memory v;
        for (uint256 i; i < 4; ++i) v[i] = vm.addr(0xC000 + i);

        vm.prank(HOST);
        vm.expectRevert(PummelSettlement.NotOwner.selector);
        app.setValidators(v);

        address[4] memory zeroed;
        zeroed[0] = address(0);
        vm.prank(OWNER);
        vm.expectRevert(PummelSettlement.ZeroAddress.selector);
        app.setValidators(zeroed);

        address[4] memory dup;
        dup[0] = v[0];
        dup[1] = v[0];
        dup[2] = v[2];
        dup[3] = v[3];
        vm.prank(OWNER);
        vm.expectRevert(PummelSettlement.BadValidators.selector);
        app.setValidators(dup);

        vm.prank(OWNER);
        app.setValidators(v);
        _eq(app.valEpoch(), 2);
    }

    function testGovernanceSetters() public {
        vm.prank(HOST);
        vm.expectRevert(PummelSettlement.NotOwner.selector);
        app.setTreasury(HOST);

        vm.prank(HOST);
        vm.expectRevert(PummelSettlement.NotOwner.selector);
        app.mintPoints(HOST, 1);

        vm.prank(OWNER);
        vm.expectRevert(PummelSettlement.ZeroAddress.selector);
        app.mintPoints(address(0), 1);

        vm.prank(OWNER);
        vm.expectRevert(PummelSettlement.BadAmount.selector);
        app.mintPoints(HOST, 0);

        uint256 mintedBefore = app.totalMinted();
        uint256 hostPointsBefore = app.points(HOST);
        vm.prank(OWNER);
        app.mintPoints(HOST, 1000);
        _eq(app.totalMinted() - mintedBefore, 1000);
        _eq(app.points(HOST) - hostPointsBefore, 1000);

        vm.prank(OWNER);
        vm.expectRevert(PummelSettlement.ZeroAddress.selector);
        app.setTreasury(address(0));

        vm.prank(OWNER);
        app.setTreasury(HOST);
        _eq(uint256(uint160(app.treasury())), uint256(uint160(HOST)));

        vm.prank(OWNER);
        vm.expectRevert(PummelSettlement.ZeroAddress.selector);
        app.setArbiter(address(0));

        vm.prank(OWNER);
        app.setArbiter(HOST);
        _eq(uint256(uint160(app.arbiter())), uint256(uint160(HOST)));

        vm.prank(OWNER);
        app.setChallengeConfig(7200, 0.02 ether);
        _eq(app.challengeWindow(), 7200);
        _eq(app.challengeBond(), 0.02 ether);

        vm.prank(OWNER);
        app.setSettleGrace(30);
        _eq(app.settleGrace(), 30);
    }

    // ------------------------------------------------------------------
    // Digest binding
    // ------------------------------------------------------------------

    function testDigestBindsChainAndContract() public {
        PummelSettlement.Settlement memory st = _defaultSettlement(SID);
        bytes32 d1 = app.settlementDigest(st);

        vm.chainId(1);
        bytes32 d2 = app.settlementDigest(st);
        _ok(d1 != d2);

        PummelSettlement app2 = new PummelSettlement(OWNER, ARBITER, TREASURY);
        bytes32 d3 = app2.settlementDigest(st);
        _ok(d2 != d3);
    }

    // ------------------------------------------------------------------
    // Withdraw robustness
    // ------------------------------------------------------------------

    function testWithdrawFailureKeepsCredit() public {
        // Repurposed for points mode: withdraw() only moves credit -> points, so a contract
        // that rejects ETH still succeeds and the contract itself never holds ETH.
        RejectingReceiver rr = new RejectingReceiver();
        vm.prank(OWNER);
        app.mintPoints(address(rr), 100e18);

        bytes16 sid = SID;
        _open(
            sid,
            address(rr),
            uint32(block.timestamp + 1 hours),
            REWARD_BUDGET,
            PRIZE,
            FEE_CREATE,
            FEE_JOIN
        );
        vm.prank(address(rr));
        app.join(sid);

        PummelSettlement.Settlement memory st = _defaultSettlement(sid);
        bytes32 digest = app.settlementDigest(st);
        bytes[] memory sigs = _sigs3(digest);
        vm.prank(RELAYER);
        app.settle(sid, st, sigs);
        _eq(app.credit(address(rr)), PRIZE);

        rr.callWithdraw(app);
        _eq(app.credit(address(rr)), 0);
        _eq(app.points(address(rr)), 100e18 - uint256(STAKE) - uint256(FEE_JOIN) + uint256(PRIZE));
        _eq(address(rr).balance, 0);
        _eq(address(app).balance, 0);
    }

    // ------------------------------------------------------------------
    // Fuzz
    // ------------------------------------------------------------------

    function testFuzzSettleConservation(uint128 cut) public {
        bytes16 sid = _openDefault();
        _joinDefault(sid);
        PummelSettlement.Settlement memory st = _defaultSettlement(sid);

        uint256 esc = app.escrowOf(sid);
        uint256 fee = uint256(st.totalFee);
        uint256 pool = esc - fee - uint256(st.prize);

        uint256 r0 = uint256(cut) % (pool + 1);
        uint256 r1 = uint256(cut >> 64) % (pool - r0 + 1);
        st.rewards[0] = uint128(r0);
        st.rewards[1] = uint128(r1);
        st.rewards[2] = 0;
        st.rewards[3] = 0;

        bytes32 digest = app.settlementDigest(st);
        bytes[] memory sigs = _sigs3(digest);
        vm.prank(RELAYER);
        app.settle(sid, st, sigs);

        uint256 credited = app.credit(VAL[0]) +
            app.credit(VAL[1]) +
            app.credit(TREASURY) +
            app.credit(PLAYER1) +
            app.credit(HOST);
        _eq(credited, esc);
        _eq(app.credit(HOST), pool - r0 - r1);
    }

    function testFuzzBadPrizePoolReverts(uint128 extra) public {
        bytes16 sid = _openDefault();
        _joinDefault(sid);
        PummelSettlement.Settlement memory st = _defaultSettlement(sid);

        uint256 badPrize = uint256(st.prize) + 1 + (uint256(extra) % 1e30);
        if (badPrize > type(uint128).max) badPrize = type(uint128).max;
        st.prize = uint128(badPrize);
        st.winner = 1;

        bytes32 digest = app.settlementDigest(st);
        bytes[] memory sigs = _sigs3(digest);
        vm.prank(RELAYER);
        vm.expectRevert(PummelSettlement.BadPrizePool.selector);
        app.settle(sid, st, sigs);
    }

    // ------------------------------------------------------------------
    // Regression: governance parameter snapshots (P0)
    // ------------------------------------------------------------------

    function testChallengeWindowSnapshottedAtOpen() public {
        (bytes16 sid, PummelSettlement.Settlement memory st) = _pendingSetup();
        // Live window drops to 0 after the proposal; the in-flight session keeps WINDOW.
        vm.prank(OWNER);
        app.setChallengeConfig(0, BOND);
        bytes[] memory none = new bytes[](0);
        vm.prank(RELAYER);
        vm.expectRevert(PummelSettlement.PendingNotMature.selector);
        app.settle(sid, st, none);

        // Challenge still works under the session's snapshot window.
        vm.prank(CHALLENGER);
        app.challenge(sid, keccak256("evidence"));
        _eq(_state(sid), uint8(PummelSettlement.State.Disputed));
    }

    function testSettleGraceSnapshottedAtOpen() public {
        vm.prank(OWNER);
        app.setSettleGrace(1 days);
        bytes16 sid = _openDefault();
        _joinDefault(sid);
        vm.warp(uint256(block.timestamp) + 1 hours + 2); // past deadline, inside grace

        // Owner zeroes the live grace: the session's snapshot still protects both sides.
        vm.prank(OWNER);
        app.setSettleGrace(0);
        vm.prank(RELAYER);
        vm.expectRevert(PummelSettlement.NotExpired.selector);
        app.expire(sid);

        // Settlement is still accepted inside the snapshotted grace.
        PummelSettlement.Settlement memory st = _defaultSettlement(sid);
        bytes32 digest = app.settlementDigest(st);
        vm.prank(RELAYER);
        app.settle(sid, st, _sigs3(digest));
        _eq(_state(sid), uint8(PummelSettlement.State.Settled));

        // And expiry only opens after the snapshotted grace passes.
        bytes16 sid2 = bytes16(keccak256("session-grace-2"));
        _open(sid2, PLAYER1, uint32(block.timestamp + 1 hours), REWARD_BUDGET, PRIZE, FEE_CREATE, FEE_JOIN);
        vm.warp(uint256(block.timestamp) + 1 hours + 1 days + 1);
        vm.prank(RELAYER);
        app.expire(sid2);
        _eq(_state(sid2), uint8(PummelSettlement.State.Cancelled));
    }

    function testChallengeBondSnapshottedAtOpen() public {
        (bytes16 sid, ) = _pendingSetup();
        // Owner raises the live bond 10x after the session was opened.
        vm.prank(OWNER);
        app.setChallengeConfig(WINDOW, BOND * 10);
        uint256 before = app.points(CHALLENGER);
        vm.prank(CHALLENGER);
        app.challenge(sid, keccak256("evidence"));
        _eq(app.getSession(sid).bond, BOND);
        _eq(before - app.points(CHALLENGER), BOND);
    }

    // ------------------------------------------------------------------
    // Regression: event widths and certificate events (P0/P1)
    // ------------------------------------------------------------------

    function _findLog(Vm.Log[] memory logs, bytes32 topic) internal pure returns (Vm.Log memory) {
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics.length > 0 && logs[i].topics[0] == topic) return logs[i];
        }
        revert AssertFailed();
    }

    function _word(bytes memory data, uint256 i) internal pure returns (bytes32 w) {
        assembly {
            w := mload(add(add(data, 32), mul(i, 32)))
        }
    }

    function testCancelEventRefundIsUint256() public {
        uint256 huge = uint256(type(uint128).max);
        vm.prank(OWNER);
        app.mintPoints(HOST, huge + 100);
        bytes16 sid = bytes16(keccak256("session-big-escrow"));
        // escrow = (2^128-1) + stake 1 + feeCreate 1 = 2^128 + 1: overflows uint128
        _open(sid, PLAYER1, uint32(block.timestamp + 1 hours), type(uint128).max, 2, 1, 0);
        uint256 esc = app.escrowOf(sid);
        _eq(esc, huge + 2);
        _ok(esc > huge);

        vm.warp(uint256(block.timestamp) + 1 hours + 1 days + 1);
        vm.recordLogs();
        app.expire(sid);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bytes32 topic = keccak256("SessionCancelled(bytes16,address,uint256)");
        uint256 refundedTotal;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics.length > 0 && logs[i].topics[0] == topic) {
                refundedTotal += uint256(_word(logs[i].data, 0));
            }
        }
        _eq(refundedTotal, esc); // sum of uint256 refund events, no truncation
        _eq(app.credit(HOST), esc);
    }

    function testSettleWithFeesAboveUint64() public {
        uint128 bigFee = uint128(uint256(1) << 64); // 2^64 > uint64 max
        vm.prank(OWNER);
        app.mintPoints(HOST, uint256(bigFee) + 1e20);
        bytes16 sid = bytes16(keccak256("session-big-fee"));
        _open(sid, PLAYER1, uint32(block.timestamp + 1 hours), REWARD_BUDGET, 0, bigFee, 0);
        _joinDefault(sid); // feeJoin == 0 still requires the second human seat to join in v4
        _eq(_state(sid), uint8(PummelSettlement.State.Active));

        PummelSettlement.Settlement memory st = _defaultSettlement(sid);
        st.prize = 0;
        st.winner = 0;
        st.totalFee = bigFee; // previously impossible: uint64 field could not hold feeCreate + feeJoin
        bytes32 digest = app.settlementDigest(st);
        vm.prank(RELAYER);
        app.settle(sid, st, _sigs3(digest));

        _eq(_state(sid), uint8(PummelSettlement.State.Settled));
        _eq(app.credit(TREASURY), bigFee);
    }

    function testRewardsAboveRewardBudgetRevertOnSettle() public {
        bytes16 sid = _openDefault();
        _joinDefault(sid);
        PummelSettlement.Settlement memory st = _defaultSettlement(sid);
        st.rewards[0] = REWARD_BUDGET + 1; // fits in escrow, but exceeds the host's rewardBudget
        st.rewards[1] = 0;
        st.rewards[2] = 0;
        st.winner = 0;
        bytes32 digest = app.settlementDigest(st);
        vm.prank(RELAYER);
        vm.expectRevert(PummelSettlement.RewardsExceedBudget.selector);
        app.settle(sid, st, _sigs3(digest));
    }

    function testNonNormalResultsRequireStoredPlayerPool() public {
        bytes16 sid = _openDefault();
        _joinDefault(sid);

        PummelSettlement.Settlement memory draw = _defaultSettlement(sid);
        draw.result = 2;
        draw.winner = 255;
        draw.prize = PRIZE + 1;
        bytes32 digest = app.settlementDigest(draw);
        vm.prank(RELAYER);
        vm.expectRevert(PummelSettlement.BadPrizePool.selector);
        app.settle(sid, draw, _sigs3(digest));

        PummelSettlement.Settlement memory frozen = _defaultSettlement(sid);
        frozen.result = 1;
        frozen.prize = PRIZE + 1;
        frozen.winner = 255;
        bytes32 digest2 = app.settlementDigest(frozen);
        vm.prank(RELAYER);
        vm.expectRevert(PummelSettlement.BadPrizePool.selector);
        app.settle(sid, frozen, _sigs3(digest2));
    }

    function testProposalEventCarriesCertificate() public {
        vm.prank(OWNER);
        app.setChallengeConfig(WINDOW, BOND);
        bytes16 sid = bytes16(keccak256("session-proposal-event"));
        _open(sid, PLAYER1, uint32(block.timestamp + 1 hours), REWARD_BUDGET, PRIZE, FEE_CREATE, FEE_JOIN);
        _joinDefault(sid);
        PummelSettlement.Settlement memory st = _defaultSettlement(sid);
        bytes32 digest = app.settlementDigest(st);
        bytes[] memory sigs = _sigs3(digest);
        vm.recordLogs();
        vm.prank(RELAYER);
        app.settle(sid, st, sigs);
        Vm.Log memory proposed = _findLog(
            vm.getRecordedLogs(),
            keccak256("SettlementProposed(bytes16,bytes32,uint32,(bytes16,uint32,bytes32,bytes32,bytes32,uint128[4],uint128,uint128,uint8,uint8))")
        );
        // non-indexed: digest(1) + pendingAt(1) + Settlement(13) = 15 words
        _eq(proposed.data.length, 15 * 32);
        _ok(_word(proposed.data, 0) == digest);
        _eq(uint256(_word(proposed.data, 1)), block.timestamp);
        _ok(_word(proposed.data, 2) == bytes32(st.sessionId));
        _ok(_word(proposed.data, 13) == bytes32(uint256(1))); // winner = 1
        _ok(_word(proposed.data, 14) == bytes32(0)); // result = 0
    }

    function testFrozenEventsCarryCertificate() public {
        bytes16 sid = bytes16(keccak256("session-frozen-event"));
        _open(sid, PLAYER1, uint32(block.timestamp + 1 hours), REWARD_BUDGET, PRIZE, FEE_CREATE, FEE_JOIN);
        _joinDefault(sid);
        PummelSettlement.Settlement memory st = _defaultSettlement(sid);
        st.result = 1;
        st.prize = PRIZE;
        st.winner = 255;
        bytes32 digest = app.settlementDigest(st);
        vm.recordLogs();
        vm.prank(RELAYER);
        app.settle(sid, st, _sigs3(digest));
        Vm.Log memory frozen = _findLog(
            vm.getRecordedLogs(),
            keccak256("SessionFrozen(bytes16,bytes32,(bytes16,uint32,bytes32,bytes32,bytes32,uint128[4],uint128,uint128,uint8,uint8))")
        );
        // non-indexed: digest(1) + Settlement(13) = 14 words
        _eq(frozen.data.length, 14 * 32);
        _ok(_word(frozen.data, 0) == digest);
        _ok(_word(frozen.data, 1) == bytes32(st.sessionId));

        uint128[4] memory rw = [uint128(1e16), uint128(0), uint128(0), uint128(0)];
        vm.recordLogs();
        vm.prank(ARBITER);
        app.resolveFrozen(sid, rw, 1);
        Vm.Log memory resolved = _findLog(
            vm.getRecordedLogs(),
            keccak256("FrozenResolved(bytes16,bytes32,uint128[4],uint128,uint8)")
        );
        _eq(resolved.data.length, 7 * 32);
        _ok(_word(resolved.data, 0) == digest);
        _ok(_word(resolved.data, 5) == bytes32(uint256(PRIZE)));
        _ok(_word(resolved.data, 6) == bytes32(uint256(1)));
    }

    // ------------------------------------------------------------------
    // Governance hardening: 2-step owner transfer + arbiter inactivity liveness
    // ------------------------------------------------------------------

    function _badStateData(uint8 st) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(PummelSettlement.BadState.selector, st);
    }

    function _frozenSetup()
        internal
        returns (bytes16 sid, PummelSettlement.Settlement memory st)
    {
        sid = bytes16(keccak256("session-frozen-timeout"));
        _open(sid, PLAYER1, uint32(block.timestamp + 1 hours), REWARD_BUDGET, PRIZE, FEE_CREATE, FEE_JOIN);
        _joinDefault(sid);
        st = _defaultSettlement(sid);
        st.result = 1;
        st.prize = PRIZE;
        st.winner = 255;
        bytes32 digest = app.settlementDigest(st);
        vm.prank(RELAYER);
        app.settle(sid, st, _sigs3(digest));
    }

    function testOwnershipDefaultsAndTwoStepTransfer() public {
        _eq(app.owner() == OWNER ? 1 : 0, 1);
        _ok(app.pendingOwner() == address(0));

        vm.recordLogs();
        vm.prank(OWNER);
        app.transferOwnership(RELAYER);
        _eq(app.owner() == OWNER ? 1 : 0, 1, "owner unchanged until accept");
        _eq(app.pendingOwner() == RELAYER ? 1 : 0, 1);
        Vm.Log memory started = _findLog(
            vm.getRecordedLogs(),
            keccak256("OwnershipTransferStarted(address,address)")
        );
        _eq(started.data.length, 0);
        _eq(started.topics.length, 3);
        _ok(started.topics[1] == bytes32(uint256(uint160(OWNER))));
        _ok(started.topics[2] == bytes32(uint256(uint160(RELAYER))));

        // pending owner cannot mint before accepting
        vm.prank(RELAYER);
        vm.expectRevert(PummelSettlement.NotOwner.selector);
        app.mintPoints(HOST, 1);

        // random third party cannot accept
        vm.prank(PLAYER1);
        vm.expectRevert(PummelSettlement.NotPendingOwner.selector);
        app.acceptOwnership();

        // old owner retains power until handover completes
        vm.prank(OWNER);
        app.mintPoints(HOST, 1);

        vm.recordLogs();
        vm.prank(RELAYER);
        app.acceptOwnership();
        _eq(app.owner() == RELAYER ? 1 : 0, 1);
        _ok(app.pendingOwner() == address(0));
        Vm.Log memory transferred = _findLog(vm.getRecordedLogs(), keccak256("OwnershipTransferred(address,address)"));
        _eq(transferred.topics.length, 3);
        _ok(transferred.topics[1] == bytes32(uint256(uint160(OWNER))));
        _ok(transferred.topics[2] == bytes32(uint256(uint160(RELAYER))));

        vm.prank(OWNER);
        vm.expectRevert(PummelSettlement.NotOwner.selector);
        app.mintPoints(HOST, 1);
        vm.prank(RELAYER);
        app.mintPoints(HOST, 1);
    }

    function testTransferOwnershipOverwriteCancelAndAccess() public {
        vm.prank(HOST);
        vm.expectRevert(PummelSettlement.NotOwner.selector);
        app.transferOwnership(HOST);

        vm.prank(OWNER);
        app.transferOwnership(HOST);
        vm.prank(OWNER);
        app.transferOwnership(PLAYER1); // overwrites pending
        _eq(app.pendingOwner() == PLAYER1 ? 1 : 0, 1);
        vm.prank(HOST);
        vm.expectRevert(PummelSettlement.NotPendingOwner.selector);
        app.acceptOwnership();

        // zero address cancels pending transfer (never bricks owner)
        vm.prank(OWNER);
        app.transferOwnership(address(0));
        _ok(app.pendingOwner() == address(0));
        vm.prank(PLAYER1);
        vm.expectRevert(PummelSettlement.NotPendingOwner.selector);
        app.acceptOwnership();
        _eq(app.owner() == OWNER ? 1 : 0, 1);
    }

    function testFuzzTransferOwnership(address next) public {
        if (next == address(0)) next = address(0xBEEF);
        vm.prank(OWNER);
        app.transferOwnership(next);
        vm.prank(next);
        app.acceptOwnership();
        _eq(app.owner() == next ? 1 : 0, 1);
        _ok(app.pendingOwner() == address(0));
    }

    function testSetDisputeTimeoutBoundsAndOpenSnapshot() public {
        _eq(app.disputeTimeout(), 7 days);
        _eq(app.MIN_DISPUTE_TIMEOUT(), 1 days);

        vm.prank(HOST);
        vm.expectRevert(PummelSettlement.NotOwner.selector);
        app.setDisputeTimeout(2 days);

        vm.prank(OWNER);
        vm.expectRevert(PummelSettlement.BadTimeout.selector);
        app.setDisputeTimeout(uint32(1 days - 1));

        vm.prank(OWNER);
        app.setDisputeTimeout(uint32(2 days));
        _eq(app.disputeTimeout(), 2 days);

        bytes16 sid1 = _openDefault();
        _eq(app.getSession(sid1).disputeTimeoutSnap, 2 days);

        vm.prank(OWNER);
        app.setDisputeTimeout(uint32(5 days));
        _eq(app.getSession(sid1).disputeTimeoutSnap, 2 days, "in-flight session snapshot unchanged");

        bytes16 sid2 = bytes16(keccak256("session-timeout-snap-2"));
        _open(sid2, PLAYER1, uint32(block.timestamp + 1 hours), REWARD_BUDGET, PRIZE, FEE_CREATE, FEE_JOIN);
        _eq(app.getSession(sid2).disputeTimeoutSnap, 5 days);
    }

    function testExpireFrozenRejectsNonFrozenAndBeforeTimeout() public {
        bytes16 activeSid = _openDefault();
        _joinDefault(activeSid);
        vm.expectRevert(_badStateData(uint8(PummelSettlement.State.Active)));
        app.expireFrozen(activeSid);

        vm.prank(OWNER);
        app.setDisputeTimeout(uint32(2 days));
        (bytes16 sid, ) = _frozenSetup();
        _eq(_state(sid), uint8(PummelSettlement.State.Frozen));
        uint32 frozenAt = app.getSession(sid).frozenAt;
        _eq(frozenAt, uint32(block.timestamp));
        _eq(app.getSession(sid).disputeTimeoutSnap, 2 days);

        vm.warp(uint256(frozenAt) + 2 days - 1);
        vm.expectRevert(PummelSettlement.NotExpired.selector);
        app.expireFrozen(sid);
    }

    function testExpireFrozenTimeoutRefundsEscrowPermissionless() public {
        vm.prank(OWNER);
        app.setDisputeTimeout(uint32(1 days));
        (bytes16 sid, ) = _frozenSetup();
        uint256 totalMintedBefore = app.totalMinted();

        vm.warp(uint256(app.getSession(sid).frozenAt) + 1 days);
        vm.recordLogs();
        vm.prank(RELAYER); // anyone (not owner, not arbiter) can trigger liveness refund
        app.expireFrozen(sid);

        _eq(_state(sid), uint8(PummelSettlement.State.Cancelled));
        _eq(app.credit(VAL[0]), 0, "no miner reward paid on frozen timeout cancel");
        _eq(app.credit(TREASURY), 0, "no fee paid out on frozen timeout cancel");
        _eq(
            app.credit(HOST),
            uint256(REWARD_BUDGET) + uint256(STAKE) + uint256(FEE_CREATE),
            "host gets rewardBudget + own stake + feeCreate"
        );
        _eq(app.credit(PLAYER1), uint256(STAKE) + uint256(FEE_JOIN), "player1 gets stake + feeJoin");
        _eq(app.totalMinted(), totalMintedBefore, "no points minted or burned");

        Vm.Log memory timedOut = _findLog(
            vm.getRecordedLogs(),
            keccak256("DisputeTimedOut(bytes16,bool,uint256)")
        );
        _eq(timedOut.data.length, 2 * 32);
        _ok(_word(timedOut.data, 0) == bytes32(uint256(0)));
        _ok(_word(timedOut.data, 1) == bytes32(uint256(0)));

        // can be claimed into spendable points
        uint256 hostPtsBefore = app.points(HOST);
        vm.prank(HOST);
        app.withdraw();
        _eq(app.points(HOST) - hostPtsBefore, uint256(REWARD_BUDGET) + uint256(STAKE) + uint256(FEE_CREATE));

        vm.expectRevert(_badStateData(uint8(PummelSettlement.State.Cancelled)));
        app.expireFrozen(sid);
    }

    function testExpireDisputedBeforeTimeoutAndDigestMismatchRevert() public {
        uint32 minT = app.MIN_DISPUTE_TIMEOUT();
        vm.prank(OWNER);
        app.setDisputeTimeout(minT);
        (bytes16 sid, PummelSettlement.Settlement memory st) = _disputedSetup();
        PummelSettlement.Session memory s = app.getSession(sid);
        _eq(s.disputeTimeoutSnap, minT);
        _eq(s.disputedAt, uint32(block.timestamp));

        vm.warp(uint256(s.disputedAt) + uint256(minT) - 1);
        vm.expectRevert(PummelSettlement.NotExpired.selector);
        app.expireDisputed(sid, st);

        vm.warp(uint256(s.disputedAt) + uint256(minT));
        st.rewards[0] += 1; // wrong certificate
        vm.expectRevert(PummelSettlement.PendingDigestMismatch.selector);
        app.expireDisputed(sid, st);
        _eq(_state(sid), uint8(PummelSettlement.State.Disputed));
        _eq(app.getSession(sid).bond, BOND);
    }

    function testExpireDisputedTimeoutExecutesPendingAndReturnsBondToChallenger() public {
        (bytes16 sid, PummelSettlement.Settlement memory st) = _disputedSetup();
        uint256 p1BondPointsAfterChallenge = app.points(CHALLENGER);
        uint256 totalMintedBefore = app.totalMinted();
        PummelSettlement.Session memory s = app.getSession(sid);

        vm.warp(uint256(s.disputedAt) + uint256(s.disputeTimeoutSnap));
        vm.recordLogs();
        vm.prank(RELAYER); // permissionless liveness path, not arbiter
        app.expireDisputed(sid, st);

        _eq(_state(sid), uint8(PummelSettlement.State.Settled));
        _eq(app.getSession(sid).bond, 0);
        _eq(app.credit(CHALLENGER), BOND, "bond returned to challenger, not forfeited to host on arbiter outage");
        _eq(app.points(CHALLENGER), p1BondPointsAfterChallenge);

        // certificate payouts unchanged from the 3-of-4 signed pending settlement
        _eq(app.credit(VAL[0]), 1e16);
        _eq(app.credit(VAL[1]), 1e16);
        _eq(app.credit(VAL[2]), 5e15);
        _eq(app.credit(VAL[3]), 0);
        _eq(app.credit(TREASURY), 15);
        _eq(app.credit(PLAYER1), PRIZE);
        _eq(app.credit(HOST), 5e15, "host gets refund without challenge bond windfall");
        _eq(app.totalMinted(), totalMintedBefore);

        Vm.Log memory timedOut = _findLog(
            vm.getRecordedLogs(),
            keccak256("DisputeTimedOut(bytes16,bool,uint256)")
        );
        _eq(timedOut.data.length, 2 * 32);
        _ok(_word(timedOut.data, 0) == bytes32(uint256(1)));
        _ok(_word(timedOut.data, 1) == bytes32(BOND));

        // bond claimable into points
        vm.prank(CHALLENGER);
        app.withdraw();
        _eq(app.points(CHALLENGER), CHALLENGER_MINT);

        // terminal state rejects all further settlement paths
        vm.expectRevert(_badStateData(uint8(PummelSettlement.State.Settled)));
        app.expireDisputed(sid, st);
        vm.prank(ARBITER);
        vm.expectRevert(_badStateData(uint8(PummelSettlement.State.Settled)));
        app.resolveDispute(sid, false, st);
        bytes[] memory empty = new bytes[](0);
        vm.expectRevert(_badStateData(uint8(PummelSettlement.State.Settled)));
        app.settle(sid, st, empty);
    }

    function testExpireDisputedRejectsNonDisputed() public {
        (bytes16 sid, PummelSettlement.Settlement memory st) = _pendingSetup();
        vm.expectRevert(_badStateData(uint8(PummelSettlement.State.Pending)));
        app.expireDisputed(sid, st);
    }

    function testOwnershipRotationDoesNotBreakInFlightSettlement() public {
        (bytes16 sid, PummelSettlement.Settlement memory st) = _pendingSetup();
        vm.prank(OWNER);
        app.transferOwnership(PLAYER1);
        vm.prank(PLAYER1);
        app.acceptOwnership();

        vm.warp(uint256(app.getSession(sid).pendingAt) + WINDOW);
        app.settle(sid, st, new bytes[](0));
        _eq(_state(sid), uint8(PummelSettlement.State.Settled));
    }

    // ------------------------------------------------------------------
    // v4 dedicated coverage: multi-seat open/join, winner seats, v4 domain
    // ------------------------------------------------------------------

    function test_OpenMultiSeatAndPartialJoinRules() public {
        // humanCount == 3: open + first join keep the session Opened until all seats pay.
        bytes16 sid = bytes16(keccak256("v4-multi-3"));
        address[8] memory seats = _seats3(PLAYER1, PLAYER2);
        vm.prank(HOST);
        app.open(sid, seats, REWARD_BUDGET, STAKE, FEE_CREATE, FEE_JOIN, uint32(block.timestamp + 1 hours), keccak256("rules"), keccak256("genesis"));
        PummelSettlement.Session memory s = app.getSession(sid);
        _eq(s.nonzeroMask, 7);
        _eq(s.joinedMask, 1);
        _eq(s.playerPool, STAKE);
        _eq(_state(sid), uint8(PummelSettlement.State.Opened));

        vm.prank(PLAYER1);
        app.join(sid);
        s = app.getSession(sid);
        _eq(s.joinedMask, 3);
        _eq(s.playerPool, 2 * uint256(STAKE));
        _eq(_state(sid), uint8(PummelSettlement.State.Opened));
        _eq(
            app.escrowOf(sid),
            uint256(REWARD_BUDGET) + 2 * uint256(STAKE) + uint256(FEE_CREATE) + uint256(FEE_JOIN)
        );

        // Partial join cannot settle while Opened.
        PummelSettlement.Settlement memory st = _defaultSettlement(sid, 2 * STAKE);
        st.totalFee = uint128(uint256(FEE_CREATE) + uint256(FEE_JOIN));
        bytes32 digest = app.settlementDigest(st);
        vm.prank(RELAYER);
        vm.expectRevert(_badStateData(uint8(PummelSettlement.State.Opened)));
        app.settle(sid, st, _sigs3(digest));

        // Duplicate join and non-seat wallet join are rejected.
        vm.prank(PLAYER1);
        vm.expectRevert(PummelSettlement.BadPlayer.selector);
        app.join(sid);
        vm.prank(CHALLENGER);
        vm.expectRevert(PummelSettlement.BadPlayer.selector);
        app.join(sid);

        // Last seat joins -> Active, pool and escrow include all 3 stakes and 2 join fees.
        vm.prank(PLAYER2);
        app.join(sid);
        s = app.getSession(sid);
        _eq(s.joinedMask, 7);
        _eq(s.playerPool, 3 * uint256(STAKE));
        _eq(_state(sid), uint8(PummelSettlement.State.Active));
        _eq(
            app.escrowOf(sid),
            uint256(REWARD_BUDGET) + 3 * uint256(STAKE) + uint256(FEE_CREATE) + 2 * uint256(FEE_JOIN)
        );

        // humanCount == 8: seven joins open the session; feeJoin counted exactly 7 times.
        address[8] memory eight;
        eight[0] = HOST;
        for (uint256 i = 1; i < 8; ++i) {
            address w = address(uint160(0x6000 + i));
            eight[i] = w;
            vm.prank(OWNER);
            app.mintPoints(w, 1e18);
        }
        bytes16 sid8 = bytes16(keccak256("v4-multi-8"));
        uint128 stake8 = 1000;
        uint128 rb8 = 400;
        uint128 fc8 = 10;
        uint128 fj8 = 5;
        vm.prank(HOST);
        app.open(sid8, eight, rb8, stake8, fc8, fj8, uint32(block.timestamp + 1 hours), keccak256("rules"), keccak256("genesis"));
        _eq(app.getSession(sid8).nonzeroMask, 255);
        for (uint256 i = 1; i < 8; ++i) {
            vm.prank(eight[i]);
            app.join(sid8);
        }
        _eq(_state(sid8), uint8(PummelSettlement.State.Active));
        _eq(app.getSession(sid8).joinedMask, 255);
        _eq(app.getSession(sid8).playerPool, 8 * uint256(stake8));
        _eq(
            app.escrowOf(sid8),
            uint256(rb8) + 8 * uint256(stake8) + uint256(fc8) + 7 * uint256(fj8)
        );
    }

    function test_TreasuryFeeExcludesHostJoinFeeAndEscrowConservation() public {
        uint128 stake = 1000;
        uint128 rb = 400;
        uint128 fc = 10;
        uint128 fj = 7;
        bytes16 sid = bytes16(keccak256("v4-treasury-fee"));
        address[8] memory seats = _seats3(PLAYER1, PLAYER2);
        vm.prank(HOST);
        app.open(sid, seats, rb, stake, fc, fj, uint32(block.timestamp + 1 hours), keccak256("rules"), keccak256("genesis"));
        vm.prank(PLAYER1);
        app.join(sid);
        vm.prank(PLAYER2);
        app.join(sid);
        uint256 esc = uint256(rb) + 3 * uint256(stake) + uint256(fc) + 2 * uint256(fj);
        _eq(app.escrowOf(sid), esc);

        PummelSettlement.Settlement memory st = _defaultSettlement(sid, 3 * stake);
        st.rewards[0] = 100;
        st.rewards[1] = 100;
        st.rewards[2] = 50;
        st.rewards[3] = 0;
        st.totalFee = uint128(uint256(fc) + 2 * uint256(fj));
        st.winner = 2;
        st.result = 0;
        bytes32 digest = app.settlementDigest(st);
        uint256 creditBefore = _totalCredit();
        vm.prank(RELAYER);
        app.settle(sid, st, _sigs3(digest));

        _eq(_state(sid), uint8(PummelSettlement.State.Settled));
        _eq(app.credit(TREASURY), uint256(fc) + 2 * uint256(fj)); // host does NOT pay feeJoin
        _eq(app.credit(PLAYER2), uint256(3) * uint256(stake));
        _eq(app.credit(HOST), uint256(rb) - 250);
        _eq(app.credit(VAL[0]), 100);
        _eq(app.credit(VAL[1]), 100);
        _eq(app.credit(VAL[2]), 50);
        _eq(_totalCredit() - creditBefore, esc);
    }

    function _runWinnerCase(uint8 winningSeat, uint256 idx) internal {
        bytes16 sid = bytes16(uint128(idx + 1));
        vm.prank(HOST);
        app.open(sid, _seats2(PLAYER1), SMALL_RB, SMALL_STAKE, SMALL_FC, SMALL_FJ, uint32(block.timestamp + 1 hours), keccak256("rules"), keccak256("genesis"));
        vm.prank(PLAYER1);
        app.join(sid);

        PummelSettlement.Settlement memory st = _defaultSettlement(sid, 2 * SMALL_STAKE);
        st.rewards[0] = 100;
        st.rewards[1] = 100;
        st.rewards[2] = 50;
        st.rewards[3] = 0;
        st.totalFee = uint128(uint256(SMALL_FC) + uint256(SMALL_FJ));
        st.winner = winningSeat;
        st.result = 0;

        uint256 h0 = app.credit(HOST);
        uint256 p0 = app.credit(PLAYER1);
        uint256 t0 = app.credit(TREASURY);
        uint256 v0 = app.credit(VAL[0]);
        uint256 v1 = app.credit(VAL[1]);
        uint256 before = _totalCredit();
        vm.prank(RELAYER);
        app.settle(sid, st, _sigs3(app.settlementDigest(st)));

        _eq(_state(sid), uint8(PummelSettlement.State.Settled));
        _eq(app.credit(TREASURY) - t0, uint256(SMALL_FC) + uint256(SMALL_FJ));
        _eq(app.credit(VAL[0]) - v0, 100);
        _eq(app.credit(VAL[1]) - v1, 100);
        if (winningSeat == 0) {
            _eq(app.credit(HOST) - h0, uint256(2 * SMALL_STAKE) + uint256(SMALL_RB) - 250);
            _eq(app.credit(PLAYER1), p0);
        } else if (winningSeat == 1) {
            _eq(app.credit(PLAYER1) - p0, uint256(2 * SMALL_STAKE));
            _eq(app.credit(HOST) - h0, uint256(SMALL_RB) - 250);
        } else {
            // Bot / empty seat (2..7): every joined seat gets stakePerPlayer back.
            _eq(app.credit(PLAYER1) - p0, uint256(SMALL_STAKE));
            _eq(app.credit(HOST) - h0, uint256(SMALL_STAKE) + uint256(SMALL_RB) - 250);
        }
        _eq(_totalCredit() - before, uint256(SMALL_RB) + 2 * uint256(SMALL_STAKE) + uint256(SMALL_FC) + uint256(SMALL_FJ));
    }

    function test_SettleWinnersAcrossSeatsAndBotRefund() public {
        for (uint8 w; w < 8; ++w) {
            _runWinnerCase(w, w);
        }
    }

    function test_VersionFourDigestDomainIsolation() public {
        _eq(app.VERSION(), 4);
        bytes16 sid = _openDefault();
        _joinDefault(sid);
        PummelSettlement.Settlement memory st = _defaultSettlement(sid);

        bytes32 v4Digest = app.settlementDigest(st);
        _eq(uint256(v4Digest), uint256(keccak256(abi.encode(app.DOMAIN(), uint256(4), block.chainid, address(app), st))));

        bytes32 v3Digest = keccak256(abi.encode(app.DOMAIN(), uint256(3), block.chainid, address(app), st));
        vm.prank(RELAYER);
        vm.expectRevert(PummelSettlement.InvalidSignature.selector);
        app.settle(sid, st, _sigs3(v3Digest));

        bytes32 wrongChain = keccak256(abi.encode(app.DOMAIN(), uint256(4), block.chainid + 1, address(app), st));
        vm.prank(RELAYER);
        vm.expectRevert(PummelSettlement.InvalidSignature.selector);
        app.settle(sid, st, _sigs3(wrongChain));

        bytes32 wrongContract = keccak256(abi.encode(app.DOMAIN(), uint256(4), block.chainid, address(0xDEAD), st));
        vm.prank(RELAYER);
        vm.expectRevert(PummelSettlement.InvalidSignature.selector);
        app.settle(sid, st, _sigs3(wrongContract));

        // Correct v4 domain still settles after the rejected attempts.
        vm.prank(RELAYER);
        app.settle(sid, st, _sigs3(v4Digest));
        _eq(_state(sid), uint8(PummelSettlement.State.Settled));
    }

    function test_FrozenResolveAndTimeoutAndPartialJoinExpireConservation() public {
        _partialJoinExpireCase();
        _frozenResolveThreeSeatCase();
        _frozenTimeoutRefundCase();
    }

    function _partialJoinExpireCase() internal {
        bytes16 sid = bytes16(keccak256("v4-expire-partial"));
        vm.prank(HOST);
        app.open(sid, _seats3(PLAYER1, PLAYER2), SMALL_RB, SMALL_STAKE, SMALL_FC, SMALL_FJ, uint32(block.timestamp + 1 hours), keccak256("rules"), keccak256("genesis"));
        vm.prank(PLAYER1);
        app.join(sid);
        uint256 escPartial = app.escrowOf(sid);
        _eq(escPartial, uint256(SMALL_RB) + 2 * uint256(SMALL_STAKE) + uint256(SMALL_FC) + uint256(SMALL_FJ));
        vm.warp(uint256(block.timestamp) + 1 hours + 1 days + 1);
        uint256 before = _totalCredit();
        app.expire(sid);
        _eq(_state(sid), uint8(PummelSettlement.State.Cancelled));
        _eq(app.credit(HOST), uint256(SMALL_RB) + uint256(SMALL_STAKE) + uint256(SMALL_FC));
        _eq(app.credit(PLAYER1), uint256(SMALL_STAKE) + uint256(SMALL_FJ));
        _eq(app.credit(PLAYER2), 0);
        _eq(_totalCredit() - before, escPartial);
        _eq(app.getSession(sid).playerPool, 2 * uint256(SMALL_STAKE)); // history retained
        _eq(app.getSession(sid).joinedMask, 3);
    }

    function _frozenResolveThreeSeatCase() internal {
        bytes16 sid2 = bytes16(keccak256("v4-frozen-resolve"));
        vm.prank(HOST);
        app.open(sid2, _seats3(PLAYER1, PLAYER2), SMALL_RB, SMALL_STAKE, SMALL_FC, SMALL_FJ, uint32(block.timestamp + 1 hours), keccak256("rules"), keccak256("genesis"));
        vm.prank(PLAYER1);
        app.join(sid2);
        vm.prank(PLAYER2);
        app.join(sid2);
        uint256 escFull = app.escrowOf(sid2);
        PummelSettlement.Settlement memory st = _defaultSettlement(sid2, 3 * SMALL_STAKE);
        st.rewards[0] = 100;
        st.rewards[1] = 100;
        st.rewards[2] = 50;
        st.rewards[3] = 0;
        st.totalFee = uint128(uint256(SMALL_FC) + 2 * uint256(SMALL_FJ));
        st.result = 1;
        st.winner = 255;
        vm.prank(RELAYER);
        app.settle(sid2, st, _sigs3(app.settlementDigest(st)));
        _eq(_state(sid2), uint8(PummelSettlement.State.Frozen));
        uint256 before = _totalCredit();
        uint256 hostBeforeB = app.credit(HOST);
        uint128[4] memory rw = [uint128(100), uint128(100), uint128(50), uint128(0)];
        vm.prank(ARBITER);
        app.resolveFrozen(sid2, rw, 2);
        _eq(_state(sid2), uint8(PummelSettlement.State.Settled));
        _eq(_totalCredit() - before, escFull);
        _eq(app.credit(PLAYER2), uint256(3 * SMALL_STAKE));
        _eq(app.credit(TREASURY), uint256(SMALL_FC) + 2 * uint256(SMALL_FJ));
        _eq(app.credit(HOST) - hostBeforeB, uint256(SMALL_RB) - 250);
    }

    function _frozenTimeoutRefundCase() internal {
        bytes16 sid3 = bytes16(keccak256("v4-frozen-timeout"));
        vm.prank(HOST);
        app.open(sid3, _seats3(PLAYER1, PLAYER2), SMALL_RB, SMALL_STAKE, SMALL_FC, SMALL_FJ, uint32(block.timestamp + 1 hours), keccak256("rules"), keccak256("genesis"));
        vm.prank(PLAYER1);
        app.join(sid3);
        vm.prank(PLAYER2);
        app.join(sid3);
        uint256 escTimeout = app.escrowOf(sid3);
        PummelSettlement.Settlement memory frozen = _defaultSettlement(sid3, 3 * SMALL_STAKE);
        frozen.rewards[0] = 100;
        frozen.rewards[1] = 100;
        frozen.rewards[2] = 50;
        frozen.rewards[3] = 0;
        frozen.totalFee = uint128(uint256(SMALL_FC) + 2 * uint256(SMALL_FJ));
        frozen.result = 1;
        frozen.winner = 255;
        vm.prank(RELAYER);
        app.settle(sid3, frozen, _sigs3(app.settlementDigest(frozen)));
        _eq(_state(sid3), uint8(PummelSettlement.State.Frozen));
        PummelSettlement.Session memory fs = app.getSession(sid3);
        vm.warp(uint256(fs.frozenAt) + uint256(fs.disputeTimeoutSnap));
        uint256 hostBefore = app.credit(HOST);
        uint256 p1Before = app.credit(PLAYER1);
        uint256 p2Before = app.credit(PLAYER2);
        uint256 totalBefore = _totalCredit();
        vm.prank(RELAYER);
        app.expireFrozen(sid3);
        _eq(_state(sid3), uint8(PummelSettlement.State.Cancelled));
        _eq(app.credit(HOST) - hostBefore, uint256(SMALL_RB) + uint256(SMALL_STAKE) + uint256(SMALL_FC));
        _eq(app.credit(PLAYER1) - p1Before, uint256(SMALL_STAKE) + uint256(SMALL_FJ));
        _eq(app.credit(PLAYER2) - p2Before, uint256(SMALL_STAKE) + uint256(SMALL_FJ));
        // Total credit delta equals escrow, and the three seat refunds already sum to it:
        // validators and treasury receive nothing on a frozen timeout cancel.
        _eq(_totalCredit() - totalBefore, escTimeout);
        _eq(
            (app.credit(HOST) - hostBefore) +
                (app.credit(PLAYER1) - p1Before) +
                (app.credit(PLAYER2) - p2Before),
            escTimeout
        );
    }
}
/// @notice Randomized action handler for the stateful solvency/conservation invariant.
contract SettlementInvariantHandler {
    Vm internal constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    address internal constant OWNER = address(0xA11CE);
    address internal constant ARBITER = address(0xB0B);
    address internal constant TREASURY = address(0x7EA5);
    address internal constant HOST = address(0x1111);
    address internal constant PLAYER1 = address(0x2222);
    address internal constant PLAYER2 = address(0x5555);
    address internal constant CHALLENGER = address(0x3333);
    address internal constant RELAYER = address(0x4444);
    uint32 internal constant WINDOW = 3600;
    uint256 internal constant BOND = 0.01 ether;

    PummelSettlement public app;
    address[4] public val;
    uint256[4] internal vk;
    address[] internal actors;
    bytes16[] public sids;
    mapping(bytes16 => PummelSettlement.Settlement) internal stored;
    uint256 public expectedValidatorRewards;
    uint256 public expectedTreasuryFees;

    constructor() {
        vk[0] = 0xA001;
        vk[1] = 0xA002;
        vk[2] = 0xA003;
        vk[3] = 0xA004;
        for (uint256 i; i < 4; ++i) {
            val[i] = vm.addr(vk[i]);
            actors.push(val[i]);
        }
        actors.push(HOST);
        actors.push(PLAYER1);
        actors.push(TREASURY);
        actors.push(CHALLENGER);
        app = new PummelSettlement(OWNER, ARBITER, TREASURY);
        vm.prank(OWNER);
        app.setValidators(val);
        vm.prank(OWNER);
        app.setChallengeConfig(WINDOW, BOND);
        vm.prank(OWNER);
        app.mintPoints(HOST, 1000e18);
        vm.prank(OWNER);
        app.mintPoints(PLAYER1, 1000e18);
        vm.prank(OWNER);
        app.mintPoints(CHALLENGER, 1000e18);
    }

    function sessionCount() external view returns (uint256) {
        return sids.length;
    }

    function actorCount() external view returns (uint256) {
        return actors.length;
    }

    function actorAt(uint256 i) external view returns (address) {
        return actors[i];
    }

    function treasury() external pure returns (address) {
        return TREASURY;
    }

    function _popcount(uint256 x) internal pure returns (uint256 c) {
        for (uint256 i; i < 8; ++i) {
            if (((x >> i) & 1) == 1) c += 1;
        }
    }

    function _trackPayout(uint256 rewardsSum, PummelSettlement.Session memory sess) internal {
        expectedValidatorRewards += rewardsSum;
        uint256 joined = _popcount(sess.joinedMask);
        expectedTreasuryFees += uint256(sess.feeCreate) + (joined - 1) * uint256(sess.feeJoin);
    }

    function _settlementRewardsSum(PummelSettlement.Settlement memory st) internal pure returns (uint256 sum) {
        sum = uint256(st.rewards[0]) + uint256(st.rewards[1]) + uint256(st.rewards[2]) + uint256(st.rewards[3]);
    }

    function openNew(uint128 rb, uint128 prize, uint128 fc, uint128 fj) external {
        if (sids.length >= 6) return;
        uint128 a = uint128(uint256(rb) % 1e16);
        uint128 stake = uint128(uint256(prize) % 1e16);
        uint128 c = uint128(uint256(fc) % 1e16);
        uint128 d = uint128(uint256(fj) % 1e16);
        if (app.points(HOST) < uint256(a) + uint256(stake) + uint256(c)) return;
        bytes16 sid = bytes16(uint128(sids.length + 1));
        address[8] memory seats;
        seats[0] = HOST;
        seats[1] = PLAYER1;
        vm.prank(HOST);
        app.open(
            sid, seats, a, stake, c, d, uint32(block.timestamp + 1 days), keccak256("rules"), keccak256("genesis")
        );
        sids.push(sid);
    }

    function joinAt(uint256 idx) external {
        if (idx >= sids.length) return;
        bytes16 sid = sids[idx];
        PummelSettlement.Session memory s = app.getSession(sid);
        if (s.state != PummelSettlement.State.Opened) return;
        if (app.points(PLAYER1) < uint256(s.stakePerPlayer) + uint256(s.feeJoin)) return;
        vm.prank(PLAYER1);
        app.join(sid);
    }

    function expireAt(uint256 idx, uint32 dt) external {
        if (idx >= sids.length) return;
        if (dt > 2 days) return;
        vm.warp(block.timestamp + dt);
        bytes16 sid = sids[idx];
        PummelSettlement.Session memory s = app.getSession(sid);
        if (s.state != PummelSettlement.State.Opened && s.state != PummelSettlement.State.Active) return;
        if (block.timestamp <= uint256(s.deadline) + uint256(s.settleGraceSnap)) return;
        app.expire(sid);
    }

    function settleAt(
        uint256 idx,
        uint128 r0,
        uint128 r1,
        uint128 prize,
        uint8 winner,
        uint8 result,
        bool settleNow
    ) external {
        if (idx >= sids.length) return;
        bytes16 sid = sids[idx];
        PummelSettlement.Session memory sess = app.getSession(sid);
        if (sess.state != PummelSettlement.State.Active) return;
        if (block.timestamp > uint256(sess.deadline) + uint256(sess.settleGraceSnap)) return;
        uint256 fee = uint256(sess.feeCreate) + (_popcount(sess.joinedMask) - 1) * uint256(sess.feeJoin);
        uint256 rewardCap = uint256(sess.rewardBudget) / 4 + 1;

        PummelSettlement.Settlement memory st;
        st.sessionId = sid;
        st.lastEpoch = uint32(block.number);
        st.lastBlockHash = keccak256(abi.encodePacked(idx, block.timestamp));
        st.stateRoot = keccak256("state");
        st.headerRoot = keccak256("header");
        st.rewards[0] = uint128(uint256(r0) % rewardCap);
        st.rewards[1] = uint128(uint256(r1) % rewardCap);
        st.prize = sess.playerPool;
        st.totalFee = uint128(fee);
        st.result = (result % 3 == 1) ? 1 : 0;
        if (st.result == 1) {
            st.winner = 255;
        } else {
            st.winner = uint8((uint256(winner) + uint256(prize)) % 8);
        }
        if (_settlementRewardsSum(st) > uint256(sess.rewardBudget)) return;

        bytes32 digest = app.settlementDigest(st);
        bytes[] memory sigs = new bytes[](3);
        for (uint256 i; i < 3; ++i) {
            (uint8 v, bytes32 rr, bytes32 ss) = vm.sign(vk[i], digest);
            sigs[i] = abi.encodePacked(rr, ss, v);
        }
        stored[sid] = st;
        vm.prank(RELAYER);
        app.settle(sid, st, sigs);
        // settleNow only influences timing through finalizeAt in the challenge-window flow.
        settleNow;
    }

    function challengeAt(uint256 idx, bool doChallenge) external {
        if (idx >= sids.length || !doChallenge) return;
        bytes16 sid = sids[idx];
        PummelSettlement.Session memory s = app.getSession(sid);
        if (s.state != PummelSettlement.State.Pending) return;
        if (block.timestamp >= uint256(s.pendingAt) + uint256(WINDOW)) return;
        uint256 bond = app.challengeBond();
        if (app.points(CHALLENGER) < bond) return;
        vm.prank(CHALLENGER);
        app.challenge(sid, keccak256("evidence"));
    }

    function finalizeAt(uint256 idx) external {
        if (idx >= sids.length) return;
        bytes16 sid = sids[idx];
        PummelSettlement.Session memory s = app.getSession(sid);
        if (s.state != PummelSettlement.State.Pending) return;
        if (block.timestamp < uint256(s.pendingAt) + uint256(WINDOW)) {
            vm.warp(uint256(s.pendingAt) + uint256(WINDOW) + 1);
        }
        bytes[] memory empty = new bytes[](0);
        PummelSettlement.Settlement memory st = stored[sid];
        app.settle(sid, st, empty);
        _trackPayout(_settlementRewardsSum(st), s);
    }

    function resolveDisputedAt(uint256 idx, bool uphold) external {
        if (idx >= sids.length) return;
        bytes16 sid = sids[idx];
        PummelSettlement.Session memory s = app.getSession(sid);
        if (s.state != PummelSettlement.State.Disputed) return;
        PummelSettlement.Settlement memory st = stored[sid];
        vm.prank(ARBITER);
        app.resolveDispute(sid, uphold, st);
        if (!uphold) {
            _trackPayout(_settlementRewardsSum(st), s);
        }
    }

    function resolveFrozenAt(uint256 idx) external {
        if (idx >= sids.length) return;
        bytes16 sid = sids[idx];
        PummelSettlement.Session memory s = app.getSession(sid);
        if (s.state != PummelSettlement.State.Frozen) return;
        uint128[4] memory rw;
        uint8 winner = idx % 2 == 0 ? uint8(0) : uint8(255);
        vm.prank(ARBITER);
        app.resolveFrozen(sid, rw, winner);
        _trackPayout(0, s);
    }

    function expireFrozenTimeoutAt(uint256 idx, uint32 dt) external {
        if (idx >= sids.length) return;
        vm.warp(uint256(block.timestamp) + uint256(dt % uint32(12 days)));
        bytes16 sid = sids[idx];
        PummelSettlement.Session memory s = app.getSession(sid);
        if (s.state != PummelSettlement.State.Frozen) return;
        if (block.timestamp < uint256(s.frozenAt) + uint256(s.disputeTimeoutSnap)) return;
        app.expireFrozen(sid);
    }

    function expireDisputedTimeoutAt(uint256 idx, uint32 dt) external {
        if (idx >= sids.length) return;
        vm.warp(uint256(block.timestamp) + uint256(dt % uint32(12 days)));
        bytes16 sid = sids[idx];
        PummelSettlement.Session memory s = app.getSession(sid);
        if (s.state != PummelSettlement.State.Disputed) return;
        if (block.timestamp < uint256(s.disputedAt) + uint256(s.disputeTimeoutSnap)) return;
        PummelSettlement.Settlement memory st = stored[sid];
        app.expireDisputed(sid, st);
        _trackPayout(_settlementRewardsSum(st), s);
    }

    function configureDisputeTimeout(uint32 raw) external {
        uint32 t = uint32(1 days) + uint32(uint256(raw) % uint256(14 days));
        vm.prank(OWNER);
        app.setDisputeTimeout(t);
    }

    function withdrawAs(uint256 actorIdx) external {
        if (actorIdx >= actors.length) return;
        address who = actors[actorIdx];
        if (app.credit(who) == 0) return;
        vm.prank(who);
        app.withdraw();
    }
}

/// @notice Stateful invariants: (1) totalMinted == spendable points + credits + locked escrow/bonds
///         across every tracked actor; (2) the contract holds no ETH at all.
contract PummelSettlementInvariantTest {
    Vm internal constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    PummelSettlement internal app;
    SettlementInvariantHandler internal handler;
    address[] private _targets;

    function setUp() public {
        vm.warp(1_700_000_000);
        handler = new SettlementInvariantHandler();
        app = handler.app();
        _targets.push(address(handler));
    }

    /// @dev Foundry invariant config hook: fuzz only the handler's bounded actions.
    function targetContracts() public view returns (address[] memory) {
        return _targets;
    }

    function _balancedSum() internal view returns (uint256 total) {
        uint256 n = handler.actorCount();
        for (uint256 i; i < n; ++i) {
            address who = handler.actorAt(i);
            total += app.points(who) + app.credit(who);
        }
    }

    function _lockedSum() internal view returns (uint256 locked) {
        uint256 n = handler.sessionCount();
        for (uint256 i; i < n; ++i) {
            bytes16 sid = handler.sids(i);
            PummelSettlement.Session memory s = app.getSession(sid);
            uint8 st = uint8(s.state);
            if (st == uint8(PummelSettlement.State.Opened) || st == uint8(PummelSettlement.State.Active)
                || st == uint8(PummelSettlement.State.Pending) || st == uint8(PummelSettlement.State.Frozen)) {
                locked += app.escrowOf(sid);
            } else if (st == uint8(PummelSettlement.State.Disputed)) {
                locked += app.escrowOf(sid) + s.bond;
            }
        }
    }

    function _validatorHoldings() internal view returns (uint256 total) {
        for (uint256 i; i < 4; ++i) {
            address v = handler.val(i);
            total += app.points(v) + app.credit(v);
        }
    }

    function _treasuryHoldings() internal view returns (uint256) {
        address t = handler.treasury();
        return app.points(t) + app.credit(t);
    }

    function invariant_PointsBackCreditsAndEscrow() public view {
        require(app.totalMinted() == _balancedSum() + _lockedSum(), "points conservation broken");
    }

    function invariant_NoOrphanValue() public view {
        require(address(app).balance == 0, "points-mode contract must hold no ETH");
        // Player pool must never leak to validators or treasury: their holdings are exactly
        // the observed miner rewards (<= rewardBudget per session) and platform fees.
        require(
            _validatorHoldings() == handler.expectedValidatorRewards(),
            "validators received value beyond settlement rewards"
        );
        require(
            _treasuryHoldings() == handler.expectedTreasuryFees(),
            "treasury received value beyond settlement fees"
        );
    }
}