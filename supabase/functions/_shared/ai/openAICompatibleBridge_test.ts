import { fromOpenAICompatibleResponse, toOpenAICompatiblePayload } from "./openAICompatibleBridge.ts";

Deno.test("OpenAI-compatible bridge preserves system prompts and tool schemas", () => {
  const result = toOpenAICompatiblePayload({
    systemInstruction: { parts: [{ text: "Sarah system rules" }] },
    contents: [{ role: "user", parts: [{ text: "ضيف طلب" }] }],
    tools: [{ functionDeclarations: [{ name: "lookup_customers", description: "Lookup", parameters: { type: "OBJECT" } }] }],
    generationConfig: { temperature: 0.2, maxOutputTokens: 2048 },
  }, "openai/gpt-oss-120b");
  const messages = result.messages as Array<Record<string, unknown>>;
  const tools = result.tools as Array<Record<string, unknown>>;
  if (messages[0]?.role !== "system" || messages[1]?.role !== "user" || tools.length !== 1) {
    throw new Error("Expected system/user messages and the Sarah function schema to be preserved.");
  }
  if (result.model !== "openai/gpt-oss-120b" || result.max_tokens !== 2048) {
    throw new Error("Expected model and token budget to be preserved.");
  }
});

Deno.test("OpenAI-compatible bridge round-trips tool calls and results", () => {
  const request = toOpenAICompatiblePayload({
    contents: [
      { role: "model", parts: [{ functionCall: { name: "lookup_customers", args: { query: "مؤيد" } } }] },
      { role: "user", parts: [{ functionResponse: { name: "lookup_customers", response: { matches: [{ code: 12 }] } } }] },
    ],
  }, "openai/gpt-oss-120b");
  const messages = request.messages as Array<Record<string, unknown>>;
  const assistant = messages[0];
  const tool = messages[1];
  const calls = assistant.tool_calls as Array<Record<string, unknown>>;
  if (assistant.role !== "assistant" || tool.role !== "tool" ||
    tool.tool_call_id !== calls[0].id || tool.name !== "lookup_customers") {
    throw new Error("The tool result must reference the exact earlier tool call.");
  }

  const normalized = fromOpenAICompatibleResponse({
    model: "openai/gpt-oss-120b",
    choices: [{
      finish_reason: "tool_calls",
      message: {
        role: "assistant",
        tool_calls: [{
          id: "call_1",
          type: "function",
          function: { name: "lookup_customers", arguments: "{\"query\":\"مؤيد\"}" },
        }],
      },
    }],
  });
  const candidate = (normalized?.candidates as Array<Record<string, unknown>>)[0];
  const parts = (candidate.content as Record<string, unknown>).parts as Array<Record<string, unknown>>;
  const call = parts[0].functionCall as Record<string, unknown>;
  if (call.name !== "lookup_customers" || (call.args as Record<string, unknown>).query !== "مؤيد") {
    throw new Error("Expected the response to normalize to Sarah's existing function-call format.");
  }
});

Deno.test("OpenAI-compatible bridge rejects malformed response envelopes", () => {
  if (fromOpenAICompatibleResponse({ choices: [] }) !== null) {
    throw new Error("Malformed completion must not be treated as a valid assistant response.");
  }
});
