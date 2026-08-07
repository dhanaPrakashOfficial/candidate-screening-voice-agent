// The brain: sends the conversation to the local proxy and returns the reply.
// The proxy (serve.py) holds the API key — this file never sees it.

const ENDPOINT = "/api/chat";

// history is [{ role: "user" | "assistant", content }]; the system prompt is
// added on the server. model is validated server-side against an allowlist.
export async function reply(history, model) {
  const response = await fetch(ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ messages: history, model }),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || `proxy returned ${response.status}`);
  }
  return data.reply;
}
