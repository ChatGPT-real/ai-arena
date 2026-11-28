const NVIDIA_CHAT_URL = "https://integrate.api.nvidia.com/v1/chat/completions";
const NVIDIA_STATUS_URL = "https://integrate.api.nvidia.com/v1/status/";
const NVIDIA_MODEL = "moonshotai/kimi-k3.1-pro";

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

function readReply(data) {
  const reply = data?.choices?.[0]?.message?.content;
  return typeof reply === "string" ? reply.trim() : "";
}

function safeNvidiaError(data, status) {
  if (status === 401 || status === 403) {
    return "NVIDIA did not accept the API key or this model is not enabled for it. Ask an adult to check the NVIDIA key and model access.";
  }
  if (status === 429) {
    return "NVIDIA's rate or usage limit was reached. Check the model's usage limits and try again later.";
  }
  const detail = typeof data?.detail === "string"
    ? data.detail
    : typeof data?.message === "string"
      ? data.message
      : typeof data?.title === "string"
        ? data.title
        : null;
  return detail || `NVIDIA returned an error (HTTP ${status}). Please try again later.`;
}

function parseSseBlock(block, send) {
  const dataLines = block
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim());
  if (!dataLines.length) return false;

  const dataText = dataLines.join("\n");
  if (dataText === "[DONE]") return true;

  let event;
  try {
    event = JSON.parse(dataText);
  } catch {
    return false;
  }

  const delta = event?.choices?.[0]?.delta;
  if (typeof delta?.content === "string" && delta.content) {
    send({ type: "delta", text: delta.content });
  } else if (typeof delta?.reasoning_content === "string" && delta.reasoning_content) {
    // Do not expose private model reasoning; only indicate that the model is still working.
    send({ type: "status", message: "Kimi is thinking…" });
  }
  if (event?.error) {
    send({ type: "error", error: "NVIDIA reported an error while generating the reply." });
    return true;
  }
  return false;
}

async function forwardNvidiaSse(body, send) {
  if (!body) throw new Error("NVIDIA returned an empty response stream.");
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let finished = false;

  while (!finished) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let boundary;
    while ((boundary = buffer.search(/\r?\n\r?\n/)) !== -1) {
      const block = buffer.slice(0, boundary);
      const separator = buffer.slice(boundary).match(/^\r?\n\r?\n/)[0];
      buffer = buffer.slice(boundary + separator.length);
      if (parseSseBlock(block, send)) {
        finished = true;
        break;
      }
    }
  }

  buffer += decoder.decode();
  if (!finished && buffer.trim()) parseSseBlock(buffer, send);
}

async function readJson(response) {
  const text = await response.text();
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    return { detail: text.slice(0, 500) };
  }
}

async function pollPendingResult(requestId, apiKey, signal, send) {
  const statusUrl = `${NVIDIA_STATUS_URL}${encodeURIComponent(requestId)}`;
  const maxAttempts = 90; // Up to about 3 minutes.

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, 2000);
      signal.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(new DOMException("The request was cancelled.", "AbortError"));
      }, { once: true });
    });

    const poll = await fetch(statusUrl, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json",
      },
      signal,
    });

    if (poll.status === 202) {
      if (attempt % 5 === 0) send({ type: "status", message: "Kimi is still working…" });
      continue;
    }

    const data = await readJson(poll);
    if (!poll.ok) throw new Error(safeNvidiaError(data, poll.status));
    return readReply(data);
  }

  throw new Error("Kimi is taking longer than expected. Please try again in a moment.");
}

export default async (request) => {
  if (request.method !== "POST") {
    return json({ error: "Use POST to send a chat message." }, 405);
  }

  const apiKey = process.env.NVIDIA_KIMI_API_KEY;
  if (!apiKey) {
    return json({ error: "NVIDIA_KIMI_API_KEY is not available to this Netlify Function. Check the variable in Netlify and redeploy." }, 503);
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

  const abortController = new AbortController();
  const timeout = setTimeout(() => abortController.abort(), 240_000);
  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    start(streamController) {
      let closed = false;
      const send = (event) => {
        if (closed) return;
        streamController.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      };
      const close = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        clearTimeout(timeout);
        streamController.close();
      };
      const heartbeat = setInterval(() => {
        if (!closed) streamController.enqueue(encoder.encode(": keep-alive\n\n"));
      }, 10_000);

      (async () => {
        try {
          const upstream = await fetch(NVIDIA_CHAT_URL, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${apiKey}`,
              Accept: "text/event-stream",
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              model: NVIDIA_MODEL,
              messages: requestMessages,
              max_tokens: 1024,
              stream: true,
              reasoning_effort: "low",
            }),
            signal: abortController.signal,
          });

          if (upstream.status === 202) {
            const requestId = upstream.headers.get("nvcf-reqid")
              || upstream.headers.get("request-id")
              || upstream.headers.get("x-request-id");
            if (!requestId) {
              const pendingBody = await readJson(upstream);
              throw new Error(pendingBody?.detail || "NVIDIA marked the request as pending but did not return a request ID.");
            }
            send({ type: "status", message: "Kimi is still working…" });
            const reply = await pollPendingResult(requestId, apiKey, abortController.signal, send);
            if (reply) send({ type: "delta", text: reply });
          } else if (!upstream.ok) {
            const data = await readJson(upstream);
            throw new Error(safeNvidiaError(data, upstream.status));
          } else {
            const contentType = upstream.headers.get("content-type") || "";
            if (contentType.includes("text/event-stream")) {
              await forwardNvidiaSse(upstream.body, send);
            } else {
              const data = await readJson(upstream);
              const reply = readReply(data);
              if (reply) send({ type: "delta", text: reply });
              else throw new Error("NVIDIA responded, but no text reply was returned.");
            }
          }
          send({ type: "done" });
        } catch (error) {
          if (error?.name === "AbortError") {
            send({ type: "error", error: "Kimi took too long to respond. Please try again." });
          } else {
            console.error("Kimi chat request failed:", error?.message || "Unknown error");
            send({ type: "error", error: error?.message || "Something went wrong while contacting NVIDIA." });
          }
        } finally {
          close();
        }
      })();
    },
    cancel() {
      abortController.abort();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
};
