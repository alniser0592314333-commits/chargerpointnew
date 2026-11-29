export type SarahGeminiGenerationConfig = {
  temperature: number;
  maxOutputTokens: number;
  thinkingConfig?: {
    thinkingLevel: "HIGH";
  };
};

/**
 * Keep Gemini reasoning enabled for current reasoning-capable model families.
 * The token ceiling remains controlled by the saved provider configuration.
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
  const supportsThinkingConfig = /^gemini-(?:2\.5|3|4)(?:[.-]|$)/i.test(modelId);

  return {
    temperature,
    maxOutputTokens,
    ...(supportsThinkingConfig ? { thinkingConfig: { thinkingLevel: "HIGH" as const } } : {}),
  };
}
