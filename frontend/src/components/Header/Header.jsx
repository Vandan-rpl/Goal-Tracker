import React, { useEffect, useState } from "react";
import { useDispatch, useSelector } from "react-redux";
import { useLocation, useNavigate } from "react-router-dom";

import {
  AppBar,
  Badge,
  Box,
  Divider,
  IconButton,
  Menu,
  MenuItem,
  Stack,
  ToggleButton,
  ToggleButtonGroup,
  Toolbar,
  Tooltip,
  // Typography,
  useMediaQuery,
  useTheme,
} from "@mui/material";

import NotificationsOutlinedIcon from "@mui/icons-material/NotificationsOutlined";
import TrackChangesOutlinedIcon from "@mui/icons-material/TrackChangesOutlined";
import LightbulbOutlinedIcon from "@mui/icons-material/LightbulbOutlined";
import AssignmentTurnedInOutlinedIcon from "@mui/icons-material/AssignmentTurnedInOutlined";

import { toggleMobile, toggleSidebar } from "../../redux/slices/sidebarSlice";

import {
  deleteNotification,
  fetchNotifications,
  fetchNotificationCount,
} from "../../redux/slices/notificationSlice";
import { fetchTaskUnseenCount } from "../../redux/slices/taskSlice";

// import { formatTime, formatLongDate, getGreeting } from "../../utils/dateTime";
import { IDEAS_DASHBOARD_PATH, isIdeasPath } from "../../utils/ideasMenu";
import { TASKS_DASHBOARD_PATH, isTasksPath } from "../../utils/tasksMenu";
import { isAdminUser } from "../../utils/adminHome";
import useAuth from "../../hooks/useAuth";
import {
  hasGoalAccess,
  hasJointGoalsOnly,
  hasTaskAccess,
  isJointGoalsPath,
  JOINT_GOALS_PATH,
} from "../../utils/goalAccess";

import { GatiWordmark, PORTAL_PILLARS, PORTAL_TITLE } from "../PortalBrand/PortalBrand";
import rubaminLogo from "../../assets/images/rubamin-logo.png";
import CircleIcon from "@mui/icons-material/Circle";
import DeleteOutlineIcon from "@mui/icons-material/DeleteOutlined";

