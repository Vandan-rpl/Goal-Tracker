import { useEffect, useRef } from "react";
import { useDispatch } from "react-redux";
import { io } from "socket.io-client";
import { notificationReceived } from "../redux/slices/notificationSlice";
import { taskUnseenCountReceived } from "../redux/slices/taskSlice";
import { getAccessToken, onAccessTokenChange, refreshSession } from "../utils/authSession";

// Same host the REST API lives on (see src/api/axios.js), but WITHOUT the
// /api/v1 path — Socket.IO manages its own path (/socket.io) on top of the
// plain origin.
const SOCKET_URL =
  import.meta.env.VITE_SOCKET_URL;

// Kept at module scope (not in the hook's closure) so remounts of whatever
// component calls useSocket() — including React 18 StrictMode's
// mount/unmount/mount in dev — reuse the same connection instead of piling
// up duplicate sockets.
let socket = null;

// Logout / session end: close the socket, so the next login (maybe another
// user in this tab) connects with its own token.
onAccessTokenChange((token) => {
  if (!token && socket) {
    socket.disconnect();
    socket = null;
  }
});

/**
 * Connects once (per browser tab) to the backend's Socket.IO server using
 * the same JWT already used for REST calls, joins nothing manually — the
 * backend puts this socket in a `user:${userId}` room itself right after
 * verifying the handshake token — and wires 'notification:new' straight
 * into Redux + a short sound.
 *
 * Call this once from somewhere that's always mounted while the user is
 * logged in (this app calls it from layouts/DashboardLayout.jsx).
 */
const useSocket = () => {
  const dispatch = useDispatch();
  const audioRef = useRef(null);

  useEffect(() => {
    // Not logged in (or logged out) — nothing to connect to yet.
    if (!getAccessToken()) {
      return undefined;
    }

    if (!socket) {
      socket = io(SOCKET_URL, {
        // A function, so every (re)connect sends the current in-memory
        // access token, not the one from the first connect.
        auth: (cb) => cb({ token: getAccessToken() }),
        transports: ["websocket", "polling"],
      });
    }
    const currentSocket = socket;

    // Lazily create the <audio> element once; browsers require at least one
    // prior user gesture on the page before autoplay is allowed, so the
    // very first notification right after login may play silently — that's
    // a browser policy, not a bug here.
    if (!audioRef.current) {
      audioRef.current = new Audio("/sounds/notification-ding.wav");
    }

    // The server refused the handshake token (expired): Socket.IO doesn't
    // retry that by itself, so refresh once and connect again.
    let refreshTried = false;
    const handleConnectError = (err) => {
      console.error("[socket] connection error:", err.message);
      if (refreshTried || !/invalid or expired token/i.test(err.message || "")) return;
      refreshTried = true;
      refreshSession().then((result) => {
        if (result.status === "ok" && socket === currentSocket) currentSocket.connect();
      });
    };
    const handleConnect = () => {
      refreshTried = false;
    };

    const handleNewNotification = (notification) => {
      dispatch(notificationReceived(notification));
      audioRef.current?.play().catch(() => {
        // Autoplay blocked until the user interacts with the page — ignore.
      });
    };

    // Task Tracker badge: the backend pushes the user's new unseen count
    // after a task is assigned, a CFO remark is added or tasks are seen.
    const handleTaskUnseenCount = (payload) => {
      dispatch(taskUnseenCountReceived(payload?.count));
    };

    currentSocket.on("connect", handleConnect);
    currentSocket.on("connect_error", handleConnectError);
    currentSocket.on("notification:new", handleNewNotification);
    currentSocket.on("task:unseen-count", handleTaskUnseenCount);

    return () => {
      currentSocket.off("connect", handleConnect);
      currentSocket.off("connect_error", handleConnectError);
      currentSocket.off("notification:new", handleNewNotification);
      currentSocket.off("task:unseen-count", handleTaskUnseenCount);
    };
  }, [dispatch]);
};

export default useSocket;
