import type { AdminSession } from "@/types";
import { assertIdempotencyKey, assertSignedIn, canSeeProduct, editScope, productOwner } from "@/catalogOffer/access";
import { notFoundError, validationError } from "@/lib/adminError";
import type { MediaApi } from "@/media/api";
import { MEDIA_LIMITS } from "@/media/limits";
import { setLiveImageReader } from "@/media/live";
import { approvedHttps } from "@/media/status";
import { putFile as transmit } from "@/media/put";
import { ADMIN_MEDIA_MOCK_MARKER } from "@/media/mock/fixtures";
import { mockApi, recordMediaAudit, registerMediaReset } from "@/services/mockApi";

type Slot = {
  uploadId: string;
  productId: string;
  tenantId: string | null;
  kind: "master" | "offer";
  status: string;
  reason?: string;
  approvedUrl?: string;
};

const slots = new Map<string, Slot>();
const liveKey = new Map<string, string>();
const created = new Map<string, { id: string; mime: string; bytes: number }>();

function reset() {
  slots.clear();
  liveKey.clear();
  created.clear();
}

function targetKey(slot: Pick<Slot, "kind" | "tenantId" | "productId">) {
  return slot.kind === "offer" ? `offer:${slot.tenantId}:${slot.productId}` : `master:${slot.productId}`;
}

function liveOf(productId: string, distributorId: string | null) {
  const offer = distributorId ? slots.get(liveKey.get(`offer:${distributorId}:${productId}`) ?? "") : undefined;
  const master = slots.get(liveKey.get(`master:${productId}`) ?? "");
  return approvedHttps(offer?.status, offer?.approvedUrl) || approvedHttps(master?.status, master?.approvedUrl);
}

function publish(slot: Slot) {
  slot.status = "approved";
  slot.approvedUrl = `https://upload.invalid/u/${slot.uploadId}`;
  liveKey.set(targetKey(slot), slot.uploadId);
}

function session(): AdminSession {
  return assertSignedIn(mockApi.getSession());
}

function canTouch(current: AdminSession, slot: Slot) {
  if (current.staff.role === "super_admin") return true;
  const tenant = current.staff.distributorId;
  return current.staff.role === "distributor_admin" && Boolean(tenant) && slot.tenantId === tenant;
}

function canReview(current: AdminSession) {
  return current.staff.role === "super_admin" && current.permissions.includes("products.manage");
}

setLiveImageReader(liveOf);
registerMediaReset(reset);

export const mediaMock: MediaApi = {
  async createUpload(input) {
    const current = session();
    if (
      input.distributorId != null &&
      current.staff.role === "distributor_admin" &&
      input.distributorId !== current.staff.distributorId
    ) {
      throw notFoundError();
    }
    const idem = `${current.staff.id}:${assertIdempotencyKey(input.idempotencyKey)}`;
    const prior = created.get(idem);
    if (prior) {
      const existing = slots.get(prior.id);
      if (!existing || prior.mime !== input.mime || prior.bytes !== input.bytes || existing.status !== "uploading")
        throw validationError();
      return {
        uploadId: prior.id,
        putUrl: `https://upload.invalid/u/${prior.id}`,
        headers: { "Content-Type": input.mime },
      };
    }
    if (!input.attestation || input.attestationVersion !== MEDIA_LIMITS.attestationVersion) throw validationError();
    if (
      !["image/jpeg", "image/png", "image/webp"].includes(input.mime) ||
      input.bytes <= 0 ||
      input.bytes > MEDIA_LIMITS.maxBytes
    ) {
      throw validationError();
    }
    const product = await mockApi.getProduct(input.productId).catch(() => null);
    if (!product || !canSeeProduct(current, product)) throw notFoundError();
    const scope = editScope(current, product);
    if (scope === "none") throw notFoundError();
    const slot: Slot = {
      uploadId: `up_${crypto.randomUUID()}`,
      productId: product.id,
      tenantId: scope === "offer" ? (current.staff.distributorId ?? null) : productOwner(product),
      kind: scope === "offer" ? "offer" : "master",
      status: "uploading",
    };
    if (slot.kind === "offer" && !slot.tenantId) throw notFoundError();
    slots.set(slot.uploadId, slot);
    created.set(idem, { id: slot.uploadId, mime: input.mime, bytes: input.bytes });
    recordMediaAudit("upload", slot.uploadId);
    return {
      uploadId: slot.uploadId,
      putUrl: `https://upload.invalid/u/${slot.uploadId}`,
      headers: { "Content-Type": input.mime },
    };
  },

  async putFile(putUrl, file, headers) {
    const slot = slots.get(new URL(putUrl).pathname.split("/").pop() ?? "");
    if (!slot || !canTouch(session(), slot) || slot.status !== "uploading") throw notFoundError();
    const seen: string[] = [];
    await transmit(putUrl, file, headers, {
      allowOrigins: ["https://upload.invalid"],
      fetchImpl: async (_url, init) => {
        void _url;
        init?.headers && new Headers(init.headers).forEach((_v, name) => seen.push(name.toLowerCase()));
        if (seen.includes("authorization") || seen.includes("cookie")) throw new Error("secret header");
        return new Response(null, { status: 200 });
      },
    });
    slot.status = "processing";
  },

  async completeUpload(uploadId) {
    const current = session();
    const slot = slots.get(uploadId);
    if (!slot || !canTouch(current, slot) || slot.status !== "processing") throw notFoundError();
    if (current.staff.role === "super_admin") publish(slot);
    else slot.status = "pending_review";
    return { status: slot.status };
  },

  async getEditorState(productId) {
    const current = session();
    const own = current.staff.distributorId ?? null;
    const latest = [...slots.values()].filter((slot) => slot.productId === productId && canTouch(current, slot)).at(-1);
    if (current.staff.role === "distributor_admin" && !own) return null;
    const url = liveOf(productId, latest?.kind === "offer" ? latest.tenantId : own) ?? undefined;
    const live = url ? { status: "approved" as const, url } : undefined;
    const pending =
      latest && latest.status !== "approved" ? { status: latest.status, reason: latest.reason } : undefined;
    if (!latest && !live) return null;
    return { status: latest?.status ?? "approved", reason: latest?.reason, url, live, pending };
  },

  async getReviewQueue() {
    const current = session();
    if (!canReview(current)) throw notFoundError();
    return [...slots.values()]
      .filter((slot) => slot.status === "pending_review")
      .map((slot) => ({
        uploadId: slot.uploadId,
        productId: slot.productId,
        tenantId: slot.tenantId,
        status: slot.status,
        reason: slot.reason,
      }));
  },

  async approve(uploadId) {
    const current = session();
    if (!canReview(current)) throw notFoundError();
    const slot = slots.get(uploadId);
    if (!slot || slot.status !== "pending_review") throw notFoundError();
    publish(slot);
    recordMediaAudit("approve", uploadId);
  },

  async reject(uploadId, reason) {
    const current = session();
    if (!canReview(current)) throw notFoundError();
    const slot = slots.get(uploadId);
    if (!slot || slot.status !== "pending_review") throw notFoundError();
    slot.status = "rejected";
    slot.reason = reason.replace(/[\u0000-\u001f<>]/g, "").slice(0, 160);
    recordMediaAudit("reject", uploadId);
  },
};

Object.defineProperty(mediaMock, "marker", { value: ADMIN_MEDIA_MOCK_MARKER });
