import { Router } from "express";
import { contactRateLimit } from "../../middlewares/rate-limit.middleware.js";
import { sendSuccess } from "../../utils/http.js";
import { createContactMessage } from "./contact.repository.js";
import {
  buildContactMessageInsert,
  parseContactMessageInput,
} from "./contact-rules.js";

export const contactRouter = Router();

/**
 * POST /api/v1/contact-messages (public Contact form).
 *
 * Stores the message only after server-side validation succeeds. No email is
 * sent from this endpoint; the response confirms database storage only.
 */
contactRouter.post("/", contactRateLimit, async (req, res, next) => {
  try {
    const input = parseContactMessageInput(req.body);
    const now = new Date();
    await createContactMessage(buildContactMessageInsert(input, now));

    sendSuccess(
      res,
      { received: true, submittedAt: now.toISOString() },
      { status: 201 },
    );
  } catch (error) {
    next(error);
  }
});
