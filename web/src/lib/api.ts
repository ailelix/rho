export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

let onUnauthorized: (() => void) | undefined;

export function setUnauthorizedHandler(fn: () => void): void {
  onUnauthorized = fn;
}

export async function apiFetch<T>(url: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && typeof init.body === "string" && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const res = await fetch(url, { ...init, headers, credentials: "same-origin" });
  if (res.status === 401) {
    onUnauthorized?.();
  }
  const text = await res.text();
  let data: unknown = undefined;
  try {
    data = text ? JSON.parse(text) : undefined;
  } catch {
    // non-json response
  }
  if (!res.ok) {
    const msg =
      typeof data === "object" && data !== null && "error" in data && typeof (data as { error: unknown }).error === "string"
        ? (data as { error: string }).error
        : text || `HTTP ${res.status}`;
    throw new ApiError(res.status, msg);
  }
  return data as T;
}

export const apiGet = <T>(url: string) => apiFetch<T>(url, { method: "GET" });
export const apiPost = <T>(url: string, body?: unknown) =>
  apiFetch<T>(url, { method: "POST", body: body !== undefined ? JSON.stringify(body) : "{}" });
export const apiPut = <T>(url: string, body?: unknown) =>
  apiFetch<T>(url, { method: "PUT", body: body !== undefined ? JSON.stringify(body) : "{}" });
export const apiDelete = <T>(url: string, body?: unknown) =>
  apiFetch<T>(url, { method: "DELETE", ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
