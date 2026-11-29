export type SarahGeminiGenerationConfig = {
  temperature: number;
  maxOutputTokens: number;
  thinkingConfig?: {
    thinkingLevel: "HIGH";
  };
};

/**
 * Request HIGH only from models that explicitly support that level.
 * Flash-Lite models retain their supported minimal default; Gemini 4 Hydrogen/Neon
 * retain their model-defined high default without an explicit override.
 */
export function buildSarahGeminiGenerationConfig(
  modelId: string,
  generation: Record<string, unknown>,
): SarahGeminiGenerationConfig {
  const configuredTemperature = Number(generation.temperature ?? 0.2);
  const temperature = Number.isFinite(configuredTemperature)
    ? Math.min(Math.max(configuredTemperature, 0), 2)
    : 0.2;
  const configuredOutputTokens = Number(generation.maxOutputTokens ?? 2048);
  const maxOutputTokens = Number.isInteger(configuredOutputTokens)
    ? Math.min(Math.max(configuredOutputTokens, 1), 4096)
    : 2048;
  const supportsHighThinking = /^gemini-(?:3\\.(?:8|7|6)-flash(?!-lite)|3\\.5-flash(?!-lite)|3\\.1-pro-preview|2\\.5-(?:pro|flash|flash-lite))(?:$|[.-])/i.test(modelId);

  return {
    temperature,
    maxOutputTokens,
    ...(supportsHighThinking ? { thinkingConfig: { thinkingLevel: "HIGH" as const } } : {}),
  };
}
