/** Saves a checked order and takes its items out of stock, all or nothing. */
import "server-only";
import { randomBytes } from "node:crypto";
import type { Quote } from "@/app/actions";
import { transaction } from "./db";
import type { orderFields } from "./order-fields";

class OutOfStock extends Error {}

export async function saveOrder(key: string, values: ReturnType<typeof orderFields>["values"], quote: Quote): Promise<{ token: string } | { error: string }> {
  try {
    const token = await transaction(async (db) => {
      const fresh = randomBytes(18).toString("base64url");
      const { rows } = await db.query(
        `INSERT INTO orders (token, request_key, customer_name, email, phone, address, city, note, currency, subtotal, shipping, total)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) ON CONFLICT (request_key) DO NOTHING RETURNING id`,
        [fresh, key, values.name, values.email, values.phone, values.address, values.city, values.note, quote.currency, quote.subtotal, quote.shipping, quote.total]);
      // The same form sent twice: show the order that already exists.
      if (!rows[0]) return (await db.query("SELECT token FROM orders WHERE request_key = $1", [key])).rows[0].token as string;
      // A fixed order of rows, so two orders never wait on each other.
      for (const line of [...quote.lines].sort((a, b) => `${a.id}${a.size}`.localeCompare(`${b.id}${b.size}`))) {
        const taken = await db.query("UPDATE product_sizes SET stock = stock - $3 WHERE product_id = $1 AND size = $2 AND stock >= $3", [line.id, line.size, line.quantity]);
        if (!taken.rowCount) throw new OutOfStock(`${line.name} in size ${line.size} just sold out. Update your bag and try again.`);
        await db.query("INSERT INTO order_items (order_id, product_id, name, image, size, price, quantity) VALUES ($1, $2, $3, $4, $5, $6, $7)",
          [rows[0].id, line.id, line.color ? `${line.name}, ${line.color}` : line.name, line.image, line.size, line.price, line.quantity]);
      }
      return fresh;
    });
    return { token };
  } catch (error) {
    if (error instanceof OutOfStock) return { error: error.message };
    console.error("[order]", error);
    return { error: "The order could not be saved. Nothing was ordered. Try again." };
  }
}
