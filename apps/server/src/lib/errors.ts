export class ApiError extends Error {
  status: number;
  code: string;
  details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function isValidationError(error: unknown): error is { status: 422; code: "VALIDATION"; message?: unknown } {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { status?: unknown; code?: unknown };
  return candidate.status === 422 && candidate.code === "VALIDATION";
}

export function jsonError(error: unknown) {
  if (error instanceof ApiError) {
    return Response.json(
      {
        type: "about:blank",
        title: error.code,
        status: error.status,
        detail: error.message,
        code: error.code,
        details: error.details,
      },
      { status: error.status },
    );
  }
  if (isValidationError(error)) {
    return Response.json(
      {
        type: "about:blank",
        title: "validation_error",
        status: 422,
        detail: typeof error.message === "string" && error.message.trim()
          ? error.message
          : "Request validation failed.",
        code: "validation_error",
      },
      { status: 422 },
    );
  }
  console.error(error);
  return Response.json(
    {
      type: "about:blank",
      title: "internal_error",
      status: 500,
      detail: error instanceof Error ? error.message : "Internal server error",
      code: "internal_error",
    },
    { status: 500 },
  );
}
