import { unavailableError } from "@/lib/adminError";

export type CreateUploadInput = {
  productId: string;
  distributorId?: string;
  mime: string;
  bytes: number;
  attestation: boolean;
  attestationVersion: string;
  idempotencyKey: string;
};

export type EditorState = {
  status: string;
  reason?: string;
  url?: string;
  live?: { status: "approved"; url: string };
  pending?: { status: string; reason?: string };
} | null;
export type ReviewItem = {
  uploadId: string;
  productId: string;
  tenantId: string | null;
  status: string;
  reason?: string;
};

export interface MediaApi {
  createUpload(
    input: CreateUploadInput,
  ): Promise<{ uploadId: string; putUrl: string; headers: Record<string, string> }>;
  putFile(putUrl: string, file: Blob, headers: Record<string, string>): Promise<void>;
  completeUpload(uploadId: string): Promise<{ status: string }>;
  getEditorState(productId: string): Promise<EditorState>;
  getReviewQueue(): Promise<ReviewItem[]>;
  approve(uploadId: string): Promise<void>;
  reject(uploadId: string, reason: string): Promise<void>;
}

function unavailable(_ignored?: unknown): Promise<never> {
  return Promise.reject(unavailableError());
}

/** No v1.3.0 media contract yet. These methods must not guess a URL. */
export const httpMedia: MediaApi = {
  createUpload: (input) => unavailable(input),
  putFile: (putUrl, file, headers) => unavailable({ putUrl, file, headers }),
  completeUpload: (uploadId) => unavailable(uploadId),
  getEditorState: async () => null,
  getReviewQueue: () => unavailable(),
  approve: (uploadId) => unavailable(uploadId),
  reject: (uploadId, reason) => unavailable({ uploadId, reason }),
};

export function loadMediaApi(): Promise<MediaApi> {
  const demo = import.meta.env.DEV && import.meta.env.VITE_API_MODE !== "http";
  if (demo || import.meta.env.VITE_ADMIN_MEDIA_MOCK === "1") {
    return import("./mock/mediaMock").then((mod) => mod.mediaMock);
  }
  return Promise.resolve(httpMedia);
}