const Header = () => {
  const dispatch = useDispatch();
  const navigate = useNavigate();
  const location = useLocation();

  const theme = useTheme();

  const isMobile = useMediaQuery(theme.breakpoints.down("md"));


  // The Admin only manages the app: no module switch.
  const { user: authUser } = useAuth();
  const showModuleSwitch = !isAdminUser(authUser);
  const canUseGoals = hasGoalAccess(authUser);
  const canUseTasks = hasTaskAccess(authUser);
  // Below the grade but a joint user: Goal Tracker shows only Joint Goals.
  const jointGoalsOnly = hasJointGoalsOnly(authUser);

  // const { user } = useSelector((state) => state.auth);

  // const currentUser = useMemo(() => {
  //   if (user) return user;
  //
  //   try {
  //     const storedUser = JSON.parse(localStorage.getItem("user") || "null");
  //     return storedUser || null;
  //   } catch {
  //     return null;
  //   }
  // }, [user]);

  // const displayName = useMemo(() => {
  //   if (!currentUser) return "User";
  //
  //   return (
  //     currentUser.fullName ||
  //     currentUser.FullName ||
  //     [
  //       currentUser.firstName || currentUser.FirstName,
  //       currentUser.lastName || currentUser.LastName,
  //     ]
  //       .filter(Boolean)
  //       .join(" ") ||
  //     currentUser.username ||
  //     currentUser.Username ||
  //     "User"
  //   );
  // }, [currentUser]);

  // Module switch: derived from the URL, so it's correct after a refresh or
  // a direct link. Ideas pages live under /ideas, Tasks under /tasks,
  // everything else is the goal tracker (the default after login).
  // Without Goal Tracker access, shared pages (Settings, Profile...) count
  // as Task Tracker, or as Ideas when the user has neither tracker.
  const activeModule = isIdeasPath(location.pathname)
    ? "ideas"
    : isTasksPath(location.pathname)
      ? "tasks"
      : canUseGoals || (jointGoalsOnly && isJointGoalsPath(location.pathname))
        ? "goals"
        : canUseTasks
          ? "tasks"
          : "ideas";

  const MODULE_HOME = {
    goals: canUseGoals ? "/dashboard" : JOINT_GOALS_PATH,
    ideas: IDEAS_DASHBOARD_PATH,
    tasks: TASKS_DASHBOARD_PATH,
  };

  const handleModuleChange = (event, module) => {
    if (!module || module === activeModule) return;
    navigate(MODULE_HOME[module]);
  };

  // Tasks tab badge: the user's tasks not yet seen. Re-fetched on every
  // navigation; between navigations the 'task:unseen-count' socket event
  // keeps it current (see useSocket.js).
  const taskUnseenCount = useSelector((state) => state.task.unseenCount);

  useEffect(() => {
    if (canUseTasks) dispatch(fetchTaskUnseenCount());
  }, [dispatch, location.pathname, canUseTasks]);

  // Real unread count + notification list, replacing the old hardcoded
  // badgeContent={0}. notificationCount is kept live afterwards by
  // notificationReceived (see notificationSlice.js), which useSocket.js
  // dispatches whenever a 'notification:new' socket event arrives.
  const { notifications, notificationCount } = useSelector(
    (state) => state.notification,
  );

  // const [currentTime, setCurrentTime] = useState(formatTime());

  // const [currentDate, setCurrentDate] = useState(formatLongDate());

  // const [greeting, setGreeting] = useState(getGreeting());

  const [notifAnchorEl, setNotifAnchorEl] = useState(null);
  const notifMenuOpen = Boolean(notifAnchorEl);

  // useEffect(() => {
  //   const timer = setInterval(() => {
  //     setCurrentTime(formatTime());
  //     setCurrentDate(formatLongDate());
  //     setGreeting(getGreeting());
  //   }, 1000);
  //
  //   return () => clearInterval(timer);
  // }, []);

  // Fetch the real count + list once on mount. After this, notificationCount
  // stays current via the socket-driven notificationReceived action, and
  // markAsRead/markAllRead/delete thunks already keep it in sync elsewhere.
  useEffect(() => {
    dispatch(fetchNotificationCount());
    dispatch(fetchNotifications());
  }, [dispatch]);

  // const handleMenuClick = () => {
  //   if (isMobile) {
  //     dispatch(toggleMobile());
  //   } else {
  //     dispatch(toggleSidebar());
  //   }
  // };

  const handleNotifOpen = (event) => {
    setNotifAnchorEl(event.currentTarget);
  };

  const handleNotifClose = () => {
    setNotifAnchorEl(null);
  };

  const handleViewAll = () => {
    handleNotifClose();
    navigate("/notifications");
  };

  // Delete from the dropdown without closing it.
  const handleNotifDelete = (event, notificationId) => {
    event.stopPropagation();
    dispatch(deleteNotification(notificationId));
  };

  const latestFive = notifications.slice(0, 5);

  return (
    <AppBar
      position="static"
      color="inherit"
      elevation={0}
      sx={{
        borderBottom: `1px solid ${theme.palette.divider}`,
        backgroundColor: theme.palette.background.paper,
        boxShadow: "0 1px 3px rgba(15, 23, 42, 0.04)",
        zIndex: theme.zIndex.drawer + 1,
      }}
    >
      <Toolbar>
        {/* Left: GATI wordmark and portal name. Same flex-basis as the right
            side so the module switch stays centred in the header. */}
        <Box sx={{ display: "flex", alignItems: "center", flex: "1 1 0", minWidth: 0 }}>
          <GatiWordmark
            className="text-[30px] tracking-[0.12em] drop-shadow-[0_2px_6px_rgba(232,16,42,0.25)]"
            letterClassName="bg-clip-text text-transparent bg-linear-to-b from-[#ff3348] to-[#a30b1e]"
          />
          <div className="ml-3 hidden lg:block leading-tight">
            <p className="text-[13px] font-bold text-[#e8102a]">{PORTAL_TITLE}</p>
            <p className="mt-0.5 text-[11px] text-slate-500 whitespace-nowrap">
              {PORTAL_PILLARS.map((word, i) => (
                <React.Fragment key={word}>
                  {i > 0 && " · "}
                  <span className="font-bold text-[#e8102a]">{word[0]}</span>
                  {word.slice(1)}
                </React.Fragment>
              ))}
            </p>
          </div>
        </Box>

        {/* Greeting */}
        {/* <Box sx={{ flexGrow: 1 }}>
          <Typography variant="h6" fontWeight={600}>
            {greeting}, {displayName}
          </Typography>

          <Typography variant="body2" color="text.secondary">
            {currentDate}
            {" • "}
            {currentTime}
          </Typography>
        </Box> */}

        {/* Centre: module switch, a compact pill track. The active module is
            a filled chip in the brand navy (#2c3e82). */}
        <Box sx={{ flexShrink: 0, display: "flex", justifyContent: "center", mx: 2 }}>
          {showModuleSwitch && (
          <ToggleButtonGroup
            value={activeModule}
            exclusive
            onChange={handleModuleChange}
            size="small"
            sx={{
              p: "3px",
              gap: "2px",
              borderRadius: "999px",
              backgroundColor: "#f1f5f9",
              border: "1px solid #e2e8f0",
              "& .MuiToggleButtonGroup-grouped": {
                border: "0 !important",
                borderRadius: "999px !important",
                m: 0,
              },
              "& .MuiToggleButton-root": {
                px: 2,
                py: 0.6,
                gap: 0.75,
                lineHeight: 1.4,
                textTransform: "none",
                fontWeight: 600,
                fontSize: "13px",
                color: "#64748b",
                transition: "all 0.2s ease",
                "& .MuiSvgIcon-root": { fontSize: 17 },
                "&:hover": { backgroundColor: "#e2e8f0", color: "#0f172a" },
              },
              "& .MuiToggleButton-root.Mui-selected": {
                backgroundColor: "#2c3e82",
                color: "#ffffff",
                boxShadow: "0 2px 6px rgba(44, 62, 130, 0.35)",
                "& .MuiSvgIcon-root": { color: "#ffffff" },
                "&:hover": { backgroundColor: "#1f2c61" },
              },
            }}
          >
          {/* Goal Tracker: grade 303 and above, or Joint Goals only for a
              joint user below the grade. */}
          {(canUseGoals || jointGoalsOnly) && (
          <ToggleButton value="goals">
              <TrackChangesOutlinedIcon fontSize="small" />
              Goal Tracker
            </ToggleButton>
          )}
          {/* Task Tracker: grade 303 and above only. */}
          {canUseTasks && (
            <ToggleButton value="tasks">
              <AssignmentTurnedInOutlinedIcon fontSize="small" />
              <Badge
                badgeContent={taskUnseenCount}
                color="error"
                max={99}
                sx={{ "& .MuiBadge-badge": { right: -10, top: -2 } }}
              >
                Task Tracker
              </Badge>
            </ToggleButton>
          )}
            <ToggleButton value="ideas">
              <LightbulbOutlinedIcon fontSize="small" />
              Innovation Ideas
            </ToggleButton>
          </ToggleButtonGroup>
          )}
        </Box>

        {/* Right: notifications and the Rubamin logo. */}
        <Stack direction="row" spacing={1} sx={{ flex: "1 1 0", minWidth: 0, alignItems: "center", justifyContent: "flex-end" }}>
          {/* Theme Toggle (Placeholder) */}
          {/* <Tooltip title="Theme">
            <IconButton color="inherit">
              {theme.palette.mode === "dark" ? (
                <LightModeOutlinedIcon />
              ) : (
                <DarkModeOutlinedIcon />
              )}
            </IconButton>
          </Tooltip> */}

          {/* Notifications */}
          <Tooltip title="Notifications">
            <IconButton color="inherit" onClick={handleNotifOpen}>
              <Badge badgeContent={notificationCount} color="error" max={99}>
                <NotificationsOutlinedIcon />
              </Badge>
            </IconButton>
          </Tooltip>

          <Menu
            anchorEl={notifAnchorEl}
            open={notifMenuOpen}
            onClose={handleNotifClose}
            anchorOrigin={{ vertical: "bottom", horizontal: "right" }}
            transformOrigin={{ vertical: "top", horizontal: "right" }}
            slotProps={{
              paper: {
                elevation: 4,
                sx: {
                  width: 310,
                  maxWidth: "92vw",
                  mt: 1,
                  borderRadius: "10px",
                  border: "1px solid #e2e8f0",
                  overflow: "hidden",
                  boxShadow: "0 10px 20px -3px rgba(0, 0, 0, 0.08)",
                },
              },
            }}
          >
            {/* Header */}
            <Box
              sx={{
                px: 2,
                py: 1.5,
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                borderBottom: "1px solid #e2e8f0",
                bgcolor: "#ffffff",
              }}
            >
              <span
                style={{
                  fontSize: "12px",
                  fontWeight: 700,
                  color: "#1e293b",
                  letterSpacing: "0.02em",
                }}
              >
                Notifications
              </span>
              {notificationCount > 0 && (
                <span
                  style={{
                    fontSize: "11px",
                    fontWeight: 600,
                    color: "#1f2c61",
                    backgroundColor: "#f2f3f8",
                    border: "1px solid #ccd1e1",
                    padding: "2px 8px",
                    borderRadius: "12px",
                  }}
                >
                  {notificationCount} new
                </span>
              )}
            </Box>

            {/* Empty State */}
            {latestFive.length === 0 && (
              <Box sx={{ px: 2, py: 4, textAlign: "center" }}>
                <span style={{ fontSize: "12px", color: "#64748b" }}>
                  You're all caught up! No notifications.
                </span>
              </Box>
            )}

            {/* Notification List Items */}
            {latestFive.map((item, index) => (
              <MenuItem
                key={item.NotificationId}
                onClick={handleNotifClose}
                disableRipple
                sx={{
                  px: 2,
                  py: 1.25,
                  minHeight: "unset",
                  display: "flex",
                  alignItems: "flex-start",
                  gap: 1.5,
                  backgroundColor: item.IsRead ? "#ffffff" : "#f8fafc",
                  borderBottom:
                    index < latestFive.length - 1
                      ? "1px solid #f1f5f9"
                      : "none",
                  "&:hover": {
                    backgroundColor: item.IsRead ? "#f8fafc" : "#f1f5f9",
                  },
                }}
              >
                {/* Unread Dot Indicator */}
                <span
                  style={{
                    width: "7px",
                    height: "7px",
                    borderRadius: "50%",
                    marginTop: "5px",
                    flexShrink: 0,
                    backgroundColor: item.IsRead ? "transparent" : "#2c3e82",
                  }}
                />

                <div style={{ minWidth: 0, flex: 1 }}>
                  <p
                    style={{
                      margin: 0,
                      fontSize: "13px",
                      lineHeight: "1.3",
                      fontWeight: item.IsRead ? 500 : 700,
                      color: "#0f172a",
                      whiteSpace: "nowrap",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                    }}
                  >
                    {item.Title}
                  </p>
                  <p
                    style={{
                      margin: 0,
                      marginTop: "2px",
                      fontSize: "12px",
                      lineHeight: "1.3",
                      color: "#64748b",
                      whiteSpace: "nowrap",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                    }}
                  >
                    {item.Message}
                  </p>
                </div>

                <Tooltip title="Delete">
                  <IconButton
                    size="small"
                    aria-label="Delete notification"
                    onClick={(event) => handleNotifDelete(event, item.NotificationId)}
                    sx={{
                      p: 0.5,
                      mt: -0.25,
                      flexShrink: 0,
                      color: "#94a3b8",
                      "&:hover": { color: "#dc2626", backgroundColor: "#fef2f2" },
                    }}
                  >
                    <DeleteOutlineIcon sx={{ fontSize: 18 }} />
                  </IconButton>
                </Tooltip>
              </MenuItem>
            ))}

            {/* Footer */}
            <MenuItem
              onClick={handleViewAll}
              disableRipple
              sx={{
                justifyContent: "center",
                py: 1.25,
                minHeight: "unset",
                backgroundColor: "#f8fafc",
                borderTop: "1px solid #e2e8f0",
                "&:hover": { backgroundColor: "#f1f5f9" },
              }}
            >
              <span
                style={{ fontSize: "12px", fontWeight: 600, color: "#2c3e82" }}
              >
                View all notifications &rarr;
              </span>
            </MenuItem>
          </Menu>

          <Divider
            orientation="vertical"
            flexItem
            sx={{
              mx: 1,
            }}
          />

          <img
            src={rubaminLogo}
            alt="Rubamin"
            className="h-7 w-auto object-contain"
            draggable="false"
          />
        </Stack>
      </Toolbar>
    </AppBar>
  );
};

export default Header;
