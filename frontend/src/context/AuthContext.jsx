import React, { createContext, useCallback, useContext, useEffect, useState } from "react";
import axiosInstance from "../api/axios"; // Updated import to match your axios.js service path
import { withPasswordChangeState } from "../utils/passwordChange";
import {
  SESSION_EXPIRED_EVENT,
  beginSession,
  clearLegacyStorage,
  logoutSession,
  refreshSession,
  setSessionUser,
} from "../utils/authSession";

export const AuthContext = createContext(null);

const normalizeUser = (userData = {}) => {
  const firstName = userData.firstName ?? userData.FirstName ?? "";
  const lastName = userData.lastName ?? userData.LastName ?? "";
  const fallbackFullName = [firstName, lastName]
    .filter(Boolean)
    .join(" ")
    .trim();

  const computedFullName =
    userData.fullName ||
    userData.FullName ||
    fallbackFullName ||
    userData.username ||
    userData.Username ||
    "User";

  return {
    ...userData,
    firstName,
    lastName,
    FirstName: firstName,
    LastName: lastName,
    fullName: computedFullName,
    FullName: computedFullName,
    role: userData.role || userData.Role,
    Role: userData.Role || userData.role,
  };
};

// Full-screen state while the session is restored, so the login page
// doesn't flash for a user who is still logged in.
const SessionScreen = ({ offline, onRetry }) => (
  <div className="min-h-screen flex items-center justify-center bg-slate-50" role="status" aria-live="polite">
    {offline ? (
      <div className="text-center px-6">
        <p className="text-slate-700 font-medium">Can&apos;t reach the server.</p>
        <p className="text-sm text-slate-500 mt-1">Check your connection and try again.</p>
        <button
          type="button"
          onClick={onRetry}
          className="mt-4 rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700"
        >
          Retry
        </button>
      </div>
    ) : (
      <div className="flex flex-col items-center gap-3 text-slate-500">
        <div className="h-8 w-8 animate-spin rounded-full border-4 border-slate-200 border-t-blue-600" />
        <span className="text-sm">Loading...</span>
      </div>
    )}
  </div>
);

// Login / refresh response data without the access token (kept in memory
// by utils/authSession.js, never in React state or web storage).
const userFromSessionData = (data = {}) => {
  // eslint-disable-next-line no-unused-vars
  const { token, ...userData } = data;
  return normalizeUser(userData);
};

export const AuthProvider = ({ children }) => {
  const [user, setUserState] = useState(null);
  // loading: restoring the session; offline: the server couldn't be reached.
  const [status, setStatus] = useState("loading");

  // Keeps utils/authSession.js's copy (read outside React) in step.
  const setUser = useCallback((next) => {
    setUserState((current) => {
      const value = typeof next === "function" ? next(current) : next;
      setSessionUser(value);
      return value;
    });
  }, []);

  // On app load the access token isn't in memory yet: get one with the
  // refresh token cookie before deciding whether to show the login page.
  const restoreSession = useCallback(async (isCancelled = () => false) => {
    setStatus("loading");
    // Remove the token / user the old login kept in web storage.
    clearLegacyStorage();

    const result = await refreshSession();
    if (isCancelled()) return;

    if (result.status === "ok") {
      const restored = userFromSessionData(result.data);
      beginSession(result.data.token, restored);
      setUser(restored);
      setStatus("ready");
    } else if (result.status === "rejected") {
      setUser(null);
      setStatus("ready");
    } else {
      // Network / server error: don't log the user out, offer a retry.
      setStatus("offline");
    }
  }, [setUser]);

  useEffect(() => {
    let cancelled = false;
    restoreSession(() => cancelled);

    // Fired when the session ends (refresh rejected, account inactive).
    // Clearing the user makes ProtectedRoute send them to the login page.
    const handleSessionExpired = () => setUser(null);
    window.addEventListener(SESSION_EXPIRED_EVENT, handleSessionExpired);
    return () => {
      cancelled = true;
      window.removeEventListener(SESSION_EXPIRED_EVENT, handleSessionExpired);
    };
  }, [restoreSession, setUser]);

  const login = async (email, password) => {
    try {
      // Using axiosInstance which already points to http://localhost:5000/api/v1.
      // The refresh token arrives as an httpOnly cookie.
      const response = await axiosInstance.post("/auth/login", {
        email,
        password,
      });

      if (response.data && response.data.success) {
        const normalizedUser = userFromSessionData(response.data.data);

        beginSession(response.data.data.token, normalizedUser);
        setUser(normalizedUser);

        return {
          success: true,
          data: response.data,
          isPasswordChanged:
            normalizedUser.IsPasswordChanged ??
            normalizedUser.isPasswordChanged,
        };
      }
      return {
        success: false,
        message: response.data?.message || "Login failed",
      };
    } catch (err) {
      return {
        success: false,
        message:
          err.message ||
          err.response?.data?.message ||
          "Invalid credentials or network error.",
      };
    }
  };

  // After a successful forced password change. The backend ended every
  // session and started a new one for this device: use its new access
  // token, and update the context, otherwise ProtectedRoute (which reads
  // the context) keeps sending the user back to the force-reset screen.
  const markPasswordChanged = (sessionData) => {
    if (sessionData?.token) {
      const updated = userFromSessionData(sessionData);
      beginSession(sessionData.token, updated);
      setUser(updated);
      return;
    }
    setUser((current) => (current ? withPasswordChangeState(current, false) : current));
  };

  // Ends this device's session on the server (and clears the cookie).
  const logout = () => {
    setUser(null);
    return logoutSession();
  };

  if (status !== "ready") {
    return (
      <SessionScreen
        offline={status === "offline"}
        onRetry={() => restoreSession()}
      />
    );
  }

  return (
    <AuthContext.Provider value={{ user, login, logout, markPasswordChanged, loading: false }}>
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  return useContext(AuthContext);
};

export default AuthContext;
