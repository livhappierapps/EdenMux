import { fetch } from "expo/fetch";
import { Platform } from "react-native";
import { QueryClient, QueryFunction } from "@tanstack/react-query";

/**
 * Gets the base URL for the Express API server (e.g., "http://localhost:3000")
 * @returns {string} The API base URL
 */
export function getApiUrl(): string {
  // On web (browser), use the page's own origin so API calls are same-origin
  // and bypass CORS entirely. Port-specific URLs (domain:5000) are cross-origin
  // in browsers even when Replit proxies them to the same server.
  if (Platform.OS === "web" && typeof window !== "undefined") {
    return window.location.origin;
  }

  let host = process.env.EXPO_PUBLIC_DOMAIN;

  if (!host) {
    throw new Error("EXPO_PUBLIC_DOMAIN is not set");
  }

  return new URL(`https://${host}`).href;
}

/** The server answered with an error. `message` is its reason, when it gave one. */
export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'ApiError';
  }
}

/** Why a request failed, in words that can be shown to the user. */
export function requestErrorMessage(e: unknown): string {
  if (e instanceof ApiError) return e.message;
  const { name = '', message = '' } = (e ?? {}) as { name?: string; message?: string };
  if (name === 'TimeoutError' || /abort|cancel/i.test(name + message)) {
    return 'The server took too long to respond. Please try again.';
  }
  return 'Network error. Please check your connection and try again.';
}

/**
 * fetch with a timeout, so a button waiting on the server can't spin forever.
 * Rejects with an Error named 'TimeoutError' when the time runs out. The timer
 * keeps running while the body is read, so a stalled download is aborted too.
 */
export async function fetchWithTimeout(
  input: string,
  init: RequestInit = {},
  timeoutMs = 30000,
): Promise<Response> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  try {
    return await fetch(input, { ...init, signal: controller.signal } as any);
  } catch (e) {
    if (timedOut) {
      const err = new Error('Request timed out');
      err.name = 'TimeoutError';
      throw err;
    }
    clearTimeout(timer);
    throw e;
  }
}

async function throwIfResNotOk(res: Response) {
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    let reason = '';
    try { reason = JSON.parse(text).error ?? ''; } catch {}
    throw new ApiError(res.status, reason || `The server had a problem (${res.status}). Please try again.`);
  }
}

export async function apiRequest(
  method: string,
  route: string,
  data?: unknown | undefined,
  extraHeaders?: Record<string, string>,
): Promise<Response> {
  const baseUrl = getApiUrl();
  const url = new URL(route, baseUrl);

  const headers: Record<string, string> = data ? { "Content-Type": "application/json" } : {};
  if (extraHeaders) {
    Object.assign(headers, extraHeaders);
  }

  const res = await fetchWithTimeout(url.toString(), {
    method,
    headers,
    body: data ? JSON.stringify(data) : undefined,
    credentials: "include",
  }, 60000);

  await throwIfResNotOk(res);
  return res;
}

type UnauthorizedBehavior = "returnNull" | "throw";
export const getQueryFn: <T>(options: {
  on401: UnauthorizedBehavior;
}) => QueryFunction<T> =
  ({ on401: unauthorizedBehavior }) =>
  async ({ queryKey }) => {
    const baseUrl = getApiUrl();
    const url = new URL(queryKey.join("/") as string, baseUrl);

    const res = await fetch(url.toString(), {
      credentials: "include",
    });

    if (unauthorizedBehavior === "returnNull" && res.status === 401) {
      return null;
    }

    await throwIfResNotOk(res);
    return await res.json();
  };

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      queryFn: getQueryFn({ on401: "throw" }),
      refetchInterval: false,
      refetchOnWindowFocus: false,
      staleTime: Infinity,
      retry: false,
    },
    mutations: {
      retry: false,
    },
  },
});
