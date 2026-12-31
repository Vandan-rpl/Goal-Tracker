CREATE TABLE dbo.GoalCFORemarks (
    RemarkID     INT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    UserID       INT NOT NULL,
    Quarter      NVARCHAR(20) NOT NULL,
    Remark       NVARCHAR(1000) NOT NULL,
    RemarkBy     INT NOT NULL,
    CreatedDate  DATETIME NOT NULL DEFAULT GETDATE(),
    ModifiedDate DATETIME NULL,
    CONSTRAINT UQ_GoalCFORemarks_User_Quarter UNIQUE (UserID, Quarter),
    CONSTRAINT FK_GoalCFORemarks_User FOREIGN KEY (UserID) REFERENCES dbo.Users(UserID),
    CONSTRAINT FK_GoalCFORemarks_RemarkBy FOREIGN KEY (RemarkBy) REFERENCES dbo.Users(UserID)
);