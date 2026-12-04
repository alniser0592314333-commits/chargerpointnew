type JsonObject = Record<string, unknown>;

const asObject = (value: unknown): JsonObject =>
  value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};

const asArray = (value: unknown): unknown[] => Array.isArray(value) ? value : [];

const textFromParts = (parts: unknown[]): string =>
  parts.map((part) => typeof asObject(part).text === "string" ? String(asObject(part).text) : "").join("");

const parseArguments = (value: unknown): JsonObject => {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as JsonObject;
  if (typeof value !== "string") return {};
  try { return asObject(JSON.parse(value)); } catch { return {}; }
};

/** Converts Sarah's normalized Gemini-shaped orchestration payload to OpenAI Chat Completions. */
export const toOpenAICompatiblePayload = (payload: JsonObject, modelId: string): JsonObject => {
  const messages: JsonObject[] = [];
  const systemInstruction = asObject(payload.systemInstruction);
  const systemParts = asArray(systemInstruction.parts);
  const systemText = textFromParts(systemParts);
  if (systemText) messages.push({ role: "system", content: systemText });

  const callIdsByName = new Map<string, string[]>();
  let callSequence = 0;
  for (const rawMessage of asArray(payload.contents)) {
    const message = asObject(rawMessage);
    const role = message.role === "model" ? "assistant" : "user";
    const parts = asArray(message.parts);
    const textParts: string[] = [];
    const toolCalls: JsonObject[] = [];
    const toolMessages: JsonObject[] = [];

    for (const rawPart of parts) {
      const part = asObject(rawPart);
      if (typeof part.text === "string" && part.text) textParts.push(part.text);
      if (part.functionCall && typeof part.functionCall === "object") {
        const call = asObject(part.functionCall);
        const name = typeof call.name === "string" ? call.name : "";
        if (!name) continue;
        const id = `sarah_call_${++callSequence}`;
        const ids = callIdsByName.get(name) || [];
        ids.push(id);
        callIdsByName.set(name, ids);
        toolCalls.push({
          id,
          type: "function",
          function: { name, arguments: JSON.stringify(asObject(call.args)) },
        });
      }
      if (part.functionResponse && typeof part.functionResponse === "object") {
        const response = asObject(part.functionResponse);
        const name = typeof response.name === "string" ? response.name : "";
        if (!name) continue;
        const ids = callIdsByName.get(name) || [];
        const toolCallId = ids.shift() || `sarah_missing_call_${++callSequence}`;
        callIdsByName.set(name, ids);
        toolMessages.push({
          role: "tool",
          tool_call_id: toolCallId,
          name,
          content: JSON.stringify(response.response ?? {}),
        });
      }
    }

    if (toolCalls.length || textParts.length) {
      messages.push({
        role,
        content: textParts.join("\n") || null,
        ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
      });
    }
    messages.push(...toolMessages);
  }

  const tools = asArray(payload.tools).flatMap((rawTool) => {
    const declarations = asArray(asObject(rawTool).functionDeclarations);
    return declarations.flatMap((rawDeclaration) => {
      const declaration = asObject(rawDeclaration);
      if (typeof declaration.name !== "string" || !declaration.name) return [];
      return [{
        type: "function",
        function: {
          name: declaration.name,
          description: typeof declaration.description === "string" ? declaration.description : "",
          parameters: asObject(declaration.parameters),
        },
      }];
    });
  });

  const generation = asObject(payload.generationConfig);
  return {
    model: modelId,
    messages,
    ...(tools.length ? { tools, tool_choice: "auto" } : {}),
    ...(typeof generation.temperature === "number" ? { temperature: generation.temperature } : {}),
    ...(typeof generation.maxOutputTokens === "number" ? { max_tokens: generation.maxOutputTokens } : {}),
  };
};

/** Normalizes OpenAI-compatible chat completions back to the Gemini-shaped response Sarah already checkpoints. */
export const fromOpenAICompatibleResponse = (input: unknown): JsonObject | null => {
  const root = asObject(input);
  const choice = asObject(asArray(root.choices)[0]);
  const message = asObject(choice.message);
  if (!Object.keys(message).length) return null;
  const parts: JsonObject[] = [];
  if (typeof message.content === "string" && message.content) parts.push({ text: message.content });
  else if (Array.isArray(message.content)) {
    for (const item of message.content) {
      const block = asObject(item);
      if (typeof block.text === "string" && block.text) parts.push({ text: block.text });
    }
  }
  for (const rawCall of asArray(message.tool_calls)) {
    const call = asObject(rawCall);
    const fn = asObject(call.function);
    if (typeof fn.name !== "string" || !fn.name) continue;
    parts.push({ functionCall: { name: fn.name, args: parseArguments(fn.arguments) } });
  }
  const finishReason = choice.finish_reason === "tool_calls" ? "STOP"
    : choice.finish_reason === "length" ? "MAX_TOKENS"
    : "STOP";
  return {
    candidates: [{
      content: { role: "model", parts },
      finishReason,
    }],
    ...(root.usage && typeof root.usage === "object" ? { usageMetadata: root.usage } : {}),
    modelVersion: typeof root.model === "string" ? root.model : undefined,
  };
};
