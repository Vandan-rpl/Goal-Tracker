import axios from "axios";
import { handlePasswordChangeRequired } from "../utils/passwordChange";
import { attachAccessToken, handleAuthError } from "../utils/authSession";

const axiosInstance = axios.create({
  baseURL: import.meta.env.VITE_API_URL,
  timeout: 30000,
  headers: {
    "Content-Type": "application/json",
    Accept: "application/json",
  },
});

// ==============================
// Request Interceptor
// ==============================
// The access token lives only in memory (utils/authSession.js); auth
// requests also send the refresh token cookie.
axiosInstance.interceptors.request.use(
  attachAccessToken,
  (error) => Promise.reject(error)
);

// ==============================
// Response Interceptor
// ==============================
axiosInstance.interceptors.response.use(
  (response) => response,

  async (error) => {
    // Expired access token: refresh once, then retry the request.
    const auth = await handleAuthError(axiosInstance, error);
    if (auth?.response) return auth.response;
    if (auth?.rejectWith) return Promise.reject(auth.rejectWith);
    if (auth?.expired) return Promise.reject(error.response?.data || error);

    if (!error.response) {
      return Promise.reject({
        success: false,
        message: "Network Error. Please check your internet connection.",
      });
    }

    const { status, data } = error.response;

    switch (status) {
      case 401:
        // Session 401s were handled above. A failed login is also a 401;
        // that's a wrong password, so the login page reports it.
        break;

      case 403:
        if (!handlePasswordChangeRequired(data)) {
          console.error("Access Denied");
        }
        break;

      case 404:
        console.error("API Not Found");
        break;

      case 500:
        console.error("Internal Server Error");
        break;

      default:
        break;
    }

    return Promise.reject(data || error);
  }
);

export default axiosInstance;