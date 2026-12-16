-- Task Tracker "My Notes" tab (CFO only): a plain list of task names, no
-- priority / due date / status. Kept apart from dbo.Tasks so the notes never
-- show up in task lists, reports, dashboards or reminder emails.
-- Sr. No. is not stored: the page numbers the rows in the order they were added.

CREATE TABLE dbo.CFOTaskList (
    ItemID        INT IDENTITY(1,1) PRIMARY KEY,
    ItemName      NVARCHAR(500) NOT NULL,
    IsDeleted     BIT NOT NULL CONSTRAINT DF_CFOTaskList_IsDeleted DEFAULT 0,
    CreatedBy     INT NOT NULL,
    CreatedDate   DATETIME2 NOT NULL CONSTRAINT DF_CFOTaskList_CreatedDate DEFAULT SYSDATETIME(),
    ModifiedDate  DATETIME2 NULL,
    CONSTRAINT FK_CFOTaskList_CreatedBy FOREIGN KEY (CreatedBy) REFERENCES dbo.Users(UserID)
);
GO

CREATE INDEX IX_CFOTaskList_CreatedBy ON dbo.CFOTaskList (CreatedBy) WHERE IsDeleted = 0;
GO
