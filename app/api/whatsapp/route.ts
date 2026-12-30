/** Used only by the WhatsApp bridge (scripts/whatsapp.mjs), which proves itself with the shared secret. */
import { createHash, timingSafeEqual } from "node:crypto";
import { quoteCart } from "@/app/actions";
import { answer, type ChatMessage, type OrderDraft } from "@/lib/chat";
import { query } from "@/lib/db";
import { isUuid, money } from "@/lib/format";
import { allow } from "@/lib/limit";
import { orderFields } from "@/lib/order-fields";
import { claimMessages, confirmByPhone, markSent, phoneTail } from "@/lib/order-messages";
import { saveOrder } from "@/lib/orders";
import { getOrderByToken } from "@/lib/store";

export const maxDuration = 60;

const fail = (error: string, status: number) => Response.json({ error }, { status });
const hash = (text: string) => createHash("sha256").update(text).digest();

export async function POST(request: Request) {
  const secret = process.env.WHATSAPP_BOT_SECRET ?? "";
  if (secret.length < 24) return fail("WhatsApp is not set up.", 503);
  if (!timingSafeEqual(hash(request.headers.get("authorization") ?? ""), hash(`Bearer ${secret}`))) return fail("Not allowed.", 401);

  let body: {
    from?: unknown; phone?: unknown; messages?: ChatMessage[]; confirm?: OrderDraft;
    outbox?: { only?: unknown }; sent?: unknown; confirmOrder?: { number?: unknown };
  };
  try { body = await request.json(); } catch { return fail("Bad request.", 400); }
  const id = `wa:${String(body?.from ?? "").slice(0, 60)}`, phone = String(body?.phone ?? "").replace(/\D/g, "").slice(0, 15);
  const origin = new URL(request.url).origin;

  try {
    // The bridge collecting, then ticking off, the messages about new orders.
    if (body.outbox) return Response.json({ messages: await claimMessages(origin, Array.isArray(body.outbox.only) ? body.outbox.only.map(String).slice(0, 50) : []) });
    if (body.sent) {
      if (!isUuid(body.sent)) return fail("Bad request.", 400);
      await markSent(body.sent);
      return Response.json({});
    }
    if (body.confirmOrder) return Response.json({ text: await confirmByPhone(phone, Number(body.confirmOrder.number) || undefined) });
    if (body.confirm) return Response.json({ text: await confirm(body.confirm, id, phone, origin) });

    const messages = (Array.isArray(body.messages) ? body.messages : []).slice(-12)
      .filter((m) => (m?.role === "user" || m?.role === "assistant") && typeof m.content === "string" && m.content.trim())
      .map((m) => ({ role: m.role, content: m.content.slice(0, 1500) }));
    if (messages.at(-1)?.role !== "user") return fail("Write a message first.", 400);
    if (!process.env.OPENAI_API_KEY) return fail("The assistant is not switched on yet.", 503);
    if (!(await allow(`chat:${id}`, 30, 10))) return Response.json({ text: "That's a lot of messages. Please try again in a few minutes." });
    if (!(await allow("chat:all", Number(process.env.CHAT_DAILY_LIMIT) || 500, 24 * 60))) return Response.json({ text: "The assistant is resting for today. You can still shop on the website." });

    const reply = await answer(messages, { id, phone });
    let text = reply.text;
    if (reply.products.length) text += `\n\n${reply.products.slice(0, 3).map((p) => `${p.name}, ${p.price}\n${origin}/product/${p.slug}`).join("\n\n")}`;
    const d = reply.draft;
    if (d) text += `\n\n*Check your order*\n${d.lines.join("\n")}\nDelivery: ${d.shippingText}\nPay on delivery: ${d.totalText}\n${d.details.name}, ${d.details.phone}, ${d.details.email}\n${d.details.address}, ${d.details.city}\n\nReply CONFIRM to place the order, or CANCEL.`;
    return Response.json({ text, draft: d });
  } catch (error) {
    console.error("[whatsapp]", error);
    return fail("Could not answer just now.", 502);
  }
}

/** Places the order the shopper just confirmed, at today's prices and stock. */
async function confirm(draft: OrderDraft, id: string, phone: string, origin: string) {
  const { values, fields } = orderFields((name) => draft.details?.[name as keyof OrderDraft["details"]]);
  const quote = await quoteCart(draft.items);
  if (Object.keys(fields).length || !isUuid(draft.key) || !quote.lines.length || quote.changed || quote.total !== draft.total)
    return "Prices or stock changed, so nothing was ordered. Tell me what you want again.";
  if (!(await allow(`order:${id}`, 5, 60))) return "Too many orders from this number. Please try again in an hour.";
  const saved = await saveOrder(draft.key, values, quote);
  if ("error" in saved) return saved.error;
  const order = (await getOrderByToken(saved.token))!;
  // Confirmed already, from the order's own number: no second message is needed.
  if (phone && phoneTail(order.phone) === phoneTail(phone)) {
    await markSent(order.id);
    await query("UPDATE orders SET status = 'confirmed' WHERE id = $1 AND status = 'new'", [order.id]);
  }
  return `Order placed. Your order number is *${order.number}*.\nPay ${money(order.total, order.currency)} when it arrives.\nTrack it: ${origin}/order/${saved.token}`;
}
