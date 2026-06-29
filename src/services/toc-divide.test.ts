/* eslint-disable */
// Standalone test for the divide-track logic and split-point parsing.
// Run with: npm run test:divide  (esbuild bundles this + deps, then node runs it)
//
// Validates the real src modules (not copies) against the MockMD U-TOC, which is
// itself a 10-track DAO recording (all boundaries exactly 1 sound group apart).
import * as fs from 'fs';
import * as path from 'path';
import { parseTOC, reconstructTOC, getTitleByTrackNumber, ToC, DiscAddress } from 'netmd-tocmanip';
import {
    addressToPhysicalGroup,
    physicalGroupToAddress,
    physicalGroupsToSeconds,
    secondsToPhysicalGroups,
    codecOfMode,
    framesPerGroup,
    msPerPhysicalGroup,
    divideTrackAtPhysicalGroups,
    planDivision,
    setTitleInToc,
    applyDivisionTitles,
    countFreeTitleCells,
    titleCellCount,
    GROUPS_PER_CLUSTER,
} from './toc-divide';
import { parseFlexibleTime, parsePastedTimes, parseCueSheet, cueTitles, formatTimecode } from './track-splits';

const mockSrc = fs.readFileSync(path.resolve('src/services/interfaces/netmd-mock.ts'), 'utf8');
const b64s = [...mockSrc.matchAll(/Buffer\.from\(`([A-Za-z0-9+/=]+)`,\s*'base64'\)/g)].map((m) => m[1]);
const sectors = b64s.map((b) => new Uint8Array(Buffer.from(b, 'base64')));
const fresh = (): ToC => parseTOC(...sectors);
const fmt = (a: DiscAddress) => `${a.cluster.toString(16).padStart(4, '0')}.${a.sector.toString(16).padStart(2, '0')}.${a.group.toString(16)}`;
const near = (a: number, b: number, eps = 1e-6) => Math.abs(a - b) <= eps;

let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean, extra = '') => {
    cond ? pass++ : fail++;
    console.log(`  [${cond ? 'PASS' : 'FAIL'}] ${name}${extra ? '  ' + extra : ''}`);
};
const W = 128;
const MODES = { SP_STEREO: W | 4 | 2, SP_MONO: W | 4, LP2: W | 2, LP4: W } as const;

console.log('# address arithmetic round-trips losslessly on real TOC data');
{
    const toc = fresh();
    let ok = true;
    for (let t = 1; t <= toc.nTracks; t++) {
        for (const a of [toc.trackFragmentList[toc.trackMap[t]].start, toc.trackFragmentList[toc.trackMap[t]].end]) {
            const b = physicalGroupToAddress(addressToPhysicalGroup(a));
            if (fmt(a) !== fmt(b)) ok = false;
        }
    }
    check('every track start/end survives address<->group', ok);
}

console.log('\n# mode classification + ms/group');
check('SP_STEREO', codecOfMode(MODES.SP_STEREO) === 'SP_STEREO');
check('SP_MONO', codecOfMode(MODES.SP_MONO) === 'SP_MONO');
check('LP2', codecOfMode(MODES.LP2) === 'LP2');
check('LP4', codecOfMode(MODES.LP4) === 'LP4');
check('SP 11.61 ms/group', near(msPerPhysicalGroup(MODES.SP_STEREO), 11.61, 0.01));
check('LP4 46.44 ms/group', near(msPerPhysicalGroup(MODES.LP4), 46.44, 0.01));
check('mono frames/group = 2', framesPerGroup(MODES.SP_MONO) === 2);

console.log('\n# divideTrackAtPhysicalGroups: split track 1 into 3 (real TOC)');
{
    const toc = fresh();
    const f0 = toc.trackFragmentList[toc.trackMap[1]];
    const startPG = addressToPhysicalGroup(f0.start);
    const lenPG = addressToPhysicalGroup(f0.end) - startPG + 1;
    const origMode = f0.mode;
    const origEnd = fmt(f0.end);
    const origTrack2 = toc.trackMap[2];
    divideTrackAtPhysicalGroups(toc, 1, [Math.floor(lenPG / 3), Math.floor((2 * lenPG) / 3)]);
    check('nTracks 10 -> 12', toc.nTracks === 12);
    const p = [1, 2, 3].map((t) => toc.trackFragmentList[toc.trackMap[t]]);
    check('piece1 start unchanged', addressToPhysicalGroup(p[0].start) === startPG);
    check('pieceN end == original end', fmt(p[2].end) === origEnd);
    check('modes preserved', p.every((x) => x.mode === origMode));
    let contig = true;
    let cover = 0;
    for (let i = 0; i < 3; i++) {
        cover += addressToPhysicalGroup(p[i].end) - addressToPhysicalGroup(p[i].start) + 1;
        if (i < 2) contig = contig && addressToPhysicalGroup(p[i + 1].start) - addressToPhysicalGroup(p[i].end) === 1;
    }
    check('contiguous, full coverage', contig && cover === lenPG, `${cover}/${lenPG}`);
    check('old track 2 pushed to track 4', toc.trackMap[4] === origTrack2);
    check('new tracks have no title', toc.titleMap[2] === 0 && toc.titleMap[3] === 0);
    const re = parseTOC(...(reconstructTOC(toc, false) as Uint8Array[]));
    check('reconstructTOC round-trip stable', re.nTracks === 12 && fmt(re.trackFragmentList[re.trackMap[3]].end) === origEnd);
}

