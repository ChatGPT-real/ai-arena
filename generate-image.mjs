const NVIDIA_IMAGE_URL = "https://ai.api.nvidia.com/v1/genai/black-forest-labs/flux-3-image-klein";

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

export default async (request) => {
  if (request.method !== "POST") {
    return json({ error: "Use POST to generate an image." }, 405);
  }

  const apiKey = process.env.NVIDIA_FLUX_API_KEY;
  if (!apiKey) {
    return json({
      error: "The NVIDIA key is not configured yet. Add NVIDIA_FLUX_API_KEY in your Netlify environment variables, then redeploy.",
    }, 503);
  }

  let payload;
  try {
    payload = await request.json();
  } catch {
    return json({ error: "The request body must be valid JSON." }, 400);
  }

  const prompt = typeof payload?.prompt === "string" ? payload.prompt.trim() : "";
  if (!prompt) {
    return json({ error: "Please enter an image description first." }, 400);
  }
  if (prompt.length > 2000) {
    return json({ error: "Please keep the description to 2,000 characters or fewer." }, 400);
  }

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 55_000);

    let upstream;
    try {
      upstream = await fetch(NVIDIA_IMAGE_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          prompt,
          width: 1024,
          height: 1024,
          cfg_scale: 3.5,
          steps: 50,
          samples: 1,
        }),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timeout);
    }

    const responseText = await upstream.text();
    let data;
    try {
      data = JSON.parse(responseText);
    } catch {
      data = null;
    }

    if (!upstream.ok) {
      const detail = Array.isArray(data?.detail)
        ? data.detail.map((item) => item?.msg).filter(Boolean).join("; ")
        : (typeof data?.detail === "string" ? data.detail : data?.message);
      const safeMessage = detail || `NVIDIA returned an error (HTTP ${upstream.status}). Check that this model is enabled for your key and try again.`;
      return json({ error: safeMessage }, upstream.status >= 400 && upstream.status < 600 ? upstream.status : 502);
    }

    const artifact = data?.artifacts?.[0];
    if (!artifact?.base64) {
      return json({ error: "NVIDIA replied, but the response did not contain an image. Please try again." }, 502);
    }
    if (artifact.finishReason && artifact.finishReason !== "SUCCESS") {
      const message = artifact.finishReason === "CONTENT_FILTERED"
        ? "The image request was blocked by the model's content filter. Try a different description."
        : "The image model could not complete that request. Please try a different description.";
      return json({ error: message }, 422);
    }

    return json({ image: `data:image/jpeg;base64,${artifact.base64}` });
  } catch (error) {
    if (error?.name === "AbortError") {
      return json({ error: "Image generation took too long. Please try again." }, 504);
    }
    console.error("Image generation failed:", error?.message || "Unknown error");
    return json({ error: "Something went wrong while contacting NVIDIA. Please try again." }, 502);
  }
};
