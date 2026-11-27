import { type Request, type Response, Router } from "express";
import { z } from "zod";
import { HttpError } from "../errors.js";
import type { ValueService } from "./service.js";

const note = z
  .string()
  .trim()
  .max(1000)
  .optional()
  .transform((text) => text || undefined);

const reviewRequest = z.discriminatedUnion("action", [
  z.object({ action: z.literal("approve"), note }).strict(),
  z
    .object({
      action: z.literal("correct"),
      correctedValue: z.string().trim().min(1),
      correctedCurrency: z.string().trim().optional(),
      note,
    })
    .strict(),
]);

export class ValueController {
  constructor(private readonly values: ValueService) {}

  // Handlers are registered only here, each through an arrow, so a method can never be handed
  // to Express detached from `this`.
  routes(): Router {
    const router = Router();
    router.post("/:id/review", (req, res) => this.review(req, res));
    return router;
  }

  async review(req: Request, res: Response): Promise<void> {
    // A value id that isn't a UUID can't exist; answering 404 keeps it out of the database query.
    const id = z.uuid().safeParse(req.params.id);
    if (!id.success) throw new HttpError(404, "NOT_FOUND", "Value not found.");

    const body = reviewRequest.parse(req.body);
    res.status(201).json(await this.values.review(id.data, body));
  }
}
