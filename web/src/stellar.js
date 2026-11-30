// AjoBook on Stellar: the Esusu circles page.
// All network work lives in stellar-chain.js; this file is the page.
// Every sentence a person reads goes through t() so it can be shown in
// English, Pidgin, Yoruba, Igbo or Hausa (see i18n.js).
import * as freighterModule from "@stellar/freighter-api";
import qrcode from "qrcode-generator";
import { t, onLangChange } from "./i18n.js";
import { STELLAR } from "./stellar-config.js";
import {
  ANYONE,
  MONEY,
  NETWORK,
  ORDER,
  allowWalletToHold,
  createBook,
  explain,
  fromUnits,
  fundWithFriendbot,
  isContractAddress,
  joinCost,
  moneyBySac,
  openBook,
  toUnits,
  uploadContractCode,
  walletMoney,
} from "./stellar-chain.js";

const freighter = freighterModule.default?.requestAccess ? freighterModule.default : freighterModule;

const $ = (id) => document.getElementById(id);
const STORE_KEY = "ajobook.stellar.book";
const NOTIFY_KEY = "ajobook.notify";

// ---------- state ----------

let contractId = pickBook();
let wallet = null; // { publicKey, signTransaction }
let book = null; // the contract, opened with the current wallet (or read-only)
let money = MONEY.XLM;
let holdings = null; // what the connected wallet holds: { exists, balance, canHold }
let circles = [];
// A circle opened from an invite link (?circle=3). It is the only circle a
// visitor who is not yet a member can open, and they see just enough to join.
const invitedParam = new URLSearchParams(location.search).get("circle");
const invited = invitedParam !== null && /^\d+$/.test(invitedParam) ? Number(invitedParam) : -1;
let active = invited; // index into `circles` of the page that is open (-1 = none)
let deskOpen = false; // is the "start a new circle" form showing?
let history = null; // the book's recent history, newest first (null = not loaded)
let joinNameDraft = ""; // what a visitor has typed in the "join" line, kept across refreshes
let busy = false;
// Extra details for the open circle, loaded after the page draws.
let extras = { circle: -1, reps: null, swaps: null, myRep: null, key: "" };
let orderDraft = null; // host's collecting order being arranged: { circle, members: [addr] }

function pickBook() {
  const fromLink = new URLSearchParams(location.search).get("book");
  if (fromLink === "new") return ""; // ?book=new: show the setup screen to start another book
  if (fromLink && isContractAddress(fromLink)) return fromLink;
  if (STELLAR.circles && isContractAddress(STELLAR.circles)) return STELLAR.circles;
  try {
    const saved = localStorage.getItem(STORE_KEY);
    if (saved && isContractAddress(saved)) return saved;
  } catch {}
  return "";
}

// ---------- small helpers ----------

const short = (a) => `${a.slice(0, 4)}…${a.slice(-4)}`;
const amount = (units) => (money.symbol === "USDC" ? `$${fromUnits(units, money.decimals)}` : `${fromUnits(units, money.decimals)} ${money.symbol}`);
// Round down to 2 decimals for the small balance in the top bar.
const amountShort = (units) => amount(BigInt(units) - (BigInt(units) % 10n ** BigInt(money.decimals - 2)));
const nowSec = () => BigInt(Math.floor(Date.now() / 1000));
const inviteLink = (id) => {
  const q = new URLSearchParams();
  if (contractId !== STELLAR.circles) q.set("book", contractId);
  q.set("circle", String(id));
  return `${location.origin}${location.pathname}?${q}`;
};
const qrSvg = (text) => {
  const q = qrcode(0, "M");
  q.addData(text);
  q.make();
  return q.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
};
const freqWord = (secs) => {
  const s = Number(secs);
  const named = { 300: "every 5 minutes", 86400: "daily", 604800: "weekly", 2592000: "monthly", 7776000: "every 3 months" };
  if (named[s]) return t(named[s]);
  return s < 86400 ? t("every {n} minutes", { n: Math.max(1, Math.round(s / 60)) }) : t("every {n} days", { n: Math.round(s / 86400) });
};
const whenWords = (ts) => {
  const d = new Date(Number(ts) * 1000);
  const soon = Math.abs(d.getTime() - Date.now()) < 24 * 3600 * 1000;
  return soon
    ? d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
};
/** "2d 4h", "3h 10m", "5m" until a unix time. */
const timeLeft = (ts) => {
  let s = Math.max(0, Number(ts) - Date.now() / 1000);
  const d = Math.floor(s / 86400);
  s -= d * 86400;
  const h = Math.floor(s / 3600);
  const m = Math.max(1, Math.floor((s - h * 3600) / 60));
  return d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${m}m` : `${m}m`;
};
const txLink = (hash) => (hash ? `<a href="${NETWORK.explorer}/tx/${hash}" target="_blank" rel="noopener">${t("see it on Stellar")} ↗</a>` : "");
const waLink = (text) => `https://wa.me/?text=${encodeURIComponent(text)}`;
const stable = (v) => JSON.stringify(v, (k, x) => (typeof x === "bigint" ? x.toString() : x));

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
}

function note(msg, cls = "") {
  const el = $("note");
  el.hidden = !msg;
  el.className = `note ${cls}`.trim();
  el.innerHTML = msg || "";
}

/** Run one signed action: say what's happening, wait, say how it went, refresh. */
async function act(label, fn, { paying = false } = {}) {
  if (busy) return false;
  busy = true;
  note(t("{action}… your wallet will ask you to sign.", { action: label }));
  try {
    const out = await fn();
    note(`${t("{action} — done.", { action: label })} ${txLink(out?.hash)}`, "ok");
    busy = false;
    await refresh();
    return out || true;
  } catch (e) {
    console.error(e);
    note(`${t("That didn’t go through:")} ${escapeHtml(t(explain(e, { paying })))}`, "err");
    busy = false;
    return false;
  }
}

