// Collects every problem in a request body so the client can show them all at once.

export class ValidationError extends Error {
  constructor(public readonly fields: Record<string, string>) {
    super("validation failed");
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class Checker {
  constructor(
    private readonly body: Record<string, unknown>,
    readonly errors: Record<string, string> = {},
    private readonly prefix = "",
  ) {}

  fail(field: string, message: string): void {
    this.errors[this.prefix + field] = message;
  }

  failed(field: string): boolean {
    return this.prefix + field in this.errors;
  }

  private missing(field: string): boolean {
    const value = this.body[field];
    return value === undefined || value === null || (typeof value === "string" && value.trim() === "");
  }

  text(field: string, max: number, required = true): string {
    if (this.missing(field)) {
      if (required) this.fail(field, "is required");
      return "";
    }
    const value = this.body[field];
    if (typeof value !== "string") {
      this.fail(field, "must be text");
      return "";
    }
    const trimmed = value.trim();
    if (trimmed.length > max) {
      this.fail(field, `must be at most ${max} characters`);
      return "";
    }
    return trimmed;
  }

  integer(field: string, min: number, max: number): number {
    const value = this.body[field];
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
      this.fail(field, "must be a whole number");
      return min;
    }
    return value;
  }

  date(field: string): string {
    const value = this.text(field, 10);
    if (value === "") return "";
    const parsed = new Date(`${value}T00:00:00Z`);
    const valid =
      /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
    if (!valid) {
      this.fail(field, "must be a date like 2026-01-31");
      return "";
    }
    return value;
  }

  // Runs a text field through a parser. Without a fallback the field is required.
  parsed(field: string, parse: (text: string) => number, fallback?: number): number {
    if (this.missing(field)) {
      if (fallback === undefined) this.fail(field, "is required");
      return fallback ?? 0;
    }
    const value = this.body[field];
    if (typeof value !== "string") {
      this.fail(field, "must be text");
      return 0;
    }
    try {
      return parse(value);
    } catch (error) {
      this.fail(field, (error as Error).message);
      return 0;
    }
  }

  done(): void {
    if (Object.keys(this.errors).length > 0) throw new ValidationError(this.errors);
  }
}
