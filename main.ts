import { App, Notice, Platform, Plugin, PluginSettingTab, Setting } from 'obsidian';
import { setIntervalAsync } from 'set-interval-async';
import { MobileSyncEngine } from './src/mobileSync';
import {
	DEFAULT_MOBILE_SYNC_STATE,
	DEFAULT_SETTINGS,
	GHSyncSettings,
	LegacyNoticeLevelSetting,
	NoticeLevelSetting,
	NoticeSeverity,
} from './src/types';

type DesktopEngineInstance = {
	syncNotes: () => Promise<void>;
	checkStatusOnStart: () => Promise<void>;
};

export default class GHSyncPlugin extends Plugin {
	settings: GHSyncSettings;
	private desktopEngine: DesktopEngineInstance | null = null;
	private mobileEngine: MobileSyncEngine | null = null;
	private mobilePushTimer: number | null = null;

	private scheduleMobilePush(): void {
		if (!Platform.isMobile || !this.settings.mobilePushOnClose) {
			return;
		}
		if (this.getMobileEngine().isBusy()) {
			return;
		}
		if (this.mobilePushTimer !== null) {
			window.clearTimeout(this.mobilePushTimer);
		}
		this.mobilePushTimer = window.setTimeout(() => {
			this.mobilePushTimer = null;
			if (this.settings.mobilePushOnClose) {
				this.getMobileEngine().push(true);
			}
		}, 5000);
	}

	private flushMobilePush(): void {
		if (!Platform.isMobile || !this.settings.mobilePushOnClose) {
			return;
		}
		if (this.mobilePushTimer !== null) {
			window.clearTimeout(this.mobilePushTimer);
			this.mobilePushTimer = null;
		}
		this.getMobileEngine().push(true);
	}

	private shouldShowNotice(severity: NoticeSeverity): boolean {
		switch (this.settings.noticeLevel) {
			case 'ERROR':
				return severity === 'ERROR';
			case 'WARNING':
				return severity === 'WARNING' || severity === 'ERROR';
			case 'ALL':
			default:
				return true;
		}
	}

	private showNotice = (message: unknown, severity: NoticeSeverity, timeout?: number): void => {
		if (!this.shouldShowNotice(severity)) {
			return;
		}

		const text = message instanceof Error ? message.message : String(message);
		new Notice(text, timeout);
	};

	private showSyncSuccessNotice = (): void => {
		if (!this.settings.showSyncSuccessNotice) {
			return;
		}

		this.showNotice('github sync successful', 'INFO');
	};

	private getDesktopEngine(): DesktopEngineInstance | null {
		if (!Platform.isDesktopApp) {
			return null;
		}
		if (!this.desktopEngine) {
			// Lazy-require desktop engine so Node modules (simple-git, os) never load on mobile
			// eslint-disable-next-line @typescript-eslint/no-var-requires
			const { DesktopSyncEngine } = require('./src/desktopSync');
			this.desktopEngine = new DesktopSyncEngine(
				this.app,
				() => this.settings,
				this.showNotice,
				this.showSyncSuccessNotice,
			);
		}
		return this.desktopEngine;
	}

	private getMobileEngine(): MobileSyncEngine {
		if (!this.mobileEngine) {
			this.mobileEngine = new MobileSyncEngine(
				this.app,
				() => this.settings,
				() => this.saveSettings(),
				this.showNotice,
				this.showSyncSuccessNotice,
			);
		}
		return this.mobileEngine;
	}

	async SyncNotes() {
		if (Platform.isDesktopApp) {
			await this.getDesktopEngine()?.syncNotes();
		} else {
			await this.getMobileEngine().syncNotes();
		}
	}

	async CheckStatusOnStart() {
		if (Platform.isDesktopApp) {
			await this.getDesktopEngine()?.checkStatusOnStart();
		} else {
			await this.getMobileEngine().checkStatusOnStart();
		}
	}

