// Import module dynamically
async function importModule(path) {
    if (globalThis.location?.href.includes("ngrok")) return await import(path.replace(".min.js", ".js"));
    else return await import(path);
}
const {initAdminAuth, auth} = await importModule("./admin-auth.min.js");

// Initializations
const GUIDO_HEALTH_URL = "https://runtime.guiruggiero.com/guido-health";
const GATEWAY_HEALTH_URL = "https://claudecode.guiruggiero.com/health";
const REQUEST_TIMEOUT = 8000; // 8s

// On Air sign: the sign's own report, on every color change and every minute
const SIGN_REPORT_URL = "https://io.adafruit.com/api/v2/guiruggiero/feeds/sign/data/last?include=value,created_at";
const REPORT_STALE_MS = 150 * 1000; // 2.5 reports
const SIGN_CONFIRM_TIMEOUT_MS = 20 * 1000; // Report gap (10s) plus the write's cold start
const SIGN_POLL_MS = 2000;
const SIGN_URL = "https://us-central1-guiruggiero.cloudfunctions.net/guiddleware/onairsign";
const SIGN_HOLD_MINUTES = 60; // Manual yellow/red holds, instead of the Pico's 5-minute default
const SIGN_STATES = {
    off: "Off ⚫",
    yellow: "Yellow 🟡",
    red: "Red 🔴",
    waiting: "Waiting 🕐",
    unknown: "Unknown ❔",
};
const UNKNOWN_MARK = "❔"; // For stats that can't be read

// Short label next to each status dot
const STATUS_LABELS = {
    up: "Up",
    down: "Down",
    checking: "Checking",
    unknown: "Unknown",
};

// DOM elements
const refreshButton = document.getElementById("refresh");
const lastRefresh = document.getElementById("last-refresh");

// Paint a card's status pill and detail line - detail can be text or a node
function setCardStatus(cardID, state, detail) {
    const card = document.getElementById(cardID);
    if (!card) return;

    const pill = card.querySelector(".status-pill");
    if (pill) {
        pill.dataset.state = state;

        const statusText = pill.querySelector(".status-text");
        if (statusText) statusText.textContent = STATUS_LABELS[state] ?? STATUS_LABELS.unknown;
    }

    const cardDetail = card.querySelector(".card-detail");
    if (cardDetail) {
        cardDetail.replaceChildren();
        if (typeof detail === "string") cardDetail.textContent = detail;
        else cardDetail.appendChild(detail);
    }
}

// Copy some text, the button confirms
async function copyText(button, text) {
    const originalText = button.textContent;

    try {
        await navigator.clipboard.writeText(text);
        button.textContent = "Copied";

    } catch {
        // Denied or insecure context - not worth Sentry
        button.textContent = "Copy failed";
    }

    setTimeout(() => {
        button.textContent = originalText;
    }, 1200);
}

// Code-styled and copyable, like a chat ID
function buildCommitDetail(commit) {
    const container = document.createDocumentFragment();
    container.appendChild(document.createTextNode("Commit "));

    const badge = document.createElement("button");
    badge.type = "button";
    badge.className = "commit-badge";
    badge.title = "Copy commit hash";
    badge.textContent = commit;
    badge.addEventListener("click", () => copyText(badge, commit));
    container.appendChild(badge);

    return container;
}

// Poll one health endpoint and update its card
async function checkService(cardID, healthURL) {
    setCardStatus(cardID, "checking", "Checking...");

    try {
        const response = await fetch(healthURL, {signal: AbortSignal.timeout(REQUEST_TIMEOUT)});

        // Reachable, but not happy
        if (!response.ok) {
            setCardStatus(cardID, "down", `Responded with HTTP ${response.status}`);
            return;
        }

        // The pill already says "up" - the commit is the useful part here
        const health = await response.json();
        setCardStatus(cardID, "up", health.commit ? buildCommitDetail(health.commit) : "Up");

    } catch (error) {
        // Down or unreachable is expected, not an error
        if (error.name === "TimeoutError") setCardStatus(cardID, "down", "No response, timed out");
        else if (error instanceof SyntaxError) setCardStatus(cardID, "down", "Reachable, but replied with a bad payload");
        else setCardStatus(cardID, "down", "Unreachable");
    }
}

// Two largest units, truncated
function formatDuration(seconds) {
    const days = Math.floor(seconds / 86400);
    const hours = Math.floor(seconds % 86400 / 3600);
    const minutes = Math.floor(seconds % 3600 / 60);
    if (days) return `${days}d ${hours}h`;
    if (hours) return `${hours}h ${minutes}m`;
    if (minutes) return `${minutes}m`;
    return `${seconds}s`;
}

// Fill one of the On Air card's stats
function setStat(card, name, text) {
    const stat = card?.querySelector(`[data-stat="${name}"]`);
    if (stat) stat.textContent = text;
}

// Show or clear a CSS tooltip on an element (see `[data-tip]` in admin.css)
function setTip(element, text) {
    if (!element) return;
    if (text) {
        element.dataset.tip = text;
        element.setAttribute("aria-label", text);
        element.tabIndex = 0;
    } else {
        delete element.dataset.tip;
        element.removeAttribute("aria-label");
        element.removeAttribute("tabindex");
    }
}

// The ⚠️ by the State label, hidden unless there's something to say
function setStateWarning(card, text) {
    const warning = card?.querySelector("[data-state-warning]");
    if (!warning) return;
    warning.hidden = !text;
    setTip(warning, text);
}

