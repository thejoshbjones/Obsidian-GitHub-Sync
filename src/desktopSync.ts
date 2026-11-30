import { App } from 'obsidian';
import { simpleGit, SimpleGit, SimpleGitOptions } from 'simple-git';
import { GHSyncSettings, NotifyFn } from './types';

export class DesktopSyncEngine {
	private app: App;
	private getSettings: () => GHSyncSettings;
	private showNotice: NotifyFn;
	private showSyncSuccessNotice: () => void;

	constructor(
		app: App,
		getSettings: () => GHSyncSettings,
		showNotice: NotifyFn,
		showSyncSuccessNotice: () => void,
	) {
		this.app = app;
		this.getSettings = getSettings;
		this.showNotice = showNotice;
		this.showSyncSuccessNotice = showSyncSuccessNotice;
	}

	private createGit(): SimpleGit {
		const settings = this.getSettings();
		const options: Partial<SimpleGitOptions> = {
			//@ts-ignore
			baseDir: this.app.vault.adapter.getBasePath(),
			binary: settings.gitLocation + 'git',
			maxConcurrentProcesses: 6,
			trimmed: false,
		};
		return simpleGit(options);
	}

	async syncNotes(): Promise<void> {
		const settings = this.getSettings();
		const remote = settings.remoteURL.trim();
		const git = this.createGit();

		// eslint-disable-next-line @typescript-eslint/no-var-requires
		const os = require('os');
		const hostname = os.hostname();

		const statusResult = await git.status().catch(() => {
			this.showNotice('Vault is not a Git repo or git binary cannot be found.', 'ERROR', 10000);
			return undefined;
		});

		if (!statusResult) {
			return;
		}

		const clean = statusResult.isClean();
		const date = new Date();
		const msg = `${hostname} ${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}:${date.getHours()}:${date.getMinutes()}:${date.getSeconds()}`;

		if (!clean) {
			try {
				await git.add('./*').commit(msg);
			} catch (e) {
				this.showNotice(e, 'ERROR', 10000);
				return;
			}
		}

		try {
			await git.removeRemote('origin').catch((e) => {
				this.showNotice(e, 'ERROR', 10000);
			});
			await git.addRemote('origin', remote).catch((e) => {
				this.showNotice(e, 'ERROR', 10000);
			});
		} catch (e) {
			this.showNotice(e, 'ERROR', 10000);
			return;
		}

		try {
			await git.fetch();
		} catch (e) {
			this.showNotice(String(e) + '\nGitHub Sync: Invalid remote URL.', 'ERROR', 10000);
			return;
		}

		try {
			await git.pull('origin', 'main', { '--no-rebase': null });
		} catch (e) {
			const conflictStatus = await git.status().catch((error) => {
				this.showNotice(error, 'ERROR', 10000);
				return undefined;
			});
			if (!conflictStatus) {
				return;
			}
			let conflictMsg = 'Merge conflicts in:';
			for (const c of conflictStatus.conflicted) {
				conflictMsg += '\n\t' + c;
			}
			conflictMsg += '\nResolve them or click sync button again to push with unresolved conflicts.';
			this.showNotice(conflictMsg, 'WARNING');
			for (const c of conflictStatus.conflicted) {
				this.app.workspace.openLinkText('', c, true);
			}
			return;
		}

		if (!clean) {
			try {
				await git.push('origin', 'main', ['-u']);
			} catch (e) {
				this.showNotice(e, 'ERROR', 10000);
				return;
			}
		}

		this.showSyncSuccessNotice();
	}

	async pushNotes(): Promise<void> {
		const settings = this.getSettings();
		const remote = settings.remoteURL.trim();
		const git = this.createGit();

		// eslint-disable-next-line @typescript-eslint/no-var-requires
		const os = require('os');
		const hostname = os.hostname();

		const statusResult = await git.status().catch(() => {
			this.showNotice('Vault is not a Git repo or git binary cannot be found.', 'ERROR', 10000);
			return undefined;
		});

		if (!statusResult) {
			return;
		}

		const clean = statusResult.isClean();

		if (clean) {
			this.showNotice('GitHub Sync: nothing to push (up to date).', 'INFO');
			return;
		}

		const date = new Date();
		const msg = `${hostname} ${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}:${date.getHours()}:${date.getMinutes()}:${date.getSeconds()}`;

		try {
			await git.add('./*').commit(msg);
		} catch (e) {
			this.showNotice(e, 'ERROR', 10000);
			return;
		}

		try {
			await git.removeRemote('origin').catch(() => {});
			await git.addRemote('origin', remote).catch(() => {});
		} catch (e) {
			this.showNotice(e, 'ERROR', 10000);
			return;
		}

		try {
			await git.push('origin', 'main', ['-u']);
		} catch (e) {
			this.showNotice(e, 'ERROR', 10000);
			return;
		}

		this.showSyncSuccessNotice();
	}

	async checkStatusOnStart(): Promise<void> {
		try {
			const git = this.createGit();
			await git.branch({ '--set-upstream-to': 'origin/main' });
			const statusUponOpening = await git.fetch().status();
			if (statusUponOpening.behind > 0) {
				if (this.getSettings().isSyncOnLoad) {
					await this.syncNotes();
				} else {
					this.showNotice(
						`GitHub Sync: ${statusUponOpening.behind} commits behind remote.\nClick the GitHub ribbon icon to sync.`,
						'WARNING',
					);
				}
			} else {
				this.showNotice('GitHub Sync: up to date with remote.', 'INFO');
			}
		} catch (e) {
			// Ignore startup errors
		}
	}
}
