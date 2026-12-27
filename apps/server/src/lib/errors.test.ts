import { describe, expect, test } from "bun:test";
import { t, ValidationError } from "elysia";
import { ApiError, jsonError } from "./errors.ts";

describe("jsonError", () => {
  test("keeps ApiError responses unchanged", async () => {
    const response = jsonError(new ApiError(422, "host_name_invalid", "Host name is required.", { field: "name" }));
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({
      type: "about:blank",
      title: "host_name_invalid",
      status: 422,
      detail: "Host name is required.",
      code: "host_name_invalid",
      details: { field: "name" },
    });
  });

  test("maps Elysia validation errors to a 422 validation_error response", async () => {
    const error = new ValidationError("body", t.Object({ name: t.String() }), {});
    expect(error.status).toBe(422);
    expect(error.code).toBe("VALIDATION");

    const response = jsonError(error);
    expect(response.status).toBe(422);
    const payload = await response.json() as Record<string, unknown>;
    expect(payload.type).toBe("about:blank");
    expect(payload.title).toBe("validation_error");
    expect(payload.status).toBe(422);
    expect(payload.code).toBe("validation_error");
    expect(typeof payload.detail).toBe("string");
    expect((payload.detail as string).length).toBeGreaterThan(0);
  });

  test("does not swallow internal errors or unrelated errors", async () => {
    const original = console.error;
    console.error = () => {};
    try {
      const internal = jsonError(new Error("boom"));
      expect(internal.status).toBe(500);
      expect((await internal.json() as { code: string }).code).toBe("internal_error");

      const unrelated = jsonError(Object.assign(new Error("nope"), { status: 422, code: "OTHER" }));
      expect(unrelated.status).toBe(500);
      expect((await unrelated.json() as { code: string }).code).toBe("internal_error");
    } finally {
      console.error = original;
    }
  });
});
