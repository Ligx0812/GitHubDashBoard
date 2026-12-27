@{
    Name = 'GitHub Pulse 每日同步 v2'
    Path = '\GitHubPulse\'
    LegacyName = 'GitHub Pulse 每日同步与翻译'
    Revision = 'v2'
    Times = @(
        '00:05', '01:10', '02:15', '03:20', '05:30',
        '08:05', '09:10', '10:15', '11:20', '12:25', '13:30', '14:35', '15:40'
    )
    MaxNewPerRound = 250
    PruneKeepRuns = 200
    PruneMaxAgeDays = 14
    CoverageBackupMaxMb = 64
    RecoveryName = 'GitHub Pulse 覆盖守护 v2'
    RecoveryIntervalMinutes = 15
}
