import { describe, expect, it } from "vitest";
import { buildSarahGeminiGenerationConfig } from "./generationConfig";

describe("Sarah Gemini generation configuration", () => {
  it("enables high reasoning for the current Flash-Lite model family", () => {
    const config = buildSarahGeminiGenerationConfig("gemini-3.1-flash-lite", {
      maxOutputTokens: 2048,
      temperature: 0.2,
    });

    expect(config.thinkingConfig).toEqual({ thinkingLevel: "HIGH" });
    expect(config.maxOutputTokens).toBe(2048);
  });

  it("requests HIGH for models whose API explicitly supports that level", () => {
    expect(buildSarahGeminiGenerationConfig("gemini-3.8-flash", {}).thinkingConfig)
      .toEqual({ thinkingLevel: "HIGH" });
    expect(buildSarahGeminiGenerationConfig("gemini-3.1-pro-preview", {}).thinkingConfig)
      .toEqual({ thinkingLevel: "HIGH" });
    expect(buildSarahGeminiGenerationConfig("gemini-2.5-pro", {}).thinkingConfig)
      .toEqual({ thinkingLevel: "HIGH" });
  });

  it("preserves the default for Flash-Lite and Gemini 4 Hydrogen models", () => {
    expect(buildSarahGeminiGenerationConfig("gemini-3.1-flash-lite", {}).thinkingConfig).toBeUndefined();
    expect(buildSarahGeminiGenerationConfig("gemini-3.5-flash-lite", {}).thinkingConfig).toBeUndefined();
    expect(buildSarahGeminiGenerationConfig("gemini-4-hydrogen", {}).thinkingConfig).toBeUndefined();
  });

  it("does not send unsupported thinking configuration to other providers or legacy models", () => {
    expect(buildSarahGeminiGenerationConfig("custom-model-v1", {}).thinkingConfig).toBeUndefined();
    expect(buildSarahGeminiGenerationConfig("gemini-2.0-flash", {}).thinkingConfig).toBeUndefined();
  });

  it("clamps temperature and output tokens to the server's configured bounds", () => {
    const config = buildSarahGeminiGenerationConfig("gemini-3.8-flash", {
      temperature: 9,
      maxOutputTokens: 99999,
    });
    expect(config.temperature).toBe(2);
    expect(config.maxOutputTokens).toBe(4096);
  });
});
