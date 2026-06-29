import { ToC, DiscAddress, ModeFlag } from 'netmd-tocmanip';
import { sanitizeHalfWidthTitle } from 'netmd-js/dist/utils';

/**
 * Frame-accurate track division by direct U-TOC manipulation.
 *
 * Background: a NetMD device has no "divide track" command. A deck's jog-dial
 * track-mark is itself a U-TOC edit. So to split a single Disc-At-Once recording
 * into gapless tracks we edit the fragment table directly, exactly as NetMD
 * Wizard's "SP DAO" mode does on the device side.
 *
 * Two units, equal only in SP-stereo:
 *   - audio frame    = 11.61 ms = 512 SP samples/ch  (86.13/s)
 *   - physical group = the U-TOC addressable unit     (176 per cluster, fixed geometry)
 *
 * The U-TOC DiscAddress is PHYSICAL, so address<->physicalGroup is codec-independent.
 * What scales with the codec is how many audio frames ride in one physical group
 * (SP-stereo 1, SP-mono 2, LP2 2, LP4 4 - MDLP doubles/quadruples record time).
 *
 * netmd-tocmanip's own discAddressToLogical/logicalToDiscAddress are sector-granular
 * (they force group=0), so they cannot express ~11.6 ms boundaries. The conversion
 * below is sound-group accurate and was reverse-derived from, and validated lossless
 * against, real SP-stereo TOC addresses (even sectors carry groups 0-5, odd 6-10).
 */

export const SAMPLES_PER_FRAME = 512;
export const SAMPLE_RATE = 44100;
export const FRAMES_PER_SECOND = SAMPLE_RATE / SAMPLES_PER_FRAME; // 86.1328125
export const GROUPS_PER_PAIR = 11; // 11 sound groups span 2 sectors (SP stereo)
export const SECTORS_PER_CLUSTER = 32;
export const GROUPS_PER_CLUSTER = (SECTORS_PER_CLUSTER / 2) * GROUPS_PER_PAIR; // 176

export type Codec = 'SP_STEREO' | 'SP_MONO' | 'LP2' | 'LP4';

const FRAMES_PER_GROUP: Record<Codec, number> = { SP_STEREO: 1, SP_MONO: 2, LP2: 2, LP4: 4 };

/** Classify a fragment mode exactly as the factory UI does (F_STEREO & F_SP_MODE bits). */
export function codecOfMode(mode: number): Codec {
    const stereo = (mode & ModeFlag.F_STEREO) !== 0;
    const sp = (mode & ModeFlag.F_SP_MODE) !== 0;
    if (sp && stereo) return 'SP_STEREO';
    if (sp && !stereo) return 'SP_MONO';
    if (!sp && stereo) return 'LP2';
    return 'LP4';
}

export function framesPerGroup(mode: number): number {
    return FRAMES_PER_GROUP[codecOfMode(mode)];
}

export function msPerPhysicalGroup(mode: number): number {
    return (framesPerGroup(mode) * SAMPLES_PER_FRAME) / SAMPLE_RATE * 1000;
}

// ---- physical (codec-independent) address arithmetic ----------------------

/** (cluster, sector, group) -> absolute physical sound-group index. */
export function addressToPhysicalGroup(a: DiscAddress): number {
    return a.cluster * GROUPS_PER_CLUSTER + Math.floor(a.sector / 2) * GROUPS_PER_PAIR + a.group;
}

/** absolute physical sound-group index -> (cluster, sector, group). */
export function physicalGroupToAddress(pg: number): DiscAddress {
    const cluster = Math.floor(pg / GROUPS_PER_CLUSTER);
    const rem = pg % GROUPS_PER_CLUSTER;
    const pair = Math.floor(rem / GROUPS_PER_PAIR);
    const group = rem % GROUPS_PER_PAIR; // 0..10
    return { cluster, sector: pair * 2 + (group <= 5 ? 0 : 1), group };
}

// ---- codec-aware time conversion ------------------------------------------