console.log('\n# planDivision: preview matches apply, all 4 input combos');
{
    // length of track 1 in seconds for building inputs
    const base = fresh();
    const f = base.trackFragmentList[base.trackMap[1]];
    const lenPG = addressToPhysicalGroup(f.end) - addressToPhysicalGroup(f.start) + 1;
    const durSec = physicalGroupsToSeconds(lenPG, f.mode);

    // (a) cumulative + absolute
    {
        const toc = fresh();
        const plan = planDivision(toc, 1, { valuesSec: [durSec / 3, (2 * durSec) / 3], kind: 'cumulative', method: 'absolute' });
        check('cumulative/absolute: 3 pieces', plan.pieces.length === 3);
        divideTrackAtPhysicalGroups(toc, 1, plan.offsetsGroups);
        const applied = toc.trackFragmentList[toc.trackMap[2]];
        check('cumulative/absolute: preview == applied', fmt(applied.start) === fmt(plan.pieces[1].start));
    }
    // (b) lengths + absolute (3 equal lengths)
    {
        const toc = fresh();
        const L = durSec / 3;
        const plan = planDivision(toc, 1, { valuesSec: [L, L, L], kind: 'lengths', method: 'absolute' });
        check('lengths/absolute: 3 pieces (2 interior splits)', plan.pieces.length === 3 && plan.offsetsGroups.length === 2);
    }
    // (c) lengths + proportional, with a deliberate 5% total mismatch -> warning + exact fit
    {
        const toc = fresh();
        const L = (durSec * 1.05) / 3; // sums to 105% of the real track
        const plan = planDivision(toc, 1, { valuesSec: [L, L, L], kind: 'lengths', method: 'proportional' });
        const cover = plan.pieces.reduce((a, p) => a + (p.endGroup - p.startGroup + 1), 0);
        check('proportional: exact coverage despite mismatch', cover === lenPG, `${cover}/${lenPG}`);
        check('proportional: warns about >2% mismatch', plan.warnings.some((w) => /differs/.test(w)));
    }
    // (d) guard rails
    {
        const toc = fresh();
        let threw = false;
        try {
            planDivision(toc, 1, { valuesSec: [durSec + 100], kind: 'cumulative', method: 'absolute' });
        } catch {
            threw = true;
        }
        check('rejects split beyond track end', threw);
    }
}

console.log('\n# split-point parsing');
check('parseFlexibleTime mm:ss.ff (10:40.33)', near(parseFlexibleTime('10:40.33'), 10 * 60 + 40 + 33 / (44100 / 512), 1e-6));
check('parseFlexibleTime decimal seconds (640.38)', near(parseFlexibleTime('640.38'), 640.38));
check('parseFlexibleTime h:mm:ss', near(parseFlexibleTime('1:02:03'), 3723));
check('formatTimecode round-trips ~10:40.33', formatTimecode(parseFlexibleTime('10:40.33')) === '10:40.33');
{
    const r = parsePastedTimes('# album\n1. 3:21.00\n2) 4:10.50\n\n5:00\n');
    check('parsePastedTimes strips prefixes/comments', !r.error && r.values.length === 3, r.error ?? `${r.values.length}`);
}
{
    const cue = [
        'FILE "x.wav" WAVE',
        '  TRACK 01 AUDIO',
        '    INDEX 01 00:00:00',
        '  TRACK 02 AUDIO',
        '    INDEX 01 03:21:30',
        '  TRACK 03 AUDIO',
        '    INDEX 00 06:59:00',
        '    INDEX 01 07:00:00',
    ].join('\n');
    const r = parseCueSheet(cue);
    check('parseCueSheet: 3 tracks, 2 boundaries', !r.error && r.trackCount === 3 && r.cumulativeSec.length === 2, r.error ?? '');
    check('parseCueSheet: INDEX01 used, 75fps frames', !!r.cumulativeSec[0] && near(r.cumulativeSec[0], 3 * 60 + 21 + 30 / 75, 1e-9));
    // CD frame rate (75) must convert THROUGH time to MD sound groups (86.13), not be copied.
    // CUE 03:21:30 (CD frame 30 = 201.4s) -> round(201.4 * 86.1328) sound groups.
    // 201.4s * 86.1328 = 17347.1 -> 17347 (NOT 201.4*75, and NOT frame 30 copied across).
    const sg = secondsToPhysicalGroups(r.cumulativeSec[0], MODES.SP_STEREO);
    check('CUE CD-frame -> MD sound groups (cross-rate, via time)', sg === 17347, `got ${sg}`);
    check('same instant displays as MD 3:21.34, not .30', formatTimecode(r.cumulativeSec[0]) === '3:21.34', formatTimecode(r.cumulativeSec[0]));
}

