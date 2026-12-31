"use server"

import { cookies, headers } from "next/headers"
import {
  ApiCallError,
  login as apiLogin,
  me as apiMe,
  logout as apiLogout,
  logoutAll as apiLogoutAll,
  mfaChallenge as apiMfaChallenge,
  mfaSetup as apiMfaSetup,
  mfaVerify as apiMfaVerify,
  mfaDisable as apiMfaDisable,
  registerCreator as apiRegisterCreator,
  registerBrand as apiRegisterBrand,
  resendVerification as apiResendVerification,
  verifyEmail as apiVerifyEmail,
  type RegisterPayload,
  type TokenPair,
  type MfaRequired,
  type MfaSetupResult,
} from "@/lib/api"

const ACCESS_COOKIE = "creonity_auth"
const REFRESH_COOKIE = "creonity_refresh"
const IS_PROD = process.env.NODE_ENV === "production"

const cookieOpts = {
  httpOnly: true,
  secure: IS_PROD,
  sameSite: "lax" as const,
  path: "/",
}

// ── Cookie helpers (used by every server action that needs to call the API) ──

export async function getAccessToken(): Promise<string | undefined> {
  return (await cookies()).get(ACCESS_COOKIE)?.value
}

export async function getRefreshToken(): Promise<string | undefined> {
  return (await cookies()).get(REFRESH_COOKIE)?.value
}

async function getCookieHeader(): Promise<string | undefined> {
  const jar = await cookies()
  // Forward the access cookie to the API as the Authorization Bearer header
  // would; the API also accepts the raw cookie string. We forward both cookies
  // so anything else the API looks at (CSRF, dev tooling) still works.
  const all = jar.getAll()
  if (all.length === 0) return undefined
  return all.map((c) => `${c.name}=${c.value}`).join("; ")
}

async function setTokenCookies(tokens: TokenPair): Promise<void> {
  const jar = await cookies()
  jar.set(ACCESS_COOKIE, tokens.access_token, { ...cookieOpts, maxAge: 15 * 60 })
  jar.set(REFRESH_COOKIE, tokens.refresh_token, { ...cookieOpts, maxAge: 30 * 24 * 60 * 60 })
}

async function clearTokenCookies(): Promise<void> {
  const jar = await cookies()
  jar.delete(ACCESS_COOKIE)
  jar.delete(REFRESH_COOKIE)
}

// ── Session cookies (after browser-side login/MFA) ───────────────────────────

function formatAuthError(err: ApiCallError, fallback401?: string): string {
  if (err.status === 401 && fallback401) return fallback401
  if (err.status === 429) {
    if (err.message && !err.message.startsWith("Request failed with status ")) {
      return err.message
    }
    if (err.retryAfter && err.retryAfter > 0) {
      if (err.retryAfter >= 60) {
        const mins = Math.ceil(err.retryAfter / 60)
        return `Too many login attempts. Please wait about ${mins} minute${mins === 1 ? "" : "s"} and try again.`
      }
      return `Too many login attempts. Please wait ${err.retryAfter} seconds and try again.`
    }
    return "Too many login attempts. Please wait a few minutes and try again."
  }
  return err.message
}

export async function setSessionAction(
  tokens: TokenPair,
): Promise<{ success: true } | { success: false; error: string }> {
  if (
    !tokens ||
    typeof tokens.access_token !== "string" ||
    !tokens.access_token.trim() ||
    typeof tokens.refresh_token !== "string" ||
    !tokens.refresh_token.trim()
  ) {
    return { success: false, error: "Invalid session tokens." }
  }
  try {
    // Reject forged/expired tokens before storing them as httpOnly cookies.
    await apiMe(`${ACCESS_COOKIE}=${tokens.access_token}`)
  } catch (err) {
    if (err instanceof ApiCallError && err.status === 401) {
      return { success: false, error: "Session verification failed. Please sign in again." }
    }
    // If the API is transiently unreachable/rate-limited, still store the
    // freshly issued cookies so AuthBootstrap can validate on navigation.
  }
  await setTokenCookies({
    access_token: tokens.access_token,
    refresh_token: tokens.refresh_token,
  })
  return { success: true }
}

// ── Login ─────────────────────────────────────────────────────────────────────

export type LoginResult =
  | { success: true; mfa_required: false }
  | { success: false; mfa_required: true; mfa_token: string; error: string }
  | { success: false; mfa_required: false; error: string; code?: string };

export async function loginAction(email: string, password: string): Promise<LoginResult> {
  try {
    const result = await apiLogin(email, password)
    if ("mfa_required" in result) {
      return { success: false, mfa_required: true, mfa_token: result.mfa_token, error: "" }
    }
    await setTokenCookies(result)
    return { success: true, mfa_required: false }
  } catch (err) {
    if (err instanceof ApiCallError) {
      return {
        success: false,
        mfa_required: false,
        error: formatAuthError(err, "Invalid email or password."),
        code: err.code,
      }
    }
    return { success: false, mfa_required: false, error: "Unable to reach the server. Please try again." }
  }
}

// ── MFA challenge (second login step) ─────────────────────────────────────────

export type MfaLoginResult =
  | { success: true }
  | { success: false; error: string };

