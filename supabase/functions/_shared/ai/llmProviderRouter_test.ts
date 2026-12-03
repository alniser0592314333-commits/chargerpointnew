import { resetProviderHealthForTests } from "./providerFailover.ts";
import { callLLMProviderFailover } from "./llmProviderRouter.ts";

Deno.test("LLM failover moves from Groq rate limit to OpenAI and preserves tool calls", async () => {
  resetProviderHealthForTests();
  const originalFetch = globalThis.fetch;
  const visited: string[] = [];
  globalThis.fetch = async (input: RequestInfo | URL) => {
    const url = String(input);
    visited.push(url);
    if (url.includes("groq.com")) return new Response(JSON.stringify({ error: { message: "rate limited" } }), { status: 429 });
    return new Response(JSON.stringify({
      model: "gpt-4.1-mini",
      choices: [{ finish_reason: "tool_calls", message: {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "call_1", type: "function", function: { name: "lookup_customers", arguments: "{\"query\":\"مؤيد\"}" } }],
      } }],
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    const result = await callLLMProviderFailover([
      { providerId: "groq", modelId: "llama-3.3-70b-versatile", apiKey: "groq-secret", priority: 10 },
      { providerId: "openai", modelId: "gpt-4.1-mini", apiKey: "openai-secret", priority: 20 },
    ], {
      systemInstruction: { parts: [{ text: "You are Sarah." }] },
      contents: [{ role: "user", parts: [{ text: "ابحث عن مؤيد" }] }],
      tools: [{ functionDeclarations: [{ name: "lookup_customers", parameters: { type: "object", properties: { query: { type: "string" } } } }] }],
      generationConfig: { temperature: 0.2, maxOutputTokens: 2048 },
    });
    if (!result.ok || result.providerId !== "openai") throw new Error("Expected OpenAI after Groq rate limit");
    const normalized = await result.response.json();
    const parts = normalized.candidates?.[0]?.content?.parts || [];
    if (!parts.some((part: Record<string, unknown>) => (part.functionCall as Record<string, unknown>)?.name === "lookup_customers")) {
      throw new Error("OpenAI tool call was not normalized to Sarah's provider-neutral format");
    }
    if (visited.length !== 2) throw new Error("Expected exactly one request per provider");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test("LLM failover does not replay a malformed request to another model", async () => {
  resetProviderHealthForTests();
  const originalFetch = globalThis.fetch;
  const visited: string[] = [];
  globalThis.fetch = async (input: RequestInfo | URL) => {
    visited.push(String(input));
    return new Response(JSON.stringify({ error: "bad request" }), { status: 400 });
  };
  try {
    const result = await callLLMProviderFailover([
      { providerId: "groq", modelId: "llama-3.3-70b-versatile", apiKey: "groq-secret", priority: 10 },
      { providerId: "openai", modelId: "gpt-4.1-mini", apiKey: "openai-secret", priority: 20 },
    ], { contents: [{ role: "user", parts: [{ text: "hello" }] }] });
    if (result.ok || visited.length !== 1) throw new Error("Malformed requests must stop the LLM fallback chain");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
