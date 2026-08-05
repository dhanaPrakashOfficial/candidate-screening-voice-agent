// The brain: sends the conversation to the local proxy and returns the reply.
// The proxy (serve.py) holds the API key — this file never sees it.

const ENDPOINT = "/api/chat";

// history is [{ role: "user" | "assistant", content }]; the system prompt is
// added on the server.
export async function reply(history) {
  const response = await fetch(ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ messages: history }),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || `proxy returned ${response.status}`);
  }
  return data.reply;
}
