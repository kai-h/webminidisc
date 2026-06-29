import { FRAMES_PER_SECOND } from './toc-divide';

/**
 * Parsing of user-supplied split points for the divide-track feature.
 *
 * Two input sources:
 *   - free-form paste (your calculator's output): one time per line
 *   - a standard .cue sheet (CD INDEX timestamps at 75 fps)
 *
 * Time-token rules for pasted values:
 *   - a token containing ':' is a timecode  [h:]mm:ss[.ff]  where ff is a
 *     MiniDisc FRAME count (0-85, ~86.13/s), NOT a decimal fraction.
 *     e.g. "10:40.33" = 10 min, 40 s, 33 frames.
 *   - a token without ':' is plain decimal seconds, e.g. "640.38".
 */

const CD_FRAMES_PER_SECOND = 75; // .cue INDEX frames

function toInt(s: string): number {
    if (!/^\d+$/.test(s.trim())) throw new Error(`"${s}" is not a whole number`);
    return parseInt(s, 10);
}

/** Parse one flexible time token to seconds. Throws on malformed input. */
export function parseFlexibleTime(raw: string): number {
    const token = raw.trim();
    if (!token) throw new Error('empty time');

    if (token.includes(':')) {
        const parts = token.split(':');
        if (parts.length < 2 || parts.length > 3) throw new Error(`"${raw}" is not a valid timecode`);
        let hours = 0;
        let minPart: string;
        let secPart: string;
        if (parts.length === 3) {
            hours = toInt(parts[0]);
            minPart = parts[1];
            secPart = parts[2];
        } else {
            minPart = parts[0];
            secPart = parts[1];
        }
        const minutes = toInt(minPart);
        let seconds: number;
        let frames = 0;
        if (secPart.includes('.')) {
            const [ss, ff] = secPart.split('.');
            seconds = toInt(ss);
            frames = toInt(ff); // frame count, 0..85
        } else {
            seconds = toInt(secPart);
        }
        if (seconds >= 60) throw new Error(`"${raw}": seconds must be < 60`);
        if (frames >= Math.ceil(FRAMES_PER_SECOND)) throw new Error(`"${raw}": frame must be 0..${Math.floor(FRAMES_PER_SECOND)}`);
        return hours * 3600 + minutes * 60 + seconds + frames / FRAMES_PER_SECOND;
    }

    const value = Number(token);
    if (!isFinite(value)) throw new Error(`"${raw}" is not a number`);
    if (value < 0) throw new Error(`"${raw}" is negative`);
    return value;
}

export interface ParsedTimes {
    values: number[];
    error?: string;
}

/** Parse a pasted block of times (one per line). '#' and ';' begin comments; blanks ignored. */
export function parsePastedTimes(text: string): ParsedTimes {
    const values: number[] = [];
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        let line = lines[i];
        const comment = line.search(/[#;]/);
        if (comment !== -1) line = line.slice(0, comment);
        line = line.trim();
        if (!line) continue;
        // Tolerate a leading "N." or "N)" track-number prefix and trailing labels.
        line = line.replace(/^\s*\d+[.)]\s+/, '');
        const token = line.split(/\s+/)[0];
        try {
            values.push(parseFlexibleTime(token));
        } catch (e) {
            return { values: [], error: `Line ${i + 1}: ${(e as Error).message}` };
        }
    }
    if (values.length === 0) return { values: [], error: 'No times found' };
    return { values };
}

export interface ParsedCue {
    /** Cumulative split positions (seconds from start), one per track boundary after the first. */
    cumulativeSec: number[];
    trackCount: number;
    error?: string;
}

/**
 * Parse a .cue sheet into cumulative split positions. Uses each track's INDEX 01
 * (the audio start) as the boundary; track 1's index is the origin and is dropped.
 * The result is suitable as `kind: 'cumulative'` input to planDivision.
 */
export function parseCueSheet(text: string): ParsedCue {
    const lines = text.split(/\r?\n/);
    const starts: number[] = []; // INDEX 01 per track, in order
    let sawTrack = false;
    let pendingIndex01: number | null = null;
    let trackCount = 0;

    const flush = () => {
        if (sawTrack) {
            if (pendingIndex01 === null) return `Track ${trackCount} has no INDEX 01`;
            starts.push(pendingIndex01);
            pendingIndex01 = null;
        }
        return null;
    };

    for (const rawLine of lines) {
        const line = rawLine.trim();
        const trackMatch = /^TRACK\s+(\d+)\s+AUDIO/i.exec(line);
        if (trackMatch) {
            const err = flush();
            if (err) return { cumulativeSec: [], trackCount, error: err };
            sawTrack = true;
            trackCount++;
            continue;
        }
        const idxMatch = /^INDEX\s+(\d+)\s+(\d+):(\d+):(\d+)/i.exec(line);
        if (idxMatch && sawTrack) {
            const idxNum = parseInt(idxMatch[1], 10);
            const mm = parseInt(idxMatch[2], 10);
            const ss = parseInt(idxMatch[3], 10);
            const ff = parseInt(idxMatch[4], 10); // CD frames, 75/s
            const seconds = mm * 60 + ss + ff / CD_FRAMES_PER_SECOND;
            if (idxNum === 1) pendingIndex01 = seconds;
        }
    }
    const err = flush();
    if (err) return { cumulativeSec: [], trackCount, error: err };

    if (trackCount < 2) return { cumulativeSec: [], trackCount, error: 'CUE sheet has fewer than 2 tracks' };

    // Boundaries are the INDEX 01 of tracks 2..N, relative to track 1's start.
    const origin = starts[0] ?? 0;
    const cumulativeSec = starts.slice(1).map((s) => s - origin);
    if (cumulativeSec.some((s) => s <= 0)) return { cumulativeSec: [], trackCount, error: 'CUE track start times are not increasing' };
    return { cumulativeSec, trackCount };
}

/**
 * Format seconds as MiniDisc timecode mm:ss.ff, where ff is the frame WITHIN the
 * second (round(fractional seconds * 86.13)), matching deck displays and the
 * user's calculator. (Frame rate is non-integer, so ff is per-second, not a
 * global frame modulo.)
 */
export function formatTimecode(seconds: number): string {
    let whole = Math.floor(seconds);
    let ff = Math.round((seconds - whole) * FRAMES_PER_SECOND);
    if (ff >= Math.round(FRAMES_PER_SECOND)) {
        // rounding reached a full second's worth of frames; carry over
        ff = 0;
        whole += 1;
    }
    const mm = Math.floor(whole / 60);
    const ss = whole % 60;
    return `${mm}:${ss.toString().padStart(2, '0')}.${ff.toString().padStart(2, '0')}`;
}

/** Format seconds as a plain m:ss duration. */
export function formatDuration(seconds: number): string {
    const total = Math.round(seconds);
    const mm = Math.floor(total / 60);
    const ss = total % 60;
    return `${mm}:${ss.toString().padStart(2, '0')}`;
}
