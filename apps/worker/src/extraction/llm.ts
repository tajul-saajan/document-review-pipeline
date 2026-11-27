import type Anthropic from "@anthropic-ai/sdk";
import { buildExtractionPrompt, type DocumentType, extractionOutputSchema } from "@lomi/core";
import type { Prisma } from "@lomi/db";
import { z } from "zod";

export interface LlmExtraction {
  model: string;
  prompt: string;
  rawResponse: Prisma.InputJsonValue;
  // Parsed JSON, deliberately unvalidated: core's toExtractedValues is the single validator.
  output: unknown;
}

export interface Extractor {
  extract(type: DocumentType, documentText: string): Promise<LlmExtraction>;
}

export type DebugContext = Partial<Pick<LlmExtraction, "model" | "prompt" | "rawResponse">>;

// Carries whatever was produced before the failure, so a refused, truncated or malformed
// response is still stored on the failed attempt for debugging.
export class ExtractionError extends Error {
  constructor(
    message: string,
    readonly debug: DebugContext = {},
  ) {
    super(message);
  }
}

export interface ClaudeOptions {
  model: string;
  effort: "low" | "medium" | "high" | "xhigh" | "max";
}

// Only the call we make, so tests can stub it without a network.
export type MessagesClient = Pick<Anthropic["beta"]["messages"], "create">;

export class ClaudeExtractor implements Extractor {
  constructor(
    private readonly messages: MessagesClient,
    private readonly options: ClaudeOptions,
  ) {}

  async extract(type: DocumentType, documentText: string): Promise<LlmExtraction> {
    const { system, user } = buildExtractionPrompt(type, documentText);
    const prompt = `SYSTEM:\n${system}\n\nUSER:\n${user}`;
    const { model, effort } = this.options;
    const { $schema: _, ...schema } = z.toJSONSchema(extractionOutputSchema(type));

    const response = await this.messages
      .create({
        model,
        max_tokens: 16_000,
        system,
        messages: [{ role: "user", content: user }],
        output_config: { effort, format: { type: "json_schema", schema } },
        // If the model declines, the API retries on a fallback model inside the same call
        // instead of the extraction failing outright.
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
      })
      .catch((err: unknown) => {
        // API errors (auth, billing, rate limit after SDK retries, timeouts) still record
        // what was sent, so every attempt keeps its prompt.
        const message = err instanceof Error ? err.message : String(err);
        throw new ExtractionError(`LLM request failed: ${message}`, { model, prompt });
      });

    const rawResponse = JSON.parse(JSON.stringify(response)) as Prisma.InputJsonValue;
    const debug: DebugContext = { model: response.model, prompt, rawResponse };

    if (response.stop_reason === "refusal") {
      throw new ExtractionError("The model declined to extract this document.", debug);
    }
    if (response.stop_reason === "max_tokens") {
      throw new ExtractionError("The model's response was cut off before it finished.", debug);
    }
    const text = response.content.find((block) => block.type === "text");
    if (!text || text.type !== "text") {
      throw new ExtractionError("The model returned no text output.", debug);
    }

    let output: unknown;
    try {
      output = JSON.parse(text.text);
    } catch {
      throw new ExtractionError("The model's output was not valid JSON.", debug);
    }
    return { model: response.model, prompt, rawResponse, output };
  }
}

// Used when no API key is configured: the stack still starts, and every extraction fails
// visibly with a clear reason and stays retryable once a key is added.
export class MissingKeyExtractor implements Extractor {
  async extract(): Promise<LlmExtraction> {
    throw new ExtractionError("ANTHROPIC_API_KEY is not configured.");
  }
}
