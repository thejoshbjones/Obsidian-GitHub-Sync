export type NoticeLevelSetting = 'ALL' | 'WARNING' | 'ERROR';
export type LegacyNoticeLevelSetting = NoticeLevelSetting | 'WARNINGS';
export type NoticeSeverity = 'INFO' | 'WARNING' | 'ERROR';

export interface MobileSyncState {
	lastSyncedCommitSha: string;
	syncedFileShas: Record<string, string>;
}

export interface GHSyncSettings {
	remoteURL: string;
	gitLocation: string;
	syncinterval: number;
	isSyncOnLoad: boolean;
	checkStatusOnLoad: boolean;
	noticeLevel: NoticeLevelSetting;
	showSyncSuccessNotice: boolean;
	githubToken: string;
	branch: string;
	mobilePullOnLaunch: boolean;
	mobilePushOnClose: boolean;
	syncObsidianFolder: boolean;
	respectGitignore: boolean;
	mobileSyncState: MobileSyncState;
}

export const DEFAULT_MOBILE_SYNC_STATE: MobileSyncState = {
	lastSyncedCommitSha: '',
	syncedFileShas: {},
};

export const DEFAULT_SETTINGS: GHSyncSettings = {
	remoteURL: '',
	gitLocation: '',
	syncinterval: 0,
	isSyncOnLoad: false,
	checkStatusOnLoad: true,
	noticeLevel: 'ALL',
	showSyncSuccessNotice: true,
	githubToken: '',
	branch: 'main',
	mobilePullOnLaunch: true,
	mobilePushOnClose: true,
	syncObsidianFolder: false,
	respectGitignore: true,
	mobileSyncState: { ...DEFAULT_MOBILE_SYNC_STATE },
};

export type NotifyFn = (message: unknown, severity: NoticeSeverity, timeout?: number) => void;
