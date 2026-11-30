import { App, normalizePath, requestUrl, TFile } from 'obsidian';
import { IgnoreMatcher } from './gitignore';
import { mergeThreeWay, mergeTwoWay } from './merge';
import { GHSyncSettings, NotifyFn } from './types';

interface RepoCoordinates {
	owner: string;
	repo: string;
	embeddedToken?: string;
}

interface GitTreeEntry {
	path: string;
	mode: string;
	type: 'blob' | 'tree' | 'commit';
	sha: string;
}

interface GitTreeUpdateEntry {
	path: string;
	mode: '100644';
	type: 'blob';
	sha: string | null;
}

function parseGitHubRemote(remoteURL: string): RepoCoordinates | null {
	const trimmed = remoteURL.trim();
	if (!trimmed) {
		return null;
	}

	// HTTPS format: https://[user:token@]github.com/owner/repo[.git]
	const httpsMatch = trimmed.match(/^https?:\/\/(?:([^:@/]+):([^@/]+)@)?github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i);
	if (httpsMatch) {
		return {
			owner: httpsMatch[3],
			repo: httpsMatch[4],
			embeddedToken: httpsMatch[2],
		};
	}

	// SSH format: git@github.com:owner/repo[.git]
	const sshMatch = trimmed.match(/^git@github\.com:([^/]+)\/([^/]+?)(?:\.git)?$/i);
	if (sshMatch) {
		return {
			owner: sshMatch[1],
			repo: sshMatch[2],
		};
	}

	return null;
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
	const bytes = new Uint8Array(buffer);
	const chunkSize = 0x8000;
	let binary = '';
	for (let i = 0; i < bytes.length; i += chunkSize) {
		const chunk = bytes.subarray(i, i + chunkSize);
		binary += String.fromCharCode(...chunk);
	}
	return btoa(binary);
}

function base64ToArrayBuffer(base64: string): ArrayBuffer {
	const clean = base64.replace(/\s+/g, '');
	const binary = atob(clean);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) {
		bytes[i] = binary.charCodeAt(i);
	}
	return bytes.buffer;
}

async function computeGitBlobSha(buffer: ArrayBuffer): Promise<string> {
	const content = new Uint8Array(buffer);
	const header = new TextEncoder().encode(`blob ${content.byteLength}\0`);
	const combined = new Uint8Array(header.byteLength + content.byteLength);
	combined.set(header, 0);
	combined.set(content, header.byteLength);

	const hashBuffer = await crypto.subtle.digest('SHA-1', combined);
	const hashArray = Array.from(new Uint8Array(hashBuffer));
	return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
}

function isTextFile(path: string): boolean {
	const lower = path.toLowerCase();
	return (
		lower.endsWith('.md') ||
		lower.endsWith('.txt') ||
		lower.endsWith('.json') ||
		lower.endsWith('.css') ||
		lower.endsWith('.js') ||
		lower.endsWith('.ts') ||
		lower.endsWith('.yaml') ||
		lower.endsWith('.yml') ||
		lower.endsWith('.csv') ||
		lower.endsWith('.canvas')
	);
}

export class MobileSyncEngine {
	private app: App;
	private getSettings: () => GHSyncSettings;
	private saveSettings: () => Promise<void>;
	private showNotice: NotifyFn;
	private showSyncSuccessNotice: () => void;
	private activeSync: Promise<void> | null = null;

	constructor(
		app: App,
		getSettings: () => GHSyncSettings,
		saveSettings: () => Promise<void>,
		showNotice: NotifyFn,
		showSyncSuccessNotice: () => void,
	) {
		this.app = app;
		this.getSettings = getSettings;
		this.saveSettings = saveSettings;
		this.showNotice = showNotice;
		this.showSyncSuccessNotice = showSyncSuccessNotice;
	}

	isBusy(): boolean {
		return this.activeSync !== null;
	}

	private runExclusive(fn: () => Promise<void>): Promise<void> {
		if (this.activeSync) {
			return this.activeSync;
		}
		this.activeSync = fn().finally(() => {
			this.activeSync = null;
		});
		return this.activeSync;
	}

