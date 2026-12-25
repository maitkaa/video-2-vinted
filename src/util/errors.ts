/** Error carrying an HTTP-ish status so the API can map it to a response. */
export class AppError extends Error {
  constructor(
    message: string,
    readonly status = 400,
    readonly code = "bad_request",
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "AppError";
  }
}

export class NotFoundError extends AppError {
  constructor(message: string) {
    super(message, 404, "not_found");
  }
}

/** Thrown whenever something tries to list/export an item that is not `approved`. */
export class UnapprovedItemError extends AppError {
  constructor(readonly items: Array<{ id: string; status: string }>) {
    super(
      `Refusing to process ${items.length} item(s) that are not approved: ${items
        .map((i) => `${i.id} (${i.status})`)
        .join(", ")}`,
      400,
      "not_approved",
      items,
    );
  }
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
