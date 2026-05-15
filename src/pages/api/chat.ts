export const prerender = false;

import type { APIRoute } from "astro";
import { chatSystemPrompt } from "../../data/resume";

const ALLOWED_ORIGINS = [
  "https://ericvdub.com",
  "https://www.ericvdub.com",
];

function getAllowedOrigin(origin: string | null): string | null {
  if (!origin) return null;
  if (origin.startsWith("http://localhost:") || origin.startsWith("http://127.0.0.1:")) return origin;
  if (origin.endsWith(".pages.dev")) return origin;
  return ALLOWED_ORIGINS.includes(origin) ? origin : null;
}

function corsHeaders(origin: string) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
  };
}

async function verifyTurnstile(token: string, secret: string): Promise<boolean> {
  const form = new FormData();
  form.append("secret", secret);
  form.append("response", token);
  try {
    const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      body: form,
    });
    if (!res.ok) return false;
    const data = (await res.json()) as { success: boolean };
    return data.success === true;
  } catch {
    return false;
  }
}

interface MessageHistory {
  role: "user" | "assistant";
  content: string;
}

interface ChatRequest {
  message: string;
  history?: MessageHistory[];
  turnstileToken?: string;
}

interface AnthropicResponse {
  content: Array<{ type: string; text: string }>;
  error?: { message: string };
}

export const OPTIONS: APIRoute = async ({ request }) => {
  const origin = request.headers.get("origin");
  const allowed = getAllowedOrigin(origin);
  if (!allowed) return new Response(null, { status: 403 });
  return new Response(null, { status: 204, headers: corsHeaders(allowed) });
};

export const POST: APIRoute = async ({ request, locals }) => {
  const origin = request.headers.get("origin");
  const allowed = getAllowedOrigin(origin);

  if (!allowed) {
    return new Response(JSON.stringify({ error: "Forbidden" }), {
      status: 403,
      headers: { "Content-Type": "application/json" },
    });
  }

  const headers = { "Content-Type": "application/json", ...corsHeaders(allowed) };

  const runtime = (locals as App.Locals).runtime;
  const apiKey = import.meta.env.ANTHROPIC_API_KEY || runtime?.env?.ANTHROPIC_API_KEY;

  if (!apiKey) {
    return new Response(
      JSON.stringify({ error: "ANTHROPIC_API_KEY not configured. Add it to your .env file or Cloudflare environment." }),
      { status: 500, headers }
    );
  }

  // Falls back to CF always-pass test secret for local dev — replace with real secret via wrangler secret put TURNSTILE_SECRET
  const turnstileSecret =
    runtime?.env?.TURNSTILE_SECRET ||
    import.meta.env.TURNSTILE_SECRET ||
    "1x0000000000000000000000000000000AA";

  let body: ChatRequest;
  try {
    body = (await request.json()) as ChatRequest;
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), { status: 400, headers });
  }

  const { message, history = [], turnstileToken } = body;

  if (!message || typeof message !== "string" || message.trim().length === 0) {
    return new Response(JSON.stringify({ error: "message field is required" }), { status: 400, headers });
  }

  if (message.length > 2000) {
    return new Response(JSON.stringify({ error: "Message too long (max 2000 characters)" }), { status: 400, headers });
  }

  if (turnstileToken) {
    const valid = await verifyTurnstile(turnstileToken, turnstileSecret);
    if (!valid) {
      return new Response(
        JSON.stringify({ error: "Human verification failed. Please refresh and try again." }),
        { status: 403, headers }
      );
    }
  }

  const messages: MessageHistory[] = [
    ...history.slice(-10).filter((m) => m.role && m.content),
    { role: "user", content: message.trim() },
  ];

  const anthropicRes = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: "claude-haiku-4-5-20251001",
      max_tokens: 1024,
      system: chatSystemPrompt,
      messages,
    }),
  });

  if (!anthropicRes.ok) {
    const errText = await anthropicRes.text();
    return new Response(JSON.stringify({ error: "AI service error", details: errText }), {
      status: 502,
      headers,
    });
  }

  const data = (await anthropicRes.json()) as AnthropicResponse;
  const reply = data.content?.[0]?.text ?? "Sorry, I could not generate a response.";

  return new Response(JSON.stringify({ response: reply }), { headers });
};
