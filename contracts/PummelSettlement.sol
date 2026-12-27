// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * @title PummelSettlement
 * @notice Minimal on-chain POINTS settlement escrow for Pummel P2P lockstep duel sessions.
 *
 * Design spec: docs/evm-l2-settlement.md (v4, multi-seat points-escrow mode).
 *
 * Escrow is denominated in internal non-transferable POINTS, not ETH and not an ERC-20:
 *   - the contract holds no ETH (all functions are non-payable; plain ETH transfers revert);
 *   - points enter circulation only through the owner-only demo faucet mintPoints(to, amount);
 *   - `points[addr]` is the spendable balance, `credit[addr]` is the claimable balance that
 *     withdraw() moves into points (no external transfer);
 *   - points have no economic value, cannot be withdrawn/redeemed as an asset, and cannot be
 *     transferred between accounts.
 *
 * Business entry points (4):
 *   open      - host creates a multi-seat session and escrows rewardBudget + own stake + feeCreate
 *   join      - another seat wallet joins and escrows stakePerPlayer + feeJoin
 *   settle    - permissionless submission of a Settlement certificate signed by >= 3 of 4
 *               secp256k1 validators; credits payouts (or enters Pending when challengeWindow > 0)
 *   challenge - freezes a Pending settlement during the challenge window (posts a point bond)
 *
 * Utility / governance (outside the 4 business entries):
 *   mintPoints, expire, withdraw, setValidators, setTreasury, setArbiter, setChallengeConfig,
 *   setSettleGrace, resolveDispute, resolveFrozen, setDisputeTimeout, expireFrozen,
 *   expireDisputed, transferOwnership, acceptOwnership
 *
 * Liveness & ownership hygiene:
 *   - two-step ownership transfer (transferOwnership + acceptOwnership; zero address cancels
 *     pending handover and never bricks owner);
 *   - Disputed / Frozen sessions cannot be locked forever by an unavailable arbiter: after
 *     the session's open-time snapshot `disputeTimeoutSnap` (>= MIN_DISPUTE_TIMEOUT, default
 *     7 days), anyone may call expireDisputed (executes the signed pending certificate and
 *     returns the bond to the challenger) or expireFrozen (refunds escrow to seat wallets).
 *
 * SECURITY: unaudited reference implementation. Off-chain lockstep chain keys
 * (Ed25519, publicly derivable dev keys) must NOT be reused here; validators sign
 * Settlement digests with dedicated secp256k1 settlement keys.
 */
