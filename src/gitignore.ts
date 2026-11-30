interface GitignoreRule {
	negated: boolean;
	dirOnly: boolean;
	anchored: boolean;
	regex: RegExp;
}

function globToRegexSource(glob: string): string {
	let result = '';
	let i = 0;
	while (i < glob.length) {
		const ch = glob[i];
		if (ch === '*') {
			if (glob[i + 1] === '*') {
				if (glob[i + 2] === '/') {
					result += '(?:.*/)?';
					i += 3;
					continue;
				}
				result += '.*';
				i += 2;
				continue;
			}
			result += '[^/]*';
			i += 1;
		} else if (ch === '?') {
			result += '[^/]';
			i += 1;
		} else if ('\\^$.|+()[]{}'.includes(ch)) {
			result += '\\' + ch;
			i += 1;
		} else {
			result += ch;
			i += 1;
		}
	}
	return result;
}

function parseGitignoreRule(rawLine: string): GitignoreRule | null {
	let line = rawLine.trim();
	if (!line || line.startsWith('#')) {
		return null;
	}

	let negated = false;
	if (line.startsWith('!')) {
		negated = true;
		line = line.slice(1);
	}

	if (!line) {
		return null;
	}

	const dirOnly = line.endsWith('/');
	if (dirOnly) {
		line = line.slice(0, -1);
	}

	const anchored = line.startsWith('/');
	if (anchored) {
		line = line.slice(1);
	}

	const hasSlash = line.includes('/');
	const patternSource = globToRegexSource(line);

	let regexStr: string;
	if (anchored || hasSlash) {
		regexStr = dirOnly
			? `^${patternSource}(?:/.*)?$`
			: `^${patternSource}(?:/.*)?$`;
	} else {
		regexStr = `^(?:.*/)?${patternSource}(?:/.*)?$`;
	}

	return {
		negated,
		dirOnly,
		anchored: anchored || hasSlash,
		regex: new RegExp(regexStr),
	};
}

export class IgnoreMatcher {
	private rules: GitignoreRule[];
	private syncObsidianFolder: boolean;

	constructor(gitignoreContent: string, syncObsidianFolder: boolean, respectGitignore: boolean) {
		this.syncObsidianFolder = syncObsidianFolder;
		this.rules = [];

		if (respectGitignore && gitignoreContent) {
			for (const line of gitignoreContent.split(/\r?\n/)) {
				const rule = parseGitignoreRule(line);
				if (rule) {
					this.rules.push(rule);
				}
			}
		}
	}

	isIgnored(vaultPath: string): boolean {
		const normalized = vaultPath.replace(/^\/+/, '');

		// Never sync .git metadata
		if (normalized === '.git' || normalized.startsWith('.git/')) {
			return true;
		}

		// Never sync our own plugin data.json (may contain GitHub PAT)
		if (normalized === '.obsidian/plugins/github-sync/data.json') {
			return true;
		}

		// Skip .obsidian/ unless explicitly enabled
		if (!this.syncObsidianFolder && (normalized === '.obsidian' || normalized.startsWith('.obsidian/'))) {
			return true;
		}

		let ignored = false;
		for (const rule of this.rules) {
			if (rule.regex.test(normalized)) {
				ignored = !rule.negated;
			}
		}
		return ignored;
	}
}
