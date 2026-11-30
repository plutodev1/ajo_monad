//! AjoBook on Stellar: rotating savings (Ajo / Esusu) circles.
//!
//! A host opens a circle and shares the link. Members join from their own
//! wallets and write their own names in the book. When the host starts the
//! circle, every member pays the same contribution each turn and the whole
//! pot goes to one member per turn, in the order they joined. Nobody holds
//! the money in between: the moment the last member pays, the contract pays
//! out.
//!
//! - Late turns: after a turn's deadline anyone can close it. The recipient
//!   gets what came in and members who did not pay are marked "missed".
//! - Deposits: a circle can ask every member to lock a deposit when joining.
//!   If a member misses a turn, their deposit pays their share so the
//!   recipient still gets the full pot. Unused deposits go back at the end.
//! - Joining late: while the host keeps the circle open, new members can
//!   join a running circle. They go to the end of the order and pay a
//!   catch-up of one contribution for every turn already paid out, which is
//!   shared among the members who collected before they joined, so everyone
//!   ends the circle square.
//! - No stuck money: anything the contract could not deliver, plus catch-up
//!   shares and returned deposits, waits in the book under the member's name
//!   until they `claim` it.
//! - Reputation: every member carries a record across all circles in the
//!   book (circles joined and completed, turns paid and missed). A host can
//!   ask that only members with at most N missed turns may join.
//! - Collecting order: in the order members joined, an order the host sets
//!   before the start, or a random order drawn when the circle starts.
//! - Emergency swaps: two members who have not collected yet in this
//!   rotation can swap places, if both agree.
//! - Longer circles: up to 30 members, and a circle can run several full
//!   rotations so everyone collects more than once.
#![no_std]

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token, Address, Env,
    String, Vec,
};

/// Most members one circle can have.
pub const MAX_MEMBERS: u32 = 30;
/// Longest circle name / member name, in bytes.
pub const MAX_NAME_LEN: u32 = 64;

// Storage lifetime: every write keeps the book alive for about 90 more days.
const DAY_IN_LEDGERS: u32 = 17_280;
const TTL_THRESHOLD: u32 = 30 * DAY_IN_LEDGERS;
const TTL_EXTEND_TO: u32 = 90 * DAY_IN_LEDGERS;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    CircleNotFound = 1,
    CircleFinished = 2,
    NotAMember = 3,
    AlreadyPaidThisRound = 4,
    NotStarted = 5,
    RoundOverdue = 6,
    RoundStillOpen = 7,
    BadAmount = 9,
    ZeroDuration = 10,
    BadName = 11,
    NothingToClaim = 12,
    PayoutFailed = 13,
    ClosedToNewMembers = 14,
    AlreadyAMember = 15,
    AlreadyStarted = 16,
    CircleFull = 17,
    NeedTwoMembers = 18,
    HostCannotLeave = 19,
    ReputationTooLow = 20,
    BadOrder = 21,
    NoSwapRequest = 22,
    AlreadyCollected = 23,
    BadCycles = 24,
    FirstRotationOver = 25,
}

/// How the collecting order is decided.
pub const ORDER_JOINED: u32 = 0;
pub const ORDER_HOST: u32 = 1;
pub const ORDER_RANDOM: u32 = 2;
/// Most full rotations one circle can run.
pub const MAX_CYCLES: u32 = 12;
/// `max_missed` value that lets anyone join.
pub const ANYONE: u32 = u32::MAX;

/// Settings for a circle beyond the basics.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CircleOptions {
    /// ORDER_JOINED, ORDER_HOST or ORDER_RANDOM.
    pub order_mode: u32,
    /// How many full rotations (1 = everyone collects once).
    pub cycles: u32,
    /// Only members with at most this many missed turns in past circles may
    /// join. ANYONE (u32::MAX) for no requirement.
    pub max_missed: u32,
}