contract PummelSettlement {
    // ------------------------------------------------------------------
    // Types
    // ------------------------------------------------------------------

    enum State {
        None,
        Opened,
        Active,
        Pending,
        Settled,
        Frozen,
        Disputed,
        Cancelled
    }

    /// @notice Settlement certificate (calldata only; its digest is stored, and the full
    ///         certificate is emitted in SettlementProposed / SessionFrozen / SessionSettled
    ///         events so indexers can rebuild every settlement without off-chain data).
    struct Settlement {
        bytes16 sessionId;
        uint32 lastEpoch;
        bytes32 lastBlockHash;
        bytes32 stateRoot;
        bytes32 headerRoot;
        uint128[4] rewards;
        uint128 prize; // == sess.playerPool for every settlement/frozen certificate
        uint128 totalFee; // feeCreate + (popcount(joinedMask) - 1) * feeJoin
        uint8 winner; // 0..7 seat index | 255 none/draw/freeze
        uint8 result; // 0 normal | 1 audit-freeze | 2 draw
    }

    /// @dev v4 layout: field order is the ABI word order of getSession (33 words).
    struct Session {
        address host;
        address[8] seatWallets; // seat index -> EVM wallet; 0 == bot / empty
        uint256 joinedMask; // low 8 bits: seat has paid stake and joined
        uint256 nonzeroMask; // low 8 bits: seatWallets[i] != address(0)
        uint128 rewardBudget;
        uint128 stakePerPlayer;
        uint128 playerPool; // == popcount(joinedMask) * stakePerPlayer
        uint128 feeCreate;
        uint128 feeJoin;
        bytes32 rulesHash;
        bytes32 genesisHash;
        uint32 deadline;
        uint32 challengeWindowSnap; // challengeWindow snapshot at open
        uint32 settleGraceSnap; // settleGrace snapshot at open
        uint16 valEpoch;
        State state;
        uint32 pendingAt;
        bytes32 pendingDigest;
        uint8 pendingValidSigs;
        address challenger;
        uint256 bond;
        uint256 challengeBondSnap; // challengeBond snapshot at open
        bytes32 evidenceHash;
        uint32 disputeTimeoutSnap; // disputeTimeout snapshot at open
        uint32 disputedAt; // block.timestamp when Disputed was entered
        uint32 frozenAt; // block.timestamp when Frozen was entered
    }

    // ------------------------------------------------------------------
    // Constants
    // ------------------------------------------------------------------

    bytes32 public constant DOMAIN = keccak256("PummelSettlement");
    uint256 public constant VERSION = 4;
    uint256 public constant QUORUM = 3;
    uint256 public constant MAX_SIGS = 4;
    uint32 public constant MIN_DISPUTE_TIMEOUT = 1 days;

    /// @dev secp256k1n / 2 (EIP-2 low-s bound).
    uint256 private constant SECP256K1N_HALF =
        0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    // ------------------------------------------------------------------
    // Storage
    // ------------------------------------------------------------------

    address public owner;
    address public pendingOwner;
    address public arbiter;
    address public treasury;
    uint32 public challengeWindow; // seconds; 0 = one-phase settle (immediate payout)
    uint256 public challengeBond;
    uint32 public settleGrace = 1 days;
    uint32 public disputeTimeout = 7 days; // seconds before permissionless liveness fallback

    uint16 public valEpoch; // 0 = no validators registered yet
    mapping(uint16 => address[4]) public validators;
    // Private: an auto-generated public getter for the Session struct
    // triggers "stack too deep" under legacy codegen. Use getSession(sid) instead.
    mapping(bytes16 => Session) private sessions;
    /// @notice Claimable points (settlement payouts, refunds, bonds) moved to `points` by withdraw().
    mapping(address => uint256) public credit;
    /// @notice Spendable points balance. Escrow entries (open/join/challenge) are debited from here.
    mapping(address => uint256) public points;
    /// @notice Total points ever minted by the owner faucet; conservation anchor for invariants.
    uint256 public totalMinted;

    // ------------------------------------------------------------------
    // Events
    // ------------------------------------------------------------------

    event SessionOpened(
        bytes16 indexed sid,
        address indexed host,
        address[8] seatWallets,
        uint128 rewardBudget,
        uint128 stakePerPlayer,
        uint128 playerPool,
        uint128 feeCreate,
        uint128 feeJoin,
        uint32 deadline,
        uint16 valEpoch,
        bytes32 rulesHash,
        bytes32 genesisHash
    );
    event SessionJoined(
        bytes16 indexed sid,
        address indexed player,
        uint8 seatIndex,
        uint128 stakePerPlayer,
        uint128 feeJoin
    );
    /// @dev Full certificate is emitted at proposal time so anyone can finalize later without
    ///      relying on the proposer to republish calldata.
    event SettlementProposed(bytes16 indexed sid, bytes32 digest, uint32 pendingAt, Settlement s);
    event SessionSettled(
        bytes16 indexed sid,
        bytes32 digest,
        uint8 result,
        uint8 winner,
        uint32 lastEpoch,
        bytes32 lastBlockHash,
        bytes32 stateRoot,
        bytes32 headerRoot,
        uint128 prize,
        uint128[4] rewards,
        uint128 totalFee,
        uint8 validSigs
    );
    /// @dev Frozen path: the certificate is emitted here because resolveFrozen only receives the
    ///      arbiter's payout split, not the original Settlement calldata.
    event SessionFrozen(bytes16 indexed sid, bytes32 digest, Settlement s);
    event SessionChallenged(
        bytes16 indexed sid,
        address indexed challenger,
        bytes32 evidenceHash,
        uint256 bond
    );
    event DisputeResolved(bytes16 indexed sid, bool upheld);
    event DisputeTimedOut(bytes16 indexed sid, bool wasDisputed, uint256 bondReturned);
    event FrozenResolved(
        bytes16 indexed sid,
        bytes32 digest,
        uint128[4] rewards,
        uint128 prize,
        uint8 winner
    );
    /// @dev Emitted once per refund recipient; each joined seat wallet receives its stake
    ///      and feeCreate (host) / feeJoin (other seats); rewardBudget returns to host.
    event SessionCancelled(bytes16 indexed sid, address indexed to, uint256 refund);
    event Withdrawn(address indexed to, uint256 amount);
    event PointsMinted(address indexed to, uint256 amount);
    event ValidatorsChanged(uint16 indexed valEpoch, address[4] validators);
    event TreasuryChanged(address treasury);
    event ArbiterChanged(address arbiter);
    event ChallengeConfigChanged(uint32 window, uint256 bond);
    event SettleGraceChanged(uint32 grace);
    event DisputeTimeoutChanged(uint32 timeout);
    event OwnershipTransferStarted(address indexed previousOwner, address indexed newOwner);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);

    // ------------------------------------------------------------------
    // Errors
    // ------------------------------------------------------------------

    error NotOwner();
    error NotPendingOwner();
    error NotArbiter();
    error BadTimeout();
    error BadState(uint8 state);
    error ZeroAddress();
    error BadAmount();
    error InsufficientPoints();
    error BadDeadline();
    error BadSessionId();
    error BadPlayer();
    error SessionExists();
    error UnknownSession();
    error NoValidators();
    error BadValidators();
    error PayloadSessionMismatch();
    error PendingDigestMismatch();
    error BadSignatureLength();
    error SignatureMalleable();
    error InvalidSignature();
    error DuplicateSigner();
    error QuorumNotMet();
    error BadResult();
    error BadSeatWallets();
    error BadWinner();
    error BadPrizePool();
    error BadFeeTotal();
    error RewardsExceedBudget();
    error Overdraw();
    error PendingNotMature();
    error ChallengeClosed();
    error BadEvidenceHash();
    error NotExpired();
    error Expired();
    error NoCredit();

    // ------------------------------------------------------------------
    // Modifiers
    // ------------------------------------------------------------------

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier onlyArbiter() {
        if (msg.sender != arbiter) revert NotArbiter();
        _;
    }

    // ------------------------------------------------------------------
    // Construction & governance
    // ------------------------------------------------------------------

    constructor(address owner_, address arbiter_, address treasury_) {
        if (owner_ == address(0) || arbiter_ == address(0) || treasury_ == address(0)) {
            revert ZeroAddress();
        }
        owner = owner_;
        arbiter = arbiter_;
        treasury = treasury_;
    }

    function setValidators(address[4] calldata next) external onlyOwner {
        for (uint256 i; i < 4; ++i) {
            if (next[i] == address(0)) revert ZeroAddress();
            for (uint256 j; j < i; ++j) {
                if (next[i] == next[j]) revert BadValidators();
            }
        }
        uint16 nextEpoch = valEpoch + 1;
        validators[nextEpoch] = next;
        valEpoch = nextEpoch;
        emit ValidatorsChanged(nextEpoch, next);
    }

    function setTreasury(address t) external onlyOwner {
        if (t == address(0)) revert ZeroAddress();
        treasury = t;
        emit TreasuryChanged(t);
    }

    function setArbiter(address a) external onlyOwner {
        if (a == address(0)) revert ZeroAddress();
        arbiter = a;
        emit ArbiterChanged(a);
    }

    function setChallengeConfig(uint32 window, uint256 bond) external onlyOwner {
        challengeWindow = window;
        challengeBond = bond;
        emit ChallengeConfigChanged(window, bond);
    }

    function setSettleGrace(uint32 grace) external onlyOwner {
        settleGrace = grace;
        emit SettleGraceChanged(grace);
    }

    function setDisputeTimeout(uint32 timeout) external onlyOwner {
        if (timeout < MIN_DISPUTE_TIMEOUT) revert BadTimeout();
        disputeTimeout = timeout;
        emit DisputeTimeoutChanged(timeout);
    }

    /// @notice Starts a two-step ownership handover. `next` may be address(0) to cancel a
    ///         pending transfer (never transfers ownership to the zero address).
    function transferOwnership(address next) external onlyOwner {
        pendingOwner = next;
        emit OwnershipTransferStarted(msg.sender, next);
    }

    function acceptOwnership() external {
        address next = pendingOwner;
        if (next == address(0) || msg.sender != next) revert NotPendingOwner();
        address prev = owner;
        pendingOwner = address(0);
        owner = next;
        emit OwnershipTransferred(prev, next);
    }

    /// @notice Demo point faucet (owner-only). Points are non-transferable accounting units with
    ///         no economic value; minting is the only way points enter circulation.
    function mintPoints(address to, uint256 amount) external onlyOwner {
        if (to == address(0)) revert ZeroAddress();
        if (amount == 0) revert BadAmount();
        points[to] += amount;
        totalMinted += amount;
        emit PointsMinted(to, amount);
    }

    // ------------------------------------------------------------------
    // 4 business entry points
    // ------------------------------------------------------------------

    function open(
        bytes16 sid,
        address[8] calldata seatWallets,
        uint128 rewardBudget,
        uint128 stakePerPlayer,
        uint128 feeCreate,
        uint128 feeJoin,
        uint32 deadline,
        bytes32 rulesHash,
        bytes32 genesisHash
    ) external {
        (uint256 nonzeroMask, uint256 hostSeat) = _checkOpen(
            sid,
            seatWallets,
            deadline,
            rewardBudget,
            stakePerPlayer,
            feeCreate
        );
        points[msg.sender] -= uint256(rewardBudget) + uint256(stakePerPlayer) + uint256(feeCreate);

        Session storage sess = sessions[sid];
        sess.host = msg.sender;
        for (uint256 i; i < 8; ++i) {
            sess.seatWallets[i] = seatWallets[i];
        }
        sess.joinedMask = uint256(1) << hostSeat;
        sess.nonzeroMask = nonzeroMask;
        sess.rewardBudget = rewardBudget;
        sess.stakePerPlayer = stakePerPlayer;
        sess.playerPool = stakePerPlayer;
        sess.feeCreate = feeCreate;
        sess.feeJoin = feeJoin;
        sess.rulesHash = rulesHash;
        sess.genesisHash = genesisHash;
        sess.deadline = deadline;
        // Snapshot governance parameters for this session so later parameter changes never
        // retroactively alter in-flight challenge windows, grace periods or challenge bonds.
        sess.challengeWindowSnap = challengeWindow;
        sess.settleGraceSnap = settleGrace;
        sess.challengeBondSnap = challengeBond;
        sess.disputeTimeoutSnap = disputeTimeout;
        sess.valEpoch = valEpoch;
        sess.state = ((sess.joinedMask & nonzeroMask) == nonzeroMask) ? State.Active : State.Opened;

        _emitOpened(sid, sess);
    }

    function _emitOpened(bytes16 sid, Session storage sess) internal {
        emit SessionOpened(
            sid,
            sess.host,
            sess.seatWallets,
            sess.rewardBudget,
            sess.stakePerPlayer,
            sess.playerPool,
            sess.feeCreate,
            sess.feeJoin,
            sess.deadline,
            sess.valEpoch,
            sess.rulesHash,
            sess.genesisHash
        );
    }

    function _checkOpen(
        bytes16 sid,
        address[8] calldata seatWallets,
        uint32 deadline,
        uint128 rewardBudget,
        uint128 stakePerPlayer,
        uint128 feeCreate
    ) internal view returns (uint256 nonzeroMask, uint256 hostSeat) {
        if (sid == bytes16(0)) revert BadSessionId();
        if (uint256(deadline) <= block.timestamp) revert BadDeadline();
        if (sessions[sid].state != State.None) revert SessionExists();
        if (validators[valEpoch][0] == address(0)) revert NoValidators();
        if (uint256(stakePerPlayer) * 8 >= (1 << 128)) revert BadSeatWallets();

        bool hostFound;
        uint256 humanCount;
        for (uint256 i; i < 8; ++i) {
            address w = seatWallets[i];
            if (w == address(0)) continue;
            ++humanCount;
            nonzeroMask |= (uint256(1) << i);
            if (w == msg.sender) {
                hostSeat = i;
                hostFound = true;
            }
            for (uint256 j; j < i; ++j) {
                if (seatWallets[j] == w) revert BadSeatWallets();
            }
        }
        if (humanCount == 0 || !hostFound) revert BadSeatWallets();
        if (points[msg.sender] < uint256(rewardBudget) + uint256(stakePerPlayer) + uint256(feeCreate)) {
            revert InsufficientPoints();
        }
    }

    function join(bytes16 sid) external {
        Session storage sess = sessions[sid];
        if (sess.state != State.Opened) revert BadState(uint8(sess.state));

        uint256 seatIndex;
        bool found;
        for (uint256 i; i < 8; ++i) {
            if (sess.seatWallets[i] == msg.sender) {
                seatIndex = i;
                found = true;
                break;
            }
        }
        if (!found) revert BadPlayer();
        if (((sess.joinedMask >> seatIndex) & 1) == 1) revert BadPlayer();

        uint256 cost = uint256(sess.stakePerPlayer) + uint256(sess.feeJoin);
        if (points[msg.sender] < cost) revert InsufficientPoints();
        points[msg.sender] -= cost;

        sess.playerPool += sess.stakePerPlayer;
        sess.joinedMask |= (uint256(1) << seatIndex);
        if ((sess.joinedMask & sess.nonzeroMask) == sess.nonzeroMask) {
            sess.state = State.Active;
        }
        emit SessionJoined(sid, msg.sender, uint8(seatIndex), sess.stakePerPlayer, sess.feeJoin);
    }

    function settle(bytes16 sid, Settlement calldata s, bytes[] calldata sigs) external {
        Session storage sess = sessions[sid];
        State st = sess.state;
        if (st != State.Active && st != State.Pending) revert BadState(uint8(st));
        if (s.sessionId != sid) revert PayloadSessionMismatch();

        bytes32 digest = _digest(s);

        if (st == State.Active) {
            if (block.timestamp > uint256(sess.deadline) + uint256(sess.settleGraceSnap)) revert Expired();
            _checkSettlement(sess, s);
            uint8 valid = _verifySigners(sess.valEpoch, digest, sigs);

            if (s.result == 1) {
                // Audit freeze: no payout, arbiter resolves via resolveFrozen. Emit the full
                // certificate so the frozen session's settlement data stays recoverable on-chain.
                sess.state = State.Frozen;
                sess.pendingDigest = digest;
                sess.pendingValidSigs = valid;
                sess.frozenAt = uint32(block.timestamp);
                emit SessionFrozen(sid, digest, s);
                return;
            }

            if (sess.challengeWindowSnap == 0) {
                _execute(sid, sess, s, digest, valid);
            } else {
                uint32 now32 = uint32(block.timestamp);
                sess.state = State.Pending;
                sess.pendingAt = now32;
                sess.pendingDigest = digest;
                sess.pendingValidSigs = valid;
                emit SettlementProposed(sid, digest, now32, s);
            }
            return;
        }

        // Pending -> Settled: digest already bound and signatures verified at proposal time.
        if (digest != sess.pendingDigest) revert PendingDigestMismatch();
        if (block.timestamp < uint256(sess.pendingAt) + uint256(sess.challengeWindowSnap)) {
            revert PendingNotMature();
        }
        _execute(sid, sess, s, digest, sess.pendingValidSigs);
    }

    function challenge(bytes16 sid, bytes32 evidenceHash) external {
        Session storage sess = sessions[sid];
        if (sess.state != State.Pending) revert BadState(uint8(sess.state));
        if (block.timestamp >= uint256(sess.pendingAt) + uint256(sess.challengeWindowSnap)) {
            revert ChallengeClosed();
        }
        if (evidenceHash == bytes32(0)) revert BadEvidenceHash();
        uint256 bond = sess.challengeBondSnap;
        if (points[msg.sender] < bond) revert InsufficientPoints();
        points[msg.sender] -= bond;

        sess.state = State.Disputed;
        sess.challenger = msg.sender;
        sess.bond = bond;
        sess.disputedAt = uint32(block.timestamp);
        sess.evidenceHash = evidenceHash;
        emit SessionChallenged(sid, msg.sender, evidenceHash, bond);
    }

    // ------------------------------------------------------------------
    // Utility / arbitration entry points
    // ------------------------------------------------------------------

    /// @notice Permissionless timeout refund for sessions that never settled (Opened or Active).
    function expire(bytes16 sid) external {
        Session storage sess = sessions[sid];
        if (sess.state != State.Opened && sess.state != State.Active) {
            revert BadState(uint8(sess.state));
        }
        if (block.timestamp <= uint256(sess.deadline) + uint256(sess.settleGraceSnap)) revert NotExpired();

        sess.state = State.Cancelled;
        _refundEscrow(sid, sess);
    }

    /// @dev Refunds a cancelled session's escrow to every joined seat wallet plus the host's
    ///      rewardBudget. Host's own seat refunds stakePerPlayer + feeCreate; each other
    ///      joined seat refunds stakePerPlayer + feeJoin. Emits one SessionCancelled per
    ///      recipient with a full uint256 amount; total credits equal _escrowOf(sess).
    function _refundEscrow(bytes16 sid, Session storage sess) internal {
        for (uint256 i; i < 8; ++i) {
            address w = sess.seatWallets[i];
            if (w == address(0) || ((sess.joinedMask >> i) & 1) == 0) continue;
            uint256 refund = uint256(sess.stakePerPlayer) +
                (w == sess.host ? uint256(sess.feeCreate) : uint256(sess.feeJoin));
            credit[w] += refund;
            emit SessionCancelled(sid, w, refund);
        }
        uint256 rb = uint256(sess.rewardBudget);
        if (rb > 0) {
            credit[sess.host] += rb;
            emit SessionCancelled(sid, sess.host, rb);
        }
    }

    /// @notice Permissionless liveness fallback for an arbiter-abandoned Frozen session.
    function expireFrozen(bytes16 sid) external {
        Session storage sess = sessions[sid];
        if (sess.state != State.Frozen) revert BadState(uint8(sess.state));
        if (block.timestamp < uint256(sess.frozenAt) + uint256(sess.disputeTimeoutSnap)) revert NotExpired();

        sess.state = State.Cancelled;
        _refundEscrow(sid, sess);
        emit DisputeTimedOut(sid, false, 0);
    }

    /// @notice Permissionless liveness fallback for an arbiter-abandoned Disputed session.
    ///      Executes the original quorum-signed pending certificate (digest-bound) and
    ///      refunds the challenge bond to the challenger rather than forfeiting it.
    function expireDisputed(bytes16 sid, Settlement calldata s) external {
        Session storage sess = sessions[sid];
        if (sess.state != State.Disputed) revert BadState(uint8(sess.state));
        if (block.timestamp < uint256(sess.disputedAt) + uint256(sess.disputeTimeoutSnap)) revert NotExpired();
        bytes32 digest = _digest(s);
        if (digest != sess.pendingDigest) revert PendingDigestMismatch();

        uint256 heldBond = sess.bond;
        sess.bond = 0;
        if (heldBond > 0) credit[sess.challenger] += heldBond;
        _execute(sid, sess, s, digest, sess.pendingValidSigs);
        emit DisputeTimedOut(sid, true, heldBond);
    }

    /// @notice Claims credited points into the spendable point balance (credit -> points).
    ///         No asset is transferred: the contract holds no ETH and no token.
    function withdraw() external {
        uint256 amount = credit[msg.sender];
        if (amount == 0) revert NoCredit();
        credit[msg.sender] = 0;
        points[msg.sender] += amount;
        emit Withdrawn(msg.sender, amount);
    }

    /// @dev Arbiter ruling on a challenged settlement.
    ///      uphold == true : challenge accepted -> cancel the settlement, refund host + challenger bond.
    ///      uphold == false: challenge rejected -> execute the pending settlement; bond forfeited to host.
    function resolveDispute(bytes16 sid, bool uphold, Settlement calldata s) external onlyArbiter {
        Session storage sess = sessions[sid];
        if (sess.state != State.Disputed) revert BadState(uint8(sess.state));

        if (uphold) {
            uint256 heldBond = sess.bond;
            sess.bond = 0;
            sess.state = State.Cancelled;
            emit DisputeResolved(sid, true);
            _refundEscrow(sid, sess);
            if (heldBond > 0) credit[sess.challenger] += heldBond;
            return;
        }

        bytes32 digest = _digest(s);
        if (digest != sess.pendingDigest) revert PendingDigestMismatch();

        uint256 forfeited = sess.bond;
        sess.bond = 0;
        if (forfeited > 0) credit[sess.host] += forfeited;
        emit DisputeResolved(sid, false);
        _execute(sid, sess, s, digest, sess.pendingValidSigs);
    }

    /// @dev Arbiter distribution for an AUDIT_FREEZE (result == 1) session. The prize pool
    ///      is always the stored sess.playerPool; the arbiter only picks a seat (or 255).
    function resolveFrozen(
        bytes16 sid,
        uint128[4] calldata rewards,
        uint8 winner
    ) external onlyArbiter {
        Session storage sess = sessions[sid];
        if (sess.state != State.Frozen) revert BadState(uint8(sess.state));
        if (winner > 7 && winner != 255) revert BadWinner();

        uint128[4] memory rw = rewards;
        uint256 sum;
        for (uint256 i; i < 4; ++i) sum += uint256(rw[i]);
        if (sum > uint256(sess.rewardBudget)) revert RewardsExceedBudget();

        sess.state = State.Settled;
        _payout(sess, rw, winner);
        emit FrozenResolved(sid, sess.pendingDigest, rw, sess.playerPool, winner);
    }

    // ------------------------------------------------------------------
    // Views
    // ------------------------------------------------------------------

    function settlementDigest(Settlement calldata s) external view returns (bytes32) {
        return _digest(s);
    }

    function escrowOf(bytes16 sid) external view returns (uint256) {
        return _escrowOf(sessions[sid]);
    }

    function getSession(bytes16 sid) external view returns (Session memory) {
        return sessions[sid];
    }

    // ------------------------------------------------------------------
    // Internal helpers
    // ------------------------------------------------------------------

    function _popcount(uint256 x) internal pure returns (uint256 c) {
        for (uint256 i; i < 8; ++i) {
            if (((x >> i) & 1) == 1) c += 1;
        }
    }

    function _escrowOf(Session storage sess) internal view returns (uint256) {
        return
            uint256(sess.rewardBudget) +
            uint256(sess.playerPool) +
            uint256(sess.feeCreate) +
            (_popcount(sess.joinedMask) - 1) * uint256(sess.feeJoin);
    }

    /// @dev 17-word digest (544 B): DOMAIN | VERSION | chainid | this | Settlement tuple.
    function _digest(Settlement calldata s) internal view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN, VERSION, block.chainid, address(this), s));
    }

    function _checkSettlement(Session storage sess, Settlement calldata s) internal view {
        if (s.result > 2) revert BadResult();
        if (s.result == 0) {
            if (s.winner > 7) revert BadWinner();
        } else {
            if (s.winner != 255) revert BadWinner();
        }
        if (s.prize != sess.playerPool) revert BadPrizePool();
        if (
            uint256(s.totalFee) !=
            uint256(sess.feeCreate) + (_popcount(sess.joinedMask) - 1) * uint256(sess.feeJoin)
        ) revert BadFeeTotal();
        uint256 sum;
        for (uint256 i; i < 4; ++i) sum += uint256(s.rewards[i]);
        if (sum > uint256(sess.rewardBudget)) revert RewardsExceedBudget();
        if (sum + uint256(s.prize) + uint256(s.totalFee) > _escrowOf(sess)) revert Overdraw();
    }

    function _verifySigners(
        uint16 ve,
        bytes32 digest,
        bytes[] calldata sigs
    ) internal view returns (uint8 valid) {
        uint256 n = sigs.length;
        if (n == 0 || n > MAX_SIGS) revert BadSignatureLength();

        uint256 seen;
        for (uint256 i; i < n; ++i) {
            uint256 idx = _signerIndex(ve, _recover(digest, sigs[i]));
            if (((seen >> idx) & 1) == 1) revert DuplicateSigner();
            seen |= (1 << idx);
            ++valid;
        }
        if (valid < QUORUM) revert QuorumNotMet();
    }

    function _recover(bytes32 digest, bytes calldata sig) internal pure returns (address) {
        if (sig.length != 65) revert BadSignatureLength();

        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly ("memory-safe") {
            r := calldataload(sig.offset)
            s := calldataload(add(sig.offset, 32))
            v := byte(0, calldataload(add(sig.offset, 64)))
        }

        if (uint256(s) > SECP256K1N_HALF) revert SignatureMalleable();
        if (v != 27 && v != 28) revert InvalidSignature();

        address signer = ecrecover(digest, v, r, s);
        if (signer == address(0)) revert InvalidSignature();
        return signer;
    }

    function _signerIndex(uint16 ve, address signer) internal view returns (uint256) {
        address[4] storage vs = validators[ve];
        for (uint256 j; j < 4; ++j) {
            if (vs[j] == signer) return j;
        }
        revert InvalidSignature();
    }

    function _execute(
        bytes16 sid,
        Session storage sess,
        Settlement calldata s,
        bytes32 digest,
        uint8 validSigs
    ) internal {
        sess.state = State.Settled;
        _payout(sess, s.rewards, s.winner);
        _emitSettled(sid, s, digest, validSigs);
    }

    /// @dev Writes credit[] for a settlement / frozen resolution. Sum of credits is
    ///      mathematically equal to _escrowOf(sess); player pool only flows to seat wallets.
    function _payout(
        Session storage sess,
        uint128[4] memory rw,
        uint8 winner
    ) internal {
        uint256 sum;
        for (uint256 i; i < 4; ++i) sum += uint256(rw[i]);
        // Rewards are paid out of the host's rewardBudget only; prize, fees and the unused
        // budget can never be redirected to validators.
        if (sum > uint256(sess.rewardBudget)) revert RewardsExceedBudget();

        uint16 ve = sess.valEpoch;
        for (uint256 i; i < 4; ++i) {
            if (rw[i] > 0) credit[validators[ve][i]] += uint256(rw[i]);
        }
        uint256 feeTotal = uint256(sess.feeCreate) +
            (_popcount(sess.joinedMask) - 1) * uint256(sess.feeJoin);
        if (feeTotal > 0) credit[treasury] += feeTotal;
        _payoutPlayerPool(sess, winner);
        uint256 refund = uint256(sess.rewardBudget) - sum;
        if (refund > 0) credit[sess.host] += refund;
    }

    /// @dev Pays the full playerPool to a joined human seat when winner is 0..7 and that
    ///      seat has a wallet; otherwise refunds stakePerPlayer to every joined seat.
    function _payoutPlayerPool(Session storage sess, uint8 winner) internal {
        if (winner <= 7) {
            address w = sess.seatWallets[winner];
            if (w != address(0) && ((sess.joinedMask >> winner) & 1) == 1) {
                credit[w] += uint256(sess.playerPool);
                return;
            }
        }
        uint256 stake = uint256(sess.stakePerPlayer);
        for (uint256 i; i < 8; ++i) {
            address w = sess.seatWallets[i];
            if (w != address(0) && ((sess.joinedMask >> i) & 1) == 1) {
                credit[w] += stake;
            }
        }
    }

    function _emitSettled(
        bytes16 sid,
        Settlement calldata s,
        bytes32 digest,
        uint8 validSigs
    ) internal {
        emit SessionSettled(
            sid,
            digest,
            s.result,
            s.winner,
            s.lastEpoch,
            s.lastBlockHash,
            s.stateRoot,
            s.headerRoot,
            s.prize,
            s.rewards,
            s.totalFee,
            validSigs
        );
    }
}