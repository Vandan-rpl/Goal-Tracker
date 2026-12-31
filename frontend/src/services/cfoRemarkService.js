import api from "./api";

// CFO Remarks: one overall remark by the CFO on a user for a quarter. The
// backend lets only the CFO and that user read it.

export const CFO_REMARK_MAX_LENGTH = 1000;

const unwrap = (response) => response.data?.data;

// The logged-in user's own remark; no quarter = the latest one. null if none.
export const getMyCfoRemark = async (quarter) =>
  unwrap(await api.get("/goals/cfo-remarks/mine", { params: quarter ? { quarter } : {} }));

// CFO only: { remark, hasSubmittedGoals, canEdit }.
export const getUserCfoRemark = async (userId, quarter) =>
  unwrap(await api.get(`/goals/cfo-remarks/${userId}`, { params: { quarter } }));

// CFO only. Resolves to { success, message, data: remark }.
export const saveUserCfoRemark = async (userId, quarter, remark) =>
  (await api.put(`/goals/cfo-remarks/${userId}`, { quarter, remark })).data;
