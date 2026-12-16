import { afterEach, describe, expect, it, vi } from "vitest";
import { httpApi } from "./httpApi";
import { mockApi } from "./mockApi";

const NOT_LIVE_MESSAGE = "این قابلیت هنوز در دسترس نیست";

function stubFetch() {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify({}), { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("customer operations not yet live on the backend", () => {
  it("reads fall back to mock data and never reach the network", async () => {
    const fetchMock = stubFetch();

    expect(await httpApi.getConfig()).toEqual(await mockApi.getConfig());

    // Some mock reads apply plan rules and reject (e.g. price compare needs Pro). That is the mock's
    // behaviour, so each read may settle either way; the assertion is that none touches fetch.
    const settle = (p: Promise<unknown>) => p.catch(() => null);
    await settle(httpApi.getWallet());
    await settle(httpApi.getCatalog("d1"));
    await settle(httpApi.getSlots("d1"));
    await settle(httpApi.getProducts());
    await settle(httpApi.searchProducts("milk"));
    await settle(httpApi.getDeals("tehran"));
    await settle(httpApi.getCompare("a", "b"));
    await settle(httpApi.getOrders());
    await settle(httpApi.getOrder("o1"));
    await settle(httpApi.getPayment("p1"));

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("writes fail closed with a clear message and never return mock data", async () => {
    const fetchMock = stubFetch();

    await expect(httpApi.checkoutSubscription()).rejects.toThrow(NOT_LIVE_MESSAGE);
    await expect(httpApi.createPayment("subscription", 0)).rejects.toThrow(NOT_LIVE_MESSAGE);
    await expect(httpApi.createPayment("wallet", 50_000)).rejects.toThrow(NOT_LIVE_MESSAGE);
    await expect(
      httpApi.createPayment("order", 1000, {
        deliveryDate: "1405/01/01",
        discount: 0,
        items: [],
        distributorId: "d1",
        addressLabel: "x",
        addressId: "a1",
      }),
    ).rejects.toThrow(NOT_LIVE_MESSAGE);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("live operations still call the backend (control)", async () => {
    const fetchMock = stubFetch();

    await httpApi.getMe().catch(() => null);

    expect(fetchMock).toHaveBeenCalled();
  });
});
