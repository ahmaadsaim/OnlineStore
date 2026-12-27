"use client";

import { MessageCircle, Send, X } from "lucide-react";
import Image from "next/image";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useActionState, useEffect, useRef, useState } from "react";
import { placeOrder, type OrderState } from "@/app/actions";
import type { ChatProduct, ChatReply, OrderDraft } from "@/lib/chat";

type Message = { role: "user" | "assistant"; content: string; products?: ChatProduct[] };

const STARTERS = ["Show me what's on sale", "I want to order something", "Track my order"];

function Confirm({ draft, onCancel }: { draft: OrderDraft; onCancel: () => void }) {
  const [state, action, pending] = useActionState<OrderState, FormData>(placeOrder, {});
  const d = draft.details;
  return (
    <form action={action} className="rounded border-2 border-pine p-3 text-sm">
      <p className="font-semibold">Check your order</p>
      <ul className="mt-2">{draft.lines.map((line) => <li key={line}>{line}</li>)}</ul>
      <p className="mt-2">Delivery: {draft.shippingText}</p>
      <p className="font-semibold">Pay on delivery: {draft.totalText}</p>
      <p className="mt-2 break-words text-muted">{d.name}, {d.phone}, {d.email}<br />{d.address}, {d.city}{d.note && <><br />Note: {d.note}</>}</p>
      <input type="hidden" name="source" value="chat" /><input type="hidden" name="key" value={draft.key} />
      <input type="hidden" name="items" value={JSON.stringify(draft.items)} /><input type="hidden" name="total" value={draft.total} />
      {Object.entries(d).map(([name, value]) => <input key={name} type="hidden" name={name} value={value} />)}
      {state.error && <p role="alert" className="mt-2 rounded bg-[#fbe4e1] p-2 font-medium text-[#8c1d18]">{state.error}</p>}
      <div className="mt-3 flex gap-2">
        <button disabled={pending} className="btn btn-accent min-h-11 flex-1">{pending ? "Placing…" : "Confirm order"}</button>
        <button type="button" disabled={pending} onClick={onCancel} className="btn btn-line min-h-11">Cancel</button>
      </div>
    </form>
  );
}

export function Chat({ store }: { store: string }) {
  const dialog = useRef<HTMLDialogElement>(null), end = useRef<HTMLDivElement>(null);
  const [messages, setMessages] = useState<Message[]>([]), [draft, setDraft] = useState<OrderDraft>();
  const [text, setText] = useState(""), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const path = usePathname();
  const close = () => dialog.current?.close();

  // Moving to another page closes the chat; on an order page the summary has done its job.
  const [seen, setSeen] = useState(path);
  if (seen !== path) {
    setSeen(path);
    if (path.startsWith("/order/")) setDraft(undefined);
  }
  useEffect(() => { dialog.current?.close(); }, [path]);
  // The braces matter: some browsers return a promise here, which React would call as a clean-up.
  useEffect(() => { end.current?.scrollIntoView({ block: "end" }); }, [messages, draft, busy, error]);

  async function send(content: string) {
    if (!content.trim() || busy) return;
    const next: Message[] = [...messages, { role: "user", content: content.trim() }];
    setMessages(next); setText(""); setError(""); setBusy(true); setDraft(undefined);
    try {
      const response = await fetch("/api/chat", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messages: next.map(({ role, content }) => ({ role, content })) }),
      });
      const reply = (await response.json()) as ChatReply & { error?: string };
      if (!response.ok) throw new Error(reply.error);
      setMessages([...next, { role: "assistant", content: reply.text, products: reply.products }]);
      setDraft(reply.draft);
    } catch (e) {
      // Put the message back so it can be sent again.
      setMessages(messages); setText(content);
      setError((e instanceof Error && e.message) || "Sorry, I could not answer just now. Try again.");
    }
    setBusy(false);
  }

  return (
    <>
      <button type="button" onClick={() => dialog.current?.showModal()} aria-label="Open shopping assistant" className="fixed bottom-4 right-4 z-40 grid size-14 place-items-center rounded-full bg-pine text-white shadow-lg hover:bg-[#0d2c28]">
        <MessageCircle size={26} />
      </button>
      <dialog ref={dialog} aria-label="Shopping assistant" onClick={(e) => e.target === e.currentTarget && close()} className="drawer">
        <div className="flex h-full flex-col">
          <div className="flex items-center justify-between border-b border-line px-5 py-3">
            <h2 className="wide text-xl">Ask {store}</h2>
            <button type="button" onClick={close} aria-label="Close assistant" className="-mr-2 grid size-11 place-items-center rounded hover:bg-paper"><X size={20} /></button>
          </div>
          <div aria-live="polite" className="flex-1 space-y-3 overflow-y-auto p-4">
            <p className="max-w-[85%] rounded-lg bg-paper px-3 py-2">Hi! I can tell you about our clothes, take your order or track one.</p>
            {!messages.length && <div className="flex flex-wrap gap-2">{STARTERS.map((s) => <button key={s} type="button" onClick={() => send(s)} className="rounded-full border border-line px-3 py-2 text-sm hover:bg-paper">{s}</button>)}</div>}
            {messages.map((m, i) => (
              <div key={i} className="space-y-2">
                <p className={`w-fit max-w-[85%] whitespace-pre-line break-words rounded-lg px-3 py-2 ${m.role === "user" ? "ml-auto bg-pine text-white" : "bg-paper"}`}>{m.content}</p>
                {m.products?.map((p) => (
                  <Link key={p.slug} href={`/product/${p.slug}`} onClick={close} className="flex max-w-[85%] items-center gap-3 rounded border border-line p-2 hover:bg-paper">
                    <span className="relative h-16 w-[52px] shrink-0 overflow-hidden rounded-sm bg-[#e3e9e5]">{p.image && <Image src={p.image} alt="" fill sizes="52px" className="object-cover" />}</span>
                    <span className="text-sm"><span className="block font-semibold">{p.name}</span>{p.price}</span>
                  </Link>
                ))}
              </div>
            ))}
            {draft && <Confirm key={draft.key} draft={draft} onCancel={() => setDraft(undefined)} />}
            {busy && <p role="status" className="text-sm text-muted">Typing…</p>}
            {error && <p role="alert" className="rounded bg-[#fbe4e1] p-3 text-sm font-medium text-[#8c1d18]">{error}</p>}
            <div ref={end} />
          </div>
          <form onSubmit={(e) => { e.preventDefault(); send(text); }} className="border-t border-line p-3">
            <div className="flex gap-2">
              <label htmlFor="chat-message" className="sr-only">Your message</label>
              <input id="chat-message" value={text} onChange={(e) => setText(e.target.value)} maxLength={1000} autoComplete="off" placeholder="Type your message" className="field" />
              <button disabled={busy || !text.trim()} aria-label="Send" className="btn shrink-0 px-4"><Send size={18} /></button>
            </div>
            <p className="mt-2 text-xs text-muted">AI assistant. What you type is sent to OpenAI.</p>
          </form>
        </div>
      </dialog>
    </>
  );
}