// ---------- wallet ----------

async function connect({ quiet = false } = {}) {
  try {
    const installed = await freighter.isConnected();
    if (!installed?.isConnected) {
      if (!quiet)
        note(
          `${t("AjoBook on Stellar signs with the Freighter wallet.")} <a href="https://www.freighter.app" target="_blank" rel="noopener">${t("Install Freighter")} ↗</a>. ${t("Switch it to Test Net, then come back.")}`,
          "err"
        );
      return false;
    }
    let address = "";
    if (quiet) {
      const allowed = await freighter.isAllowed();
      if (!allowed?.isAllowed) return false;
      address = (await freighter.getAddress())?.address || "";
    } else {
      const access = await freighter.requestAccess();
      if (access?.error) throw new Error(access.error.message || String(access.error));
      address = access?.address || "";
    }
    if (!address) return false;
    const network = await freighter.getNetwork();
    if (network?.networkPassphrase && network.networkPassphrase !== NETWORK.passphrase) {
      note(t("Your wallet is on another network. In Freighter, switch the network to Test Net, then open your wallet again."), "err");
      return false;
    }
    wallet = { publicKey: address, signTransaction: freighter.signTransaction };
    book = contractId ? openBook(contractId, wallet) : null;
    extras = { circle: -1, reps: null, swaps: null, myRep: null, key: "" };
    if (!quiet) note("");
    await refresh();
    return true;
  } catch (e) {
    console.error(e);
    if (!quiet) note(`${t("Couldn’t open the wallet:")} ${escapeHtml(t(explain(e)))}`, "err");
    return false;
  }
}

function signOut() {
  wallet = null;
  deskOpen = false;
  $("new-circle-btn").textContent = t("＋ Start a new circle");
  holdings = null;
  extras = { circle: -1, reps: null, swaps: null, myRep: null, key: "" };
  book = contractId ? openBook(contractId, null) : null;
  note("");
  refresh();
}

function renderWallet() {
  $("connect-btn").hidden = Boolean(wallet);
  $("wallet-info").hidden = !wallet;
  if (!wallet) {
    $("wallet-help").hidden = true;
    return;
  }
  $("wallet-addr").textContent = short(wallet.publicKey);
  $("wallet-addr").title = wallet.publicKey;
  $("wallet-balance").textContent = holdings?.exists ? amountShort(holdings.balance) : "";

  // Anything standing between this wallet and paying in.
  const help = $("wallet-help");
  if (holdings && !holdings.exists) {
    help.hidden = false;
    help.innerHTML = `<div class="help-row"><p><b>${t("This wallet is brand new on Stellar testnet.")}</b> ${t("Get free test XLM to switch it on.")}</p>
      <button class="btn btn-ink" id="friendbot-btn">${t("Get free test XLM")}</button></div>`;
    $("friendbot-btn").onclick = async () => {
      note(t("Asking the test faucet…"));
      try {
        await fundWithFriendbot(wallet.publicKey);
        note(t("Your wallet has test XLM now."), "ok");
        await refresh();
      } catch (e) {
        note(escapeHtml(t(explain(e))), "err");
      }
    };
  } else if (holdings && !holdings.canHold) {
    help.hidden = false;
    help.innerHTML = `<div class="help-row"><p><b>${t("This wallet can’t hold {money} yet.", { money: escapeHtml(money.symbol) })}</b>
      ${t("Add it once, then get free test {money} from", { money: escapeHtml(money.symbol) })}
      <a href="https://faucet.circle.com" target="_blank" rel="noopener">faucet.circle.com ↗</a> (Stellar Testnet).</p>
      <button class="btn btn-ink" id="trust-btn">${t("Add {money} to my wallet", { money: escapeHtml(money.symbol) })}</button></div>`;
    $("trust-btn").onclick = () => act(t("Adding {money} to your wallet", { money: money.symbol }), () => allowWalletToHold(wallet, money));
  } else {
    help.hidden = true;
  }
}

// ---------- loading the book ----------

async function refresh() {
  if (!contractId) {
    if (wallet) holdings = await walletMoney(wallet.publicKey, MONEY.XLM).catch(() => null);
    renderWallet();
    const btn = document.getElementById("setup-btn");
    if (!btn || btn.dataset.state !== (wallet ? "setup" : "connect")) renderSetup();
    return;
  }
  renderWallet();
  if (!book) book = openBook(contractId, wallet);
  try {
    const [token, list] = await Promise.all([book.token(), book.circles()]);
    money = moneyBySac(token);
    circles = list;
    const visible = visibleCircles();
    if (!visible.includes(active)) active = visible.length ? visible[0] : -1;
    if (wallet) holdings = await walletMoney(wallet.publicKey, money).catch(() => null);
  } catch (e) {
    console.error(e);
    $("sheet").innerHTML = `<p class="sheet-loading">${t("Couldn’t open the book —")} ${escapeHtml(t(explain(e)))} <button class="btn" id="retry-btn">${t("Try again")}</button></p>`;
    $("retry-btn").onclick = refresh;
    return;
  }
  document.querySelectorAll(".cur").forEach((s) => (s.textContent = money.symbol));
  $("chain-line").textContent = t("Kept on Stellar and paid in {money}", { money: money.symbol });
  $("contract-link").hidden = false;
  $("contract-link").href = `${NETWORK.explorer}/contract/${contractId}`;
  renderWallet();
  renderTabs();
  renderSheet();
  $("new-circle-btn").hidden = !wallet;
  $("circle-desk").hidden = !(wallet && deskOpen);
  checkReminders();
  // The history is a nice-to-have: load it after the page, and never let it break the book.
  book
    .history()
    .then((h) => {
      history = h;
      renderHistory();
    })
    .catch((e) => console.warn("history unavailable", e));
}

