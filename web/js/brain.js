// The brain: sends the conversation to the local proxy and returns the reply.
// The proxy (serve.py) holds the API key — this file never sees it.

const ENDPOINT = "/api/chat";

// history is [{ role: "user" | "assistant", content }]; the system prompt is
// added on the server. model is validated server-side against an allowlist,
// call is the scenario the server fills the persona in with, and progress is
// { learned: {"1": "..."}, incidents, drift } — all sent every turn because the
// server keeps no state between them.
//
// Returns { reply, learned, conduct, end_call }:
//   reply     the words to speak, directions included
//   learned   checklist answers from this turn, by item number
//   conduct   "ok" | "abusive" | "severe"
//   end_call  "no", or why the call ends after this reply is spoken
export async function reply(history, model, call, progress) {
  const response = await fetch(ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ messages: history, model, call, progress }),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || `proxy returned ${response.status}`);
  }
  return {
    reply: data.reply ?? "",
    learned: data.learned ?? {},
    conduct: data.conduct ?? "ok",
    end_call: data.end_call ?? "no",
    on_topic: data.on_topic !== false, // did their words engage with the call
  };
}
