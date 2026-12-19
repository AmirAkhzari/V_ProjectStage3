import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { httpApi } from "./httpApi";
import { writeScope } from "./http";
const response = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
describe("HTTP stock drafts", () => {
  beforeEach(() => {
    localStorage.clear();
    writeScope("dist-a");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });
  it("reads all stock pages within one scope", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        response({
          items: [{ productId: "p1", distributorId: "dist-a", revision: 1 }],
          hasMore: true,
          nextAfter: "p1",
        }),
      )
      .mockResolvedValueOnce(
        response({
          items: [{ productId: "p2", distributorId: "dist-a", revision: 1 }],
          hasMore: false,
          nextAfter: null,
        }),
      );
    vi.stubGlobal("fetch", fetchMock);
    expect(await httpApi.getStock()).toHaveLength(2);
    expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get("X-Scope-Distributor")).toBe("dist-a");
    expect(fetchMock.mock.calls[1]?.[0]).toContain("after=p1");
  });
  it("fails on scope changes instead of mixing pages", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockImplementation(async () => {
        writeScope("dist-b");
        return response({ items: [], hasMore: false, nextAfter: null });
      }),
    );
    await expect(httpApi.getStock()).rejects.toThrow();
  });
  it("sends only a scoped versioned patch and clears overrides with null", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(response({ items: [] }));
    vi.stubGlobal("fetch", fetchMock);
    await httpApi.updateStock([{ distributorId: "dist-a", productId: "p1", revision: 2, priceOverride: undefined }]);
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual([
      { productId: "p1", revision: 2, priceOverride: null },
    ]);
  });
  it("fails closed for a different tenant or missing version", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      httpApi.updateStock([{ distributorId: "dist-b", productId: "p1", revision: 0, available: true }]),
    ).rejects.toThrow();
    await expect(
      httpApi.updateStock([{ distributorId: "dist-a", productId: "p1", available: true }]),
    ).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
