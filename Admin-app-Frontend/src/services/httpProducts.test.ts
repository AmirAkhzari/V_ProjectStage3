import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { httpApi } from "./httpApi";
import { writeScope } from "./http";

const response = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const product = {
  name: "Tea",
  brand: "A",
  sku: "sku",
  category: "Drinks",
  subCategory: "Tea",
  size: "500g",
  img: "/tea.png",
  price: 1000,
  unitsPerCarton: 12,
  minOrderQty: 1,
  active: true,
};

describe("HTTP master products", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });
  it("reads every page and preserves tenant ownership", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        response({ items: [{ ...product, id: "a", ownerDistributorId: "d1" }], hasMore: true, nextAfter: "a" }),
      )
      .mockResolvedValueOnce(
        response({ items: [{ ...product, id: "b", ownerDistributorId: null }], hasMore: false, nextAfter: null }),
      );
    vi.stubGlobal("fetch", fetchMock);
    const items = await httpApi.getProducts();
    expect(items.map((p) => p.ownerDistributorId)).toEqual(["d1", null]);
    expect(fetchMock.mock.calls[1]?.[0]).toContain("after=a");
  });
  it("fails rather than combining pages from different distributor scopes", async () => {
    writeScope("d1");
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockImplementation(async () => {
        writeScope("d2");
        return response({ items: [], hasMore: false, nextAfter: null });
      }),
    );
    await expect(httpApi.getProducts()).rejects.toThrow(/محدوده/);
  });
  it("creates with an idempotency key and without UI-only fields", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(response({ ...product, id: "a", ownerDistributorId: null }));
    vi.stubGlobal("fetch", fetchMock);
    await httpApi.saveProduct({ ...product, disc: 10 });
    const init = fetchMock.mock.calls[0]![1]!;
    expect(new Headers(init.headers).get("Idempotency-Key")).toBeTruthy();
    expect(JSON.parse(String(init.body))).toEqual(product);
  });
  it("returns null only for a real 404", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response({ error: { message: "missing" } }, 404))
      .mockResolvedValueOnce(response({ error: { message: "unavailable" } }, 503));
    vi.stubGlobal("fetch", fetchMock);
    expect(await httpApi.getProduct("a")).toBeNull();
    await expect(httpApi.getProduct("a")).rejects.toThrow("unavailable");
  });
});

describe("HTTP master product editing", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });
  it("sends a versioned PUT without owner or UI-only fields", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(response({ ...product, id: "a", revision: 2, ownerDistributorId: "d1" }));
    vi.stubGlobal("fetch", fetchMock);
    const saved = await httpApi.saveProduct({ ...product, id: "a", revision: 1, ownerDistributorId: "d1", disc: 8 });
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/v1/admin/products/a");
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe("PUT");
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({ ...product, revision: 1 });
    expect(saved.revision).toBe(2);
  });
  it("fails closed when the product has no revision", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
    await expect(httpApi.saveProduct({ ...product, id: "a" })).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
