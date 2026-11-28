const NVIDIA_CHAT_URL = "https://integrate.api.nvidia.com/v1/chat/completions";
const NVIDIA_MODEL = "moonshotai/kimi-k3.1-pro";

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

export default async (request) => {
  if (request.method !== "POST") {
    return json({ error: "Use POST to send a chat message." }, 405);
  }

  const apiKey = process.env.NVIDIA_API_KEY;
  if (!apiKey) {
    return json({ error: "NVIDIA_API_KEY is not available to this Netlify Function. Check the variable in Netlify and redeploy." }, 503);
  }

  let payload;
  try {
    payload = await request.json();
  } catch {
    return json({ error: "The request body must be valid JSON." }, 400);
  }

  if (!Array.isArray(payload?.messages) || payload.messages.length < 1 || payload.messages.length > 20) {
    return json({ error: "Send between 1 and 20 chat messages." }, 400);
  }

  const messages = [];
  for (const item of payload.messages) {
    if (!item || !["user", "assistant"].includes(item.role) || typeof item.content !== "string") {
      return json({ error: "Each message must have a user or assistant role and text content." }, 400);
    }
    const content = item.content.trim();
    if (!content || content.length > 4000) {
      return json({ error: "Each message must contain 1 to 4,000 characters." }, 400);
    }
    messages.push({ role: item.role, content });
  }

  if (messages[messages.length - 1].role !== "user") {
    return json({ error: "The last message must be from you." }, 400);
  }

  const requestMessages = [
    {
      role: "system",
      content: "You are Kimi K3.1 Pro, a helpful participant in AI ARENA. Answer clearly, thoughtfully, and conversationally. You are one AI participant, not ChatGPT, Gemini, or Claude. Keep responses appropriate for a general audience.",
    },
    ...messages,
  ];

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 50_000);
  try {
    const upstream = await fetch(NVIDIA_CHAT_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: NVIDIA_MODEL,
        messages: requestMessages,
        max_tokens: 1024,
        stream: false,
        reasoning_effort: "low",
      }),
      signal: controller.signal,
    });

    let data;
    try {
      data = await upstream.json();
    } catch {
      data = null;
    }

    if (!upstream.ok) {
      if (upstream.status === 401 || upstream.status === 403) {
        return json({ error: "NVIDIA did not accept the API key or this model is not enabled for it. Ask a parent/guardian to check the key and model access in NVIDIA." }, 502);
      }
      if (upstream.status === 429) {
        return json({ error: "NVIDIA's rate or usage limit was reached. Check the model's usage limits and try again later." }, 429);
      }
      const detail = typeof data?.detail === "string" ? data.detail : typeof data?.message === "string" ? data.message : null;
      return json({ error: detail || `NVIDIA returned an error (HTTP ${upstream.status}). Please try again later.` }, 502);
    }

    const reply = data?.choices?.[0]?.message?.content;
    if (typeof reply !== "string" || !reply.trim()) {
      return json({ error: "NVIDIA responded, but no text reply was returned." }, 502);
    }

    return json({ reply: reply.trim(), model: NVIDIA_MODEL });
  } catch (error) {
    if (error?.name === "AbortError") {
      return json({ error: "Kimi took too long to respond. Please try again." }, 504);
    }
    console.error("Kimi chat request failed:", error?.message || "Unknown error");
    return json({ error: "Something went wrong while contacting NVIDIA. Please try again." }, 502);
  } finally {
    clearTimeout(timeout);
  }
};