// Read the sign's latest report from the public feed
async function fetchSignReport() {
    const response = await fetch(SIGN_REPORT_URL, {signal: AbortSignal.timeout(REQUEST_TIMEOUT)});

    // Adafruit IO reachable, but not happy
    if (!response.ok) throw Object.assign(new Error(`Adafruit IO responded with HTTP ${response.status}`), {readable: true});

    // The feed value is itself a JSON string: {state, uptime_s, mem_used, mem_free}
    const {value, created_at: createdAt} = await response.json();
    const report = JSON.parse(value);
    const ageSeconds = Math.max(0, Math.round((Date.now() - new Date(createdAt).getTime()) / 1000));

    return {...report, ageSeconds};
}

// Paint the card from a report; a stale one leaves the state unknown
function showSignReport(card, report) {
    const isUp = report.ageSeconds * 1000 <= REPORT_STALE_MS;
    setCardStatus("card-onairsign", isUp ? "up" : "down");
    setTip(card.querySelector(".status-pill"), isUp ? null : `No report for ${formatDuration(report.ageSeconds)}`);

    setStat(card, "heartbeat", `${formatDuration(report.ageSeconds)} ago`);
    setStat(card, "state", isUp ? SIGN_STATES[report.state] ?? report.state : SIGN_STATES.unknown);

    // Shown even when down - the last report helps explain what happened
    setStat(card, "uptime", formatDuration(report.uptime_s));
    const {mem_used: memUsed, mem_free: memFree} = report;
    setStat(card, "memory", memUsed === undefined ? "-" : `${Math.round(memUsed / 1024)} KB (${Math.round(100 * memUsed / (memUsed + memFree))}%)`);
}

// Report unreadable: everything unknown, the reason in the pill's tooltip
function showSignError(card, error) {
    let reason = "Adafruit IO unreachable";
    if (error.name === "TimeoutError") reason = "Adafruit IO didn't respond, timed out";
    else if (error instanceof SyntaxError) reason = "Bad payload";
    else if (error.readable) reason = error.message;

    setCardStatus("card-onairsign", "down");
    setTip(card.querySelector(".status-pill"), reason);
    ["heartbeat", "state", "uptime", "memory"].forEach((name) => setStat(card, name, UNKNOWN_MARK));
}

// Read the sign's latest report
async function checkSign() {
    const cardID = "card-onairsign";
    const card = document.getElementById(cardID);
    setCardStatus(cardID, "checking");
    setTip(card.querySelector(".status-pill"), null);
    setStateWarning(card, null);
    ["heartbeat", "state", "uptime", "memory"].forEach((name) => setStat(card, name, "-"));

    try {
        showSignReport(card, await fetchSignReport());

    } catch (error) {
        // Down or unreachable is expected, not an error
        showSignError(card, error);
    }
}

// Refresh every card that polls a live service
async function refreshAll() {
    if (refreshButton) refreshButton.disabled = true;

    try {
        // In parallel - independent checks
        await Promise.all([
            checkService("card-guido", GUIDO_HEALTH_URL),
            checkService("card-gateway", GATEWAY_HEALTH_URL),
            checkSign(),
        ]);

        // Timestamp so a stale dashboard is obvious
        if (lastRefresh) lastRefresh.textContent = `Checked at ${new Date().toLocaleTimeString()}`;

    } finally {
        if (refreshButton) refreshButton.disabled = false;
    }
}

// Poll the sign's report until it shows the color; false on timeout
async function waitForSign(card, state) {
    const deadline = Date.now() + SIGN_CONFIRM_TIMEOUT_MS;
    let lastReport = null;

    while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, SIGN_POLL_MS));

        try {
            lastReport = await fetchSignReport();
        } catch {
            continue; // Keep trying until the deadline
        }

        // Only a fresh report counts
        if (lastReport.state === state && lastReport.ageSeconds * 1000 <= REPORT_STALE_MS) {
            showSignReport(card, lastReport);
            return true;
        }
    }

    // No confirmation: show what the sign last reported, if anything
    if (lastReport) showSignReport(card, lastReport);
    return false;
}

// Set the sign's color; the card shows it once the sign reports it
async function setSign(state) {
    const card = document.getElementById("card-onairsign");
    const buttons = card.querySelectorAll("[data-sign-state]");
    const pressed = card.querySelector(`[data-sign-state="${state}"]`);
    const pressedLabel = pressed.textContent;
    const previousState = card.querySelector("[data-stat=\"state\"]").textContent;

    buttons.forEach((button) => button.disabled = true);
    pressed.classList.add("pressed");
    pressed.textContent = `${pressedLabel}…`;
    setStateWarning(card, null);
    setStat(card, "state", SIGN_STATES.waiting);

    try {
        const idToken = await auth.currentUser.getIdToken();
        const response = await fetch(SIGN_URL, {
            method: "POST",
            headers: {
                "Authorization": `Bearer ${idToken}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify(state === "off" ? {state} : {state, minutes: SIGN_HOLD_MINUTES}),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT),
        });

        if (!response.ok) throw new Error(`HTTP ${response.status}`);

        if (!await waitForSign(card, state)) setStateWarning(card, "Sign didn't confirm");

    } catch (error) {
        // Put back what was shown before
        setStat(card, "state", previousState);
        setStateWarning(card, `Couldn't set the sign (${error.message})`);

        // Capture error with context
        Sentry.captureException(error, {contexts: {signControl: {
            operation: "setSign",
            state,
        }}});

    } finally {
        buttons.forEach((button) => button.disabled = false);
        pressed.classList.remove("pressed");
        pressed.textContent = pressedLabel;
    }
}

document.querySelectorAll("[data-sign-state]").forEach((button) => {
    button.addEventListener("click", () => setSign(button.dataset.signState));
});

// Wait for the sign-in, then check on load and only on demand after that
refreshButton?.addEventListener("click", refreshAll);
await initAdminAuth();
await refreshAll();