function renderTabs() {
  const nav = $("page-tabs");
  const visible = visibleCircles();
  if (visible.length <= 1) {
    nav.innerHTML = "";
    return;
  }
  nav.innerHTML = visible
    .map((i) => [circles[i], i])
    .map(
      ([c, i]) => `<button class="page-tab" role="tab" aria-selected="${i === active}" data-circle="${i}">
        ${escapeHtml(c.name)}${c.finished ? `<span class="tab-closed">· ${t("done")}</span>` : ""}
      </button>`
    )
    .join("");
  nav.querySelectorAll("[data-circle]").forEach((b) => {
    b.onclick = () => {
      active = Number(b.dataset.circle);
      renderTabs();
      renderSheet();
    };
  });
}

// The app only opens the circles this wallet belongs to, plus the one it was
// invited to. (The book itself is public on Stellar: this keeps other
// people's circles out of the way, it does not make them secret.)
const isMine = (c) => Boolean(wallet) && c.members.includes(wallet.publicKey);
const visibleCircles = () => circles.map((c, i) => i).filter((i) => isMine(circles[i]) || i === invited);

/** Reputation, pending swaps and my own record for the open circle; redraw if anything changed. */
function loadExtras(c) {
  if (!book) return;
  const id = Number(c.id);
  const mine = isMine(c);
  const jobs = [
    mine ? book.reputations(c.members) : Promise.resolve(null),
    mine && !c.finished ? book.swapRequests(id) : Promise.resolve(null),
    wallet && !mine ? book.reputations([wallet.publicKey]).then((r) => r[0]) : Promise.resolve(null),
  ];
  Promise.all(jobs)
    .then(([reps, swaps, myRep]) => {
      const next = { circle: id, reps, swaps, myRep };
      const key = stable(next);
      if (key === extras.key || circles[active]?.id !== c.id) return;
      extras = { ...next, key };
      renderSheet();
    })
    .catch((e) => console.warn("extras unavailable", e));
}

const repBadge = (r) => {
  if (!r) return "";
  const done = Number(r.circles_completed);
  const missed = Number(r.turns_missed);
  if (done === 0 && missed === 0) return `<span class="tag">${t("new")}</span>`;
  return `<span class="tag rep" title="${escapeHtml(t("Across every circle in this book: {done} completed, {paid} turns paid, {missed} missed", { done, paid: Number(r.turns_paid), missed }))}">★ ${t("{done} done · {missed} missed", { done, missed })}</span>`;
};

// ---------- one circle = one page of the book ----------

