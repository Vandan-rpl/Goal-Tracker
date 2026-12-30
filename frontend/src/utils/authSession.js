// Login session in the browser.
//
// Access token: a 15-minute JWT kept ONLY in this module's memory (never in
// localStorage / sessionStorage). Every API call reads it from here.
// Refresh token: an httpOnly cookie the browser sends only to /auth routes;
// JavaScript never sees it. POST /auth/refresh exchanges it for a new access
// token (and extends the cookie).
//
// After a page reload the memory is empty: AuthProvider calls
// refreshSession() before deciding whether to show the login page.
//
// The axios interceptors can't reach AuthContext, so when the session ends
// they call expireSession(), which fires SESSION_EXPIRED_EVENT; AuthProvider
// listens for it and clears the user, which makes ProtectedRoute redirect
// to the login page.

import axios from "axios";
import { jwtDecode } from "jwt-decode";

export const SESSION_EXPIRED_EVENT = "auth:session-expired";

const TOKEN_EXPIRED = "TOKEN_EXPIRED";
const TOKEN_INVALID = "TOKEN_INVALID";

const NETWORK_ERROR_MESSAGE = "Network Error. Please check your internet connection.";

// ------------------------------------------------------------------
// In-memory state
// ------------------------------------------------------------------
let accessToken = null;
let sessionUser = null;
// Bumped on every login / logout (not on a refresh), so caches keyed on it
// are re-checked for a new login.
let sessionGeneration = 0;
const tokenListeners = new Set();

export const getAccessToken = () => accessToken;

export const setAccessToken = (token) => {
  accessToken = token || null;
  tokenListeners.forEach((listener) => listener(accessToken));
};

// Called with the new token (or null) whenever it changes.
export const onAccessTokenChange = (listener) => {
  tokenListeners.add(listener);
  return () => tokenListeners.delete(listener);
};

// The logged-in user's numeric id, from the access token's claims.
export const getCurrentUserId = () => {
  if (!accessToken) return null;
  try {
    return jwtDecode(accessToken)?.userId ?? null;
  } catch {
    return null;
  }
};

// The logged-in user's details (the same object AuthContext holds), for
// code outside React components. Empty object when logged out.
export const getSessionUser = () => sessionUser || {};

export const setSessionUser = (user) => {
  sessionUser = user || null;
};

export const getSessionKey = () => `${sessionGeneration}:${getCurrentUserId() ?? ""}`;

export const beginSession = (token, user) => {
  sessionGeneration += 1;
  setSessionUser(user);
  setAccessToken(token);
};

const clearSession = () => {
  sessionGeneration += 1;
  setSessionUser(null);
  setAccessToken(null);
};

// The old login kept the token (and user) in web storage: remove them.
export const clearLegacyStorage = () => {
  localStorage.removeItem("token");
  localStorage.removeItem("user");
  sessionStorage.removeItem("token");
  sessionStorage.removeItem("user");
};

// ------------------------------------------------------------------
// Server calls that use the refresh token cookie
// ------------------------------------------------------------------

// Bare client without the app's interceptors, so a failing refresh or
// logout can never start another refresh.
const authClient = axios.create({
  baseURL: import.meta.env.VITE_API_URL,
  timeout: 30000,
  withCredentials: true,
  headers: { Accept: "application/json" },
});

let refreshPromise = null;

/**
 * Gets a new access token with the refresh token cookie. Only one call runs
 * at a time: callers that arrive meanwhile share its result.
 * Resolves (never rejects) to:
 *   { status: "ok", data }   new token stored; data = user details + token
 *   { status: "rejected" }   401: the session is over, log in again
 *   { status: "network" }    server unreachable / error: keep the user logged in
 */
export const refreshSession = () => {
  if (!refreshPromise) {
    refreshPromise = authClient
      .post("/auth/refresh")
      .then((response) => {
        const data = response.data?.data;
        if (!data?.token) return { status: "network" };
        setAccessToken(data.token);
        return { status: "ok", data };
      })
      .catch((error) =>
        error.response?.status === 401 ? { status: "rejected" } : { status: "network" },
      )
      .finally(() => {
        refreshPromise = null;
      });
  }
  return refreshPromise;
};

/** The session is over (refresh rejected, account inactive): back to login. */
export const expireSession = () => {
  clearSession();
  clearLegacyStorage();
  window.dispatchEvent(new Event(SESSION_EXPIRED_EVENT));
};

/** Logout: ends this device's session on the server and clears the cookie. */
export const logoutSession = async () => {
  clearSession();
  clearLegacyStorage();
  try {
    await authClient.post("/auth/logout");
  } catch {
    // Logged out locally either way; the server session expires on its own.
  }
};

