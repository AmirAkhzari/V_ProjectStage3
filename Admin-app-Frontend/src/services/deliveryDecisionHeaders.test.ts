import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeBundle, writeScope } from "./http";
import { httpApi } from "./httpApi";

/**
 * B69/B70 require `Idempotency-Key` (16..128 chars) in the frozen contract, so the live client must
 * send it — the mock backend never checks headers, which is how the omission went unnoticed.
 * These tests drive `httpApi` (not `mockApi`) with a stubbed fetch and assert the wire request.
 */
const DELIVERY_ID = "3f2b8c4e-1d5a-4f6b-9c8d-7e0a1b2c3d4e";
const DISTRIBUTOR_ID = "9a8b7c6d-5e4f-4a3b-8c9d-0e1f2a3b4c5d";

const bundle = {
  accessToken: "access-token",
  refreshToken: "refresh-token",
  session: {
    token: "access-token",
    staff: {
      id: "staff-1",
      name: "Admin",
      phone: "09120000000",
      role: "distributor_admin" as const,
      roleLabel: "مدیر پخش",
      distributorId: DISTRIBUTOR_ID,
      active: true,
    },
    permissions: ["orders.view", "deliveries.confirm"],
  },
};

describe("admin delivery decisions send the contract's required headers", () => {
  let calls: { url: string; init: RequestInit & { headers: Headers } }[] = [];

  beforeEach(() => {
    localStorage.clear();
    writeBundle(bundle);
    writeScope(DISTRIBUTOR_ID);
    calls = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(url), init: init as RequestInit & { headers: Headers } });
        return new Response(JSON.stringify({ id: DELIVERY_ID, status: "confirmed" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it("confirm sends a contract-length Idempotency-Key and an empty body", async () => {
    const res = await httpApi.confirmDelivery(DELIVERY_ID);
    expect(res.ok).toBe(true);
    expect(calls).toHaveLength(1);
    const { url, init } = calls[0]!;
    expect(url).toContain(`/admin/deliveries/${DELIVERY_ID}/confirm`);
    expect(init.method).toBe("POST");
    const key = init.headers.get("Idempotency-Key") ?? "";
    expect(key.length).toBeGreaterThanOrEqual(16);
    expect(key.length).toBeLessThanOrEqual(128);
    // B69 forbids a decision body; the reason field belongs to B70 only.
    expect(init.body ?? undefined).toBeUndefined();
    expect(init.headers.get("X-Scope-Distributor")).toBe(DISTRIBUTOR_ID);
    expect(init.headers.get("Authorization")).toBe("Bearer access-token");
  });

  it("reject sends an Idempotency-Key and exactly { reason }", async () => {
    const res = await httpApi.rejectDelivery(DELIVERY_ID, "کارتن کم بود");
    expect(res.ok).toBe(true);
    expect(calls).toHaveLength(1);
    const { url, init } = calls[0]!;
    expect(url).toContain(`/admin/deliveries/${DELIVERY_ID}/reject`);
    const key = init.headers.get("Idempotency-Key") ?? "";
    expect(key.length).toBeGreaterThanOrEqual(16);
    expect(key.length).toBeLessThanOrEqual(128);
    expect(JSON.parse(String(init.body))).toEqual({ reason: "کارتن کم بود" });
    expect(init.headers.get("Content-Type")).toBe("application/json");
  });

  it("uses a distinct key per decision so one key can never decide twice", async () => {
    await httpApi.confirmDelivery(DELIVERY_ID);
    await httpApi.rejectDelivery(DELIVERY_ID, "کارتن کم بود");
    const [confirm, reject] = calls;
    expect(confirm!.init.headers.get("Idempotency-Key")).not.toBe(reject!.init.headers.get("Idempotency-Key"));
  });

  it("assignDriver, dispatchRoute, and updateOrderStatus send Idempotency-Key and map delivery", async () => {
    const orderId = "4f2b8c4e-1d5a-4f6b-9c8d-7e0a1b2c3d4e";
    const driverId = "5f2b8c4e-1d5a-4f6b-9c8d-7e0a1b2c3d4e";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(url), init: init as RequestInit & { headers: Headers } });
        return new Response(
          JSON.stringify({
            id: orderId,
            number: "ORD-1",
            status: "packing",
            shipped: 2,
            delivery: {
              id: DELIVERY_ID,
              driverId,
              driverName: "علی",
              status: "assigned",
              sequence: 1,
              submittedAt: null,
              confirmedAt: null,
              rejectionReason: null,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }),
    );

    const assigned = await httpApi.assignDriver(orderId, driverId);
    expect(assigned.ok).toBe(true);
    if (assigned.ok) expect(assigned.data.delivery?.driverId).toBe(driverId);

    const transitioned = await httpApi.updateOrderStatus(orderId, "packing");
    expect(transitioned.ok).toBe(true);

    const dispatched = await httpApi.dispatchRoute(driverId);
    expect(dispatched.ok).toBe(true);

    expect(calls).toHaveLength(3);
    for (const c of calls) {
      const key = c.init.headers.get("Idempotency-Key") ?? "";
      expect(key.length).toBeGreaterThanOrEqual(16);
      expect(key.length).toBeLessThanOrEqual(128);
    }
  });
});