function renderSheet() {
  const sheet = $("sheet");
  if (active < 0 || !circles[active]) {
    sheet.innerHTML = `
      <header class="sheet-head">
        <span class="sheet-kicker">Esusu</span>
        <h2 class="sheet-title">${wallet ? t("You’re not in a circle yet") : t("Your circles")}</h2>
      </header>
      <p class="empty-invite">${
        wallet
          ? t("Start a new circle and share its link, or open the invite link your host sent you.")
          : t("Open your wallet to see the circles you belong to. Each circle is only shown to its own members.")
      }</p>
      <div class="page-actions">${
        wallet
          ? `<button class="btn btn-ink" data-new-circle>${t("＋ Start a new circle")}</button>`
          : `<button class="btn btn-ink" data-connect>${t("Open my wallet")}</button>`
      }</div>
      ${`<div class="blank-rule"></div>`.repeat(3)}`;
    sheet.querySelector("[data-connect]")?.addEventListener("click", () => connect());
    sheet.querySelector("[data-new-circle]")?.addEventListener("click", () => openDesk());
    return;
  }

  const c = circles[active];
  const id = Number(c.id);
  const n = c.members.length;
  const cycles = Number(c.cycles || 1);
  const round = Number(c.current_round);
  const pos = n ? round % n : 0; // whose turn it is
  const rotation = n ? Math.floor(round / n) + 1 : 1;
  const totalTurns = n * cycles;
  const running = c.started && !c.finished;
  const gathering = !c.started && !c.finished;
  const overdue = running && nowSec() > c.round_ends_at;
  const myIndex = wallet ? c.members.indexOf(wallet.publicKey) : -1;
  const isMember = myIndex >= 0;
  const isHost = Boolean(wallet) && wallet.publicKey === c.organizer;
  const iPaid = isMember && c.paid[myIndex];
  const myOwed = isMember ? c.owed[myIndex] : 0n;
  const cost = joinCost(c);
  const orderMode = Number(c.order_mode || 0);
  const maxMissed = Number(c.max_missed ?? ANYONE);
  const strict = maxMissed !== ANYONE;
  const ex = extras.circle === id ? extras : { reps: null, swaps: null, myRep: null };

  const terms = [
    t("Each member puts in {amount} {often}", { amount: `<b>${amount(c.contribution)}</b>`, often: freqWord(c.round_duration) }),
    gathering
      ? t("{n} members so far", { n: `<b>${n}</b>` })
      : t("pot of {amount} per turn", { amount: `<b>${amount(c.contribution * BigInt(n))}</b>` }),
    c.deposit > 0n ? t("deposit of {amount} each", { amount: `<b>${amount(c.deposit)}</b>` }) : "",
    cycles > 1 ? t("{n} rounds: everyone collects {n} times", { n: `<b>${cycles}</b>` }) : "",
    c.cancelled
      ? t("the host called this circle off")
      : c.finished
        ? t("every turn has been paid")
        : gathering
          ? t("waiting for the host to start")
          : `${t("turn {x} of {total}", { x: round + 1, total: totalTurns })}${cycles > 1 ? ` (${t("round {r} of {n}", { r: rotation, n: cycles })})` : ""} · ${
              overdue ? `<b>${t("time is up")}</b>` : `${t("closes {when}", { when: `<b>${whenWords(c.round_ends_at)}</b>` })} (${t("in {time}", { time: timeLeft(c.round_ends_at) })})`
            }`,
  ]
    .filter(Boolean)
    .join(" · ");

  const rules = [
    orderMode === ORDER.HOST ? t("The host sets the collecting order.") : orderMode === ORDER.RANDOM ? t("The collecting order is drawn at random when the host starts.") : t("Members collect in the order they joined."),
    strict
      ? maxMissed === 0
        ? t("Only members with no missed turns in past circles can join.")
        : t("Only members with at most {n} missed turns in past circles can join.", { n: maxMissed })
      : "",
  ]
    .filter(Boolean)
    .join(" ");

  const rows = c.members
    .map((addr, i) => {
      const you = wallet && addr === wallet.publicKey;
      let status = "";
      if (c.owed[i] > 0n) status = `<span class="stamp stamp-wait">${t("{amount} waiting", { amount: amount(c.owed[i]) })}</span>`;
      else if (running && i === pos) status = `<span class="stamp stamp-turn">${t("Their turn")}</span>`;
      else if (c.received[i] > 0n) status = `<span class="stamp">${t("Collected {amount}", { amount: amount(c.received[i]) })}</span>`;
      const paidMark = running && c.paid[i] ? `<span class="stamp">${t("Paid ✓")}</span>` : "";
      const missed = c.missed[i] > 0 ? `<span class="missed">${t("missed {n}", { n: c.missed[i] })}</span>` : "";
      const depositUsed = c.deposit > 0n && c.started && !c.finished && c.deposits[i] < c.deposit ? `<span class="tag">${t("deposit used")}</span>` : "";
      const host = addr === c.organizer ? `<span class="tag">${t("host")}</span>` : "";
      return `<li class="entry">
        <span class="no">${i + 1}</span>
        <span class="who">
          <b>${escapeHtml(c.names[i] || t("Member"))}</b>
          <code title="${addr}">${short(addr)}</code>
          ${you ? `<span class="you-mark">— ${t("you")}</span>` : ""} ${host} ${repBadge(ex.reps?.[i])} ${missed} ${depositUsed}
        </span>
        <span class="leader" aria-hidden="true"></span>
        <span class="amt">${paidMark}</span>
        ${status}
      </li>`;
    })
    .join("");

  // What this visitor can do on this page, most important first.
  const actions = [];
  let joinForm = "";
  if (myOwed > 0n) actions.push(`<button class="btn btn-ink" data-claim>${t("Collect my {amount}", { amount: amount(myOwed) })}</button>`);
  if (overdue) actions.push(`<button class="btn btn-red" data-close-round>${t("Close this turn and pay out what came in")}</button>`);
  if (!c.finished) {
    const lateTooLate = c.started && round >= n;
    const repBlocked = strict && ex.myRep && Number(ex.myRep.turns_missed) > maxMissed;
    if (!wallet) {
      actions.push(`<button class="btn btn-ink" data-connect>${c.open ? t("Open my wallet to join") : t("Open my wallet")}</button>`);
    } else if (isMember) {
      if (running && !overdue && !iPaid) actions.push(`<button class="btn btn-ink" data-contribute>${t("Put in my {amount}", { amount: amount(c.contribution) })}</button>`);
      else if (running && iPaid) actions.push(`<p class="paid-note">${t("You’ve paid this turn ✓ — the pot goes out the moment the last person pays.")}</p>`);
      else if (gathering && !isHost) actions.push(`<p class="paid-note">${t("You’re in ✓ — the host starts the circle when everyone has joined.")}</p>`);
    } else if (!c.open) {
      actions.push(`<p class="paid-note">${t("The host has closed this circle to new members.")}</p>`);
    } else if (lateTooLate) {
      actions.push(`<p class="paid-note">${t("New members can only join during the first round.")}</p>`);
    } else if (repBlocked) {
      actions.push(
        `<p class="paid-note">${maxMissed === 0 ? `${t("Only members with no missed turns in past circles can join.")} ${t("{done} done · {missed} missed", { done: Number(ex.myRep.circles_completed), missed: Number(ex.myRep.turns_missed) })}` : t("This circle only takes members with at most {n} missed turns. Your record: {missed} missed.", { n: maxMissed, missed: Number(ex.myRep.turns_missed) })}</p>`
      );
    } else if (!overdue) {
      const parts = [
        cost.deposit > 0n ? t("{amount} deposit", { amount: amount(cost.deposit) }) : "",
        cost.catchUp > 0n ? t("{amount} catch-up for the turns already paid out", { amount: amount(cost.catchUp) }) : "",
        cost.thisTurn > 0n ? t("{amount} for this turn", { amount: amount(cost.thisTurn) }) : "",
      ].filter(Boolean);
      joinForm = `
        <form class="join-line" data-join>
          <input name="name" required maxlength="40" placeholder="${escapeHtml(t("Write your name"))}" aria-label="${escapeHtml(t("Your name"))}" value="${escapeHtml(joinNameDraft)}" />
          <button class="btn btn-ink" type="submit">${cost.total > 0n ? t("Join — {amount}", { amount: amount(cost.total) }) : t("Join the circle")}</button>
        </form>
        <p class="cost-note">${
          parts.length
            ? `${t("Joining costs {parts}.", { parts: parts.join(" + ") })}${c.started ? ` ${t("You’ll collect last.")}` : ""}${cost.deposit > 0n ? ` ${t("Your deposit comes back at the end if you never miss a turn.")}` : ""}`
            : t("Joining is free. You pay in once the host starts the circle.")
        }</p>`;
    }
  }

  // Swap requests: one asked of me, or one I made.
  let swapBox = "";
  if (isMember && !c.finished && ex.swaps) {
    const canSwap = (i) => !running || i >= pos;
    const incoming = ex.swaps.map((w, j) => (w === wallet.publicKey ? j : -1)).filter((j) => j >= 0 && canSwap(j) && canSwap(myIndex));
    const mineTo = ex.swaps[myIndex] ? c.members.indexOf(ex.swaps[myIndex]) : -1;
    const asks = incoming
      .map(
        (j) => `<div class="swap-ask"><p>${t("{name} asks to swap places with you: you’d collect at turn {theirs} instead of turn {mine}.", {
          name: `<b>${escapeHtml(c.names[j])}</b>`,
          theirs: j + 1,
          mine: myIndex + 1,
        })}</p><button class="btn btn-ink" data-accept-swap="${c.members[j]}">${t("Accept the swap")}</button></div>`
      )
      .join("");
    const others = c.members.map((a, j) => j).filter((j) => j !== myIndex && canSwap(j));
    let ask = "";
    if (mineTo >= 0) {
      ask = `<p class="slip-note">${t("You asked {name} to swap places. Waiting for them to accept.", { name: `<b>${escapeHtml(c.names[mineTo])}</b>` })}
        <button class="btn-quiet" data-cancel-swap>${t("Withdraw")}</button></p>`;
    } else if (canSwap(myIndex) && others.length) {
      ask = `<form class="swap-form" data-swap>
          <label>${t("Need your turn sooner or later? Ask someone to swap places:")}
            <select name="with">${others.map((j) => `<option value="${c.members[j]}">${j + 1}. ${escapeHtml(c.names[j])}</option>`).join("")}</select>
          </label>
          <button class="btn" type="submit">${t("Ask to swap")}</button>
        </form>`;
    }
    if (asks || ask) swapBox = `<div class="swap-box">${asks}${ask}</div>`;
  }

  // Reminders: calendar, WhatsApp, notifications.
  let reminders = "";
  if (isMember && running) {
    const notifyOn = notifyEnabled();
    reminders = `<div class="reminders">
        <span class="reminders-title">${t("Reminders")}</span>
        <button class="btn" type="button" data-calendar>📅 ${t("Add the turns to my calendar")}</button>
        <a class="btn" href="${waLink(reminderText(c, round, pos))}" target="_blank" rel="noopener">💬 ${t("Remind the group on WhatsApp")}</a>
        <button class="btn" type="button" data-notify>${notifyOn ? `🔔 ${t("Notifications on")}` : `🔕 ${t("Notify me before deadlines")}`}</button>
      </div>`;
  }

  const hostTools = [];
  if (isHost && !c.finished) {
    if (gathering) {
      hostTools.push(
        n >= 2
          ? `<button class="btn btn-ink" data-start>${t("Start the circle with {n} members", { n })}</button>`
          : `<button class="btn" disabled>${t("Start the circle (needs 2 members)")}</button>`
      );
      hostTools.push(`<button class="btn btn-red" data-cancel>${t("Call it off")}</button>`);
    }
    hostTools.push(
      c.open
        ? `<button class="btn" data-set-open="false">${t("Stop new members joining")}</button>`
        : `<button class="btn" data-set-open="true">${t("Let new members join")}</button>`
    );
  }
  if (gathering && isMember && !isHost) hostTools.push(`<button class="btn" data-leave>${t("Leave the circle")}</button>`);

  // The host arranges the collecting order before starting.
  let orderBox = "";
  if (isHost && gathering && orderMode === ORDER.HOST && n >= 2) {
    if (!orderDraft || orderDraft.circle !== id || orderDraft.members.length !== n || orderDraft.members.some((a) => !c.members.includes(a))) {
      orderDraft = { circle: id, members: [...c.members] };
    }
    const changed = orderDraft.members.some((a, i) => a !== c.members[i]);
    orderBox = `<div class="order-box">
        <h3 class="history-title">${t("Set the collecting order")}</h3>
        <ol class="order-list">${orderDraft.members
          .map((a, i) => {
            const name = c.names[c.members.indexOf(a)];
            return `<li><span>${escapeHtml(name)}</span>
              <button class="btn-quiet" data-move="${i}" data-dir="-1" ${i === 0 ? "disabled" : ""} aria-label="${escapeHtml(t("Move up"))}">↑</button>
              <button class="btn-quiet" data-move="${i}" data-dir="1" ${i === n - 1 ? "disabled" : ""} aria-label="${escapeHtml(t("Move down"))}">↓</button></li>`;
          })
          .join("")}</ol>
        <button class="btn btn-ink" data-save-order ${changed ? "" : "disabled"}>${t("Save this order")}</button>
      </div>`;
  }

  const link = inviteLink(id);
  const invite =
    c.open && !c.finished && !(c.started && round >= n)
      ? `<div class="invite">${qrSvg(link)}
          <div class="invite-text"><b>${gathering ? t("Invite your members") : t("New members can still join")}</b>
            ${t("Scan the code or open the link, then write your name in the book.")}
            <code>${escapeHtml(link)}</code>
            <span class="invite-buttons">
              <button class="btn" type="button" data-copy>${t("Copy the link")}</button>
              <a class="btn" href="${waLink(t("Join our Ajo circle “{name}” on AjoBook: {link}", { name: c.name, link }))}" target="_blank" rel="noopener">💬 ${t("Share on WhatsApp")}</a>
            </span></div>
        </div>`
      : "";

  sheet.innerHTML = `
    <header class="sheet-head">
      <div class="sheet-title-row">
        <span class="sheet-kicker">${t("Circle {n}", { n: active + 1 })}</span>
        <h2 class="sheet-title">${escapeHtml(c.name)}</h2>
        ${c.cancelled ? `<span class="stamp stamp-small stamp-red">${t("Called off")}</span>` : c.finished ? `<span class="stamp stamp-small">${t("Completed")}</span>` : ""}
      </div>
      <p class="sheet-terms">${terms}</p>
      <p class="sheet-details">${rules} ${t("Nobody holds the money: the contract pays the person whose turn it is as soon as everyone has paid.")}</p>
    </header>
    ${
      isMember
        ? `<ol class="entries">${rows}</ol>`
        : `<p class="empty-invite">${t("Hosted by {name} · {n} members so far. Join to see the book.", {
            name: `<b>${escapeHtml(c.names[c.members.indexOf(c.organizer)] || t("the host"))}</b>`,
            n,
          })}</p>`
    }
    ${joinForm}
    ${
      c.started
        ? `<div class="sum">
      <span class="sum-label">${c.finished ? t("circle complete") : t("in the pot this turn")}</span>
      <b>${amount(c.finished ? 0n : c.pot)}</b>
    </div>`
        : ""
    }
    <div class="page-actions">${actions.join("")}</div>
    ${swapBox}
    ${reminders}
    ${orderBox}
    ${hostTools.length ? `<div class="host-tools">${hostTools.join("")}</div>` : ""}
    ${invite}
    <div id="history"></div>`;

  const on = (selector, fn) => sheet.querySelector(selector)?.addEventListener("click", fn);
  on("[data-connect]", () => connect());
  on("[data-contribute]", () => {
    if (holdings && holdings.exists && holdings.canHold && holdings.balance < c.contribution) {
      return note(t("This wallet holds {have}, and you need {need}. Top it up first.", { have: amount(holdings.balance), need: amount(c.contribution) }), "err");
    }
    const lastToPay = Number(c.paid_count) === n - 1;
    act(t("Putting in your share"), () => book.contribute(id), { paying: true }).then((ok) => {
      if (ok && lastToPay)
        note(
          `${t("Everyone has paid — the pot of {amount} went straight to {name}.", {
            amount: amount(c.pot + c.contribution),
            name: escapeHtml(c.names[pos] || t("the member whose turn it is")),
          })} ${txLink(ok.hash)}`,
          "ok"
        );
    });
  });
  on("[data-close-round]", () => (wallet ? act(t("Closing this turn"), () => book.closeRound(id)) : connect()));
  on("[data-claim]", () => act(t("Collecting your money"), () => book.claim(id)));
  on("[data-start]", () => act(t("Starting the circle"), () => book.start(id)));
  on("[data-cancel]", () => act(t("Calling the circle off"), () => book.cancel(id)));
  on("[data-leave]", () => act(t("Leaving the circle"), () => book.leave(id)));
  on("[data-set-open]", (e) => {
    const open = e.currentTarget.dataset.setOpen === "true";
    act(open ? t("Opening the circle to new members") : t("Closing the circle to new members"), () => book.setOpen(id, open));
  });
  on("[data-copy]", async (e) => {
    try {
      await navigator.clipboard.writeText(link);
      e.currentTarget.textContent = t("Copied ✓");
    } catch {
      note(`${t("Copy this link:")} <code>${escapeHtml(link)}</code>`);
    }
  });
  on("[data-calendar]", () => downloadCalendar(c));
  on("[data-notify]", () => toggleNotify());
  on("[data-cancel-swap]", () => act(t("Withdrawing your swap request"), () => book.cancelSwap(id)));
  sheet.querySelectorAll("[data-accept-swap]").forEach((b) =>
    b.addEventListener("click", () => act(t("Swapping places"), () => book.acceptSwap(id, b.dataset.acceptSwap)))
  );
  const swapForm = sheet.querySelector("[data-swap]");
  swapForm?.addEventListener("submit", (e) => {
    e.preventDefault();
    act(t("Asking to swap places"), () => book.requestSwap(id, swapForm.elements.with.value));
  });
  sheet.querySelectorAll("[data-move]").forEach((b) =>
    b.addEventListener("click", () => {
      const i = Number(b.dataset.move);
      const j = i + Number(b.dataset.dir);
      const m = orderDraft.members;
      [m[i], m[j]] = [m[j], m[i]];
      renderSheet();
    })
  );
  on("[data-save-order]", () => act(t("Saving the collecting order"), () => book.setOrder(id, orderDraft.members)));
  const join = sheet.querySelector("[data-join]");
  if (join) {
    join.elements.name.addEventListener("input", (e) => (joinNameDraft = e.target.value));
    join.addEventListener("submit", (e) => {
      e.preventDefault();
      const name = join.elements.name.value.trim();
      if (!name) return note(t("Write your name first, the way the circle knows you."), "err");
      if (holdings && holdings.exists && holdings.canHold && holdings.balance < cost.total) {
        return note(t("This wallet holds {have}, and you need {need}. Top it up first.", { have: amount(holdings.balance), need: amount(cost.total) }), "err");
      }
      act(t("Writing your name in the book"), () => book.join(id, name), { paying: true }).then((ok) => {
        if (ok) joinNameDraft = "";
      });
    });
  }
  renderHistory();
  loadExtras(c);
}

