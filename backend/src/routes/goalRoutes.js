const express = require('express');
const router = express.Router();
const {
    getGoals,
    getMyQuarterSummary,
    getQuarterGoalDetails,
    getAddGoalStatus,
    getPendingGoals,
    getJointAccountabilityUsers,
    getAllEmployeeGoals,
    getGoalById,
    createGoal, 
    getGoalSheet,
    saveGoalSheet,
    getRejectedGoalSheet,
    saveRejectedGoalSheet,
    downloadGoalSheetTemplate,
    importGoalSheet,
    updateGoal,
    saveGoalWeightages,
    deleteGoal,
    changeGoalStatus,
    submitGoalReview,
    getGoalHistory,
    updateSubGoalStatus,
    completeLastSubGoalAndSubmit,
    getTeamGoals,
    requestGoalCompletion,
    approveGoalCompletion,
    rejectGoalCompletion,
    getPendingCompletionRequests,
} = require('../controllers/goalController');

const {
    getMyRemark,
    getUserRemark,
    saveUserRemark,
} = require('../controllers/cfoRemarkController');

const { verifyToken } = require('../middleware/authMiddleware');
const { requireGoalAccess } = require('../middleware/goalAccessMiddleware');
const goalImportUpload = require('../middleware/goalImportUpload');

router.use(verifyToken, requireGoalAccess);

//get particular employee goals
router.get('/', getGoals);

// Employee dashboard quarter summary. Keep above router.get('/:id').
router.get('/dashboard/quarters', getMyQuarterSummary);
router.get('/dashboard/quarter-details', getQuarterGoalDetails);

// Add Goal sheet: the user's Draft goals for the target quarter, saved
// together. Keep above the '/:id' routes.
router.get('/sheet', getGoalSheet);
router.put('/sheet', saveGoalSheet);
// Add Goal Excel: template (any time) and upload (read only; fills the grid,
// saves nothing; goal-entry window only).
router.get('/sheet/template', downloadGoalSheetTemplate);
router.post('/sheet/import', goalImportUpload, importGoalSheet);

// Rejected goals sheet: revise a quarter's rejected goals together and
// resubmit them in one go. Keep above the '/:id' routes.
// Edit Goal (approver): a quarter's goal and sub-goal weightages saved
// together at 100%. Keep above the '/:id' routes.
router.put('/weightages', saveGoalWeightages);

router.get('/rejected-sheet', getRejectedGoalSheet);
router.put('/rejected-sheet', saveRejectedGoalSheet);

// Goal Management header: Add Goal availability, and the Add Goal page's
// pending (overdue / will be brought forward) goals. Keep above the '/:id'
// routes.
router.get('/add-status', getAddGoalStatus);
router.get('/pending', getPendingGoals);

router.get('/joint-accountability-users', getJointAccountabilityUsers);
// The joint goal list and accept / decline live in jointGoalRoutes (open to
// joint users below the Goal Tracker grade).

// CFO Remarks: one overall remark per user per quarter. '/mine' is the
// logged-in user's own (from the token); the others are CFO only (checked in
// cfoRemarkService). Keep '/mine' above '/:userId'.
router.get('/cfo-remarks/mine', getMyRemark);
router.get('/cfo-remarks/:userId', getUserRemark);
router.put('/cfo-remarks/:userId', saveUserRemark);

//get all employee goals for CFO
router.get('/all-employee-goals', getAllEmployeeGoals);

//Get team goals
router.get("/team", verifyToken, getTeamGoals);

// Goal completion approval. Keep the GET above router.get('/:id').
router.get('/completion-requests/pending', getPendingCompletionRequests);
router.post('/:id/completion/request', requestGoalCompletion);
router.post('/:id/completion/approve', approveGoalCompletion);
router.post('/:id/completion/reject', rejectGoalCompletion);

//Get goal history for a particular goal
router.get("/:id/history", getGoalHistory);

// Authenticated and hierarchy-authorized single-goal view.
router.get('/:id', getGoalById);

router.post('/', createGoal);

// Submit HOD / Business Head review (requires login, so req.user is populated)
router.post('/review', submitGoalReview);
// IMPORTANT: Keep status update route BEFORE router.put('/:id', updateGoal) 
// so '/status/:id' matches correctly instead of treating 'status' as an ID.
router.put('/status/:id', changeGoalStatus);

router.put('/:id', updateGoal);
router.delete('/:id', deleteGoal);

router.put(
  "/:goalId/subgoals/:subGoalId/status",
  verifyToken,
  updateSubGoalStatus,
);

// Ticks the last pending sub-goal and submits the goal for completion approval.
router.post(
  "/:goalId/subgoals/:subGoalId/complete-and-submit",
  completeLastSubGoalAndSubmit,
);

module.exports = router;