export async function mfaLoginAction(mfaToken: string, totpCode: string): Promise<MfaLoginResult> {
  try {
    const tokens = await apiMfaChallenge(mfaToken, totpCode)
    await setTokenCookies(tokens)
    return { success: true }
  } catch (err) {
    if (err instanceof ApiCallError) {
      return {
        success: false,
        error: err.status === 422 ? "Invalid code. Please try again." : formatAuthError(err),
      }
    }
    return { success: false, error: "Unable to reach the server. Please try again." }
  }
}

// ── Logout ────────────────────────────────────────────────────────────────────

export async function logoutAllAction(): Promise<{ success: true }> {
  try {
    const cookiesHeader = await getCookieHeader()
    if (cookiesHeader) await apiLogoutAll(cookiesHeader)
  } catch {
    // Best-effort — still clear cookies locally
  }
  await clearTokenCookies()
  return { success: true }
}

export async function logoutAction(): Promise<{ success: true }> {
  const refreshToken = await getRefreshToken()
  if (refreshToken) {
    try {
      await apiLogout(refreshToken)
    } catch {
      // Best-effort — still clear cookies locally
    }
  }
  await clearTokenCookies()
  return { success: true }
}

// ── Registration ──────────────────────────────────────────────────────────────

export type RegisterResult =
  | { success: true; userId: string; message: string }
  | { success: false; error: string };

export async function registerCreatorAction(payload: RegisterPayload): Promise<RegisterResult> {
  try {
    const res = await apiRegisterCreator(payload)
    return { success: true, userId: res.userId, message: res.message }
  } catch (err) {
    if (err instanceof ApiCallError) {
      return { success: false, error: err.message }
    }
    return { success: false, error: "Unable to reach the server. Please try again." }
  }
}

export async function registerBrandAction(payload: RegisterPayload): Promise<RegisterResult> {
  try {
    const res = await apiRegisterBrand(payload)
    return { success: true, userId: res.userId, message: res.message }
  } catch (err) {
    if (err instanceof ApiCallError) {
      return { success: false, error: err.message }
    }
    return { success: false, error: "Unable to reach the server. Please try again." }
  }
}

// ── Email verification ────────────────────────────────────────────────────────

export type VerifyResult = { success: true } | { success: false; error: string };

export async function verifyEmailAction(email: string, token: string): Promise<VerifyResult> {
  try {
    await apiVerifyEmail(email, token)
    return { success: true }
  } catch (err) {
    if (err instanceof ApiCallError) {
      return { success: false, error: err.message }
    }
    return { success: false, error: "Unable to reach the server. Please try again." }
  }
}

export async function resendVerificationAction(email: string): Promise<VerifyResult> {
  try {
    await apiResendVerification(email)
    return { success: true }
  } catch (err) {
    if (err instanceof ApiCallError) {
      return { success: false, error: err.message }
    }
    return { success: false, error: "Unable to reach the server. Please try again." }
  }
}

// ── MFA Setup ─────────────────────────────────────────────────────────────────

export type MfaSetupActionResult =
  | { success: true; data: MfaSetupResult }
  | { success: false; error: string };

export async function mfaSetupAction(): Promise<MfaSetupActionResult> {
  try {
    const cookiesHeader = await getCookieHeader()
    if (!cookiesHeader) return { success: false, error: "Not authenticated." }
    const data = await apiMfaSetup(cookiesHeader)
    return { success: true, data }
  } catch (err) {
    if (err instanceof ApiCallError) return { success: false, error: err.message }
    return { success: false, error: "Unable to reach the server. Please try again." }
  }
}

export type MfaVerifyActionResult = { success: true } | { success: false; error: string };

export async function mfaVerifyAction(code: string): Promise<MfaVerifyActionResult> {
  try {
    const cookiesHeader = await getCookieHeader()
    if (!cookiesHeader) return { success: false, error: "Not authenticated." }
    await apiMfaVerify(code, cookiesHeader)
    return { success: true }
  } catch (err) {
    if (err instanceof ApiCallError) {
      return { success: false, error: err.status === 422 ? "Invalid code. Please try again." : err.message }
    }
    return { success: false, error: "Unable to reach the server. Please try again." }
  }
}

export type MfaDisableActionResult = { success: true } | { success: false; error: string };

export async function mfaDisableAction(password: string, code: string): Promise<MfaDisableActionResult> {
  try {
    const cookiesHeader = await getCookieHeader()
    if (!cookiesHeader) return { success: false, error: "Not authenticated." }
    await apiMfaDisable(password, code, cookiesHeader)
    return { success: true }
  } catch (err) {
    if (err instanceof ApiCallError) {
      return { success: false, error: err.status === 422 ? "Invalid code or password. Please try again." : err.message }
    }
    return { success: false, error: "Unable to reach the server. Please try again." }
  }
}

// ── MFA status ──────────────────────────────────────────────────────────────

export async function getMfaStatusAction(): Promise<{ mfa_enabled: boolean } | null> {
  try {
    const cookiesHeader = await getCookieHeader()
    if (!cookiesHeader) return null
    const me = await apiMe(cookiesHeader)
    return { mfa_enabled: me.mfa_enabled }
  } catch {
    return null
  }
}
