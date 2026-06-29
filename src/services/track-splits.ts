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

export interface CueTrack {
    /** INDEX 01 start, seconds relative to track 1's start. */
    startSec: number;
    title?: string;
    performer?: string;
}

export interface ParsedCue {
    /** Cumulative split positions (seconds from start), one per track boundary after the first. */
    cumulativeSec: number[];
    /** All tracks, in order (track 1 first). */
    tracks: CueTrack[];
    discTitle?: string;
    discPerformer?: string;
    trackCount: number;
    error?: string;
}

const unquote = (s: string): string => {
    const t = s.trim();
    const m = /^"(.*)"$/.exec(t);
    return (m ? m[1] : t).trim();
};

/**
 * Parse a .cue sheet into cumulative split positions plus disc/track metadata.
 * Uses each track's INDEX 01 (audio start) as the boundary; track 1's index is the
 * origin. TITLE/PERFORMER before the first TRACK are disc-level; within a TRACK
 * block they belong to that track. Suitable as `kind: 'cumulative'` input.
 */
interface CueBuild {
    num: number;
    startSec: number | null;
    title?: string;
    performer?: string;
}

export function parseCueSheet(text: string): ParsedCue {
    const lines = text.split(/\r?\n/);
    const tracks: CueBuild[] = [];
    let discTitle: string | undefined;
    let discPerformer: string | undefined;
    let cur: CueBuild | null = null;
    let trackCount = 0;

    const err = (message: string): ParsedCue => ({ cumulativeSec: [], tracks: [], trackCount, error: message });
    const flush = (): string | null => {
        if (cur) {
            if (cur.startSec === null) return `Track ${cur.num} has no INDEX 01`;
            tracks.push(cur);
            cur = null;
        }
        return null;
    };

    for (const rawLine of lines) {
        const line = rawLine.trim();
        const trackMatch = /^TRACK\s+(\d+)\s+AUDIO/i.exec(line);
        if (trackMatch) {
            const e = flush();
            if (e) return err(e);
            trackCount++;
            cur = { num: trackCount, startSec: null };
            continue;
        }
        const idxMatch = /^INDEX\s+(\d+)\s+(\d+):(\d+):(\d+)/i.exec(line);
        if (idxMatch && cur) {
            if (parseInt(idxMatch[1], 10) === 1) {
                cur.startSec = parseInt(idxMatch[2], 10) * 60 + parseInt(idxMatch[3], 10) + parseInt(idxMatch[4], 10) / CD_FRAMES_PER_SECOND;
            }
            continue;
        }
        const titleMatch = /^TITLE\s+(.+)$/i.exec(line);
        if (titleMatch) {
            const v = unquote(titleMatch[1]);
            if (cur) cur.title = v;
            else discTitle = v;
            continue;
        }
        const perfMatch = /^PERFORMER\s+(.+)$/i.exec(line);
        if (perfMatch) {
            const v = unquote(perfMatch[1]);
            if (cur) cur.performer = v;
            else discPerformer = v;
            continue;
        }
    }
    const e = flush();
    if (e) return err(e);

    if (trackCount < 2) return err('CUE sheet has fewer than 2 tracks');

    const origin = tracks[0].startSec ?? 0;
    const outTracks: CueTrack[] = tracks.map((t) => ({ startSec: (t.startSec as number) - origin, title: t.title, performer: t.performer }));
    const cumulativeSec = outTracks.slice(1).map((t) => t.startSec);
    if (cumulativeSec.some((s) => s <= 0)) return err('CUE track start times are not increasing');
    return { cumulativeSec, tracks: outTracks, discTitle, discPerformer, trackCount };
}

/**
 * Build display titles from CUE metadata. Per track: "Performer - Title" when the
 * track performer differs from the album's (compilations), else just the title.
 * Disc: "Album Performer - Album Title" when both present.
 */
export function cueTitles(cue: ParsedCue): { discTitle: string; trackTitles: (string | undefined)[] } {
    const trackTitles = cue.tracks.map((t) => {
        if (!t.title) return undefined;
        return t.performer && t.performer !== cue.discPerformer ? `${t.performer} - ${t.title}` : t.title;
    });
    let discTitle = cue.discTitle ?? '';
    if (cue.discPerformer && cue.discTitle) discTitle = `${cue.discPerformer} - ${cue.discTitle}`;
    return { discTitle, trackTitles };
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
