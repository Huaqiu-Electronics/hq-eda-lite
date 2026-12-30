"use strict";

const MAX_ATTEMPTS = 50_000_000;
const DIRECT_SCAN_LIMIT = 32;
const MIN_TREE_REMAINING = 64;
const UNSET_KEY = Symbol("unsetKey");

function defaultKey(a) {
    return a.kind + ":" + a.id + (a.kind === "Copper" || a.kind === "Cutout" ? ":" + a.owner : "");
}

function triggerLimit(onLimit) {
    if (typeof onLimit === "function") {
        onLimit();
    }
    throw new Error("DRC 候选对象对超过上限，请缩小间距或拆分规则");
}

function nextPow2(v) {
    let p = 1;
    while (p < v) p <<= 1;
    return p;
}

// Smallest k in [0, numSplits] such that !(v > splits[k]) i.e. v <= splits[k] (or numSplits if v > all splits).
// Splits are strictly increasing finite numbers.
function bucketOf(splits, numSplits, v) {
    let lo = 0;
    let hi = numSplits;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (v > splits[mid]) {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    return lo;
}

// Exact IEEE-754-safe lower bucket for query aMinY with padding pad:
// smallest k in [0, numSplits] such that !(splits[k] + pad < aMinY).
// Any item whose maxY is in bucket < qLo satisfies maxY <= splits[qLo - 1], so
// maxY + pad <= splits[qLo - 1] + pad < aMinY, hence strictly separated in Y.
function lowerBucket(splits, numSplits, aMinY, pad) {
    let lo = 0;
    let hi = numSplits;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (splits[mid] + pad < aMinY) {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    return lo;
}

function insertionSortInt32(arr, len) {
    for (let i = 1; i < len; i++) {
        const v = arr[i];
        let j = i - 1;
        while (j >= 0 && arr[j] > v) {
            arr[j + 1] = arr[j];
            j--;
        }
        arr[j + 1] = v;
    }
}

function* directScanAll(ordered, pad, keyFn, onLimit, keyCache, getKey) {
    const n = ordered.length;
    let attempts = 0;
    for (let i = 0; i < n; i++) {
        const a = ordered[i];
        const xMax = a.maxX + pad;
        const aMinY = a.minY;
        const yMax = a.maxY + pad;
        let aKey = UNSET_KEY;
        for (let j = i + 1; j < n; j++) {
            const b = ordered[j];
            if (b.minX > xMax) break;
            if (++attempts > MAX_ATTEMPTS) triggerLimit(onLimit);
            if (b.minY > yMax || aMinY > b.maxY + pad) continue;
            if (aKey === UNSET_KEY) aKey = getKey(i);
            if (aKey !== getKey(j)) {
                yield [a, b];
            }
        }
    }
}

/**
 * Exact spatial-index drop-in for report.js pairs().
 *
 * @param {Array<object>} items
 * @param {number} pad  Padding in DBU (already scaled by MM)
 * @param {(item: object) => string} [key]  Deduplication key function
 * @param {() => never} [onLimit]  Called (expected to throw) when candidate attempts exceed limit
 */
function* sweep(items, pad, key, onLimit) {
    const n = items.length;
    if (n < 2) return;

    const keyFn = typeof key === "function" ? key : defaultKey;
    const ordered = [...items].sort((a, b) => a.minX - b.minX);
    const keyCache = new Array(n).fill(UNSET_KEY);
    const getKey = (idx) => {
        let k = keyCache[idx];
        if (k === UNSET_KEY) {
            k = keyFn(ordered[idx]);
            keyCache[idx] = k;
        }
        return k;
    };

    if (n <= DIRECT_SCAN_LIMIT + 1 || !(pad >= 0)) {
        yield* directScanAll(ordered, pad, keyFn, onLimit, keyCache, getKey);
        return;
    }

    const minX = new Float64Array(n);
    const maxX = new Float64Array(n);
    const minY = new Float64Array(n);
    const maxY = new Float64Array(n);

    for (let i = 0; i < n; i++) {
        const it = ordered[i];
        const x0 = it.minX;
        const x1 = it.maxX;
        const y0 = it.minY;
        const y1 = it.maxY;
        if (
            !Number.isFinite(x0) ||
            !Number.isFinite(x1) ||
            !Number.isFinite(y0) ||
            !Number.isFinite(y1) ||
            y0 > y1
        ) {
            yield* directScanAll(ordered, pad, keyFn, onLimit, keyCache, getKey);
            return;
        }
        minX[i] = x0;
        maxX[i] = x1;
        minY[i] = y0;
        maxY[i] = y1;
    }

    let attempts = 0;
    let treeBuilt = false;
    let treeUseless = false;
    let splits = null;
    let numSplits = 0;
    let numBuckets = 0;
    let base = 0;
    let activeLevels = 0;
    let nodeHead = null;
    let nodeEnd = null;
    let nodeItems = null;
    let stamp = null;
    let matches = null;
    let matchesCap = 0;

    for (let i = 0; i < n - 1; i++) {
        const a = ordered[i];
        const xMax = maxX[i] + pad;
        const aMinY = minY[i];
        const yMax = maxY[i] + pad;

        // Direct-scan fast path when few X-overlapping candidates remain or tree cannot prune.
        if (treeUseless || i + DIRECT_SCAN_LIMIT >= n || minX[i + DIRECT_SCAN_LIMIT] > xMax) {
            let aKey = UNSET_KEY;
            for (let j = i + 1; j < n; j++) {
                if (minX[j] > xMax) break;
                if (++attempts > MAX_ATTEMPTS) triggerLimit(onLimit);
                if (minY[j] > yMax || aMinY > maxY[j] + pad) continue;
                if (aKey === UNSET_KEY) aKey = getKey(i);
                if (aKey !== getKey(j)) {
                    yield [a, ordered[j]];
                }
            }
            continue;
        }

        // Lazy CSR Y-interval binary tree construction.
        if (!treeBuilt) {
            const start = i + 1;
            const rem = n - start;

            // Quick 16-sample wide-Y check: skip building tree on items that overlap almost everything in Y.
            let wideHits = 0;
            const probeCount = 16;
            const remStep = rem / probeCount;
            for (let p = 0; p < probeCount; p++) {
                const idx = start + ((p * remStep) | 0);
                if (!(minY[idx] > yMax || aMinY > maxY[idx] + pad)) {
                    wideHits++;
                }
            }
            if (wideHits >= 12 || rem < MIN_TREE_REMAINING) {
                let aKey = UNSET_KEY;
                for (let j = start; j < n; j++) {
                    if (minX[j] > xMax) break;
                    if (++attempts > MAX_ATTEMPTS) triggerLimit(onLimit);
                    if (minY[j] > yMax || aMinY > maxY[j] + pad) continue;
                    if (aKey === UNSET_KEY) aKey = getKey(i);
                    if (aKey !== getKey(j)) {
                        yield [a, ordered[j]];
                    }
                }
                continue;
            }

            // Target bucket count: power of 2 near rem / 8, clamped to [8, 4096].
            let targetB = 8;
            const desiredB = Math.min(4096, Math.max(8, rem >>> 3));
            while (targetB < desiredB) targetB <<= 1;
            if (targetB > 4096) targetB = 4096;

            const m = Math.min(rem, Math.max(targetB * 2, 1024));
            const samples = new Float64Array(m * 2);
            if (m === rem) {
                for (let p = 0; p < m; p++) {
                    const idx = start + p;
                    samples[p * 2] = minY[idx];
                    samples[p * 2 + 1] = maxY[idx];
                }
            } else {
                const stride = (rem - 1) / (m - 1);
                for (let p = 0; p < m; p++) {
                    const idx = start + Math.round(p * stride);
                    samples[p * 2] = minY[idx];
                    samples[p * 2 + 1] = maxY[idx];
                }
            }
            samples.sort();

            const sLen = samples.length;
            if (samples[0] === samples[sLen - 1]) {
                treeUseless = true;
                let aKey = UNSET_KEY;
                for (let j = start; j < n; j++) {
                    if (minX[j] > xMax) break;
                    if (++attempts > MAX_ATTEMPTS) triggerLimit(onLimit);
                    if (minY[j] > yMax || aMinY > maxY[j] + pad) continue;
                    if (aKey === UNSET_KEY) aKey = getKey(i);
                    if (aKey !== getKey(j)) {
                        yield [a, ordered[j]];
                    }
                }
                continue;
            }

            // Extract strictly increasing quantile splitters (deduplicated).
            const rawSplits = new Float64Array(targetB - 1);
            let sc = 0;
            for (let b = 1; b < targetB; b++) {
                const v = samples[Math.floor((b * sLen) / targetB)];
                if (sc === 0 || v > rawSplits[sc - 1]) {
                    rawSplits[sc++] = v;
                }
            }
            if (sc === 0) {
                treeUseless = true;
                let aKey = UNSET_KEY;
                for (let j = start; j < n; j++) {
                    if (minX[j] > xMax) break;
                    if (++attempts > MAX_ATTEMPTS) triggerLimit(onLimit);
                    if (minY[j] > yMax || aMinY > maxY[j] + pad) continue;
                    if (aKey === UNSET_KEY) aKey = getKey(i);
                    if (aKey !== getKey(j)) {
                        yield [a, ordered[j]];
                    }
                }
                continue;
            }

            splits = rawSplits.subarray(0, sc);
            numSplits = sc;
            numBuckets = sc + 1;
            base = nextPow2(numBuckets);
            const totalNodes = base * 2;
            const counts = new Int32Array(totalNodes);
            const bLoArr = new Int16Array(rem);
            const bHiArr = new Int16Array(rem);
            activeLevels = 0;

            // Pass 1: compute node counts. Each interval is placed in at most 2 nodes at level s.
            let totalEntries = 0;
            for (let j = start; j < n; j++) {
                const bLo = bucketOf(splits, numSplits, minY[j]);
                const bHi = bucketOf(splits, numSplits, maxY[j]);
                const off = j - start;
                bLoArr[off] = bLo;
                bHiArr[off] = bHi;
                const w = bHi - bLo + 1;
                const s = w <= 1 ? 0 : 32 - Math.clz32(w - 1);
                activeLevels |= 1 << s;
                const n1 = (base + bLo) >>> s;
                const n2 = (base + bHi) >>> s;
                counts[n1]++;
                totalEntries++;
                if (n2 !== n1) {
                    counts[n2]++;
                    totalEntries++;
                }
            }

            // Build CSR offsets.
            nodeHead = new Int32Array(totalNodes);
            nodeEnd = new Int32Array(totalNodes);
            let cursor = 0;
            for (let node = 1; node < totalNodes; node++) {
                nodeHead[node] = cursor;
                cursor += counts[node];
                nodeEnd[node] = cursor;
            }

            // Pass 2: fill nodeItems in ascending j order (preserving non-decreasing minX[j]).
            nodeItems = new Int32Array(totalEntries);
            const writePos = nodeHead.slice();
            for (let j = start; j < n; j++) {
                const off = j - start;
                const bLo = bLoArr[off];
                const bHi = bHiArr[off];
                const w = bHi - bLo + 1;
                const s = w <= 1 ? 0 : 32 - Math.clz32(w - 1);
                const n1 = (base + bLo) >>> s;
                const n2 = (base + bHi) >>> s;
                nodeItems[writePos[n1]++] = j;
                if (n2 !== n1) {
                    nodeItems[writePos[n2]++] = j;
                }
            }

            stamp = new Int32Array(n).fill(-1);
            matchesCap = Math.min(n, 256);
            matches = new Int32Array(matchesCap);
            treeBuilt = true;
        }

        // Exact IEEE-754-safe bucket range for item i.
        const qLo = lowerBucket(splits, numSplits, aMinY, pad);
        const qHi = bucketOf(splits, numSplits, yMax);
        if (qLo > qHi) continue;

        // If query spans at least half the buckets (e.g. giant copper pour / huge pad), scan directly.
        if (qHi - qLo + 1 >= (numBuckets >>> 1)) {
            let aKey = UNSET_KEY;
            for (let j = i + 1; j < n; j++) {
                if (minX[j] > xMax) break;
                if (++attempts > MAX_ATTEMPTS) triggerLimit(onLimit);
                if (minY[j] > yMax || aMinY > maxY[j] + pad) continue;
                if (aKey === UNSET_KEY) aKey = getKey(i);
                if (aKey !== getKey(j)) {
                    yield [a, ordered[j]];
                }
            }
            continue;
        }

        let matchCount = 0;
        let lastJ = -1;
        let needsSort = false;
        let aKey = UNSET_KEY;

        let mask = activeLevels;
        while (mask !== 0) {
            const lsb = mask & -mask;
            const s = 31 - Math.clz32(lsb);
            mask ^= lsb;

            const nStart = (base + qLo) >>> s;
            const nStop = (base + qHi) >>> s;
            for (let node = nStart; node <= nStop; node++) {
                const end = nodeEnd[node];
                let h = nodeHead[node];
                while (h < end && nodeItems[h] <= i) h++;
                nodeHead[node] = h;

                for (let k = h; k < end; k++) {
                    const j = nodeItems[k];
                    if (minX[j] > xMax) break;
                    if (stamp[j] === i) continue;
                    stamp[j] = i;
                    if (++attempts > MAX_ATTEMPTS) triggerLimit(onLimit);
                    if (minY[j] > yMax || aMinY > maxY[j] + pad) continue;
                    if (aKey === UNSET_KEY) aKey = getKey(i);
                    if (aKey !== getKey(j)) {
                        if (matchCount === matchesCap) {
                            const nextCap = matchesCap << 1;
                            const next = new Int32Array(nextCap);
                            next.set(matches);
                            matches = next;
                            matchesCap = nextCap;
                        }
                        matches[matchCount++] = j;
                        if (j < lastJ) needsSort = true;
                        lastJ = j;
                    }
                }
            }
        }

        if (matchCount > 0) {
            if (needsSort) {
                if (matchCount <= 32) {
                    insertionSortInt32(matches, matchCount);
                } else {
                    matches.subarray(0, matchCount).sort();
                }
            }
            for (let m = 0; m < matchCount; m++) {
                yield [a, ordered[matches[m]]];
            }
        }
    }
}

module.exports = { sweep };
