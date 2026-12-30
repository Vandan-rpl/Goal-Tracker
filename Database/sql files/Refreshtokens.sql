CREATE TABLE dbo.RefreshTokens (
    RefreshTokenID BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_RefreshTokens PRIMARY KEY,
    UserID         INT              NOT NULL,  -- must match dbo.Users.UserID
    SessionID      UNIQUEIDENTIFIER NOT NULL,  -- one per login/device
    TokenHash      CHAR(64)         NOT NULL,  -- SHA-256 hash, never the real token
    ExpiresAt      DATETIME2        NOT NULL,  -- UTC
    CreatedDate    DATETIME2        NOT NULL CONSTRAINT DF_RefreshTokens_Created DEFAULT SYSUTCDATETIME(),
    RevokedDate    DATETIME2        NULL,
    RevokedReason  VARCHAR(30)      NULL,      -- Rotated, Logout, PasswordChange, Deactivated, Reuse
    CONSTRAINT UQ_RefreshTokens_TokenHash UNIQUE (TokenHash),
    CONSTRAINT FK_RefreshTokens_Users FOREIGN KEY (UserID) REFERENCES dbo.Users(UserID)
);

CREATE INDEX IX_RefreshTokens_UserID ON dbo.RefreshTokens(UserID);
CREATE INDEX IX_RefreshTokens_SessionID ON dbo.RefreshTokens(SessionID);