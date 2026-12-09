-- Joint accountability per sub-goal.
-- A joint row applies to the main goal (SubGoalID NULL) or to one sub-goal.
-- The same employee may be on several sub-goals of one goal, so uniqueness
-- moves from (GoalID, UserID) to (GoalID, UserID, SubGoalID).
-- SQL Server treats NULLs as equal in a unique index, so an employee still
-- appears at most once on the main goal.
-- Safe to run more than once.

IF COL_LENGTH(N'dbo.GoalJointAccountability', N'SubGoalID') IS NULL
BEGIN
    ALTER TABLE dbo.GoalJointAccountability ADD SubGoalID BIGINT NULL;
END;
GO

-- Joint rows are deleted by the app before their sub-goal is deleted, so a
-- plain FK (no cascade) is enough and avoids multiple cascade paths via Goals.
IF NOT EXISTS (
    SELECT 1 FROM sys.foreign_keys
    WHERE name = N'FK_JointAccountability_SubGoal'
      AND parent_object_id = OBJECT_ID(N'dbo.GoalJointAccountability')
)
BEGIN
    ALTER TABLE dbo.GoalJointAccountability
        ADD CONSTRAINT FK_JointAccountability_SubGoal
        FOREIGN KEY (SubGoalID) REFERENCES dbo.GoalSubGoals(SubGoalID);
END;
GO

-- Old rule: one row per person per goal. Blocks sub-goal joint rows.
IF EXISTS (
    SELECT 1 FROM sys.indexes
    WHERE name = N'UQ_JointAccountability_Goal_User'
      AND object_id = OBJECT_ID(N'dbo.GoalJointAccountability')
)
BEGIN
    DROP INDEX UQ_JointAccountability_Goal_User ON dbo.GoalJointAccountability;
END;
GO

-- New rule: one row per person per goal per (main goal | sub-goal).
IF NOT EXISTS (
    SELECT 1 FROM sys.indexes
    WHERE name = N'UQ_JointAccountability_Goal_User_SubGoal'
      AND object_id = OBJECT_ID(N'dbo.GoalJointAccountability')
)
BEGIN
    CREATE UNIQUE INDEX UQ_JointAccountability_Goal_User_SubGoal
        ON dbo.GoalJointAccountability (GoalID, UserID, SubGoalID);
END;
GO