	private getConfig(): { owner: string; repo: string; token: string; branch: string } | null {
		const settings = this.getSettings();
		const coords = parseGitHubRemote(settings.remoteURL);
		if (!coords) {
			this.showNotice('GitHub Sync: Invalid or missing GitHub Remote URL.', 'ERROR', 10000);
			return null;
		}

		const token = (settings.githubToken || coords.embeddedToken || '').trim();
		if (!token) {
			this.showNotice('GitHub Sync: Personal Access Token is required for mobile sync.', 'ERROR', 10000);
			return null;
		}

		const branch = (settings.branch || 'main').trim() || 'main';
		return { owner: coords.owner, repo: coords.repo, token, branch };
	}

	private async ghRequest<T>(
		method: 'GET' | 'POST' | 'PATCH',
		path: string,
		token: string,
		body?: unknown,
	): Promise<T> {
		const response = await requestUrl({
			url: `https://api.github.com${path}`,
			method,
			headers: {
				Authorization: `Bearer ${token}`,
				Accept: 'application/vnd.github+json',
				'X-GitHub-Api-Version': '2022-11-28',
				...(body ? { 'Content-Type': 'application/json' } : {}),
			},
			body: body ? JSON.stringify(body) : undefined,
			throw: false,
		});

		if (response.status >= 400) {
			const msg = response.json?.message || response.text || `HTTP ${response.status}`;
			throw new Error(`GitHub API (${response.status}): ${msg}`);
		}

		return response.json as T;
	}

	private async createIgnoreMatcher(): Promise<IgnoreMatcher> {
		const settings = this.getSettings();
		let gitignoreContent = '';
		if (settings.respectGitignore && (await this.app.vault.adapter.exists('.gitignore'))) {
			gitignoreContent = await this.app.vault.adapter.read('.gitignore');
		}
		return new IgnoreMatcher(gitignoreContent, settings.syncObsidianFolder, settings.respectGitignore);
	}

	private async listLocalPaths(matcher: IgnoreMatcher): Promise<string[]> {
		const paths = new Set<string>();

		for (const file of this.app.vault.getFiles()) {
			if (!matcher.isIgnored(file.path)) {
				paths.add(file.path);
			}
		}

		// vault.getFiles() excludes dotfiles/dotfolders; include .gitignore if present and .obsidian if enabled
		if (this.getSettings().respectGitignore && (await this.app.vault.adapter.exists('.gitignore'))) {
			if (!matcher.isIgnored('.gitignore')) {
				paths.add('.gitignore');
			}
		}

		if (this.getSettings().syncObsidianFolder && (await this.app.vault.adapter.exists('.obsidian'))) {
			await this.collectAdapterFiles('.obsidian', matcher, paths);
		}

		return Array.from(paths);
	}

	private async collectAdapterFiles(dir: string, matcher: IgnoreMatcher, out: Set<string>): Promise<void> {
		const listed = await this.app.vault.adapter.list(dir);
		for (const filePath of listed.files) {
			if (!matcher.isIgnored(filePath)) {
				out.add(filePath);
			}
		}
		for (const subDir of listed.folders) {
			if (!matcher.isIgnored(subDir)) {
				await this.collectAdapterFiles(subDir, matcher, out);
			}
		}
	}

	private async readLocalBinary(path: string): Promise<ArrayBuffer> {
		const abstract = this.app.vault.getAbstractFileByPath(path);
		if (abstract instanceof TFile) {
			return await this.app.vault.readBinary(abstract);
		}
		return await this.app.vault.adapter.readBinary(path);
	}

	private async writeLocalBinary(path: string, data: ArrayBuffer): Promise<void> {
		const normalized = normalizePath(path);
		const lastSlash = normalized.lastIndexOf('/');
		if (lastSlash > 0) {
			const folderPath = normalized.slice(0, lastSlash);
			await this.ensureFolderExists(folderPath);
		}

		const existing = this.app.vault.getAbstractFileByPath(normalized);
		if (existing instanceof TFile) {
			await this.app.vault.modifyBinary(existing, data);
		} else if (await this.app.vault.adapter.exists(normalized)) {
			await this.app.vault.adapter.writeBinary(normalized, data);
		} else {
			await this.app.vault.createBinary(normalized, data);
		}
	}

