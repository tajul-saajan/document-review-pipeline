import { APIError, APIConnectionError } from "@anthropic-ai/sdk";
import { type DocumentType, FIELDS } from "@lomi/core";
import { describe, expect, it, vi } from "vitest";
import {
  ClaudeExtractor,
  type ClaudeOptions,
  ExtractionError,
  type MessagesClient,
  MissingKeyExtractor,
} from "../../src/extraction/llm.js";

// The Anthropic call is stubbed at the SDK's messages.create; no network.

const MODEL = "claude-test-model";
const DOCUMENT = "Invoice Number: INV-2025-0847\nDue Date: 2025-10-14";

function message(overrides: Record<string, unknown> = {}) {
  return {
    id: "msg_test",
    type: "message",
    role: "assistant",
    model: MODEL,
    content: [{ type: "text", text: JSON.stringify({ fields: [] }) }],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 100, output_tokens: 50 },
    ...overrides,
  };
}

function extractorReturning(response: unknown) {
  const create = vi.fn().mockResolvedValue(response);
  return extractorWith(create);
}

function extractorWith(
  create: ReturnType<typeof vi.fn>,
  { fallbacks = "default" }: { fallbacks?: ClaudeOptions["fallbacks"] } = {},
) {
  const extractor = new ClaudeExtractor({ create } as unknown as MessagesClient, {
    model: MODEL,
    effort: "medium",
    fallbacks,
  });
  return { extractor, create };
}

// An error exactly as the SDK raises it for an HTTP error response.
function apiError(status: number, type: string, message: string) {
  return APIError.generate(
    status,
    { type: "error", error: { type, message }, request_id: "req_test123" },
    undefined,
    new Headers({ "request-id": "req_test123" }),
  );
}

async function failureFor(err: unknown): Promise<ExtractionError> {
  const { extractor } = extractorWith(vi.fn().mockRejectedValue(err));
  return extractionError(extractor.extract("invoice", DOCUMENT));
}

async function extractionError(promise: Promise<unknown>): Promise<ExtractionError> {
  const error = await promise.then(
    () => undefined,
    (err: unknown) => err,
  );
  expect(error).toBeInstanceOf(ExtractionError);
  return error as ExtractionError;
}

describe("ClaudeExtractor", () => {
  it("returns the parsed JSON output with the model, prompt and raw response", async () => {
    const output = { fields: [{ field: "invoice_number", value: "INV-2025-0847" }] };
    const response = message({ content: [{ type: "text", text: JSON.stringify(output) }] });
    const { extractor } = extractorReturning(response);

    const result = await extractor.extract("invoice", DOCUMENT);

    expect(result.output).toEqual(output);
    expect(result.model).toBe(MODEL);
    expect(result.prompt).toContain(DOCUMENT);
    expect(result.rawResponse).toEqual(response);
  });

  it("returns output that does not match the schema unvalidated, leaving validation to core", async () => {
    const output = { values: "not the agreed shape" };
    const { extractor } = extractorReturning(
      message({ content: [{ type: "text", text: JSON.stringify(output) }] }),
    );

    expect((await extractor.extract("invoice", DOCUMENT)).output).toEqual(output);
  });

  it.each(Object.keys(FIELDS) as DocumentType[])(
    "asks for structured JSON whose field names are exactly the %s fields",
    async (type) => {
      const { extractor, create } = extractorReturning(message());

      await extractor.extract(type, DOCUMENT);

      const request = create.mock.calls[0]![0];
      expect(request.model).toBe(MODEL);
      expect(request.output_config.format.type).toBe("json_schema");
      const fieldEnum =
        request.output_config.format.schema.properties.fields.items.properties.field.enum;
      expect([...fieldEnum].sort()).toEqual(FIELDS[type].map(({ field }) => field).sort());
    },
  );

  it("sends the document text to the model", async () => {
    const { extractor, create } = extractorReturning(message());

    await extractor.extract("invoice", DOCUMENT);

    const { messages } = create.mock.calls[0]![0];
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ role: "user", content: expect.stringContaining(DOCUMENT) });
  });

  it("fails on a refusal, keeping the prompt and raw response", async () => {
    const response = message({ stop_reason: "refusal", content: [] });
    const { extractor } = extractorReturning(response);

    const error = await extractionError(extractor.extract("invoice", DOCUMENT));

    expect(error.debug.model).toBe(MODEL);
    expect(error.debug.prompt).toContain(DOCUMENT);
    expect(error.debug.rawResponse).toEqual(response);
  });

  it("fails on a response cut off at max_tokens, keeping the raw response", async () => {
    const response = message({
      stop_reason: "max_tokens",
      content: [{ type: "text", text: '{"fields": [{"field": "invoice_nu' }],
    });
    const { extractor } = extractorReturning(response);

    const error = await extractionError(extractor.extract("invoice", DOCUMENT));

    expect(error.debug.rawResponse).toEqual(response);
    expect(error.debug.prompt).toContain(DOCUMENT);
  });

  it("fails when the response has no text block", async () => {
    const response = message({ content: [{ type: "thinking", thinking: "", signature: "x" }] });
    const { extractor } = extractorReturning(response);

    const error = await extractionError(extractor.extract("invoice", DOCUMENT));

    expect(error.debug.rawResponse).toEqual(response);
  });

  it("fails when the text is not JSON, keeping the raw response", async () => {
    const response = message({
      content: [{ type: "text", text: "Here are the fields: invoice_number is INV-2025-0847" }],
    });
    const { extractor } = extractorReturning(response);

    const error = await extractionError(extractor.extract("invoice", DOCUMENT));

    expect(error.debug.rawResponse).toEqual(response);
    expect(error.debug.prompt).toContain(DOCUMENT);
  });

  it("fails when the API call rejects, keeping the model and prompt that were sent", async () => {
    const { extractor } = extractorWith(
      vi.fn().mockRejectedValue(new Error("529 overloaded_error")),
    );

    const error = await extractionError(extractor.extract("invoice", DOCUMENT));

    expect(error.message).toContain("529 overloaded_error");
    expect(error.debug.model).toBe(MODEL);
    expect(error.debug.prompt).toContain(DOCUMENT);
    expect(error.debug.rawResponse).toBeUndefined();
  });

  it("asks for the server-side refusal fallback by default", async () => {
    const { extractor, create } = extractorReturning(message());

    await extractor.extract("invoice", DOCUMENT);

    expect(create.mock.calls[0]![0]).toMatchObject({
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
    });
  });

  it("sends neither the fallback beta nor the parameter when LLM_FALLBACKS is off", async () => {
    const { extractor, create } = extractorWith(vi.fn().mockResolvedValue(message()), {
      fallbacks: "off",
    });

    await extractor.extract("invoice", DOCUMENT);

    const request = create.mock.calls[0]![0];
    expect(request).not.toHaveProperty("betas");
    expect(request).not.toHaveProperty("fallbacks");
  });
});

