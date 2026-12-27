// ============================================================
// passw0rd — Shared Type Definitions (API contract v2)
// ============================================================
// The server (apps/server) is authoritative; these types mirror its JSON.
// Field names are camelCase, timestamps are Unix seconds.

// --- Accounts & auth ---

export type SubscriptionTier = "free" | "pro_annual" | "pro_lifetime" | "pro_trial";

export type OAuthProvider = "google" | "github";

/** What the server knows about an account. There is no email, name or avatar. */
export interface AccountView {
  /** Random, shown as `XXXX-XXXX-XXXX-XXXX`. Not derived from signup time. */
  accountNumber: string;
  tier: SubscriptionTier;
  createdAt: number;
}

export interface PasskeyInfo {
  id: string;
  name: string | null;
  createdAt: number;
  lastUsedAt: number | null;
}

export interface OAuthIdentityInfo {
  provider: OAuthProvider;
  createdAt: number;
}

export interface MeResponse {
  account: AccountView;
  oauth: OAuthIdentityInfo[];
  passkeys: PasskeyInfo[];
}

/** Returned once at sign-up / recovery / rotation. Never retrievable again. */
export interface RecoveryKeyGrant {
  /** `XXXX-XXXX-...` (8 groups of 4, Crockford base32, 160 bits) */
  recoveryKey: string;
}

export interface SessionResponse {
  account: AccountView;
}

export interface SignupResponse extends SessionResponse, RecoveryKeyGrant {}

export interface OAuthCallbackResponse {
  account?: AccountView;
  created?: boolean;
  recoveryKey?: string;
  linked?: boolean;
  provider?: OAuthProvider;
}

export interface ProvidersResponse {
  oauth: Record<OAuthProvider, boolean>;
}

// --- Vaults & entries ---

/** Account-level Argon2id parameters; the salt is public (base64). */
export interface KdfInfo {
  version: 2;
  salt: string;
  m: number;
  t: number;
  p: number;
}

export interface VaultSummary {
  /** 32 hex chars: HKDF(vault_key, "passw0rd vault tag")[..16] */
  tag: string;
  createdAt: number;
  entryCount: number;
}

export interface VaultsList {
  vaults: VaultSummary[];
  /** Entries still in the v1 (PBKDF2, per-entry salt) format awaiting migration. */
  legacyCount: number;
}

export interface VaultHeader {
  tag: string;
  /** base64 16 bytes: HKDF salt for the entry key */
  salt: string;
  /** base64(iv || AES-GCM(constant)) */
  keyCheck: string;
  createdAt: number;
}

/** An encrypted v2 entry as stored by the server. */
export interface StoredEntry {
  /** Client-chosen, 32 lowercase hex chars (bound into the AEAD associated data). */
  id: string;
  /** base64(ciphertext || tag) */
  ciphertext: string;
  /** base64 96-bit IV */
  iv: string;
  createdAt?: number;
  updatedAt?: number;
}

export interface VaultResponse {
  vault: VaultHeader;
  entries: StoredEntry[];
  /** Omitted by servers predating conditional entry updates and deletes. */
  conditionalWrites?: boolean;
  /** Whether the server also rejects older clients' unconditional writes. */
  revisionRequired?: boolean;
}

/** A v1 entry: PBKDF2-SHA256 600k with a per-entry salt. Migration only. */
export interface LegacyEntry {
  id: string;
  ciphertext: string;
  iv: string;
  salt: string;
  createdAt: number;
  updatedAt: number;
}

/** Decrypted on the client — NEVER sent to / stored on the server */
export interface DecryptedEntry {
  /** Existing password records have no discriminator. Other kinds are not logins. */
  kind?: "login";
  title: string;
  username: string;
  password: string;
  url: string;
  notes: string;
  category: string;
  favorite: boolean;
}

// --- Billing ---

export interface BillingStatus {
  tier: SubscriptionTier;
  subscription: {
    kind: "pro_annual" | "pro_lifetime" | "pro_trial";
    status: string;
    currentPeriodEnd: number | null;
    cancelAtPeriodEnd: boolean;
    active: boolean;
  } | null;
  /** True when deleting the account will revoke a Pro subscription that can still renew. */
  renewingPro: boolean;
  /** `limit` is -1 when unlimited. */
  usage: { entries: number; limit: number };
  checkoutAvailable: { pro_annual: boolean; pro_lifetime: boolean; pro_trial: boolean };
}

export const TIER_LIMITS: Record<SubscriptionTier, number> = {
  free: 50,
  pro_annual: Infinity,
  pro_lifetime: Infinity,
  pro_trial: Infinity,
};

// --- API envelope ---

export interface ApiResponse<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
  /** Machine-readable: "tier_limit" | "rate_limited" | "unavailable" */
  code?: string;
}

// --- WebAuthn (JSON as produced by webauthn-rs; binary fields are base64url) ---

export interface PasskeyCeremony<O = unknown> {
  ceremonyId: string;
  options: O;
}
