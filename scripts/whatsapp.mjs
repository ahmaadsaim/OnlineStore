// The WhatsApp bridge: listens to WAHA on this computer, asks the store for each reply, and sends it back.
const { STORE_URL, WHATSAPP_BOT_SECRET, WAHA_URL = "http://localhost:3000", WAHA_API_KEY, ALLOWED_NUMBERS = "", COUNTRY_CODE = "92", WAHA_SESSION = "default" } = process.env;
if (!STORE_URL || !WHATSAPP_BOT_SECRET || !WAHA_API_KEY) {
  console.error("Fill in STORE_URL, WHATSAPP_BOT_SECRET and WAHA_API_KEY in .env.whatsapp");
  process.exit(1);
}
const allowed = ALLOWED_NUMBERS.split(",").map((n) => n.replace(/\D/g, "")).filter(Boolean);
const chats = new Map(); // chat id -> { history, draft, queue }
const seen = new Set();

async function waha(path, body) {
  const res = await fetch(`${WAHA_URL}${path}`, {
    method: body ? "POST" : "GET", headers: { "X-Api-Key": WAHA_API_KEY, "Content-Type": "application/json" },
    body: body && JSON.stringify(body), signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`WAHA ${path.split("?")[0]}: ${res.status}`);
  return res.json().catch(() => ({}));
}

/** The sender's phone number. WhatsApp often gives a hidden "@lid" id, which WAHA can look up. */
async function phoneOf(session, from) {
  if (from.endsWith("@c.us")) return from.split("@")[0];
  try {
    const { pn } = await waha(`/api/${encodeURIComponent(session)}/lids/${encodeURIComponent(from)}`);
    return pn ? pn.split("@")[0] : "";
  } catch { return ""; }
}

async function store(body) {
  const res = await fetch(`${STORE_URL.replace(/\/$/, "")}/api/whatsapp`, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${WHATSAPP_BOT_SECRET}` },
    body: JSON.stringify(body), signal: AbortSignal.timeout(65_000),
  });
  const reply = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`store ${res.status}: ${reply.error ?? "no details"}`);
  return reply;
}

async function handle(session, { from, body }, chat) {
  const phone = await phoneOf(session, from);
  if (allowed.length && !allowed.includes(phone)) return;
  const send = (text) => waha("/api/sendText", { session, chatId: from, text });
  const text = body.trim().slice(0, 1500), draft = chat.draft;
  // A summary can only be confirmed by the very next message, so an old one is never ordered by mistake.
  chat.draft = undefined;
  try {
    await waha("/api/startTyping", { session, chatId: from }).catch(() => {});
    let reply;
    // "CONFIRM" or "CONFIRM 1004" for an order already placed, unless a fresh summary is waiting for it.
    const yes = /^confirm\s*#?\s*(\d*)[\s.!]*$/i.exec(text);
    const placed = yes && phone && (!draft || yes[1]) ? await store({ from, phone, confirmOrder: { number: yes[1] } }) : null;
    if (placed?.text) reply = placed;
    else if (draft && /^confirm[\s.!]*$/i.test(text)) reply = await store({ from, phone, confirm: draft });
    else if (draft && /^cancel[\s.!]*$/i.test(text)) reply = { text: "Cancelled. Nothing was ordered." };
    else reply = await store({ from, phone, messages: [...chat.history, { role: "user", content: text }] });
    chat.draft = reply.draft;
    chat.history = [...chat.history, { role: "user", content: text }, { role: "assistant", content: reply.text }].slice(-10);
    await send(reply.text);
  } catch (error) {
    chat.draft = draft;
    console.error(new Date().toISOString(), error.message);
    await send("Sorry, I could not answer just now. Please send that again in a minute.").catch(() => {});
  } finally {
    await waha("/api/stopTyping", { session, chatId: from }).catch(() => {});
  }
}

/** The number as WhatsApp wants it: with the country code and no leading zero. */
function international(phone) {
  let digits = phone.replace(/\D/g, "");
  if (phone.trim().startsWith("+")) return digits;
  if (digits.startsWith("00")) return digits.slice(2);
  if (digits.startsWith("0")) return COUNTRY_CODE + digits.slice(1);
  return digits.length <= 10 ? COUNTRY_CODE + digits : digits;
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Sends the messages about new orders, from the website, the chat or anywhere else. */
async function sendOrderMessages() {
  try {
    const { status } = await waha(`/api/sessions/${WAHA_SESSION}`);
    if (status !== "WORKING") return;
    const { messages } = await store({ outbox: { only: allowed } });
    for (const message of messages) {
      try {
        const found = await waha(`/api/checkNumberStatus?session=${WAHA_SESSION}&phone=${international(message.phone)}`);
        if (found.numberExists) {
          await waha("/api/sendText", { session: WAHA_SESSION, chatId: found.chatId, text: message.text });
          console.log(new Date().toISOString(), "Order message sent");
        } else console.log(new Date().toISOString(), "Order number is not on WhatsApp, skipped");
        await store({ sent: message.id });
        await pause(3000); // Slowly, so WhatsApp does not see a burst.
      } catch (error) {
        console.error(new Date().toISOString(), "Order message not sent, will retry:", error.message);
      }
    }
  } catch (error) {
    console.error(new Date().toISOString(), "Order messages:", error.message);
  } finally {
    setTimeout(sendOrderMessages, 15_000);
  }
}

function receive(raw) {
  const { event, session, payload: m } = JSON.parse(raw);
  // Direct, fresh text messages from other people only: no groups, statuses, channels or our own replies.
  if (event !== "message" || !m || m.fromMe || !/@(c\.us|lid)$/.test(m.from ?? "") || !m.body?.trim()) return;
  if (seen.has(m.id) || (m.timestamp && Date.now() / 1000 - m.timestamp > 300)) return;
  seen.add(m.id);
  if (seen.size > 2000) seen.delete(seen.values().next().value);
  const chat = chats.get(m.from) ?? { history: [], queue: Promise.resolve() };
  chats.set(m.from, chat);
  // One message at a time per person, in the order they arrived.
  chat.queue = chat.queue.then(() => handle(session, m, chat)).catch((error) => console.error(error.message));
}

function listen() {
  const url = new URL("/ws", WAHA_URL.replace(/^http/, "ws"));
  url.search = new URLSearchParams({ "x-api-key": WAHA_API_KEY, session: "*", events: "message" });
  const socket = new WebSocket(url);
  socket.onopen = () => console.log(`Listening for WhatsApp messages. Replies come from ${STORE_URL}`);
  socket.onmessage = (e) => { try { receive(e.data); } catch (error) { console.error(error.message); } };
  socket.onclose = () => { console.log("Lost WAHA. Trying again in 5 seconds."); setTimeout(listen, 5000); };
  socket.onerror = () => {};
}
listen();
sendOrderMessages();
