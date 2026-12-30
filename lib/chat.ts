/** The shopping assistant: OpenAI's Responses API with a few tools over this store's own data. */
import "server-only";
import { randomUUID } from "node:crypto";
import { quoteCart, type CartItem } from "@/app/actions";
import { money } from "./format";
import { allow, visitor } from "./limit";
import { orderFields } from "./order-fields";
import { getCategories, getOrderByNumber, getProduct, getSettings, listProducts, type Product, type Settings } from "./store";

export type ChatMessage = { role: "user" | "assistant"; content: string };
export type ChatProduct = { slug: string; name: string; image: string; price: string };
export type OrderDraft = {
  key: string; items: CartItem[]; total: number; totalText: string; shippingText: string; lines: string[];
  details: Record<"name" | "email" | "phone" | "address" | "city" | "note", string>;
};
export type ChatReply = { text: string; products: ChatProduct[]; draft?: OrderDraft };
type Found = { products: ChatProduct[]; draft?: OrderDraft };
/** Set when the shopper is on WhatsApp: who they are, and their number if WhatsApp tells us. */
export type WhatsApp = { id: string; phone: string };

const string = { type: "string" };
const tool = (name: string, description: string, properties: Record<string, unknown>, required: string[] = []) =>
  ({ type: "function", name, description, strict: false, parameters: { type: "object", properties, required, additionalProperties: false } });

const TOOLS = [
  tool("search_products", "Search the products on sale in this store. Use English words. Call with no arguments to see everything.",
    { query: { type: "string", description: "Words such as 'black jeans'" }, category: { type: "string", description: "Category slug" }, on_sale: { type: "boolean" }, max_price: { type: "number" } }),
  tool("get_product", "Full details of one product, with stock per size.", { slug: string }, ["slug"]),
  tool("track_order", "Status of an order. Needs the order number and the phone number used on the order; ask the shopper for both.",
    { order_number: { type: "integer" }, phone: string }, ["order_number", "phone"]),
  tool("prepare_order", "Show the shopper an order summary with a Confirm button. Call only once you have the product, size, quantity and every delivery detail from the shopper. This does not place the order.",
    {
      items: { type: "array", items: { type: "object", properties: { slug: string, size: string, quantity: { type: "integer" } }, required: ["slug", "size", "quantity"], additionalProperties: false } },
      name: string, email: string, phone: string, address: string, city: string, note: string,
    }, ["items", "name", "email", "phone", "address", "city"]),
];

const card = (p: Product, currency: string): ChatProduct => ({ slug: p.slug, name: p.color ? `${p.name}, ${p.color}` : p.name, image: p.images[0] ?? "", price: money(p.price, currency) });
const summary = (p: Product, currency: string) => ({
  slug: p.slug, name: p.name, color: p.color, category: p.category, price: money(p.price, currency),
  was: p.compare_at ? money(p.compare_at, currency) : undefined, sizes_in_stock: p.sizes.filter((s) => s.stock).map((s) => s.size),
});
/** Digits only, without the country code or leading zero, so 0300… and +92 300… match. */
const phoneTail = (phone: string) => phone.replace(/\D/g, "").replace(/^0+/, "").slice(-10);

