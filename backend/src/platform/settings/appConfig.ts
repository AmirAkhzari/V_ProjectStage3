import { z } from 'zod';

/**
 * Server-owned app config constants for A6 (`GET /v1/app/config`).
 * Option A (no migration): static server constants and empty catalog/marketing lists.
 * `proMonthlyPrice` is owned solely by `membership/api.ts` and composed in `src/http/`.
 */
export const APP_CONFIG_MIN_ORDER_TOMAN = 500_000;
export const APP_CONFIG_WALLET_MIN_TOMAN = 10_000;
export const APP_CONFIG_WALLET_MAX_TOMAN = 10_000_000;

export const APP_CONFIG_STATIC_DEFAULTS = Object.freeze({
  minOrder: APP_CONFIG_MIN_ORDER_TOMAN,
  walletMin: APP_CONFIG_WALLET_MIN_TOMAN,
  walletMax: APP_CONFIG_WALLET_MAX_TOMAN,
  cities: Object.freeze([] as const),
  categories: Object.freeze([] as const),
  banners: Object.freeze([] as const),
});

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * Safe URL validator for public config media/links: permits only `https://` URLs
 * (without credentials, backslashes, or encoded backslashes) or relative app paths
 * starting with `/` (excluding `//`, backslashes, `%5C`), rejecting `javascript:`,
 * `data:`, `http:`, whitespace-padded schemes, and control chars.
 */
export function isSafeAppUrl(value: string): boolean {
  if (value.length === 0 || value.length > 2048) return false;
  if (value !== value.trim() || CONTROL_CHARS.test(value)) return false;
  if (value.includes('\\') || /%5c/i.test(value)) return false;
  if (value.startsWith('/')) {
    return !value.startsWith('//');
  }
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'https:') return false;
    return parsed.username === '' && parsed.password === '';
  } catch {
    return false;
  }
}

export const safeAppUrlSchema = z.string().refine(isSafeAppUrl, {
  message: 'URL must be an https:// URL or relative app path starting with /',
});

export const configCitySchema = z
  .object({
    id: z.string().min(1),
    name: z.string(),
    province: z.string(),
    lat: z.number().finite(),
    lng: z.number().finite(),
  })
  .strict();

export const configCategorySchema = z
  .object({
    id: z.string().min(1),
    name: z.string(),
    slug: z.string(),
    imageUrl: safeAppUrlSchema.nullable().optional(),
    showOnHome: z.boolean(),
    showInSearch: z.boolean(),
  })
  .strict();

export const configBannerSchema = z
  .object({
    id: z.string().min(1),
    title: z.string(),
    subtitle: z.string(),
    imageUrl: safeAppUrlSchema.nullable().optional(),
    linkUrl: safeAppUrlSchema.nullable().optional(),
  })
  .strict();

/** Closed `.strict()` response schema for A6 (`GET /v1/app/config`). */
export const appConfigResponseSchema = z
  .object({
    minOrder: z.number().int().nonnegative(),
    walletMin: z.number().int().nonnegative(),
    walletMax: z.number().int().nonnegative(),
    proMonthlyPrice: z.number().int().nonnegative(),
    cities: z.array(configCitySchema),
    categories: z.array(configCategorySchema),
    banners: z.array(configBannerSchema),
    plan: z.enum(['free', 'pro']),
    primaryDistributorId: z.uuid().nullable(),
    subscriptionExpiresAt: z.string().nullable(),
  })
  .strict();

export type AppConfigResponse = z.infer<typeof appConfigResponseSchema>;