/** Seconds from track start -> physical-group offset (auto-snaps to a legal boundary). */
export function secondsToPhysicalGroups(seconds: number, mode: number): number {
    return Math.round((seconds * FRAMES_PER_SECOND) / framesPerGroup(mode));
}

export function physicalGroupsToSeconds(groups: number, mode: number): number {
    return (groups * framesPerGroup(mode)) / FRAMES_PER_SECOND;
}

// ---- free-slot management -------------------------------------------------

function allocFragmentSlot(toc: ToC): number {
    const slot = toc.nextFreeTrackSlot;
    if (!slot) throw new Error('U-TOC has no free fragment slots left');
    toc.nextFreeTrackSlot = toc.trackFragmentList[slot].link;
    return slot;
}

/** Count available fragment slots without consuming any (capacity preview). */
export function countFreeFragmentSlots(toc: ToC): number {
    let slot = toc.nextFreeTrackSlot;
    let n = 0;
    while (slot !== 0 && n < 256) {
        n++;
        slot = toc.trackFragmentList[slot].link;
    }
    return n;
}

// ---- the divide itself ----------------------------------------------------

/**
 * Split `trackNumber` (1-based) at the given offsets, measured in physical sound
 * groups from the start of that track. Offsets must be ascending and strictly
 * interior (0 < offset < trackLength). MUTATES `toc` in place and returns it.
 */
export function divideTrackAtPhysicalGroups(toc: ToC, trackNumber: number, offsetsGroups: number[]): ToC {
    if (trackNumber < 1 || trackNumber > toc.nTracks) throw new Error(`No track ${trackNumber}`);
    const headFrag = toc.trackMap[trackNumber];
    if (toc.trackFragmentList[headFrag].link !== 0) {
        throw new Error('Selected track spans multiple fragments; only continuous single-fragment tracks can be divided.');
    }

    const frag = toc.trackFragmentList[headFrag];
    const mode = frag.mode;
    const startPG = addressToPhysicalGroup(frag.start);
    const endPG = addressToPhysicalGroup(frag.end); // inclusive
    const lengthPG = endPG - startPG + 1;

    const sorted = [...offsetsGroups].sort((a, b) => a - b);
    for (let i = 0; i < sorted.length; i++) {
        if (sorted[i] <= 0 || sorted[i] >= lengthPG) throw new Error(`Split offset ${sorted[i]} out of range (1..${lengthPG - 1})`);
        if (i > 0 && sorted[i] === sorted[i - 1]) throw new Error('Duplicate split offset');
    }
    const added = sorted.length;
    if (added === 0) throw new Error('No split points');
    if (toc.nTracks + added > 255) throw new Error('Would exceed the 255-track limit');
    if (countFreeFragmentSlots(toc) < added) throw new Error('Not enough free U-TOC fragment slots for this many splits');

    const bounds = sorted.map((o) => startPG + o); // absolute start of each new piece

    // Piece 1 reuses the original fragment slot; just shorten its end.
    frag.end = physicalGroupToAddress(bounds[0] - 1);

    // Allocate + fill fragments for pieces 2..N.
    const newSlots: number[] = [];
    for (let i = 0; i < added; i++) {
        const pieceStart = bounds[i];
        const pieceEnd = (i + 1 < added ? bounds[i + 1] : endPG + 1) - 1;
        const slot = allocFragmentSlot(toc);
        toc.trackFragmentList[slot] = {
            start: physicalGroupToAddress(pieceStart),
            end: physicalGroupToAddress(pieceEnd),
            mode,
            link: 0,
        };
        newSlots.push(slot);
    }

    // Shift the four track-number-indexed maps up, inserting after trackNumber.
    // trackMap[0] (free-space head) is intentionally left untouched.
    for (const map of [toc.trackMap, toc.titleMap, toc.timestampMap, toc.fullWidthTitleMap]) {
        for (let t = toc.nTracks; t > trackNumber; t--) map[t + added] = map[t];
        for (let i = 0; i < added; i++) map[trackNumber + 1 + i] = 0; // new tracks: no title/timestamp
    }
    for (let i = 0; i < added; i++) toc.trackMap[trackNumber + 1 + i] = newSlots[i];

    toc.nTracks += added;
    toc.discNonEmpty = 1;
    return toc;
}