/// A member's record across every circle in this book.
#[contracttype]
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct Reputation {
    pub circles_joined: u32,
    pub circles_completed: u32,
    pub turns_paid: u32,
    pub turns_missed: u32,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Token,
    Count,
    Circle(u32),
    Rep(Address),
    /// (circle, member who asked) -> member they asked to swap with
    Swap(u32, Address),
}

/// One page of the book. The per-member lists (`names`, `paid`, `missed`,
/// `received`, `owed`, `deposits`) line up with `members`, which is also the
/// payout order: members[0] collects in turn 0, members[1] in turn 1, ...
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Circle {
    pub id: u32,
    pub name: String,
    /// The host: opened the circle, starts it, and decides whether new
    /// members may still join. The host never holds anyone's money.
    pub organizer: Address,
    /// What each member pays each turn, in the token's smallest unit.
    pub contribution: i128,
    /// What each member locks when joining (0 = this circle has no deposit).
    pub deposit: i128,
    /// May new members still join?
    pub open: bool,
    pub started: bool,
    /// The host called the circle off before it started.
    pub cancelled: bool,
    pub finished: bool,
    /// When the host started the circle (unix seconds, 0 = not yet).
    pub start_time: u64,
    /// Deadline of the current turn (unix seconds).
    pub round_ends_at: u64,
    /// Seconds each turn lasts.
    pub round_duration: u64,
    /// Whose turn it is: an index into `members`.
    pub current_round: u32,
    /// Members who have paid in the current turn.
    pub paid_count: u32,
    /// Collected so far in the current turn.
    pub pot: i128,
    pub members: Vec<Address>,
    pub names: Vec<String>,
    /// Has each member paid in the current turn?
    pub paid: Vec<bool>,
    /// Turns each member failed to pay (whether or not a deposit covered it).
    pub missed: Vec<u32>,
    /// What each member's turn brought in.
    pub received: Vec<i128>,
    /// Money waiting in the book for each member to `claim`.
    pub owed: Vec<i128>,
    /// What is left of each member's deposit.
    pub deposits: Vec<i128>,
    /// ORDER_JOINED, ORDER_HOST or ORDER_RANDOM.
    pub order_mode: u32,
    /// Full rotations this circle runs.
    pub cycles: u32,
    /// Join requirement: most missed turns allowed (u32::MAX = anyone).
    pub max_missed: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CircleCreated {
    #[topic]
    pub id: u32,
    #[topic]
    pub member: Address,
    pub name: String,
    pub contribution: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Joined {
    #[topic]
    pub id: u32,
    #[topic]
    pub member: Address,
    pub name: String,
    /// Everything the member paid to join: deposit, catch-up, this turn.
    pub amount: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Left {
    #[topic]
    pub id: u32,
    #[topic]
    pub member: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Started {
    #[topic]
    pub id: u32,
    pub members: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Cancelled {
    #[topic]
    pub id: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Contributed {
    #[topic]
    pub id: u32,
    #[topic]
    pub member: Address,
    pub round: u32,
    pub amount: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PaidOut {
    #[topic]
    pub id: u32,
    #[topic]
    pub member: Address,
    pub round: u32,
    pub amount: i128,
    /// Members who did not pay this turn.
    pub defaulters: u32,
    /// Of those, how many had their share paid from their deposit.
    pub covered: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Claimed {
    #[topic]
    pub id: u32,
    #[topic]
    pub member: Address,
    pub amount: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OrderSet {
    #[topic]
    pub id: u32,
    pub random: bool,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SwapAsked {
    #[topic]
    pub id: u32,
    #[topic]
    pub member: Address,
    pub with: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Swapped {
    #[topic]
    pub id: u32,
    #[topic]
    pub member: Address,
    pub with: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CircleFinished {
    #[topic]
    pub id: u32,
}

#[contract]
pub struct AjoCircle;

#[contractimpl]
impl AjoCircle {
    /// `token` is the money every circle in this book is paid in
    /// (the Stellar Asset Contract of USDC, XLM, ...).
    pub fn __constructor(env: Env, token: Address) {
        env.storage().instance().set(&DataKey::Token, &token);
        env.storage().instance().set(&DataKey::Count, &0u32);
    }

    // ---------- gathering members ----------

    /// Open a circle. The host is its first member (and collects first).
    /// - `host_name`: the host's name, the way the circle knows them.
    /// - `contribution`: what each member pays each turn.
    /// - `round_duration`: seconds per turn, e.g. 604800 for a weekly Ajo.
    /// - `deposit`: what each member locks when joining (0 = no deposit).
    pub fn create_circle(
        env: Env,
        host: Address,
        name: String,
        host_name: String,
        contribution: i128,
        round_duration: u64,
        deposit: i128,
    ) -> Result<u32, Error> {
        let options = CircleOptions {
            order_mode: ORDER_JOINED,
            cycles: 1,
            max_missed: ANYONE,
        };
        Self::create_custom_circle(env, host, name, host_name, contribution, round_duration, deposit, options)
    }

    /// Open a circle with extra settings: collecting order, number of full
    /// rotations, and a reputation requirement for joining.
    pub fn create_custom_circle(
        env: Env,
        host: Address,
        name: String,
        host_name: String,
        contribution: i128,
        round_duration: u64,
        deposit: i128,
        options: CircleOptions,
    ) -> Result<u32, Error> {
        host.require_auth();
        Self::check_name(&name)?;
        Self::check_name(&host_name)?;
        if options.cycles == 0 || options.cycles > MAX_CYCLES {
            return Err(Error::BadCycles);
        }
        if options.order_mode > ORDER_RANDOM {
            return Err(Error::BadOrder);
        }
        if contribution <= 0 || deposit < 0 {
            return Err(Error::BadAmount);
        }
        if round_duration == 0 {
            return Err(Error::ZeroDuration);
        }

        let id: u32 = env.storage().instance().get(&DataKey::Count).unwrap_or(0);
        let mut c = Circle {
            id,
            name: name.clone(),
            organizer: host.clone(),
            contribution,
            deposit,
            open: true,
            started: false,
            cancelled: false,
            finished: false,
            start_time: 0,
            round_ends_at: 0,
            round_duration,
            current_round: 0,
            paid_count: 0,
            pot: 0,
            members: Vec::new(&env),
            names: Vec::new(&env),
            paid: Vec::new(&env),
            missed: Vec::new(&env),
            received: Vec::new(&env),
            owed: Vec::new(&env),
            deposits: Vec::new(&env),
            order_mode: options.order_mode,
            cycles: options.cycles,
            max_missed: options.max_missed,
        };
        Self::add_member(&env, &mut c, &host, &host_name);
        if deposit > 0 {
            Self::money(&env).transfer(&host, &env.current_contract_address(), &deposit);
        }
        Self::save(&env, &c);
        env.storage().instance().set(&DataKey::Count, &(id + 1));
        env.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);

        CircleCreated {
            id,
            member: host,
            name,
            contribution,
        }
        .publish(&env);
        Ok(id)
    }

    /// Join a circle and write your name in the book.
    ///
    /// Before the circle starts this costs only the deposit (if any). In a
    /// running circle the new member goes to the end of the order and pays,
    /// in one go: the deposit, their share of the current turn, and a
    /// catch-up of one contribution for every turn already paid out. The
    /// catch-up is shared among the members who have already collected, so
    /// nobody gains or loses by someone joining late.
    pub fn join(env: Env, id: u32, member: Address, name: String) -> Result<(), Error> {
        member.require_auth();
        Self::check_name(&name)?;

        let mut c = Self::load(&env, id)?;
        if c.finished {
            return Err(Error::CircleFinished);
        }
        if !c.open {
            return Err(Error::ClosedToNewMembers);
        }
        if c.members.contains(&member) {
            return Err(Error::AlreadyAMember);
        }
        if c.members.len() >= MAX_MEMBERS {
            return Err(Error::CircleFull);
        }
        if c.max_missed != ANYONE && Self::rep(&env, &member).turns_missed > c.max_missed {
            return Err(Error::ReputationTooLow);
        }

        let mut amount = c.deposit;
        if c.started {
            // Late joiners slot in at the end of the first rotation; after
            // that the order is fixed for the remaining rotations.
            if c.current_round >= c.members.len() {
                return Err(Error::FirstRotationOver);
            }
            if env.ledger().timestamp() > c.round_ends_at {
                // The current turn must be closed before the order changes.
                return Err(Error::RoundOverdue);
            }
            // Catch-up: one contribution per finished turn, shared equally
            // among the members who collected in those turns.
            let done = c.current_round;
            for i in 0..done {
                c.owed.set(i, c.owed.get_unchecked(i) + c.contribution);
            }
            amount += c.contribution * done as i128;
            // ...and their share of the turn that is running now.
            amount += c.contribution;
            c.pot += c.contribution;
            c.paid_count += 1;
        }
        Self::add_member(&env, &mut c, &member, &name);
        if c.started {
            c.paid.set(c.members.len() - 1, true);
            Self::bump(&env, &member, |r| r.turns_paid += 1);
        }

        if amount > 0 {
            Self::money(&env).transfer(&member, &env.current_contract_address(), &amount);
        }
        Self::save(&env, &c);
        Joined {
            id,
            member,
            name,
            amount,
        }
        .publish(&env);
        Ok(())
    }

    /// Change your mind before the circle starts: your deposit comes back.
    pub fn leave(env: Env, id: u32, member: Address) -> Result<(), Error> {
        member.require_auth();
        let mut c = Self::load(&env, id)?;
        if c.finished {
            return Err(Error::CircleFinished);
        }
        if c.started {
            return Err(Error::AlreadyStarted);
        }
        if member == c.organizer {
            return Err(Error::HostCannotLeave);
        }
        let i = c.members.first_index_of(&member).ok_or(Error::NotAMember)?;
        let refund = c.deposits.get_unchecked(i);
        c.members.remove(i);
        c.names.remove(i);
        c.paid.remove(i);
        c.missed.remove(i);
        c.received.remove(i);
        c.owed.remove(i);
        c.deposits.remove(i);
        Self::save(&env, &c);
        Self::bump(&env, &member, |r| r.circles_joined = r.circles_joined.saturating_sub(1));
        if refund > 0 {
            Self::money(&env).transfer(&env.current_contract_address(), &member, &refund);
        }
        Left { id, member }.publish(&env);
        Ok(())
    }

    /// Host only, before the circle starts: call it off. Every deposit is
    /// set aside for its member to collect.
    pub fn cancel(env: Env, id: u32) -> Result<(), Error> {
        let mut c = Self::load(&env, id)?;
        c.organizer.require_auth();
        if c.finished {
            return Err(Error::CircleFinished);
        }
        if c.started {
            return Err(Error::AlreadyStarted);
        }
        c.cancelled = true;
        c.open = false;
        c.finished = true;
        Self::release_deposits(&mut c);
        for m in c.members.iter() {
            Self::bump(&env, &m, |r| r.circles_joined = r.circles_joined.saturating_sub(1));
        }
        Self::save(&env, &c);
        Cancelled { id }.publish(&env);
        Ok(())
    }

    /// Host only: begin turn 1. Needs at least two members.
    pub fn start(env: Env, id: u32) -> Result<(), Error> {
        let mut c = Self::load(&env, id)?;
        c.organizer.require_auth();
        if c.finished {
            return Err(Error::CircleFinished);
        }
        if c.started {
            return Err(Error::AlreadyStarted);
        }
        if c.members.len() < 2 {
            return Err(Error::NeedTwoMembers);
        }
        if c.order_mode == ORDER_RANDOM {
            // Draw the collecting order. Before the start every member is in
            // the same position (no payments, equal deposits), so only the
            // members and their names move.
            let n = c.members.len();
            let mut order: Vec<u32> = Vec::new(&env);
            for i in 0..n {
                order.push_back(i);
            }
            env.prng().shuffle(&mut order);
            Self::reorder(&env, &mut c, &order);
            OrderSet { id, random: true }.publish(&env);
        }
        let now = env.ledger().timestamp();
        c.started = true;
        c.start_time = now;
        c.round_ends_at = now.saturating_add(c.round_duration);
        Self::save(&env, &c);
        Started {
            id,
            members: c.members.len(),
        }
        .publish(&env);
        Ok(())
    }

    /// Host only: let new members join, or stop them.
    pub fn set_open(env: Env, id: u32, open: bool) -> Result<(), Error> {
        let mut c = Self::load(&env, id)?;
        c.organizer.require_auth();
        if c.finished {
            return Err(Error::CircleFinished);
        }
        c.open = open;
        Self::save(&env, &c);
        Ok(())
    }

    /// Host only, before the start, in a host-ordered circle: set who
    /// collects when. `order` lists every member exactly once.
    pub fn set_order(env: Env, id: u32, order: Vec<Address>) -> Result<(), Error> {
        let mut c = Self::load(&env, id)?;
        c.organizer.require_auth();
        if c.finished {
            return Err(Error::CircleFinished);
        }
        if c.started {
            return Err(Error::AlreadyStarted);
        }
        if c.order_mode != ORDER_HOST || order.len() != c.members.len() {
            return Err(Error::BadOrder);
        }
        let mut positions: Vec<u32> = Vec::new(&env);
        for m in order.iter() {
            let i = c.members.first_index_of(&m).ok_or(Error::BadOrder)?;
            if positions.contains(&i) {
                return Err(Error::BadOrder);
            }
            positions.push_back(i);
        }
        Self::reorder(&env, &mut c, &positions);
        Self::save(&env, &c);
        OrderSet { id, random: false }.publish(&env);
        Ok(())
    }

    /// Ask another member to swap collecting places with you. Both of you
    /// must not have collected yet in this rotation. Asking again replaces
    /// your earlier request.
    pub fn request_swap(env: Env, id: u32, member: Address, with: Address) -> Result<(), Error> {
        member.require_auth();
        let c = Self::load(&env, id)?;
        Self::check_swap(&c, &member, &with)?;
        let key = DataKey::Swap(id, member.clone());
        env.storage().persistent().set(&key, &with);
        env.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        SwapAsked { id, member, with }.publish(&env);
        Ok(())
    }

    /// Accept a swap that `requester` asked you for: you take each other's
    /// places in the collecting order.
    pub fn accept_swap(env: Env, id: u32, member: Address, requester: Address) -> Result<(), Error> {
        member.require_auth();
        let mut c = Self::load(&env, id)?;
        let key = DataKey::Swap(id, requester.clone());
        let asked: Option<Address> = env.storage().persistent().get(&key);
        if asked != Some(member.clone()) {
            return Err(Error::NoSwapRequest);
        }
        let (a, b) = Self::check_swap(&c, &requester, &member)?;
        Self::swap_places(&mut c, a, b);
        env.storage().persistent().remove(&key);
        Self::save(&env, &c);
        Swapped {
            id,
            member: requester,
            with: member,
        }
        .publish(&env);
        Ok(())
    }

    /// Withdraw a swap request you made.
    pub fn cancel_swap(env: Env, id: u32, member: Address) -> Result<(), Error> {
        member.require_auth();
        env.storage().persistent().remove(&DataKey::Swap(id, member));
        Ok(())
    }

    // ---------- each turn ----------

    /// Pay your contribution for the current turn. If you are the last one
    /// to pay, the pot goes straight to this turn's recipient.
    pub fn contribute(env: Env, id: u32, member: Address) -> Result<(), Error> {
        member.require_auth();

        let mut c = Self::load(&env, id)?;
        if c.finished {
            return Err(Error::CircleFinished);
        }
        if !c.started {
            return Err(Error::NotStarted);
        }
        let index = c.members.first_index_of(&member).ok_or(Error::NotAMember)?;
        if env.ledger().timestamp() > c.round_ends_at {
            return Err(Error::RoundOverdue);
        }
        if c.paid.get_unchecked(index) {
            return Err(Error::AlreadyPaidThisRound);
        }

        c.paid.set(index, true);
        c.paid_count += 1;
        c.pot += c.contribution;

        Self::money(&env).transfer(&member, &env.current_contract_address(), &c.contribution);
        Self::bump(&env, &member, |r| r.turns_paid += 1);
        Contributed {
            id,
            member,
            round: c.current_round,
            amount: c.contribution,
        }
        .publish(&env);

        if c.paid_count == c.members.len() {
            Self::payout(&env, &mut c);
        }
        Self::save(&env, &c);
        Ok(())
    }

    /// After a turn's deadline anyone can close it. Members who did not pay
    /// are marked; where they have a deposit it pays their share. The
    /// recipient gets everything that came in.
    pub fn close_round(env: Env, id: u32) -> Result<(), Error> {
        let mut c = Self::load(&env, id)?;
        if c.finished {
            return Err(Error::CircleFinished);
        }
        if !c.started {
            return Err(Error::NotStarted);
        }
        if env.ledger().timestamp() <= c.round_ends_at {
            return Err(Error::RoundStillOpen);
        }
        Self::payout(&env, &mut c);
        Self::save(&env, &c);
        Ok(())
    }

    /// Collect money waiting in the book under your name: an undelivered
    /// payout, catch-up from late joiners, or a returned deposit.
    /// Anyone can trigger it; the money only ever goes to the member.
    pub fn claim(env: Env, id: u32, member: Address) -> Result<(), Error> {
        let mut c = Self::load(&env, id)?;
        let index = c.members.first_index_of(&member).ok_or(Error::NotAMember)?;
        let amount = c.owed.get_unchecked(index);
        if amount <= 0 {
            return Err(Error::NothingToClaim);
        }
        c.owed.set(index, 0);
        Self::save(&env, &c);
        let sent = Self::money(&env).try_transfer(&env.current_contract_address(), &member, &amount);
        if !matches!(sent, Ok(Ok(()))) {
            return Err(Error::PayoutFailed);
        }
        Claimed { id, member, amount }.publish(&env);
        Ok(())
    }

    // ---------- reading the book ----------

    /// The token every circle in this book is paid in.
    pub fn token(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Token).unwrap()
    }

    pub fn circle_count(env: Env) -> u32 {
        env.storage().instance().get(&DataKey::Count).unwrap_or(0)
    }

    pub fn get_circle(env: Env, id: u32) -> Result<Circle, Error> {
        Self::load(&env, id)
    }

    /// A member's record across every circle in this book.
    pub fn get_reputation(env: Env, member: Address) -> Reputation {
        Self::rep(&env, &member)
    }

    /// Records for several members at once, in the same order.
    pub fn get_reputations(env: Env, members: Vec<Address>) -> Vec<Reputation> {
        let mut out = Vec::new(&env);
        for m in members.iter() {
            out.push_back(Self::rep(&env, &m));
        }
        out
    }

    /// For each member of the circle, in order, who they have asked to swap
    /// places with (None if nobody).
    pub fn get_swap_requests(env: Env, id: u32) -> Result<Vec<Option<Address>>, Error> {
        let c = Self::load(&env, id)?;
        let mut out = Vec::new(&env);
        for m in c.members.iter() {
            let asked: Option<Address> = env.storage().persistent().get(&DataKey::Swap(id, m));
            out.push_back(asked);
        }
        Ok(out)
    }

    /// Who `member` has asked to swap places with in this circle, if anyone.
    pub fn get_swap_request(env: Env, id: u32, member: Address) -> Option<Address> {
        env.storage().persistent().get(&DataKey::Swap(id, member))
    }

    /// Up to `limit` circles starting at `start`, oldest first.
    pub fn get_circles(env: Env, start: u32, limit: u32) -> Vec<Circle> {
        let count = Self::circle_count(env.clone());
        let end = start.saturating_add(limit).min(count);
        let mut out = Vec::new(&env);
        for id in start..end {
            if let Ok(c) = Self::load(&env, id) {
                out.push_back(c);
            }
        }
        out
    }
}

// ---------- internals ----------

impl AjoCircle {
    fn money(env: &Env) -> token::Client<'_> {
        let token: Address = env.storage().instance().get(&DataKey::Token).unwrap();
        token::Client::new(env, &token)
    }

    fn check_name(name: &String) -> Result<(), Error> {
        if name.len() == 0 || name.len() > MAX_NAME_LEN {
            return Err(Error::BadName);
        }
        Ok(())
    }

    fn load(env: &Env, id: u32) -> Result<Circle, Error> {
        env.storage()
            .persistent()
            .get(&DataKey::Circle(id))
            .ok_or(Error::CircleNotFound)
    }

    fn save(env: &Env, c: &Circle) {
        let key = DataKey::Circle(c.id);
        env.storage().persistent().set(&key, c);
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    fn rep(env: &Env, member: &Address) -> Reputation {
        env.storage()
            .persistent()
            .get(&DataKey::Rep(member.clone()))
            .unwrap_or_default()
    }

    fn put_rep(env: &Env, member: &Address, r: &Reputation) {
        let key = DataKey::Rep(member.clone());
        env.storage().persistent().set(&key, r);
        env.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    fn bump(env: &Env, member: &Address, change: impl FnOnce(&mut Reputation)) {
        let mut r = Self::rep(env, member);
        change(&mut r);
        Self::put_rep(env, member, &r);
    }

    /// Rebuild the per-member lists so that new position i holds the member
    /// that was at old position order[i].
    fn reorder(env: &Env, c: &mut Circle, order: &Vec<u32>) {
        let (mut m, mut nm, mut pd, mut ms, mut rc, mut ow, mut dp) = (
            Vec::new(env),
            Vec::new(env),
            Vec::new(env),
            Vec::new(env),
            Vec::new(env),
            Vec::new(env),
            Vec::new(env),
        );
        for i in order.iter() {
            m.push_back(c.members.get_unchecked(i));
            nm.push_back(c.names.get_unchecked(i));
            pd.push_back(c.paid.get_unchecked(i));
            ms.push_back(c.missed.get_unchecked(i));
            rc.push_back(c.received.get_unchecked(i));
            ow.push_back(c.owed.get_unchecked(i));
            dp.push_back(c.deposits.get_unchecked(i));
        }
        c.members = m;
        c.names = nm;
        c.paid = pd;
        c.missed = ms;
        c.received = rc;
        c.owed = ow;
        c.deposits = dp;
    }

    /// Both members are in the circle and neither has collected yet in the
    /// current rotation. Returns their positions.
    fn check_swap(c: &Circle, a: &Address, b: &Address) -> Result<(u32, u32), Error> {
        if c.finished {
            return Err(Error::CircleFinished);
        }
        let pa = c.members.first_index_of(a).ok_or(Error::NotAMember)?;
        let pb = c.members.first_index_of(b).ok_or(Error::NotAMember)?;
        if pa == pb {
            return Err(Error::BadOrder);
        }
        if c.started {
            let here = c.current_round % c.members.len();
            if pa < here || pb < here {
                return Err(Error::AlreadyCollected);
            }
        }
        Ok((pa, pb))
    }

    fn swap_places(c: &mut Circle, a: u32, b: u32) {
        fn sw<T: soroban_sdk::IntoVal<soroban_sdk::Env, soroban_sdk::Val> + soroban_sdk::TryFromVal<soroban_sdk::Env, soroban_sdk::Val>>(v: &mut Vec<T>, a: u32, b: u32) {
            let x = v.get_unchecked(a);
            let y = v.get_unchecked(b);
            v.set(a, y);
            v.set(b, x);
        }
        sw(&mut c.members, a, b);
        sw(&mut c.names, a, b);
        sw(&mut c.paid, a, b);
        sw(&mut c.missed, a, b);
        sw(&mut c.received, a, b);
        sw(&mut c.owed, a, b);
        sw(&mut c.deposits, a, b);
    }

    /// Write a new member at the end of the book, with their deposit.
    fn add_member(env: &Env, c: &mut Circle, member: &Address, name: &String) {
        Self::bump(env, member, |r| r.circles_joined += 1);
        c.members.push_back(member.clone());
        c.names.push_back(name.clone());
        c.paid.push_back(false);
        c.missed.push_back(0);
        c.received.push_back(0);
        c.owed.push_back(0);
        c.deposits.push_back(c.deposit);
    }

    /// Set every remaining deposit aside for its member to collect.
    fn release_deposits(c: &mut Circle) {
        for i in 0..c.members.len() {
            let left = c.deposits.get_unchecked(i);
            if left > 0 {
                c.owed.set(i, c.owed.get_unchecked(i) + left);
                c.deposits.set(i, 0);
            }
        }
    }

    /// Close the current turn: pay the pot to whoever's turn it is, mark
    /// anyone who did not pay, and open the next turn.
    fn payout(env: &Env, c: &mut Circle) {
        let round = c.current_round;
        let n = c.members.len();
        let pos = round % n;
        let recipient = c.members.get_unchecked(pos);
        let finishing = round + 1 == n * c.cycles;

        let mut defaulters = 0u32;
        let mut covered = 0u32;
        for i in 0..n {
            let missed_now = !c.paid.get_unchecked(i);
            if missed_now || finishing {
                // One reputation write per member, even at the last turn.
                let m = c.members.get_unchecked(i);
                Self::bump(env, &m, |r| {
                    if missed_now {
                        r.turns_missed += 1;
                    }
                    if finishing {
                        r.circles_completed += 1;
                    }
                });
            }
            if missed_now {
                c.missed.set(i, c.missed.get_unchecked(i) + 1);
                defaulters += 1;
                // A deposit pays the share of a member who did not.
                let left = c.deposits.get_unchecked(i);
                if left >= c.contribution {
                    c.deposits.set(i, left - c.contribution);
                    c.pot += c.contribution;
                    covered += 1;
                }
            }
            c.paid.set(i, false);
        }

        let amount = c.pot;
        c.received.set(pos, c.received.get_unchecked(pos) + amount);
        c.pot = 0;
        c.paid_count = 0;
        c.current_round = round + 1;

        // The next turn keeps the agreed calendar when things run on time.
        // If this turn was closed late, the next member still gets a full
        // window to be paid, so a late close can never skip someone's turn.
        let now = env.ledger().timestamp();
        let mut next = c.round_ends_at.saturating_add(c.round_duration);
        if next <= now {
            next = now.saturating_add(c.round_duration);
        }
        c.round_ends_at = next;

        if amount > 0 {
            // One member's wallet not being ready must never lock everyone
            // else's money: if the payout cannot be delivered, the turn
            // still closes and the pot waits in the book for that member.
            let sent =
                Self::money(env).try_transfer(&env.current_contract_address(), &recipient, &amount);
            if !matches!(sent, Ok(Ok(()))) {
                c.owed.set(pos, c.owed.get_unchecked(pos) + amount);
            }
        }
        PaidOut {
            id: c.id,
            member: recipient,
            round,
            amount,
            defaulters,
            covered,
        }
        .publish(env);

        if finishing {
            c.finished = true;
            c.open = false;
            Self::release_deposits(c);
            CircleFinished { id: c.id }.publish(env);
        }
    }
}

#[cfg(test)]
mod test;
