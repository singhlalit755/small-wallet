import { WalletError } from "@/lib/wallet";

export function jsonResult(body: unknown, status: number, replayed = false) {
  const headers = new Headers();
  if (replayed) headers.set("Idempotency-Replayed", "true");
  return Response.json(body, { status, headers });
}

export async function readJsonObject(request: Request): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    throw new WalletError(400, "Request body must be JSON", "invalid_request");
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new WalletError(400, "Request body must be a JSON object", "invalid_request");
  }
  return body as Record<string, unknown>;
}

export function requireAmount(value: unknown) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new WalletError(400, "amountPaise must be a positive safe integer", "invalid_amount");
  }
  return value;
}

export function requireAccountId(value: unknown, field: string) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new WalletError(400, `${field} must be a non-empty string`, "invalid_request");
  }
  return value;
}

export function idempotencyKey(request: Request) {
  const header = request.headers.get("Idempotency-Key");
  if (header === null) return undefined;
  const key = header.trim();
  return key.length === 0 ? undefined : key;
}