// ---- planning / preview (pure, non-mutating) ------------------------------

export type SplitInputKind = 'lengths' | 'cumulative';
export type DivideMethod = 'absolute' | 'proportional';

export interface PiecePlan {
    startGroup: number;
    endGroup: number;
    start: DiscAddress;
    end: DiscAddress;
    durationSec: number;
    title?: string;
}

export interface DivisionPlan {
    codec: Codec;
    trackStartGroup: number;
    trackEndGroup: number;
    lengthGroups: number;
    trackDurationSec: number;
    /** Interior boundary offsets, in physical groups from track start, ascending. */
    offsetsGroups: number[];
    pieces: PiecePlan[];
    warnings: string[];
}

export interface PlanOptions {
    /** Times in seconds: either per-track lengths or cumulative split positions. */
    valuesSec: number[];
    kind: SplitInputKind;
    method: DivideMethod;
    /** Optional per-piece titles (in order) to preview and budget-check. */
    titles?: (string | undefined)[];
    /** Optional disc title to preview and budget-check. */
    discTitle?: string;
}

/**
 * Compute (without mutating) how a track would be divided. Returns the interior
 * offsets to feed `divideTrackAtPhysicalGroups`, a per-piece preview that matches
 * exactly what apply will produce, and any warnings. Throws on hard errors.
 */