// What the document shows as its failure reason when the key or account is the problem: the
// API's own sentence plus what to change, not the SDK's JSON dump.
describe("failure reasons for API errors", () => {
  it("says the key was rejected on a 401", async () => {
    const error = await failureFor(apiError(401, "authentication_error", "invalid x-api-key"));

    expect(error.message).toBe(
      "Anthropic rejected the API key: invalid x-api-key. Check ANTHROPIC_API_KEY. (request req_test123)",
    );
  });

  it("names the model and LLM_MODEL when the model isn't available (404)", async () => {
    const error = await failureFor(apiError(404, "not_found_error", `model: ${MODEL}`));

    expect(error.message).toContain(`Model ${MODEL} isn't available to this API key`);
    expect(error.message).toContain("Set LLM_MODEL");
  });

  it("keeps the API's sentence for a rejected request, e.g. no credit (400)", async () => {
    const error = await failureFor(
      apiError(
        400,
        "invalid_request_error",
        "Your credit balance is too low to access the Anthropic API.",
      ),
    );

    expect(error.message).toBe(
      "Anthropic rejected the request: Your credit balance is too low to access the Anthropic API. (request req_test123)",
    );
    expect(error.message).not.toContain("LLM_FALLBACKS");
  });

  it("points at LLM_FALLBACKS when the rejection is about the fallback beta", async () => {
    const error = await failureFor(
      apiError(400, "invalid_request_error", "fallbacks: Extra inputs are not permitted"),
    );

    expect(error.message).toContain("set LLM_FALLBACKS=off");
  });

  it("keeps the API's error body as the attempt's raw response", async () => {
    const error = await failureFor(apiError(401, "authentication_error", "invalid x-api-key"));

    expect(error.debug).toMatchObject({
      model: MODEL,
      rawResponse: {
        status: 401,
        requestId: "req_test123",
        error: { error: { type: "authentication_error", message: "invalid x-api-key" } },
      },
    });
    expect(error.debug.prompt).toContain(DOCUMENT);
  });

  it("reports a connection failure plainly", async () => {
    const error = await failureFor(new APIConnectionError({ message: "Connection error." }));

    expect(error.message).toBe("LLM request failed: Connection error.");
  });
});

describe("MissingKeyExtractor", () => {
  it("fails every extraction with a reason naming the missing key", async () => {
    const error = await extractionError(new MissingKeyExtractor().extract());

    expect(error.message).toContain("ANTHROPIC_API_KEY");
  });
});
