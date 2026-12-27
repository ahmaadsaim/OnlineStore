/** The delivery details of an order, trimmed and checked. Used by checkout and the chat assistant. */
export function orderFields(read: (name: string) => unknown) {
  const text = (name: string, max: number) => String(read(name) ?? "").trim().slice(0, max);
  const values = { name: text("name", 100), email: text("email", 200), phone: text("phone", 30), address: text("address", 300), city: text("city", 80), note: text("note", 500) };
  const fields: Record<string, string> = {};
  if (values.name.length < 2) fields.name = "Enter your full name.";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(values.email)) fields.email = "Enter an email address, like name@example.com.";
  if ((values.phone.match(/\d/g) ?? []).length < 7 || !/^[\d\s()+-]+$/.test(values.phone)) fields.phone = "Enter a phone number the courier can call.";
  if (values.address.length < 5) fields.address = "Enter your street address.";
  if (values.city.length < 2) fields.city = "Enter your city.";
  return { values, fields };
}