console.log('\n# title writing: set + reconstruct round-trip');
{
    const toc = fresh();
    check('titleCellCount(11 chars) = 2', titleCellCount('HELLO WORLD') === 2);
    setTitleInToc(toc, 1, 'HELLO WORLD'); // 11 chars -> 2 cells
    const re = parseTOC(...(reconstructTOC(toc, false) as Uint8Array[]));
    check('track 1 title round-trips', getTitleByTrackNumber(re, 1) === 'HELLO WORLD', `got "${getTitleByTrackNumber(re, 1)}"`);

    // disc title (track 0 is untitled in the mock) — clean consumption check
    const freeBefore = countFreeTitleCells(toc);
    setTitleInToc(toc, 0, 'MY ALBUM'); // 8 chars -> 2 cells
    check('disc title consumed 2 cells', countFreeTitleCells(toc) === freeBefore - 2, `${freeBefore} -> ${countFreeTitleCells(toc)}`);
    const re2 = parseTOC(...(reconstructTOC(toc, false) as Uint8Array[]));
    check('disc title round-trips', getTitleByTrackNumber(re2, 0) === 'MY ALBUM', `got "${getTitleByTrackNumber(re2, 0)}"`);

    // re-titling frees old cells (no leak)
    const before = countFreeTitleCells(toc);
    setTitleInToc(toc, 1, 'HELLO WORLD'); // same length -> net zero
    check('re-titling reuses cells (no leak)', countFreeTitleCells(toc) === before);

    // clearing a title returns cells
    const beforeClear = countFreeTitleCells(toc);
    setTitleInToc(toc, 1, '');
    check('clearing title frees its cells', countFreeTitleCells(toc) === beforeClear + 2);
}

console.log('\n# divide + apply titles together');
{
    const toc = fresh();
    const f0 = toc.trackFragmentList[toc.trackMap[1]];
    const lenPG = addressToPhysicalGroup(f0.end) - addressToPhysicalGroup(f0.start) + 1;
    divideTrackAtPhysicalGroups(toc, 1, [Math.floor(lenPG / 3), Math.floor((2 * lenPG) / 3)]);
    applyDivisionTitles(toc, 1, 3, { discTitle: 'GAPLESS DISC', trackTitles: ['INTRO', 'MIDDLE', undefined] });
    const re = parseTOC(...(reconstructTOC(toc, false) as Uint8Array[]));
    check('disc titled', getTitleByTrackNumber(re, 0) === 'GAPLESS DISC');
    check('piece 1 titled', getTitleByTrackNumber(re, 1) === 'INTRO');
    check('piece 2 titled', getTitleByTrackNumber(re, 2) === 'MIDDLE');
    check('piece 3 left untitled', getTitleByTrackNumber(re, 3) === '');
    // original track 2's title shifted to track 4 intact
    check('old track 2 title preserved at track 4', getTitleByTrackNumber(re, 4) === getTitleByTrackNumber(fresh(), 2));
}

console.log('\n# CUE metadata parsing + title formatting');
{
    const cue = [
        'PERFORMER "The Band"',
        'TITLE "Live Album"',
        'FILE "x.wav" WAVE',
        '  TRACK 01 AUDIO',
        '    TITLE "Opener"',
        '    INDEX 01 00:00:00',
        '  TRACK 02 AUDIO',
        '    TITLE "Guest Song"',
        '    PERFORMER "Guest Artist"',
        '    INDEX 01 03:21:30',
        '  TRACK 03 AUDIO',
        '    TITLE "Closer"',
        '    INDEX 01 07:00:00',
    ].join('\n');
    const parsed = parseCueSheet(cue);
    check('cue: disc title/performer', parsed.discTitle === 'Live Album' && parsed.discPerformer === 'The Band', parsed.error ?? '');
    check('cue: 3 tracks, 2 boundaries', parsed.trackCount === 3 && parsed.cumulativeSec.length === 2);
    check('cue: per-track title parsed', parsed.tracks[0].title === 'Opener' && parsed.tracks[2].title === 'Closer');
    const ct = cueTitles(parsed);
    check('disc title = "Performer - Title"', ct.discTitle === 'The Band - Live Album', ct.discTitle);
    check('plain track keeps just title', ct.trackTitles[0] === 'Opener');
    check('compilation track gets "Artist - Title"', ct.trackTitles[1] === 'Guest Artist - Guest Song', ct.trackTitles[1]);
}

console.log(`\n==== ${pass} passed, ${fail} failed ====`);
process.exit(fail ? 1 : 0);
