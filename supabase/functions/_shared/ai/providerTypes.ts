export type AIProviderServiceType = "llm" | "stt" | "tts";

export interface AIProviderGenerationConfig {
  temperature?: number;
  maxOutputTokens?: number;
  timeoutMs?: number;
}

export interface AIProviderProfile {
  providerId: string;
  serviceType?: AIProviderServiceType;
  modelId: string;
  endpointUrl?: string | null;
  extraConfig?: Record<string, unknown>;
  generationConfig: AIProviderGenerationConfig;
}

export interface AIProviderConnectionResult {
  connected: boolean;
  error?: string;
}

export interface AIProviderAdapter {
  readonly id: string;
  readonly displayName: string;
  readonly capabilities: {
    text: boolean;
    structuredOutput: boolean;
    functionCalling: boolean;
    audioInput: "supported" | "model-dependent" | "unsupported";
    stt?: boolean;
    tts?: boolean;
  };
  validateModelId(modelId: string): boolean;
  testConnection(
    profile: AIProviderProfile,
    apiKey: string,
  ): Promise<AIProviderConnectionResult>;
}