// ---------- reminders ----------

function reminderText(c, round, pos) {
  return t("Reminder: “{circle}” turn {x} closes {when}. Please put in {amount} so {name} can collect: {link}", {
    circle: c.name,
    x: round + 1,
    when: new Date(Number(c.round_ends_at) * 1000).toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }),
    amount: amount(c.contribution),
    name: c.names[pos] || "",
    link: inviteLink(Number(c.id)),
  });
}

/** A calendar file with every remaining turn's deadline, each with reminders a day and two hours before. */
function downloadCalendar(c) {
  const n = c.members.length;
  const total = n * Number(c.cycles || 1);
  const round = Number(c.current_round);
  const dur = Number(c.round_duration);
  const fmt = (sec) => new Date(sec * 1000).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const esc = (s) => String(s).replace(/[\\,;]/g, (m) => `\\${m}`).replace(/\n/g, "\\n");
  const events = [];
  for (let k = round; k < total && events.length < 60; k++) {
    const due = Number(c.round_ends_at) + (k - round) * dur;
    const who = c.names[k % n] || "";
    events.push(
      [
        "BEGIN:VEVENT",
        `UID:ajobook-${contractId}-${c.id}-${k}@ajobook`,
        `DTSTAMP:${fmt(Math.floor(Date.now() / 1000))}`,
        `DTSTART:${fmt(due - 1800)}`,
        `DTEND:${fmt(due)}`,
        `SUMMARY:${esc(t("AjoBook: put in {amount} for “{circle}”", { amount: amount(c.contribution), circle: c.name }))}`,
        `DESCRIPTION:${esc(t("Turn {x}: {name} collects. Pay before the deadline: {link}", { x: k + 1, name: who, link: inviteLink(Number(c.id)) }))}`,
        "BEGIN:VALARM",
        "TRIGGER:-P1D",
        "ACTION:DISPLAY",
        "DESCRIPTION:AjoBook",
        "END:VALARM",
        "BEGIN:VALARM",
        "TRIGGER:-PT2H",
        "ACTION:DISPLAY",
        "DESCRIPTION:AjoBook",
        "END:VALARM",
        "END:VEVENT",
      ].join("\r\n")
    );
  }
  const ics = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//AjoBook//Esusu//EN", "CALSCALE:GREGORIAN", ...events, "END:VCALENDAR"].join("\r\n");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([ics], { type: "text/calendar" }));
  a.download = `ajobook-${String(c.name).replace(/[^\w-]+/g, "-").slice(0, 40)}.ics`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  note(t("Calendar file downloaded. Open it to add every remaining turn, with reminders a day and two hours before."), "ok");
}