async function run(name: string, args: Record<string, unknown>, settings: Settings, found: Found, whatsapp?: WhatsApp): Promise<unknown> {
  const { currency } = settings;
  if (name === "search_products") {
    const all = await listProducts({ category: typeof args.category === "string" && args.category ? args.category : undefined, sale: args.on_sale === true });
    const words = String(args.query ?? "").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1).map((w) => w.replace(/s$/, ""));
    const max = typeof args.max_price === "number" && args.max_price > 0 ? args.max_price * 100 : Infinity;
    const scored = all.filter((p) => p.price <= max).map((p) => {
      const text = `${p.name} ${p.color} ${p.category} ${p.description}`.toLowerCase();
      return { p, score: words.filter((w) => text.includes(w)).length };
    }).filter((x) => !words.length || x.score > 0).sort((a, b) => b.score - a.score);
    const best = scored.slice(0, 12).map((x) => x.p);
    found.products = best.slice(0, 4).map((p) => card(p, currency));
    return { total_matches: scored.length, products: best.map((p) => summary(p, currency)) };
  }
  if (name === "get_product") {
    const p = await getProduct(String(args.slug));
    if (!p) return { error: "No such product." };
    found.products = [card(p, currency)];
    return { ...summary(p, currency), description: p.description, stock: p.sizes };
  }
  if (name === "track_order") {
    // Order numbers count up, so the phone number is the proof, and guesses are limited.
    if (!(await allow(`track:${whatsapp?.id ?? (await visitor())}`, 8, 15))) return { error: "Too many tracking attempts. Try again in 15 minutes." };
    const number = Number(args.order_number), phone = phoneTail(String(args.phone ?? ""));
    const order = Number.isInteger(number) && number > 0 && number < 2 ** 31 ? await getOrderByNumber(number) : null;
    if (!order || phone.length < 7 || phoneTail(order.phone) !== phone) return { error: "No order matches that order number and phone number." };
    return {
      order_number: order.number, status: order.status, placed: order.created_at.toISOString().slice(0, 10),
      items: order.items.map((i) => ({ name: i.name, size: i.size, quantity: i.quantity })), total: money(order.total, order.currency),
    };
  }
  if (name === "prepare_order") {
    const { values, fields } = orderFields((key) => args[key]);
    if (Object.keys(fields).length) return { error: "Ask the shopper to fix these.", fields };
    const wanted = Array.isArray(args.items) ? args.items.slice(0, 10) : [];
    const items: CartItem[] = [];
    for (const item of wanted as { slug?: unknown; size?: unknown; quantity?: unknown }[]) {
      const p = await getProduct(String(item?.slug));
      if (!p) return { error: `No product "${String(item?.slug)}".` };
      const size = p.sizes.find((s) => s.size.toLowerCase() === String(item.size).toLowerCase()), quantity = Number(item.quantity);
      if (!size || !Number.isInteger(quantity) || quantity < 1 || quantity > Math.min(size.stock, 10))
        return { error: `${p.name}: that size or quantity is not available.`, stock: p.sizes };
      items.push({ id: p.id, size: size.size, quantity });
    }
    const quote = await quoteCart(items);
    if (!items.length || quote.changed || quote.lines.length !== items.length) return { error: "Those items could not be added. Check each size and quantity." };
    found.draft = {
      key: randomUUID(), items, total: quote.total, totalText: money(quote.total, currency),
      shippingText: quote.shipping ? money(quote.shipping, currency) : "Free",
      lines: quote.lines.map((l) => `${l.quantity} × ${l.name}${l.color ? `, ${l.color}` : ""}, size ${l.size}`),
      details: values,
    };
    return { shown: true, total: found.draft.totalText, note: `The order is NOT placed yet. ${whatsapp ? "A summary is sent below your reply; ask the shopper to check it and reply CONFIRM." : "Ask the shopper to check the summary and press Confirm order."}` };
  }
  return { error: "Unknown tool." };
}

async function instructions(s: Settings, whatsapp?: WhatsApp) {
  const categories = (await getCategories()).map((c) => `${c.name} (${c.slug})`).join(", ");
  const delivery = s.shipping_fee ? `${money(s.shipping_fee, s.currency)}${s.free_shipping_over ? `, free from ${money(s.free_shipping_over, s.currency)}` : ""}` : "free";
  return `You are the shopping assistant of "${s.name}", an online clothing store.
You help with three things: finding out about products, placing an order, and tracking an order.
Reply in the language and script the shopper uses. Be short and friendly. Write plain text without Markdown.
Payment is cash on delivery only. Delivery: ${delivery}. Categories: ${categories}.
Contact: ${[s.phone, s.email].filter(Boolean).join(", ") || "not listed"}.
Take products, prices, stock and order status only from the tools; never invent them. Never offer discounts.
To order, collect the size and quantity, full name, email, phone, street address and city, then call prepare_order. Never say an order is placed: only ${whatsapp ? "the shopper replying CONFIRM" : "the shopper's Confirm order button"} places it.${whatsapp?.phone ? `\nThe shopper is writing on WhatsApp from +${whatsapp.phone}. Use it as their phone number for ordering and tracking unless they give another.` : ""}
Politely decline anything unrelated to this store.`;
}

export async function answer(messages: ChatMessage[], whatsapp?: WhatsApp): Promise<ChatReply> {
  const settings = await getSettings(), system = await instructions(settings, whatsapp);
  const input: unknown[] = [...messages], found: Found = { products: [] };
  for (let turn = 0; turn < 5; turn++) {
    const response = await fetch(`${process.env.OPENAI_BASE_URL || "https://api.openai.com/v1"}/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
      body: JSON.stringify({
        model: process.env.OPENAI_MODEL || "gpt-6-luna", instructions: system, input, tools: TOOLS,
        reasoning: { effort: "low" }, include: ["reasoning.encrypted_content"], store: false, max_output_tokens: 2000,
      }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`OpenAI ${response.status}: ${(await response.text()).slice(0, 500)}`);
    const { output } = (await response.json()) as { output: { type: string; name?: string; arguments?: string; call_id?: string; content?: { type: string; text?: string }[] }[] };
    const calls = output.filter((o) => o.type === "function_call");
    if (!calls.length) {
      const text = output.flatMap((o) => (o.type === "message" ? o.content ?? [] : [])).map((c) => c.text ?? "").join("").trim();
      if (!text) throw new Error("OpenAI returned no text");
      return { text, ...found };
    }
    input.push(...output);
    for (const call of calls) {
      let args: Record<string, unknown> = {};
      try { args = JSON.parse(call.arguments || "{}") ?? {}; } catch {}
      input.push({ type: "function_call_output", call_id: call.call_id, output: JSON.stringify(await run(call.name!, args, settings, found, whatsapp)) });
    }
  }
  throw new Error("Too many tool calls");
}
