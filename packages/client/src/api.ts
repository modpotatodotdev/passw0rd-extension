// Typed client for the passw0rd API (apps/server). Works in the web app (httpOnly
// session cookie, `credentials: "include"`) and in the extension (bearer token).

import type {
  ApiResponse,
  BillingStatus,
  KdfInfo,
  LegacyEntry,
  MeResponse,
  OAuthCallbackResponse,
  OAuthProvider,
  PasskeyCeremony,
  ProvidersResponse,
  RecoveryKeyGrant,
  SessionResponse,
  SignupResponse,
  StoredEntry,
  VaultResponse,
  VaultsList,
} from "@passw0rd/types";

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly retryAfter?: number;
  constructor(message: string, status: number, code?: string, retryAfter?: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

export interface ApiClientOptions {
  /** API origin without a trailing slash; empty string for same-origin. */
  baseUrl: string;
  /** Bearer token source. Omit to rely on the httpOnly session cookie. */
  getToken?: () => Promise<string | null> | string | null;
  fetchImpl?: typeof fetch;
}

type Json = Record<string, unknown> | unknown[];

export class ApiClient {
  private readonly baseUrl: string;
  private readonly getToken?: ApiClientOptions["getToken"];
  private readonly fetchImpl: typeof fetch;

  constructor(opts: ApiClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.getToken = opts.getToken;
    this.fetchImpl = opts.fetchImpl ?? ((...a) => globalThis.fetch(...a));
  }

  async request<T>(method: string, path: string, body?: Json, revision?: string): Promise<T> {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (revision !== undefined) headers["X-Passw0rd-Revision"] = revision;
    const token = this.getToken ? await this.getToken() : null;
    if (token) headers.Authorization = `Bearer ${token}`;

    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers,
        credentials: token ? "omit" : "include",
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw new ApiError("Could not reach the server. Check your connection and try again.", 0);
    }

    let payload: ApiResponse<T> | null = null;
    try {
      payload = (await res.json()) as ApiResponse<T>;
    } catch {
      payload = null;
    }
    if (!res.ok || !payload || payload.success !== true) {
      const retry = Number(res.headers.get("Retry-After"));
      throw new ApiError(
        payload?.error ?? `Request failed (${res.status})`,
        res.status,
        payload?.code,
        Number.isFinite(retry) && retry > 0 ? retry : undefined,
      );
    }
    return payload.data as T;
  }

  // --- auth ---
  providers = () => this.request<ProvidersResponse>("GET", "/api/auth/providers");
  me = () => this.request<MeResponse>("GET", "/api/auth/me");
  logout = () => this.request<void>("POST", "/api/auth/logout", {});
  passkeySignupStart = () =>
    this.request<PasskeyCeremony>("POST", "/api/auth/passkey/signup/start", {});
  passkeySignupFinish = (ceremonyId: string, credential: unknown, name: string | undefined, statementVersion: string) =>
    this.request<SignupResponse>("POST", "/api/auth/passkey/signup/finish", {
      ceremonyId,
      credential,
      name,
      usResident: true,
      statementVersion,
    });
  passkeyLoginStart = () =>
    this.request<PasskeyCeremony>("POST", "/api/auth/passkey/login/start", {});
  passkeyLoginFinish = (ceremonyId: string, credential: unknown) =>
    this.request<SessionResponse>("POST", "/api/auth/passkey/login/finish", { ceremonyId, credential });
  oauthStart = (
    provider: OAuthProvider,
    intent: "signin" | "link" = "signin",
    statementVersion?: string,
  ) =>
    this.request<{ authorizeUrl: string }>("POST", "/api/auth/oauth/start", {
      provider,
      intent,
      ...(statementVersion ? { usResident: true, statementVersion } : {}),
    });
  oauthCallback = (provider: OAuthProvider, code: string, state: string) =>
    this.request<OAuthCallbackResponse>("POST", "/api/auth/oauth/callback", { provider, code, state });
  /** One-time result of a provider redirect that landed on the API. */
  oauthHandoff = () => this.request<OAuthCallbackResponse>("GET", "/api/auth/oauth/handoff");
  recover = (accountNumber: string, recoveryKey: string) =>
    this.request<SignupResponse>("POST", "/api/auth/recovery", { accountNumber, recoveryKey });

  /** Makes the one-time code that connects a mobile app (ADR-024). Cookie sessions only. */
  appCode = (codeChallenge: string, state: string) =>
    this.request<{ redirectUrl: string }>("POST", "/api/auth/app/code", { codeChallenge, state });

  // --- account ---
  addPasskeyStart = () =>
    this.request<PasskeyCeremony>("POST", "/api/account/passkeys/start", {});
  addPasskeyFinish = (ceremonyId: string, credential: unknown, name?: string) =>
    this.request<{ id: string }>("POST", "/api/account/passkeys/finish", { ceremonyId, credential, name });
  deletePasskey = (id: string) => this.request<void>("DELETE", `/api/account/passkeys/${id}`);
  unlinkOAuth = (provider: OAuthProvider) => this.request<void>("DELETE", `/api/account/oauth/${provider}`);
  rotateRecoveryKey = () => this.request<RecoveryKeyGrant>("POST", "/api/account/recovery-key", {});
  deleteAccount = (accountNumber: string) =>
    this.request<void>("DELETE", "/api/account", { accountNumber });

  // --- vaults ---
  kdf = () => this.request<KdfInfo>("GET", "/api/kdf");
  listVaults = () => this.request<VaultsList>("GET", "/api/vaults");
  private readonly conditionalVaults = new Set<string>();
  getVault = async (tag: string) => {
    const vault = await this.request<VaultResponse>("GET", `/api/vaults/${tag}`);
    if (vault.conditionalWrites === true) this.conditionalVaults.add(tag);
    else this.conditionalVaults.delete(tag);
    return vault;
  };
  createVault = (tag: string, salt: string, keyCheck: string) =>
    this.request<{ tag: string }>("PUT", `/api/vaults/${tag}`, { salt, keyCheck });
  deleteVault = (tag: string) => this.request<void>("DELETE", `/api/vaults/${tag}`);
  createEntry = (tag: string, e: Pick<StoredEntry, "id" | "ciphertext" | "iv">) =>
    this.request<{ id: string }>("POST", `/api/vaults/${tag}/entries`, e);
  createEntries = (tag: string, entries: Array<Pick<StoredEntry, "id" | "ciphertext" | "iv">>) =>
    this.request<{ created: number }>("POST", `/api/vaults/${tag}/entries/batch`, { entries });
  private conditionalPath(tag: string, id: string, revision: string): string {
    if (!this.conditionalVaults.has(tag) || !revision) {
      throw new ApiError("Refresh the vault on an updated passw0rd server before editing or deleting entries.", 428, "revision_required");
    }
    // A server rollback must fail closed even if it ignores the revision header.
    return `/api/vaults/${tag}/entries/${id}/conditional`;
  }
  updateEntry = async (tag: string, id: string, e: Pick<StoredEntry, "ciphertext" | "iv">, revision: string) =>
    this.request<{ id: string }>("PUT", this.conditionalPath(tag, id, revision), e, revision);
  deleteEntry = async (tag: string, id: string, revision: string) =>
    this.request<void>("DELETE", this.conditionalPath(tag, id, revision), undefined, revision);
  legacyEntries = () => this.request<{ entries: LegacyEntry[] }>("GET", "/api/legacy-entries");
  deleteLegacyEntry = (id: string) => this.request<void>("DELETE", `/api/legacy-entries/${id}`);
  migrateLegacy = (
    tag: string,
    entries: Array<Pick<StoredEntry, "id" | "ciphertext" | "iv">>,
    deleteLegacyIds: string[],
  ) => this.request<{ added: number; removed: number }>("POST", `/api/vaults/${tag}/migrate`, { entries, deleteLegacyIds });

  // --- billing ---
  billingStatus = () => this.request<BillingStatus>("GET", "/api/billing/status");
  // `statementVersion` must be the acknowledgment text version shown next to the
  // unchecked checkout box. The server rejects any other version.
  checkout = (plan: "pro_annual" | "pro_lifetime" | "pro_trial", statementVersion: string) =>
    this.request<{ url: string }>("POST", "/api/billing/checkout", {
      plan,
      immediatePerformance: true,
      statementVersion,
      usResident: true,
    });
  portal = () => this.request<{ url: string }>("POST", "/api/billing/portal", {});
}
