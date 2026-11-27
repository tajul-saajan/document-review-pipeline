import { type DocumentType, FIELDS } from "@lomi/core";
import { describe, expect, it, vi } from "vitest";
import {
  ClaudeExtractor,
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

function extractorWith(create: ReturnType<typeof vi.fn>) {
  const extractor = new ClaudeExtractor({ create } as unknown as MessagesClient, {
    model: MODEL,
    effort: "medium",
  });
  return { extractor, create };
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
});

describe("MissingKeyExtractor", () => {
  it("fails every extraction with a reason naming the missing key", async () => {
    const error = await extractionError(new MissingKeyExtractor().extract());

    expect(error.message).toContain("ANTHROPIC_API_KEY");
  });
});
