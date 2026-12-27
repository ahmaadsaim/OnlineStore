import { answer, type ChatMessage } from "@/lib/chat";
import { allow, visitor } from "@/lib/limit";

export const maxDuration = 60;

const fail = (error: string, status: number) => Response.json({ error }, { status });

export async function POST(request: Request) {
  if (!process.env.OPENAI_API_KEY) return fail("The assistant is not switched on yet. Please shop from the pages for now.", 503);
  // Only this store's own pages may spend the store's OpenAI credit from a browser.
  const origin = request.headers.get("origin");
  if (!origin || URL.parse(origin)?.host !== request.headers.get("host")) return fail("Not allowed.", 403);

  let messages: ChatMessage[] = [];
  try {
    const body = await request.json();
    messages = (body.messages as ChatMessage[]).slice(-12)
      .filter((m) => (m?.role === "user" || m?.role === "assistant") && typeof m.content === "string" && m.content.trim())
      .map((m) => ({ role: m.role, content: m.content.slice(0, 1000) }));
  } catch {}
  if (messages.at(-1)?.role !== "user") return fail("Write a message first.", 400);

  try {
    if (!(await allow(`chat:${await visitor()}`, 30, 10))) return fail("That's a lot of messages. Try again in a few minutes.", 429);
    if (!(await allow("chat:all", Number(process.env.CHAT_DAILY_LIMIT) || 500, 24 * 60))) return fail("The chat is resting for today. Please shop from the pages.", 429);
    return Response.json(await answer(messages));
  } catch (error) {
    console.error("[chat]", error);
    return fail("Sorry, I could not answer just now. Try again.", 502);
  }
}
