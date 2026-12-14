import React, { createContext, useContext, useState, useEffect } from "react";
import axiosInstance from "../api/axios"; // Updated import to match your axios.js service path
import { jwtDecode } from "jwt-decode";
import { withPasswordChangeState } from "../utils/passwordChange";
import { SESSION_EXPIRED_EVENT } from "../utils/authSession";

export const AuthContext = createContext(null);

// A stored token is only usable if it decodes and hasn't passed its expiry.
const isTokenValid = (token) => {
  try {
    const { exp } = jwtDecode(token);
    return !exp || exp * 1000 > Date.now();
  } catch {
    return false;
  }
};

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

export const AuthProvider = ({ children }) => {
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let ignore = false;
    const storedUser = localStorage.getItem("user");
    const token = localStorage.getItem("token");
    let restored = null;
    if (storedUser && token && isTokenValid(token)) {
      try {
        restored = normalizeUser(JSON.parse(storedUser));
      } catch {
        localStorage.removeItem("token");
        localStorage.removeItem("user");
      }
    } else {
      // Expired or partial session: clear it so protected pages go to login
      localStorage.removeItem("token");
      localStorage.removeItem("user");
    }

    if (!restored) {
      setLoading(false);
    } else {
      // Module access (Goal Tracker and Task Tracker = grade 303 and above)
      // is re-read from the backend on every app load, so a saved session
      // never shows or hides a module based on an old answer. On failure the
      // saved values stay (the backend still checks every goal/task request).
      axiosInstance
        .get("/auth/access")
        .then((response) => {
          const access = response.data?.data;
          if (access && typeof access.hasGoalAccess === "boolean") {
            restored = { ...restored, hasGoalAccess: access.hasGoalAccess };
          }
          if (access && typeof access.hasTaskAccess === "boolean") {
            restored = { ...restored, hasTaskAccess: access.hasTaskAccess };
          }
          if (access && typeof access.hasJointGoals === "boolean") {
            restored = { ...restored, hasJointGoals: access.hasJointGoals };
          }
          if (access) localStorage.setItem("user", JSON.stringify(restored));
        })
        .catch(() => {})
        .finally(() => {
          if (ignore) return;
          setUser(restored);
          setLoading(false);
        });
    }

    // The axios interceptor fires this on a 401. Clearing the user makes
    // ProtectedRoute send them to the login page.
    const handleSessionExpired = () => setUser(null);
    window.addEventListener(SESSION_EXPIRED_EVENT, handleSessionExpired);
    return () => {
      ignore = true;
      window.removeEventListener(SESSION_EXPIRED_EVENT, handleSessionExpired);
    };
  }, []);

  const login = async (email, password) => {
    try {
      // Using axiosInstance which already points to http://localhost:5000/api/v1
      const response = await axiosInstance.post("/auth/login", {
        email,
        password,
      });

      if (response.data && response.data.success) {
        const { token, ...userData } = response.data.data;
        const normalizedUser = normalizeUser(userData);

        localStorage.setItem("token", token);
        localStorage.setItem("user", JSON.stringify(normalizedUser));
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

  // After a successful forced password change. Updates the context as well
  // as localStorage, otherwise ProtectedRoute (which reads the context) keeps
  // sending the user back to the force-reset screen until a reload.
  const markPasswordChanged = () => {
    setUser((current) => {
      if (!current) return current;
      const updated = withPasswordChangeState(current, false);
      localStorage.setItem("user", JSON.stringify(updated));
      return updated;
    });
  };

  const logout = () => {
    localStorage.removeItem("token");
    localStorage.removeItem("user");
    setUser(null);
  };

  return (
    <AuthContext.Provider value={{ user, login, logout, markPasswordChanged, loading }}>
      {!loading && children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  return useContext(AuthContext);
};

export default AuthContext;