	private async deleteLocalFile(path: string): Promise<void> {
		const existing = this.app.vault.getAbstractFileByPath(path);
		if (existing instanceof TFile) {
			await this.app.vault.delete(existing);
		} else if (await this.app.vault.adapter.exists(path)) {
			await this.app.vault.adapter.remove(path);
		}
	}

	private async ensureFolderExists(folderPath: string): Promise<void> {
		const parts = folderPath.split('/');
		let current = '';
		for (const part of parts) {
			current = current ? `${current}/${part}` : part;
			if (!(await this.app.vault.adapter.exists(current))) {
				await this.app.vault.adapter.mkdir(current);
			}
		}
	}

	private async fetchRemoteHead(
		owner: string,
		repo: string,
		branch: string,
		token: string,
	): Promise<{ commitSha: string; treeSha: string; blobs: Map<string, string> }> {
		const refData = await this.ghRequest<{ object: { sha: string } }>(
			'GET',
			`/repos/${owner}/${repo}/git/ref/heads/${encodeURIComponent(branch)}`,
			token,
		);
		const commitSha = refData.object.sha;

		const commitData = await this.ghRequest<{ tree: { sha: string } }>(
			'GET',
			`/repos/${owner}/${repo}/git/commits/${commitSha}`,
			token,
		);
		const treeSha = commitData.tree.sha;

		const treeData = await this.ghRequest<{ tree: GitTreeEntry[]; truncated?: boolean }>(
			'GET',
			`/repos/${owner}/${repo}/git/trees/${treeSha}?recursive=1`,
			token,
		);

		if (treeData.truncated) {
			this.showNotice('GitHub Sync: Repository tree was truncated by GitHub API.', 'WARNING');
		}

		const blobs = new Map<string, string>();
		for (const entry of treeData.tree) {
			if (entry.type === 'blob') {
				blobs.set(entry.path, entry.sha);
			}
		}

		return { commitSha, treeSha, blobs };
	}

	private async pullInternal(quietIfUpToDate: boolean): Promise<boolean> {
		const config = this.getConfig();
		if (!config) {
			return false;
		}

		const settings = this.getSettings();
		const state = settings.mobileSyncState;
		const matcher = await this.createIgnoreMatcher();

		const remote = await this.fetchRemoteHead(config.owner, config.repo, config.branch, config.token);
		if (remote.commitSha === state.lastSyncedCommitSha) {
			if (!quietIfUpToDate) {
				this.showNotice('GitHub Sync: up to date with remote.', 'INFO');
			}
			return true;
		}

		const localPaths = await this.listLocalPaths(matcher);
		const localShas = new Map<string, string>();
		for (const path of localPaths) {
			const data = await this.readLocalBinary(path);
			localShas.set(path, await computeGitBlobSha(data));
		}

		const conflictedFiles: string[] = [];
		const nextSyncedShas: Record<string, string> = { ...state.syncedFileShas };

		// Apply remote additions and updates
		for (const [path, remoteBlobSha] of remote.blobs.entries()) {
			if (matcher.isIgnored(path)) {
				continue;
			}

			const lastSha = state.syncedFileShas[path];
			const localSha = localShas.get(path);

			if (remoteBlobSha === lastSha) {
				continue;
			}

			if (localSha === remoteBlobSha) {
				nextSyncedShas[path] = remoteBlobSha;
				continue;
			}

			const canOverwriteLocal = localSha === undefined || localSha === lastSha;
			const blobData = await this.ghRequest<{ content: string; encoding: string }>(
				'GET',
				`/repos/${config.owner}/${config.repo}/git/blobs/${remoteBlobSha}`,
				config.token,
			);
			const remoteBuffer = base64ToArrayBuffer(blobData.content);

			if (canOverwriteLocal) {
				await this.writeLocalBinary(path, remoteBuffer);
				nextSyncedShas[path] = remoteBlobSha;
			} else {
				// Both local and remote changed differently
				if (isTextFile(path)) {
					const localText = new TextDecoder().decode(await this.readLocalBinary(path));
					const remoteText = new TextDecoder().decode(remoteBuffer);
					let merged: string;

					if (lastSha) {
						const baseBlobData = await this.ghRequest<{ content: string; encoding: string }>(
							'GET',
							`/repos/${config.owner}/${config.repo}/git/blobs/${lastSha}`,
							config.token,
						);
						const baseText = new TextDecoder().decode(base64ToArrayBuffer(baseBlobData.content));
						merged = mergeThreeWay(baseText, localText, remoteText);
					} else {
						merged = mergeTwoWay(localText, remoteText);
					}

					await this.writeLocalBinary(path, new TextEncoder().encode(merged).buffer);
					// Track remoteBlobSha as the synced baseline so pushInternal pushes the combined file if it differs from remote
					nextSyncedShas[path] = remoteBlobSha;
				} else {
					conflictedFiles.push(path);
					nextSyncedShas[path] = remoteBlobSha;
				}
			}
		}

		// Apply remote deletions (only if untouched locally)
		for (const [path, lastSha] of Object.entries(state.syncedFileShas)) {
			if (matcher.isIgnored(path)) {
				continue;
			}
			if (!remote.blobs.has(path)) {
				const localSha = localShas.get(path);
				if (localSha === lastSha) {
					await this.deleteLocalFile(path);
					delete nextSyncedShas[path];
				} else if (localSha === undefined) {
					delete nextSyncedShas[path];
				}
			}
		}

		state.lastSyncedCommitSha = remote.commitSha;
		state.syncedFileShas = nextSyncedShas;
		await this.saveSettings();

		if (conflictedFiles.length > 0) {
			const msg = `Merge conflicts in:\n\t${conflictedFiles.join('\n\t')}\nResolve them before pushing.`;
			this.showNotice(msg, 'WARNING', 10000);
			for (const c of conflictedFiles) {
				this.app.workspace.openLinkText('', c, true);
			}
			return false;
		}

		return true;
	}