export function planDivision(toc: ToC, trackNumber: number, opts: PlanOptions): DivisionPlan {
    const { valuesSec, kind, method } = opts;
    if (trackNumber < 1 || trackNumber > toc.nTracks) throw new Error(`No track ${trackNumber}`);
    const frag = toc.trackFragmentList[toc.trackMap[trackNumber]];
    if (!frag) throw new Error(`Track ${trackNumber} not found in TOC`);
    if (frag.link !== 0) {
        throw new Error('Selected track spans multiple fragments; only continuous single-fragment tracks can be divided.');
    }
    if (valuesSec.length === 0) throw new Error('No split points provided');
    if (valuesSec.some((v) => v < 0 || !isFinite(v))) throw new Error('Times must be non-negative numbers');

    const mode = frag.mode;
    const codec = codecOfMode(mode);
    const trackStartGroup = addressToPhysicalGroup(frag.start);
    const trackEndGroup = addressToPhysicalGroup(frag.end);
    const lengthGroups = trackEndGroup - trackStartGroup + 1;
    const trackDurationSec = physicalGroupsToSeconds(lengthGroups, mode);
    const warnings: string[] = [];

    let offsetsGroups: number[];

    if (method === 'proportional') {
        // Derive per-piece lengths (seconds), then scale to fill the recording exactly.
        let pieceLensSec: number[];
        if (kind === 'lengths') {
            pieceLensSec = valuesSec.slice();
        } else {
            const sortedPos = [...new Set(valuesSec)].sort((a, b) => a - b);
            pieceLensSec = [];
            let prev = 0;
            for (const v of sortedPos) {
                pieceLensSec.push(v - prev);
                prev = v;
            }
            pieceLensSec.push(trackDurationSec - prev);
        }
        if (pieceLensSec.length < 2) throw new Error('Need at least one split (two resulting tracks)');
        if (pieceLensSec.some((l) => l <= 0)) throw new Error('Each resulting track must have positive length (check ordering/values)');

        const totalSec = pieceLensSec.reduce((a, b) => a + b, 0);
        const lensGroups = pieceLensSec.map((l) => Math.round((l / totalSec) * lengthGroups));
        // Absorb rounding drift into the last piece so the sum is exact.
        lensGroups[lensGroups.length - 1] += lengthGroups - lensGroups.reduce((a, b) => a + b, 0);
        if (lensGroups.some((g) => g <= 0)) throw new Error('A resulting track rounds to zero length; splits are too close together');
        if (Math.abs(totalSec - trackDurationSec) / trackDurationSec > 0.02) {
            warnings.push(
                `Sum of track lengths (${totalSec.toFixed(1)}s) differs from the recorded track (${trackDurationSec.toFixed(1)}s) by >2%; proportional fit applied.`
            );
        }
        offsetsGroups = [];
        let acc = 0;
        for (let i = 0; i < lensGroups.length - 1; i++) {
            acc += lensGroups[i];
            offsetsGroups.push(acc);
        }
    } else {
        // absolute: interior boundaries placed at their literal positions.
        let cumulativeSec: number[];
        if (kind === 'cumulative') {
            cumulativeSec = [...new Set(valuesSec)].sort((a, b) => a - b);
        } else {
            cumulativeSec = [];
            let acc = 0;
            for (const v of valuesSec) {
                acc += v;
                cumulativeSec.push(acc);
            }
            cumulativeSec.pop(); // final boundary = end of recording, not an interior split
        }
        if (cumulativeSec.length === 0) throw new Error('Need at least one interior split point');
        offsetsGroups = cumulativeSec.map((s) => secondsToPhysicalGroups(s, mode));
        for (let i = 0; i < offsetsGroups.length; i++) {
            if (offsetsGroups[i] <= 0 || offsetsGroups[i] >= lengthGroups) {
                throw new Error(
                    `Split at ${cumulativeSec[i].toFixed(2)}s is outside the track (length ${trackDurationSec.toFixed(2)}s)`
                );
            }
            if (i > 0 && offsetsGroups[i] <= offsetsGroups[i - 1]) {
                throw new Error('Split points are not strictly increasing (two land on the same sound group)');
            }
        }
    }

    if (toc.nTracks + offsetsGroups.length > 255) throw new Error('Would exceed the 255-track limit');
    const freeSlots = countFreeFragmentSlots(toc);
    if (offsetsGroups.length > freeSlots) {
        warnings.push(`Needs ${offsetsGroups.length} free fragment slots but only ${freeSlots} are available.`);
    }

    // Build the per-piece preview from offsetsGroups (identical layout to apply()).
    const pieces: PiecePlan[] = [];
    const bounds = offsetsGroups.map((o) => trackStartGroup + o);
    let cursor = trackStartGroup;
    for (let i = 0; i <= offsetsGroups.length; i++) {
        const startGroup = cursor;
        const endGroup = (i < offsetsGroups.length ? bounds[i] : trackEndGroup + 1) - 1;
        pieces.push({
            startGroup,
            endGroup,
            start: physicalGroupToAddress(startGroup),
            end: physicalGroupToAddress(endGroup),
            durationSec: physicalGroupsToSeconds(endGroup - startGroup + 1, mode),
            title: opts.titles?.[i],
        });
        cursor = endGroup + 1;
    }

    // Title-space budget (conservative: doesn't credit cells freed by re-titling).
    if (opts.discTitle || opts.titles?.some(Boolean)) {
        let cellsNeeded = opts.discTitle ? titleCellCount(opts.discTitle) : 0;
        for (const piece of pieces) if (piece.title) cellsNeeded += titleCellCount(piece.title);
        const freeCells = countFreeTitleCells(toc);
        if (cellsNeeded > freeCells) {
            warnings.push(`Titles need ${cellsNeeded} title cells but only ${freeCells} are free; some titles may not fit.`);
        }
    }

    return { codec, trackStartGroup, trackEndGroup, lengthGroups, trackDurationSec, offsetsGroups, pieces, warnings };
}