// ------------------------------------------------------------------
// 401 handling shared by the axios instances and authFetch
// ------------------------------------------------------------------

// No refresh for these: a failed login is a wrong password, not an expired session.
const NO_REFRESH_PATHS = ["/auth/login", "/auth/refresh", "/auth/logout", "/auth/forgot-password"];

const isNoRefreshUrl = (url = "") => NO_REFRESH_PATHS.some((path) => String(url).includes(path));

// Auth requests carry the refresh token cookie (and accept an updated one).
const CREDENTIAL_PATHS = ["/auth/", "/profile/change-password"];

export const needsCredentials = (url = "") => CREDENTIAL_PATHS.some((path) => String(url).includes(path));

// Error bodies of blob downloads arrive as a Blob: read the JSON inside.
const readErrorBody = async (data) => {
  if (typeof Blob !== "undefined" && data instanceof Blob) {
    try {
      return JSON.parse(await data.text());
    } catch {
      return null;
    }
  }
  return data || null;
};

/**
 * What to do with a 401. `sentToken` is the access token the request used.
 * Returns "retry" (a new token is in memory: send the request again),
 * "expired" (session over, already handled), "network" (refresh couldn't
 * reach the server) or "ignore" (not a session problem).
 */
const resolveUnauthorized = async ({ url, sentToken, body }) => {
  if (isNoRefreshUrl(url)) return "ignore";

  // Another request refreshed while this one was in flight.
  if (accessToken && accessToken !== sentToken) return "retry";

  const code = body?.code;
  const canRefresh = code === TOKEN_EXPIRED || (code === TOKEN_INVALID && !sentToken);
  if (!canRefresh) {
    // e.g. account deactivated: the session is over.
    expireSession();
    return "expired";
  }

  const result = await refreshSession();
  if (result.status === "ok") return "retry";
  if (result.status === "rejected") {
    expireSession();
    return "expired";
  }
  return "network";
};

const networkError = () => {
  const error = new Error(NETWORK_ERROR_MESSAGE);
  error.success = false;
  error.isNetworkError = true;
  return error;
};

/**
 * Adds the in-memory access token to every request of an axios instance,
 * and sends cookies with auth requests.
 */
export const attachAccessToken = (config) => {
  const token = accessToken;
  config._sentToken = token;
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  } else if (config.headers?.Authorization) {
    delete config.headers.Authorization;
  }
  if (needsCredentials(config.url)) {
    config.withCredentials = true;
  }
  return config;
};

/**
 * For an axios instance's response error handler. On a 401 from an expired
 * access token: refresh once and retry the original request (at most once).
 * Returns:
 *   { response }      the retried request succeeded: resolve with it
 *   { rejectWith }    reject with this (already final: the retry's own
 *                     error, or a network error when the refresh couldn't
 *                     reach the server; the user stays logged in)
 *   { expired: true } the session is over (already handled): reject with
 *                     the instance's usual error, skip its own 401 handling
 *   null              not a session problem: the instance's usual handling
 */
export const handleAuthError = async (instance, error) => {
  const { config, response } = error || {};
  if (response?.status !== 401 || !config) return null;
  if (isNoRefreshUrl(config.url)) return null;

  // The retried request was refused too: the session is over. Never loops.
  if (config._authRetried) {
    expireSession();
    return { expired: true };
  }

  const outcome = await resolveUnauthorized({
    url: config.url,
    sentToken: config._sentToken,
    body: await readErrorBody(response.data),
  });

  if (outcome === "retry") {
    config._authRetried = true;
    try {
      return { response: await instance(config) };
    } catch (retryError) {
      return { rejectWith: retryError };
    }
  }
  if (outcome === "network") return { rejectWith: networkError() };
  if (outcome === "expired") return { expired: true };
  return null;
};

/**
 * fetch() with the access token, and the same refresh-once-and-retry on an
 * expired token as the axios instances. Throws on a network error.
 */
export const authFetch = async (url, options = {}) => {
  const send = () => {
    const token = accessToken;
    const headers = { ...(options.headers || {}) };
    if (token) headers.Authorization = `Bearer ${token}`;
    return { token, request: fetch(url, { ...options, headers }) };
  };

  const first = send();
  const response = await first.request;
  if (response.status !== 401) return response;

  const body = await response
    .clone()
    .json()
    .catch(() => null);

  const outcome = await resolveUnauthorized({ url, sentToken: first.token, body });
  if (outcome === "retry") {
    const retried = await send().request;
    if (retried.status === 401) expireSession();
    return retried;
  }
  if (outcome === "network") throw networkError();
  return response;
};