	private async pushInternal(quietIfNoChanges = true): Promise<boolean> {
		const config = this.getConfig();
		if (!config) {
			return false;
		}

		const settings = this.getSettings();
		const state = settings.mobileSyncState;
		const matcher = await this.createIgnoreMatcher();

		const localPaths = await this.listLocalPaths(matcher);
		const localDataMap = new Map<string, { buffer: ArrayBuffer; sha: string }>();

		for (const path of localPaths) {
			const buffer = await this.readLocalBinary(path);
			const sha = await computeGitBlobSha(buffer);
			localDataMap.set(path, { buffer, sha });
		}

		const changedOrAdded: Array<{ path: string; buffer: ArrayBuffer; sha: string }> = [];
		for (const [path, info] of localDataMap.entries()) {
			if (state.syncedFileShas[path] !== info.sha) {
				changedOrAdded.push({ path, ...info });
			}
		}

		const deletedPaths: string[] = [];
		for (const path of Object.keys(state.syncedFileShas)) {
			if (!matcher.isIgnored(path) && !localDataMap.has(path)) {
				deletedPaths.push(path);
			}
		}

		if (changedOrAdded.length === 0 && deletedPaths.length === 0) {
			if (!quietIfNoChanges) {
				this.showNotice('GitHub Sync: nothing to push (up to date).', 'INFO');
			}
			return true;
		}

		const refData = await this.ghRequest<{ object: { sha: string } }>(
			'GET',
			`/repos/${config.owner}/${config.repo}/git/ref/heads/${encodeURIComponent(config.branch)}`,
			config.token,
		);
		let remoteCommitSha = refData.object.sha;

		if (remoteCommitSha !== state.lastSyncedCommitSha) {
			const pulledCleanly = await this.pullInternal(true);
			if (!pulledCleanly) {
				return false;
			}
			const refreshedRef = await this.ghRequest<{ object: { sha: string } }>(
				'GET',
				`/repos/${config.owner}/${config.repo}/git/ref/heads/${encodeURIComponent(config.branch)}`,
				config.token,
			);
			remoteCommitSha = refreshedRef.object.sha;
		}

		const commitData = await this.ghRequest<{ tree: { sha: string } }>(
			'GET',
			`/repos/${config.owner}/${config.repo}/git/commits/${remoteCommitSha}`,
			config.token,
		);
		const remoteTreeSha = commitData.tree.sha;

		const uploadResults = await Promise.all(
			changedOrAdded.map(async (item): Promise<GitTreeUpdateEntry> => {
				const createdBlob = await this.ghRequest<{ sha: string }>(
					'POST',
					`/repos/${config.owner}/${config.repo}/git/blobs`,
					config.token,
					{
						content: arrayBufferToBase64(item.buffer),
						encoding: 'base64',
					},
				);
				return {
					path: item.path,
					mode: '100644',
					type: 'blob',
					sha: createdBlob.sha,
				};
			}),
		);

		const treeEntries: GitTreeUpdateEntry[] = [...uploadResults];

		for (const path of deletedPaths) {
			treeEntries.push({
				path,
				mode: '100644',
				type: 'blob',
				sha: null,
			});
		}

		if (treeEntries.length > 0) {
			const createdTree = await this.ghRequest<{ sha: string }>(
				'POST',
				`/repos/${config.owner}/${config.repo}/git/trees`,
				config.token,
				{
					base_tree: remoteTreeSha,
					tree: treeEntries,
				},
			);

			const date = new Date();
			const msg = `iPhone ${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}:${date.getHours()}:${date.getMinutes()}:${date.getSeconds()}`;

			const createdCommit = await this.ghRequest<{ sha: string }>(
				'POST',
				`/repos/${config.owner}/${config.repo}/git/commits`,
				config.token,
				{
					message: msg,
					tree: createdTree.sha,
					parents: [remoteCommitSha],
				},
			);

			await this.ghRequest(
				'PATCH',
				`/repos/${config.owner}/${config.repo}/git/refs/heads/${encodeURIComponent(config.branch)}`,
				config.token,
				{
					sha: createdCommit.sha,
				},
			);

			state.lastSyncedCommitSha = createdCommit.sha;
		} else {
			state.lastSyncedCommitSha = remoteCommitSha;
		}

		const nextSyncedShas: Record<string, string> = {};
		for (const [path, info] of localDataMap.entries()) {
			nextSyncedShas[path] = info.sha;
		}
		state.syncedFileShas = nextSyncedShas;
		await this.saveSettings();

		return true;
	}

