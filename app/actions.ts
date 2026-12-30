"use server";

import { redirect } from "next/navigation";
import { isUuid } from "@/lib/format";
import { allow, visitor } from "@/lib/limit";
import { orderFields } from "@/lib/order-fields";
import { saveOrder } from "@/lib/orders";
import { getProductsByIds, getSettings, shippingFor } from "@/lib/store";

export type CartItem = { id: string; size: string; quantity: number };
export type CartLine = CartItem & { slug: string; name: string; color: string; image: string; price: number; stock: number };
export type Quote = { lines: CartLine[]; subtotal: number; shipping: number; total: number; currency: string; freeOver: number; changed: boolean };

const MAX_QUANTITY = 10;

/** Keeps only well-formed entries: the cart comes from the visitor's browser. */
function clean(input: unknown): CartItem[] {
  if (!Array.isArray(input)) return [];
  const seen = new Set<string>();
  return input.slice(0, 50).filter((i): i is CartItem => {
    const ok = i && isUuid(i.id) && typeof i.size === "string" && i.size.length <= 20 && Number.isInteger(i.quantity) && i.quantity > 0 && i.quantity <= MAX_QUANTITY;
    if (!ok || seen.has(`${i.id}|${i.size}`)) return false;
    return Boolean(seen.add(`${i.id}|${i.size}`));
  });
}

/** Today's prices and stock for a bag. Prices never come from the browser. */
export async function quoteCart(input: unknown): Promise<Quote> {
  const items = clean(input), settings = await getSettings();
  const products = new Map((items.length ? await getProductsByIds(items.map((i) => i.id)) : []).map((p) => [p.id, p]));
  let changed = false;
  const lines = items.flatMap((item) => {
    const p = products.get(item.id), stock = p?.sizes.find((s) => s.size === item.size)?.stock ?? 0;
    const quantity = Math.min(item.quantity, stock);
    if (quantity !== item.quantity) changed = true;
    return p && quantity > 0 ? [{ id: p.id, size: item.size, quantity, slug: p.slug, name: p.name, color: p.color, image: p.images[0] ?? "", price: p.price, stock: Math.min(stock, MAX_QUANTITY) }] : [];
  });
  const subtotal = lines.reduce((sum, l) => sum + l.price * l.quantity, 0), shipping = lines.length ? shippingFor(subtotal, settings) : 0;
  return { lines, subtotal, shipping, total: subtotal + shipping, currency: settings.currency, freeOver: settings.free_shipping_over, changed };
}

export type OrderState = { error?: string; fields?: Record<string, string>; values?: Record<string, string> };

export async function placeOrder(_state: OrderState, form: FormData): Promise<OrderState> {
  const { values, fields } = orderFields((name) => form.get(name));
  if (Object.keys(fields).length) return { fields, values, error: "Check the marked fields." };

  let items: unknown = null;
  try { items = JSON.parse(String(form.get("items"))); } catch {}
  const key = form.get("key"), quote = await quoteCart(items);
  if (!isUuid(key)) return { values, error: "Reload the page and try again." };
  if (!quote.lines.length) return { values, error: "Your bag is empty, or everything in it has sold out." };
  // The shopper agreed to a total on screen; never charge a different one without showing it first.
  if (quote.changed || quote.total !== Number(form.get("total"))) return { values, error: "Prices or stock changed while you were shopping. Check your bag, then place the order again." };
  if (!(await allow(`order:${await visitor()}`, 15, 60))) return { values, error: "Too many orders from this connection. Try again in an hour." };

  const saved = await saveOrder(key, values, quote);
  if ("error" in saved) return { values, error: saved.error };
  const { token } = saved;
  // "placed" empties the bag. An order made in the chat did not come from the bag, so the bag stays.
  redirect(`/order/${token}${form.get("source") === "chat" ? "" : "?placed=1"}`);
}
