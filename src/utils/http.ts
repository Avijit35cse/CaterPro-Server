import type { Response } from "express";
import type { PaginationMeta } from "../data/pagination.js";

/** Consistent `{ success: true, data, meta? }` envelope (docs/07 §3.4). */
export function sendSuccess<T>(
  res: Response,
  data: T,
  options: {
    readonly status?: number;
    readonly location?: string;
    readonly meta?: Record<string, unknown> & { readonly pagination?: PaginationMeta };
  } = {},
): void {
  if (options.location) {
    res.setHeader("Location", options.location);
  }

  res.status(options.status ?? 200).json({
    success: true,
    data,
    ...(options.meta ? { meta: options.meta } : {}),
  });
}

export function sendNoContent(res: Response): void {
  res.status(204).end();
}
