import { Prisma } from "@lomi/db";
import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { HttpError, handleError, notFound } from "../src/errors.js";

function appWith(route: express.RequestHandler) {
  const app = express();
  app.use(express.json());
  app.post("/thing", route);
  app.use(notFound);
  app.use(handleError);
  return app;
}

describe("API error responses", () => {
  it("returns 400 with the JSON error shape for a malformed JSON body", async () => {
    const res = await request(appWith((_req, res) => res.json({})))
      .post("/thing")
      .set("Content-Type", "application/json")
      .send("{not json");

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("BAD_REQUEST");
  });

  it("returns 404 JSON for an unknown route", async () => {
    const res = await request(appWith((_req, res) => res.json({}))).get("/nope");

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: { code: "NOT_FOUND", message: "Not found" } });
  });

  it("uses the status and code of an HttpError thrown by a handler", async () => {
    const res = await request(
      appWith(() => {
        throw new HttpError(409, "VERSION_IN_PROGRESS", "Version is still extracting");
      }),
    ).post("/thing");

    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({
      code: "VERSION_IN_PROGRESS",
      message: "Version is still extracting",
    });
  });

  it("returns 409 CONFLICT, not 500, for a unique-constraint violation", async () => {
    const res = await request(
      appWith(() => {
        throw new Prisma.PrismaClientKnownRequestError(
          "Unique constraint failed on the fields: (`document_id`,`version_no`)",
          { code: "P2002", clientVersion: Prisma.prismaVersion.client },
        );
      }),
    ).post("/thing");

    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({ code: "CONFLICT", message: expect.any(String) });
    expect(res.body.error.message).not.toContain("document_id");
  });

  it("returns 422 with field details for a validation failure", async () => {
    const res = await request(
      appWith((req, res) => {
        z.object({ value: z.string().min(1) }).parse(req.body);
        res.json({});
      }),
    )
      .post("/thing")
      .send({ value: "" });

    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("VALIDATION_FAILED");
    expect(res.body.error.details).toEqual([{ field: "value", message: expect.any(String) }]);
  });

  it("hides internal details behind a 500 for unexpected errors", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await request(
      appWith(async () => {
        throw new Error("connection string postgres://secret@db leaked");
      }),
    ).post("/thing");

    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      error: { code: "INTERNAL_ERROR", message: "Internal server error" },
    });
  });
});
