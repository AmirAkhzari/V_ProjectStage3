import { describe, expect, it, vi } from "vitest";
import { appApiBase, httpApiReachable } from "./http";

describe("httpApiReachable", () => {
  it("stays on mock unless API mode is http", () => {
    expect(httpApiReachable("mock", "https://api.example.com/v1", "https:")).toBe(false);
    expect(httpApiReachable(undefined, "https://api.example.com/v1", "https:")).toBe(false);
  });

  it("allows local http API during local development", () => {
    expect(httpApiReachable("http", "http://localhost:8787/v1", "http:")).toBe(true);
  });

  it("does not call localhost HTTP from a HTTPS deploy", () => {
    expect(httpApiReachable("http", "http://localhost:8787/v1", "https:")).toBe(false);
    expect(httpApiReachable("http", "http://127.0.0.1:8787/v1", "https:")).toBe(false);
  });

  it("keeps a public HTTPS API in http mode", () => {
    expect(httpApiReachable("http", "https://api.example.com/v1", "https:")).toBe(true);
  });

  it("uses same-origin /v1 in dev through the Vite proxy", () => {
    expect(httpApiReachable("http", "/v1", "http:")).toBe(true);
    expect(httpApiReachable("http", "/v1", "https:")).toBe(true);
  });

  it("never calls the SPA host when no API base is configured", () => {
    expect(httpApiReachable("http", "", "https:")).toBe(false);
    expect(httpApiReachable("http", "", "http:")).toBe(false);
  });

  it("refuses a malformed base instead of guessing", () => {
    expect(httpApiReachable("http", "api.example.com/v1", "https:")).toBe(false);
  });

  it("maps customer routes under /v1/app", () => {
    vi.stubEnv("VITE_API_BASE_URL", "https://api.example.com/v1/");
    expect(appApiBase()).toBe("https://api.example.com/v1/app");
    vi.unstubAllEnvs();
  });
});