	async onload() {
		await this.loadSettings();

		const ribbonIconEl = this.addRibbonIcon('github', 'Sync with Remote', () => {
			this.SyncNotes();
		});
		ribbonIconEl.addClass('gh-sync-ribbon');

		this.addCommand({
			id: 'github-sync-command',
			name: 'Sync with Remote',
			callback: () => {
				this.SyncNotes();
			},
		});

		if (Platform.isMobile) {
			this.addCommand({
				id: 'github-sync-pull',
				name: 'Pull from Remote (Mobile)',
				callback: () => {
					this.getMobileEngine().pull(false);
				},
			});

			this.addCommand({
				id: 'github-sync-push',
				name: 'Push to Remote (Mobile)',
				callback: () => {
					this.getMobileEngine().push(false);
				},
			});

			// On iOS, visibilitychange/pagehide fire when switching away, but iOS can suspend network
			// requests quickly—so we also auto-push 5s after edits while the app is still active.
			this.registerDomEvent(document, 'visibilitychange', () => {
				if (document.visibilityState === 'hidden') {
					this.flushMobilePush();
				}
			});
			this.registerDomEvent(window, 'pagehide', () => {
				this.flushMobilePush();
			});
		}

		this.addSettingTab(new GHSyncSettingTab(this.app, this));

		if (!isNaN(this.settings.syncinterval)) {
			const interval: number = this.settings.syncinterval;
			if (interval >= 1) {
				try {
					setIntervalAsync(async () => {
						await this.SyncNotes();
					}, interval * 60 * 1000);
					this.showNotice('Auto sync enabled', 'INFO');
				} catch (e) {
					// Ignore interval setup errors
				}
			}
		}

		if (Platform.isMobile) {
			this.app.workspace.onLayoutReady(() => {
				const onVaultChange = () => this.scheduleMobilePush();
				this.registerEvent(this.app.vault.on('modify', onVaultChange));
				this.registerEvent(this.app.vault.on('create', onVaultChange));
				this.registerEvent(this.app.vault.on('delete', onVaultChange));
				this.registerEvent(this.app.vault.on('rename', onVaultChange));

				if (this.settings.mobilePullOnLaunch) {
					this.getMobileEngine().pull(true);
				} else if (this.settings.checkStatusOnLoad) {
					this.CheckStatusOnStart();
				}
			});
		} else if (this.settings.checkStatusOnLoad) {
			this.CheckStatusOnStart();
		}
	}

	onunload() {
		this.flushMobilePush();
	}

	async loadSettings() {
		const loaded = await this.loadData();
		this.settings = Object.assign({}, DEFAULT_SETTINGS, loaded);
		this.settings.mobileSyncState = Object.assign(
			{},
			DEFAULT_MOBILE_SYNC_STATE,
			loaded?.mobileSyncState,
		);
		this.settings.mobileSyncState.syncedFileShas = Object.assign(
			{},
			loaded?.mobileSyncState?.syncedFileShas,
		);

		if ((this.settings.noticeLevel as LegacyNoticeLevelSetting) === 'WARNINGS') {
			this.settings.noticeLevel = 'WARNING';
		}
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}
}

class GHSyncSettingTab extends PluginSettingTab {
	plugin: GHSyncPlugin;