const notifyEnabled = () => {
  try {
    return localStorage.getItem(NOTIFY_KEY) === "1" && "Notification" in window && Notification.permission === "granted";
  } catch {
    return false;
  }
};

async function toggleNotify() {
  if (!("Notification" in window)) return note(t("This browser can’t show notifications. Use the calendar or WhatsApp reminders instead."), "err");
  if (notifyEnabled()) {
    localStorage.setItem(NOTIFY_KEY, "0");
    renderSheet();
    return;
  }
  const p = await Notification.requestPermission();
  if (p !== "granted") return note(t("Notifications are blocked for this site. Allow them in your browser settings."), "err");
  localStorage.setItem(NOTIFY_KEY, "1");
  note(t("You’ll get a notification when a turn closes within the hour and you haven’t paid, while AjoBook is open in a tab."), "ok");
  renderSheet();
  checkReminders();
}

/** While the page is open: one notification per turn when the deadline is near and I haven't paid. */
function checkReminders() {
  if (!wallet || !notifyEnabled()) return;
  const now = Date.now() / 1000;
  for (const c of circles) {
    const i = c.members.indexOf(wallet.publicKey);
    if (i < 0 || !c.started || c.finished || c.paid[i]) continue;
    const left = Number(c.round_ends_at) - now;
    if (left <= 0 || left > 3600) continue;
    const key = `ajobook.notified.${contractId}.${c.id}.${c.current_round}`;
    try {
      if (localStorage.getItem(key)) continue;
      localStorage.setItem(key, "1");
    } catch {}
    new Notification(t("AjoBook: {time} left to pay", { time: timeLeft(c.round_ends_at) }), {
      body: t("Put in {amount} for “{circle}”.", { amount: amount(c.contribution), circle: c.name }),
      tag: key,
    });
  }
}