// ---- title writing (half-width) -------------------------------------------
// Half-width titles are stored as a linked list of 7-byte cells (TitleCell),
// indexed by titleMap[trackNumber] (track 0 = disc title). netmd-tocmanip reads
// them as ASCII/UTF-8, so we write byte-per-char (ASCII), mapping the half-width
// katakana block where it appears; everything else is sanitised away first.

const TITLE_CELL_BYTES = 7;

function allocTitleCell(toc: ToC): number {
    const slot = toc.nextFreeTitleSlot;
    if (!slot) throw new Error('U-TOC has no free title cells left');
    toc.nextFreeTitleSlot = toc.titleCellList[slot].link;
    return slot;
}

function freeTitleChain(toc: ToC, head: number): void {
    let cell = head;
    while (cell !== 0) {
        const next = toc.titleCellList[cell].link;
        toc.titleCellList[cell] = { title: new Array(TITLE_CELL_BYTES).fill(0), link: toc.nextFreeTitleSlot };
        toc.nextFreeTitleSlot = cell;
        cell = next;
    }
}

/** Count available half-width title cells without consuming any. */
export function countFreeTitleCells(toc: ToC): number {
    let slot = toc.nextFreeTitleSlot;
    let n = 0;
    while (slot !== 0 && n < 256) {
        n++;
        slot = toc.titleCellList[slot].link;
    }
    return n;
}

function titleToBytes(title: string): number[] {
    const out: number[] = [];
    for (const ch of title) {
        const code = ch.charCodeAt(0);
        if (code <= 0x7f) out.push(code);
        else if (code >= 0xff61 && code <= 0xff9f) out.push(code - 0xfec0); // half-width katakana -> 0xA1..0xDF
        else out.push(0x3f); // '?'
    }
    return out;
}

/** Number of title cells a (sanitised) title will occupy. */
export function titleCellCount(title: string): number {
    const len = titleToBytes(sanitizeHalfWidthTitle(title)).length;
    return Math.ceil(len / TITLE_CELL_BYTES);
}

/**
 * Set the half-width title for a track number (1-based; 0 = disc title). Frees the
 * track's existing cells, then allocates and links new ones. MUTATES `toc`.
 */
export function setTitleInToc(toc: ToC, trackNumber: number, rawTitle: string): void {
    freeTitleChain(toc, toc.titleMap[trackNumber]);
    toc.titleMap[trackNumber] = 0;

    const bytes = titleToBytes(sanitizeHalfWidthTitle(rawTitle ?? ''));
    if (bytes.length === 0) return; // empty title -> no cells

    const cellsNeeded = Math.ceil(bytes.length / TITLE_CELL_BYTES);
    if (cellsNeeded > countFreeTitleCells(toc)) throw new Error('Not enough free U-TOC title cells for this title');

    let head = 0;
    let prev = 0;
    for (let i = 0; i < bytes.length; i += TITLE_CELL_BYTES) {
        const chunk = bytes.slice(i, i + TITLE_CELL_BYTES);
        while (chunk.length < TITLE_CELL_BYTES) chunk.push(0);
        const slot = allocTitleCell(toc);
        toc.titleCellList[slot] = { title: chunk, link: 0 };
        if (prev === 0) head = slot;
        else toc.titleCellList[prev].link = slot;
        prev = slot;
    }
    toc.titleMap[trackNumber] = head;
}

export interface DivisionTitles {
    discTitle?: string;
    /** One per resulting piece, in order; undefined/'' leaves that piece untitled. */
    trackTitles?: (string | undefined)[];
}

/** Apply disc + per-piece titles after a divide. firstTrackNumber = the divided track's number. */
export function applyDivisionTitles(toc: ToC, firstTrackNumber: number, pieceCount: number, titles: DivisionTitles): void {
    if (titles.discTitle !== undefined) setTitleInToc(toc, 0, titles.discTitle);
    const list = titles.trackTitles ?? [];
    for (let i = 0; i < pieceCount; i++) {
        const t = list[i];
        if (t !== undefined && t !== '') setTitleInToc(toc, firstTrackNumber + i, t);
    }
}