	constructor(app: App, plugin: GHSyncPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const { containerEl } = this;

		containerEl.empty();

		const howto = containerEl.createEl('div', { cls: 'howto' });
		howto.createEl('div', { text: 'How to use this plugin', cls: 'howto_title' });
		howto.createEl('small', {
			text: "Grab your GitHub repository's HTTPS or SSH url and paste it into the settings here. On desktop, this uses your local git CLI. On mobile (iOS/Android), configure a GitHub Personal Access Token below to sync directly via the GitHub API.",
			cls: 'howto_text',
		});
		howto.createEl('br');
		const linkEl = howto.createEl('p');
		linkEl.createEl('span', { text: 'See the ' });
		linkEl.createEl('a', {
			href: 'https://github.com/kevinmkchin/Obsidian-GitHub-Sync/blob/main/README.md',
			text: 'README',
		});
		linkEl.createEl('span', { text: ' for more information and troubleshooting.' });

		new Setting(containerEl)
			.setName('Remote URL')
			.setDesc('GitHub repository HTTPS or SSH URL.')
			.addText((text) =>
				text
					.setPlaceholder('https://github.com/owner/repo.git')
					.setValue(this.plugin.settings.remoteURL)
					.onChange(async (value) => {
						this.plugin.settings.remoteURL = value;
						await this.plugin.saveSettings();
					})
					.inputEl.addClass('my-plugin-setting-text'),
			);

		new Setting(containerEl)
			.setName('git binary location')
			.setDesc('Desktop only (optional). Set this only if git is not findable via your system PATH.')
			.addText((text) =>
				text
					.setPlaceholder('')
					.setValue(this.plugin.settings.gitLocation)
					.onChange(async (value) => {
						this.plugin.settings.gitLocation = value;
						await this.plugin.saveSettings();
					})
					.inputEl.addClass('my-plugin-setting-text2'),
			);

		new Setting(containerEl)
			.setName('Notice level')
			.setDesc('Choose which GitHub Sync notices are shown in the Obsidian UI.')
			.addDropdown((dropdown) =>
				dropdown
					.addOption('ALL', 'ALL')
					.addOption('WARNING', 'WARNING')
					.addOption('ERROR', 'ERROR')
					.setValue(this.plugin.settings.noticeLevel)
					.onChange(async (value: NoticeLevelSetting) => {
						this.plugin.settings.noticeLevel = value;
						await this.plugin.saveSettings();
					}),
			);

		new Setting(containerEl)
			.setName('Hide Success Message')
			.setDesc('Hide the single success notice shown when a sync finishes successfully.')
			.addToggle((toggle) =>
				toggle.setValue(!this.plugin.settings.showSyncSuccessNotice).onChange(async (value) => {
					this.plugin.settings.showSyncSuccessNotice = !value;
					await this.plugin.saveSettings();
				}),
			);

		new Setting(containerEl)
			.setName('Check status on startup')
			.setDesc('Check to see if you are behind remote when you start Obsidian.')
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.checkStatusOnLoad).onChange(async (value) => {
					this.plugin.settings.checkStatusOnLoad = value;
					await this.plugin.saveSettings();
				}),
			);

		new Setting(containerEl)
			.setName('Auto sync on startup')
			.setDesc('Automatically sync with remote when you start Obsidian if there are unsynced changes.')
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.isSyncOnLoad).onChange(async (value) => {
					this.plugin.settings.isSyncOnLoad = value;
					await this.plugin.saveSettings();
				}),
			);

		new Setting(containerEl)
			.setName('Auto sync at interval')
			.setDesc('Set minute interval after which your vault is synced automatically. Restart Obsidian to take effect.')
			.addText((text) =>
				text.setValue(String(this.plugin.settings.syncinterval)).onChange(async (value) => {
					this.plugin.settings.syncinterval = Number(value);
					await this.plugin.saveSettings();
				}),
			);

		containerEl.createEl('h3', { text: 'Mobile Sync (iOS / Android)' });

		new Setting(containerEl)
			.setName('GitHub Personal Access Token')
			.setDesc('Fine-grained PAT with Contents (Read & Write) permission on your vault repository.')
			.addText((text) => {
				text.inputEl.type = 'password';
				text.setPlaceholder('github_pat_...')
					.setValue(this.plugin.settings.githubToken)
					.onChange(async (value) => {
						this.plugin.settings.githubToken = value.trim();
						await this.plugin.saveSettings();
					});
			});

		new Setting(containerEl)
			.setName('Branch')
			.setDesc('Git branch to sync with on mobile (default: main).')
			.addText((text) =>
				text
					.setPlaceholder('main')
					.setValue(this.plugin.settings.branch)
					.onChange(async (value) => {
						this.plugin.settings.branch = value.trim() || 'main';
						await this.plugin.saveSettings();
					}),
			);

		new Setting(containerEl)
			.setName('Pull on launch (Mobile)')
			.setDesc('Automatically pull changes from GitHub when Obsidian opens on mobile.')
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.mobilePullOnLaunch).onChange(async (value) => {
					this.plugin.settings.mobilePullOnLaunch = value;
					await this.plugin.saveSettings();
				}),
			);

		new Setting(containerEl)
			.setName('Push on close / background (Mobile)')
			.setDesc('Automatically push local changes to GitHub when leaving or closing Obsidian on mobile.')
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.mobilePushOnClose).onChange(async (value) => {
					this.plugin.settings.mobilePushOnClose = value;
					await this.plugin.saveSettings();
				}),
			);

		new Setting(containerEl)
			.setName('Respect .gitignore (Mobile)')
			.setDesc('Skip files matching patterns in your vault root .gitignore during mobile sync.')
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.respectGitignore).onChange(async (value) => {
					this.plugin.settings.respectGitignore = value;
					await this.plugin.saveSettings();
				}),
			);

		new Setting(containerEl)
			.setName('Sync .obsidian folder (Mobile)')
			.setDesc('Include .obsidian/ settings and plugins in mobile sync. Disabled by default.')
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.syncObsidianFolder).onChange(async (value) => {
					this.plugin.settings.syncObsidianFolder = value;
					await this.plugin.saveSettings();
				}),
			);
	}
}