// ---------- the book's history, under the page ----------

const HISTORY_LINES = {
  circle_created: (h, who) => t("{who} opened the circle", { who }),
  joined: (h, who) => (h.amount > 0n ? t("{who} joined and paid {amount}", { who, amount: amount(h.amount) }) : t("{who} joined", { who })),
  left: (h, who) => t("{who} left the circle", { who }),
  started: (h) => t("The host started the circle with {n} members", { n: h.members }),
  cancelled: () => t("The host called the circle off"),
  order_set: (h) => (h.random ? t("The collecting order was drawn at random") : t("The host set the collecting order")),
  swap_asked: (h, who, c) => t("{who} asked {other} to swap places", { who, other: nameIn(c, h.with) }),
  swapped: (h, who, c) => t("{who} and {other} swapped places", { who, other: nameIn(c, h.with) }),
  contributed: (h, who) => t("{who} put in {amount} for turn {x}", { who, amount: amount(h.amount), x: Number(h.round) + 1 }),
  paid_out: (h, who) =>
    t("Turn {x}: the pot of {amount} went to {who}", { x: Number(h.round) + 1, amount: amount(h.amount), who }) +
    (h.defaulters > 0 ? ` · ${t("{n} missed", { n: h.defaulters })}${h.covered > 0 ? `, ${t("{n} covered by deposit", { n: h.covered })}` : ""}` : ""),
  claimed: (h, who) => t("{who} collected {amount}", { who, amount: amount(h.amount) }),
  circle_finished: () => t("Every turn has been paid. The circle is complete"),
};

function nameIn(c, addr) {
  const i = addr ? c.members.indexOf(addr) : -1;
  return `<b>${escapeHtml(i >= 0 ? c.names[i] : addr ? short(addr) : t("Someone"))}</b>`;
}

function renderHistory() {
  const el = $("history");
  const c = circles[active];
  if (!el || !c || !history) return;
  if (!isMine(c)) {
    el.innerHTML = "";
    return;
  }
  const lines = history.filter((h) => h.circle === Number(c.id) && HISTORY_LINES[h.kind]).slice(0, 40);
  if (!lines.length) {
    el.innerHTML = "";
    return;
  }
  el.innerHTML = `<h3 class="history-title">${t("What has happened in this circle")}</h3>
    <ul class="history">${lines
      .map(
        (h) => `<li><span>${HISTORY_LINES[h.kind](h, nameIn(c, h.member), c)}</span>
          <span>${h.at ? whenWords(h.at) : ""} <a href="${NETWORK.explorer}/tx/${h.hash}" target="_blank" rel="noopener" title="${escapeHtml(t("see it on Stellar"))}">↗</a></span></li>`
      )
      .join("")}</ul>`;
}

// ---------- hosting a circle ----------

