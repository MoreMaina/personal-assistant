import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  createServerClient: vi.fn(),
  getClaims: vi.fn(),
}));

vi.mock("@supabase/ssr", () => ({
  createServerClient: mocks.createServerClient,
}));

import { config } from "@/proxy";
import { updateSession } from "./proxy";

const APP_ORIGIN = "https://personal-assistant.example.com";

describe("proxy matcher and session guards", () => {
  const originalUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const originalKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = "test-publishable-key";

    mocks.getClaims.mockResolvedValue({
      data: null,
      error: null,
    });

    mocks.createServerClient.mockReturnValue({
      auth: {
        getClaims: mocks.getClaims,
      },
    });
  });

  afterEach(() => {
    if (originalUrl === undefined) {
      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    } else {
      process.env.NEXT_PUBLIC_SUPABASE_URL = originalUrl;
    }

    if (originalKey === undefined) {
      delete process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
    } else {
      process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = originalKey;
    }
  });

  it("excludes /push-sw.js and static assets while keeping protected routes matched", () => {
    const matcher = config.matcher[0];
    const regex = new RegExp(`^${matcher}$`);

    expect(regex.test("/push-sw.js")).toBe(false);
    expect(regex.test("/favicon.ico")).toBe(false);
    expect(regex.test("/manifest.webmanifest")).toBe(false);
    expect(regex.test("/icon-192.png")).toBe(false);
    expect(regex.test("/_next/static/chunks/main.js")).toBe(false);

    for (const protectedPath of [
      "/",
      "/classes",
      "/calendar",
      "/study",
      "/settings",
      "/api/push/dispatch",
      "/api/push/subscribe",
      "/api/push/preferences",
      "/api/assistant",
      "/push-sw.json",
      "/push-sw.js.bak",
      "/push-sw.js/extra",
      "/api/push-sw.js",
      "/other-push-sw.js",
    ]) {
      expect(regex.test(protectedPath), protectedPath).toBe(true);
    }
  });

  it("allows unauthenticated /push-sw.js without calling Supabase auth", async () => {
    const response = await updateSession(
      new NextRequest(`${APP_ORIGIN}/push-sw.js`),
    );

    expect(response.headers.get("location")).toBeNull();
    expect(response.status).toBe(200);
    expect(mocks.createServerClient).not.toHaveBeenCalled();
  });

  it("keeps /api/push/dispatch exempt from browser-session redirects", async () => {
    const response = await updateSession(
      new NextRequest(`${APP_ORIGIN}/api/push/dispatch`, { method: "POST" }),
    );

    expect(response.headers.get("location")).toBeNull();
    expect(response.status).toBe(200);
    expect(mocks.createServerClient).not.toHaveBeenCalled();
  });

  it("still redirects unauthenticated protected pages and API routes to /login", async () => {
    for (const path of [
      "/classes",
      "/calendar",
      "/study",
      "/settings",
      "/api/push/preferences",
      "/api/assistant",
    ]) {
      const response = await updateSession(
        new NextRequest(`${APP_ORIGIN}${path}`),
      );

      expect(response.status, path).toBe(307);
      const location = new URL(response.headers.get("location") ?? "");
      expect(location.pathname, path).toBe("/login");
      expect(location.searchParams.get("next"), path).toBe(path);
    }

    expect(mocks.createServerClient).toHaveBeenCalled();
  });

  it("allows unauthenticated public auth routes", async () => {
    for (const path of ["/login", "/auth/callback"]) {
      const response = await updateSession(
        new NextRequest(`${APP_ORIGIN}${path}`),
      );

      expect(response.headers.get("location"), path).toBeNull();
      expect(response.status, path).toBe(200);
    }
  });
});
