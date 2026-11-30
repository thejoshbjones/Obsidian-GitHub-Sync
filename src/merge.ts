/**
 * Line-based 2-way and 3-way text merge utilities.
 * Combines local and remote edits into a single file without conflict markers.
 */

function splitLines(text: string): string[] {
	if (text === '') {
		return [];
	}
	return text.replace(/\r\n/g, '\n').split('\n');
}

/**
 * Computes Longest Common Subsequence index pairs between two line arrays.
 * Falls back to a greedy matching if the file is extremely large to keep mobile memory bounded.
 */
function computeLcsPairs(a: string[], b: string[]): Array<[number, number]> {
	const m = a.length;
	const n = b.length;

	// Guard against huge DP tables on mobile (e.g. > 4000 x 4000 lines)
	if (m * n > 16_000_000) {
		const pairs: Array<[number, number]> = [];
		let jStart = 0;
		for (let i = 0; i < m; i++) {
			for (let j = jStart; j < n; j++) {
				if (a[i] === b[j]) {
					pairs.push([i, j]);
					jStart = j + 1;
					break;
				}
			}
		}
		return pairs;
	}

	const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
	for (let i = m - 1; i >= 0; i--) {
		const row = dp[i];
		const nextRow = dp[i + 1];
		for (let j = n - 1; j >= 0; j--) {
			if (a[i] === b[j]) {
				row[j] = nextRow[j + 1] + 1;
			} else {
				row[j] = nextRow[j] >= row[j + 1] ? nextRow[j] : row[j + 1];
			}
		}
	}

	const pairs: Array<[number, number]> = [];
	let i = 0;
	let j = 0;
	while (i < m && j < n) {
		if (a[i] === b[j]) {
			pairs.push([i, j]);
			i++;
			j++;
		} else if (dp[i + 1][j] >= dp[i][j + 1]) {
			i++;
		} else {
			j++;
		}
	}
	return pairs;
}

/**
 * 2-way merge used when there is no common base commit (e.g. first sync).
 * Preserves shared lines once and combines additions from both local and remote.
 */
export function mergeTwoWay(localText: string, remoteText: string): string {
	const local = splitLines(localText);
	const remote = splitLines(remoteText);
	const pairs = computeLcsPairs(local, remote);

	const out: string[] = [];
	let li = 0;
	let ri = 0;

	for (const [matchL, matchR] of pairs) {
		while (ri < matchR) {
			out.push(remote[ri++]);
		}
		while (li < matchL) {
			out.push(local[li++]);
		}
		out.push(remote[matchR]);
		li = matchL + 1;
		ri = matchR + 1;
	}

	while (ri < remote.length) {
		out.push(remote[ri++]);
	}
	while (li < local.length) {
		out.push(local[li++]);
	}

	return out.join('\n');
}

interface EditRegion {
	baseStart: number;
	baseEnd: number;
	lines: string[];
}

function diffRegions(base: string[], target: string[]): EditRegion[] {
	const pairs = computeLcsPairs(base, target);
	const regions: EditRegion[] = [];

	let bi = 0;
	let ti = 0;
	for (const [mb, mt] of pairs) {
		if (bi < mb || ti < mt) {
			regions.push({
				baseStart: bi,
				baseEnd: mb,
				lines: target.slice(ti, mt),
			});
		}
		bi = mb + 1;
		ti = mt + 1;
	}

	if (bi < base.length || ti < target.length) {
		regions.push({
			baseStart: bi,
			baseEnd: base.length,
			lines: target.slice(ti),
		});
	}

	return regions;
}

function linesEqual(a: string[], b: string[]): boolean {
	if (a.length !== b.length) {
		return false;
	}
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) {
			return false;
		}
	}
	return true;
}

/**
 * 3-way merge using a common base version.
 * Applies non-overlapping edits from both sides and combines overlapping edits cleanly.
 */
export function mergeThreeWay(baseText: string, localText: string, remoteText: string): string {
	const base = splitLines(baseText);
	const local = splitLines(localText);
	const remote = splitLines(remoteText);

	const localRegions = diffRegions(base, local);
	const remoteRegions = diffRegions(base, remote);

	const out: string[] = [];
	let basePos = 0;
	let li = 0;
	let ri = 0;

	while (li < localRegions.length || ri < remoteRegions.length) {
		const lReg = localRegions[li];
		const rReg = remoteRegions[ri];

		if (lReg && (!rReg || lReg.baseEnd < rReg.baseStart || (lReg.baseEnd === rReg.baseStart && lReg.baseStart < rReg.baseStart))) {
			// Local-only edit before next remote edit
			while (basePos < lReg.baseStart) {
				out.push(base[basePos++]);
			}
			out.push(...lReg.lines);
			basePos = lReg.baseEnd;
			li++;
		} else if (rReg && (!lReg || rReg.baseEnd < lReg.baseStart || (rReg.baseEnd === lReg.baseStart && rReg.baseStart < lReg.baseStart))) {
			// Remote-only edit before next local edit
			while (basePos < rReg.baseStart) {
				out.push(base[basePos++]);
			}
			out.push(...rReg.lines);
			basePos = rReg.baseEnd;
			ri++;
		} else if (lReg && rReg) {
			// Overlapping edits: collect all overlapping regions from both sides
			const chunkStart = Math.min(lReg.baseStart, rReg.baseStart);
			let chunkEnd = Math.max(lReg.baseEnd, rReg.baseEnd);

			const lStartIdx = li;
			const rStartIdx = ri;
			li++;
			ri++;

			let expanded = true;
			while (expanded) {
				expanded = false;
				while (li < localRegions.length && localRegions[li].baseStart <= chunkEnd) {
					chunkEnd = Math.max(chunkEnd, localRegions[li].baseEnd);
					li++;
					expanded = true;
				}
				while (ri < remoteRegions.length && remoteRegions[ri].baseStart <= chunkEnd) {
					chunkEnd = Math.max(chunkEnd, remoteRegions[ri].baseEnd);
					ri++;
					expanded = true;
				}
			}

			while (basePos < chunkStart) {
				out.push(base[basePos++]);
			}

			const lSlice = reconstructChunk(base, chunkStart, chunkEnd, localRegions.slice(lStartIdx, li));
			const rSlice = reconstructChunk(base, chunkStart, chunkEnd, remoteRegions.slice(rStartIdx, ri));

			if (linesEqual(lSlice, rSlice)) {
				out.push(...rSlice);
			} else {
				const combined = mergeTwoWay(lSlice.join('\n'), rSlice.join('\n'));
				if (combined !== '') {
					out.push(...combined.split('\n'));
				}
			}

			basePos = chunkEnd;
		}
	}

	while (basePos < base.length) {
		out.push(base[basePos++]);
	}

	return out.join('\n');
}

function reconstructChunk(
	base: string[],
	chunkStart: number,
	chunkEnd: number,
	regions: EditRegion[],
): string[] {
	const out: string[] = [];
	let pos = chunkStart;
	for (const reg of regions) {
		while (pos < reg.baseStart) {
			out.push(base[pos++]);
		}
		out.push(...reg.lines);
		pos = reg.baseEnd;
	}
	while (pos < chunkEnd) {
		out.push(base[pos++]);
	}
	return out;
}