function openDesk(show = true) {
  if (!wallet) return connect();
  deskOpen = show;
  $("circle-desk").hidden = !show;
  $("new-circle-btn").textContent = show ? t("Close") : t("＋ Start a new circle");
  if (show) {
    $("circle-desk").scrollIntoView({ behavior: "smooth", block: "start" });
    $("circle-form").elements.name.focus({ preventScroll: true });
  }
}
$("new-circle-btn").onclick = () => openDesk(!deskOpen);

$("circle-form").onsubmit = async (e) => {
  e.preventDefault();
  if (!wallet) return connect();
  const f = new FormData(e.target);
  let contribution;
  try {
    contribution = toUnits(f.get("amount"), money.decimals);
    if (contribution <= 0n) throw new Error("The contribution has to be more than zero.");
  } catch (err) {
    return note(escapeHtml(t(err.message)), "err");
  }
  const name = String(f.get("name")).trim();
  const hostName = String(f.get("hostName")).trim();
  if (!name || !hostName) return note(t("Name the circle and write your own name."), "err");
  const deposit = f.get("deposit") ? contribution : 0n;
  if (holdings && holdings.exists && holdings.canHold && holdings.balance < deposit) {
    return note(t("This wallet holds {have}, and you need {need}. Top it up first.", { have: amount(holdings.balance), need: amount(deposit) }), "err");
  }
  const orderMode = Number(f.get("order") || 0);
  const cycles = Number(f.get("cycles") || 1);
  const req = String(f.get("requirement") || "any");
  const maxMissed = req === "any" ? ANYONE : Number(req);
  const ok = await act(
    t("Opening the circle"),
    () => book.createCircle({ name, hostName, contribution, roundDuration: Number(f.get("frequency")), deposit, orderMode, cycles, maxMissed }),
    { paying: true }
  );
  if (ok) {
    e.target.reset();
    openDesk(false);
    active = circles.length - 1;
    renderTabs();
    renderSheet();
    note(t("Your circle is open. Share the link or QR code below so members can join, then start it."), "ok");
    $("sheet").scrollIntoView({ behavior: "smooth", block: "start" });
  }
};

// ---------- one-time setup: the keeper puts the book on Stellar ----------

function renderSetup() {
  $("circle-desk").hidden = true;
  $("new-circle-btn").hidden = true;
  $("page-tabs").innerHTML = "";
  $("sheet").innerHTML = `
    <header class="sheet-head">
      <span class="sheet-kicker">${t("New book")}</span>
      <h2 class="sheet-title">${t("Set up AjoBook on Stellar")}</h2>
      <p class="sheet-details">${t("One-time step for the keeper. Your wallet puts the book’s contract on Stellar Testnet; it will ask you to sign twice. After that, anyone with the link can read the book and start circles.")}</p>
    </header>
    <div class="setup-choice" role="radiogroup" aria-label="${escapeHtml(t("What money is this book kept in?"))}">
      <label><input type="radio" name="setup-money" value="XLM" checked />
        <span><b>${t("Test XLM")}</b><small>${t("Easiest for a live demo: every test wallet gets it free in one click.")}</small></span></label>
      <label><input type="radio" name="setup-money" value="USDC" />
        <span><b>${t("Test USDC")}</b><small>${t("The real-world choice. Each member adds USDC to their wallet and tops up from faucet.circle.com first.")}</small></span></label>
    </div>
    <div class="page-actions">
      <button id="setup-btn" class="btn btn-ink" data-state="${wallet ? "setup" : "connect"}">${wallet ? t("Set up the book") : t("Open my wallet")}</button>
    </div>
    <div id="setup-out"></div>`;
  $("setup-btn").onclick = async () => {
    if (!wallet) return connect();
    if (busy) return;
    if (holdings === null) holdings = await walletMoney(wallet.publicKey, MONEY.XLM).catch(() => null);
    if (holdings && !holdings.exists) {
      renderWallet();
      return note(t("This wallet needs test XLM before it can set up the book. Use the button above."), "err");
    }
    const moneyKey = document.querySelector("[name=setup-money]:checked").value;
    busy = true;
    try {
      note(t("Step 1 of 2: storing the contract on Stellar… your wallet will ask you to sign."));
      const wasmHash = await uploadContractCode(wallet);
      note(t("Step 2 of 2: creating your book… sign once more."));
      const id = await createBook(wallet, wasmHash, moneyKey);
      try {
        localStorage.setItem(STORE_KEY, id);
      } catch {}
      contractId = id;
      book = openBook(contractId, wallet);
      const link = `${location.origin}${location.pathname}?book=${id}`;
      window.history.replaceState(null, "", `?book=${id}`);
      busy = false;
      await refresh();
      note(`${t("The book is live on Stellar. Share this link so everyone opens the same book:")} <a href="${link}">${link}</a><br />Book ID: <code class="book-id">${id}</code>`, "ok");
    } catch (e) {
      console.error(e);
      busy = false;
      note(`${t("That didn’t go through:")} ${escapeHtml(t(explain(e)))}`, "err");
    }
  };
}

// ---------- go ----------

$("connect-btn").onclick = () => connect();
$("signout-btn").onclick = signOut;

// A new language: redraw everything that was written from code.
onLangChange(() => {
  $("new-circle-btn").textContent = deskOpen ? t("Close") : t("＋ Start a new circle");
  if (!contractId) renderSetup();
  else {
    renderWallet();
    renderTabs();
    renderSheet();
    if (circles.length) $("chain-line").textContent = t("Kept on Stellar and paid in {money}", { money: money.symbol });
  }
});

// Keep the page fresh so a stamp lands on every screen when someone pays.
setInterval(() => {
  if (!busy && contractId && document.visibilityState === "visible" && !document.querySelector("dialog[open]")) {
    const typing = document.activeElement && ["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement.tagName);
    if (!typing) refresh();
  }
}, 8000);

refresh().then(() => connect({ quiet: true }));
