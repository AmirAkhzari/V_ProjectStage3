import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { httpApi } from "./httpApi";
import { writeBundle } from "./http";

const token = { accessToken: "access", refreshToken: "refresh", user: { id: "u", name: "User", phone: "123" }, selectedAddressId: null };
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });

beforeEach(() => { writeBundle(token); });
afterEach(() => { writeBundle(null); vi.unstubAllGlobals(); });

describe("live customer reads", () => {
  it("sends normalized phone numbers for both OTP requests", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(json({ status: "sent" })).mockResolvedValueOnce(json({ accessToken: "new", refreshToken: "new-refresh", user: { id: "u", name: "User", phone: "+989120000099" } }));
    vi.stubGlobal("fetch", fetchMock);
    expect((await httpApi.sendOtp("۰۹۱۲۰۰۰۰۰۹۹")).ok).toBe(true);
    expect((await httpApi.verifyOtp("09120000099", "123456")).ok).toBe(true);
    expect(JSON.parse(String(fetchMock.mock.calls[0][1].body))).toEqual({ phone: "+989120000099" });
    expect(JSON.parse(String(fetchMock.mock.calls[1][1].body))).toEqual({ phone: "+989120000099", code: "123456" });
  });

  it("reads authenticated config including intentionally empty lists", async () => {
    const config = { minOrder: 500000, walletMin: 10000, walletMax: 10000000, proMonthlyPrice: 1490000, cities: [], categories: [], banners: [], plan: "pro", primaryDistributorId: null, subscriptionExpiresAt: null };
    const fetchMock = vi.fn().mockResolvedValue(json(config));
    vi.stubGlobal("fetch", fetchMock);
    expect(await httpApi.getConfig()).toEqual(config);
    expect(String(fetchMock.mock.calls[0][0])).toMatch(/\/v1\/app\/config$/);
    expect(new Headers(fetchMock.mock.calls[0][1].headers).get("Authorization")).toBe("Bearer access");
  });

  it("reads catalog products and categories without substituting demo data", async () => {
    const product = { id: "p1", name: "Milk", size: "1L", img: "", brand: "Dairy", sku: "sku", price: 120, original: 150, disc: 20, category: "Food", subCategory: "Milk", unitsPerCarton: 12, minOrderQty: 2, available: false };
    const fetchMock = vi.fn().mockResolvedValue(json({ products: [product], categories: ["Food"] }));
    vi.stubGlobal("fetch", fetchMock);
    const catalog = await httpApi.getCatalog("distributor-id");
    expect(catalog.products[0]).toMatchObject(product);
    expect(catalog.categories).toEqual(["Food"]);
    expect(String(fetchMock.mock.calls[0][0])).toMatch(/\/v1\/app\/distributors\/distributor-id\/catalog$/);
  });

  it("searches only the selected distributor's real catalog", async () => {
    const product = { id: "p1", name: "Milk", brand: "Dairy", sku: "ABC", price: 120, category: "Food", available: true };
    const fetchMock = vi.fn().mockResolvedValue(json({ products: [product], categories: ["Food"] }));
    vi.stubGlobal("fetch", fetchMock);
    const found = await httpApi.searchProducts("milk", "distributor-id");
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject(product);
    expect(String(fetchMock.mock.calls[0][0])).toMatch(/\/distributors\/distributor-id\/catalog$/);
    expect(new Headers(fetchMock.mock.calls[0][1].headers).get("Authorization")).toBe("Bearer access");
  });

  it("does not use demo data or call the network for blank or unscoped searches", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    expect(await httpApi.searchProducts(" ", "d")).toEqual([]);
    await expect(httpApi.searchProducts("milk")).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("propagates catalog authorization failures during search", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({ error: { code: "MARKETPLACE_REQUIRES_PRO", message: "denied" } }, 403)));
    await expect(httpApi.searchProducts("milk", "foreign")).rejects.toMatchObject({ status: 403, code: "MARKETPLACE_REQUIRES_PRO" });
  });

  it("preserves wallet ledger kinds, signed amounts and references", async () => {
    const transactions = [
      { id: "a", amount: 500, createdAt: "2026-01-01T00:00:00.000Z", kind: "topup", status: "success", note: null, paymentId: "pay", orderId: null },
      { id: "b", amount: -200, createdAt: "2026-01-02T00:00:00.000Z", kind: "order", status: "success", note: null, paymentId: null, orderId: "order" },
      { id: "c", amount: 30, createdAt: "2026-01-03T00:00:00.000Z", kind: "refund", status: "success", note: null, paymentId: null, orderId: null },
      { id: "d", amount: -10, createdAt: "2026-01-04T00:00:00.000Z", kind: "adjustment", status: "success", note: "correction", paymentId: null, orderId: null },
    ];
    const fetchMock = vi.fn().mockResolvedValue(json({ balance: 320, transactions }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await httpApi.getWallet()).toEqual({ balance: 320, transactions });
    expect(String(fetchMock.mock.calls[0][0])).toMatch(/\/v1\/app\/me\/wallet$/);
  });

  it.each([
    ["config", () => httpApi.getConfig()],
    ["catalog", () => httpApi.getCatalog("distributor-id")],
    ["wallet", () => httpApi.getWallet()],
  ])("propagates %s backend failures instead of returning mock data", async (_name, read) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({ error: { code: "SERVICE_UNAVAILABLE", message: "unavailable" } }, 503)));
    await expect(read()).rejects.toThrow("unavailable");
  });
});
