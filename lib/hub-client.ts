import { fetchJsonWithTimeout } from "@/lib/fetch-json";

/** Why a request to the hub failed. `code` as in server/hub/api.cjs; `fingerprint` with the certificate codes. */
export class HubRequestError extends Error {
  constructor(message: string, readonly code: string | null = null, readonly fingerprint: string | null = null) { super(message); }
}

// Adding a machine waits for its certificate and for its answer.
const TIMEOUT_MS = 90_000;

/** A request to /api/hub. A 401 also makes AuthExpiryGuard ask the user to sign in again. */
export async function hubRequest<T = unknown>(method: "GET" | "POST" | "PATCH" | "DELETE", path: string, body?: unknown): Promise<T> {
  const init: RequestInit = { method, cache: "no-store", ...(body !== undefined && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) };
  let answer;
  try {
    answer = await fetchJsonWithTimeout<T & { error?: string; code?: string; fingerprint?: string }>(`/api/hub/${path}`, init, TIMEOUT_MS);
  } catch {
    throw new HubRequestError("The hub cannot be reached. Try again.");
  }
  const { response, body: result } = answer;
  if (response.ok) return result;
  throw new HubRequestError(response.status === 401 ? "Sign in to the hub again." : result.error || `The hub refused the request (HTTP ${response.status}).`, result.code, result.fingerprint);
}