	async pull(quiet = true): Promise<void> {
		return this.runExclusive(async () => {
			try {
				const ok = await this.pullInternal(quiet);
				if (ok && !quiet) {
					this.showSyncSuccessNotice();
				}
			} catch (e) {
				this.showNotice(e, 'ERROR', 10000);
			}
		});
	}

	async push(quiet = true): Promise<void> {
		return this.runExclusive(async () => {
			try {
				const ok = await this.pushInternal(quiet);
				if (ok && !quiet) {
					this.showSyncSuccessNotice();
				}
			} catch (e) {
				this.showNotice(e, 'ERROR', 10000);
			}
		});
	}

	async syncNotes(): Promise<void> {
		return this.runExclusive(async () => {
			try {
				const pulled = await this.pullInternal(true);
				if (!pulled) {
					return;
				}
				const pushed = await this.pushInternal();
				if (pushed) {
					this.showSyncSuccessNotice();
				}
			} catch (e) {
				this.showNotice(e, 'ERROR', 10000);
			}
		});
	}

	async checkStatusOnStart(): Promise<void> {
		return this.runExclusive(async () => {
			try {
				const config = this.getConfig();
				if (!config) {
					return;
				}
				const remote = await this.fetchRemoteHead(config.owner, config.repo, config.branch, config.token);
				const state = this.getSettings().mobileSyncState;

				if (remote.commitSha !== state.lastSyncedCommitSha) {
					if (this.getSettings().isSyncOnLoad || this.getSettings().mobilePullOnLaunch) {
						await this.pullInternal(true);
						this.showSyncSuccessNotice();
					} else {
						this.showNotice('GitHub Sync: remote has new commits.\nTap the GitHub ribbon icon to sync.', 'WARNING');
					}
				} else {
					this.showNotice('GitHub Sync: up to date with remote.', 'INFO');
				}
			} catch (e) {
				// Ignore startup network errors (e.g. offline)
			}
		});
	}
}
