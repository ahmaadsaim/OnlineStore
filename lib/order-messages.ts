/** WhatsApp messages about new orders. The bridge collects them, because WhatsApp runs on its computer, not on this host. */
import "server-only";
import { one, query, transaction } from "./db";
import { money } from "./format";
import { allow } from "./limit";
import { getOrder } from "./store";

/** Digits only, without the country code or leading zero, so 0300… and +92 300… match. */
export const phoneTail = (phone: string) => phone.replace(/\D/g, "").replace(/^0+/, "").slice(-10);
const TAIL_SQL = "right(ltrim(regexp_replace(o.phone, '\\D', '', 'g'), '0'), 10)";

let ready: Promise<void> | undefined;
/** Makes the table on first use. Orders that existed before then are never messaged. */
function ensureTable() {
  return (ready ??= transaction(async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(727001)");
    if ((await db.query("SELECT to_regclass('order_messages') AS t")).rows[0].t) return;
    await db.query(`CREATE TABLE order_messages (order_id uuid PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
      attempts int NOT NULL DEFAULT 0, claimed_at timestamptz, sent_at timestamptz)`);
    await db.query("INSERT INTO order_messages (order_id, sent_at) SELECT id, now() FROM orders");
  }).catch((error) => { ready = undefined; throw error; }));
}

export type OrderMessage = { id: string; phone: string; text: string };

/** Up to five messages waiting to be sent. Each is held for five minutes, then offered again if not marked sent. */
export async function claimMessages(origin: string, only: string[]): Promise<OrderMessage[]> {
  await ensureTable();
  const claimed = await query<{ order_id: string }>(
    `INSERT INTO order_messages (order_id, attempts, claimed_at)
     SELECT o.id, 1, now() FROM orders o LEFT JOIN order_messages m ON m.order_id = o.id
     WHERE o.status = 'new' AND o.created_at > now() - interval '24 hours' AND m.sent_at IS NULL
       AND (m.claimed_at IS NULL OR (m.claimed_at < now() - interval '5 minutes' AND m.attempts < 5))
       AND (cardinality($1::text[]) = 0 OR ${TAIL_SQL} = ANY($1))
     ORDER BY o.created_at LIMIT 5
     ON CONFLICT (order_id) DO UPDATE SET attempts = order_messages.attempts + 1, claimed_at = now()
       WHERE order_messages.sent_at IS NULL AND order_messages.claimed_at < now() - interval '5 minutes'
     RETURNING order_id`, [only.map(phoneTail)]);
  const messages: OrderMessage[] = [];
  for (const { order_id } of claimed) {
    const o = (await getOrder(order_id))!;
    // Anyone can type any number at checkout, so one number gets only a few of these a day.
    if (!(await allow(`wa-out:${phoneTail(o.phone)}`, 5, 24 * 60))) { await markSent(o.id); continue; }
    const items = o.items.map((i) => `${i.quantity} × ${i.name}, size ${i.size}`).join("\n");
    messages.push({
      id: o.id, phone: o.phone,
      text: `Hello ${o.customer_name}, we have your order.\n\n*Order / tracking ID: ${o.number}*\n${items}\nDelivery: ${o.shipping ? money(o.shipping, o.currency) : "Free"}\n*Pay on delivery: ${money(o.total, o.currency)}*\nCity: ${o.city}\n\nTrack it: ${origin}/order/${o.token}\n\nReply *CONFIRM ${o.number}* to confirm your order.\nIf you did not place it, please ignore this message.`,
    });
  }
  return messages;
}

export async function markSent(orderId: string) {
  await ensureTable();
  await query("INSERT INTO order_messages (order_id, sent_at) VALUES ($1, now()) ON CONFLICT (order_id) DO UPDATE SET sent_at = now()", [orderId]);
}

/**
 * The shopper replied CONFIRM. The phone is the one WhatsApp says sent it, so only the order's own number can confirm.
 * Null means there is nothing for this number to confirm.
 */
export async function confirmByPhone(phone: string, number?: number): Promise<string | null> {
  const tail = phoneTail(phone);
  if (tail.length < 7) return null;
  const waiting = await query<{ id: string; number: number }>(
    `SELECT o.id, o.number FROM orders o WHERE o.status = 'new' AND o.created_at > now() - interval '7 days' AND ${TAIL_SQL} = $1 ORDER BY o.number`, [tail]);
  if (!waiting.length) return null;
  const match = number ? waiting.find((o) => o.number === number) : waiting.length === 1 ? waiting[0] : undefined;
  if (!match) return `Which order? Reply with one of these: ${waiting.map((o) => `CONFIRM ${o.number}`).join(", ")}`;
  const done = await one("UPDATE orders SET status = 'confirmed' WHERE id = $1 AND status = 'new' RETURNING id", [match.id]);
  return done ? `Thank you. Order ${match.number} is confirmed. Ask me "track order ${match.number}" any time.` : null;
}
