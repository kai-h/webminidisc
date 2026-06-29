import React, { useCallback, useMemo } from 'react';
import { useDispatch, useShallowEqualSelector } from '../frontend-utils';
import { actions as divideDialogActions } from '../redux/divide-dialog-feature';
import { performDivide, downloadToc } from '../redux/factory/factory-actions';
import { AppDispatch } from '../redux/store';
import { ExploitCapability } from '../services/interfaces/netmd';
import { planDivision, countFreeFragmentSlots, DivisionPlan } from '../services/toc-divide';
import { parsePastedTimes, parseCueSheet, cueTitles, formatTimecode, formatDuration } from '../services/track-splits';
import { getSortedTracks } from '../utils';

import { makeStyles } from 'tss-react/mui';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import TextField from '@mui/material/TextField';
import Button from '@mui/material/Button';
import Typography from '@mui/material/Typography';
import Box from '@mui/material/Box';
import Tabs from '@mui/material/Tabs';
import Tab from '@mui/material/Tab';
import ToggleButton from '@mui/material/ToggleButton';
import ToggleButtonGroup from '@mui/material/ToggleButtonGroup';
import Alert from '@mui/material/Alert';
import Checkbox from '@mui/material/Checkbox';
import FormControlLabel from '@mui/material/FormControlLabel';
import Tooltip from '@mui/material/Tooltip';
import Table from '@mui/material/Table';
import TableBody from '@mui/material/TableBody';
import TableCell from '@mui/material/TableCell';
import TableHead from '@mui/material/TableHead';
import TableRow from '@mui/material/TableRow';
import CircularProgress from '@mui/material/CircularProgress';
import Slide, { SlideProps } from '@mui/material/Slide';

const Transition = React.forwardRef(function Transition(props: SlideProps, ref: React.Ref<unknown>) {
    return <Slide direction="up" ref={ref} {...props} />;
});

const useStyles = makeStyles()((theme) => ({
    field: { marginTop: theme.spacing(1.5) },
    toggles: { display: 'flex', gap: theme.spacing(3), flexWrap: 'wrap', marginTop: theme.spacing(1.5) },
    toggleBlock: { display: 'flex', flexDirection: 'column', gap: 4 },
    previewWrap: { marginTop: theme.spacing(2), maxHeight: 240, overflowY: 'auto' },
    cell: { fontFamily: 'monospace', fontSize: 12, padding: '2px 8px' },
    addr: { color: theme.palette.text.secondary },
    hint: { color: theme.palette.text.secondary, marginTop: theme.spacing(1) },
}));

const fmtAddr = (a: { cluster: number; sector: number; group: number }) =>
    `${a.cluster.toString(16).padStart(4, '0')}.${a.sector.toString(16).padStart(2, '0')}.${a.group.toString(16)}`;

interface PlanResult {
    plan: DivisionPlan | null;
    error: string | null;
    empty: boolean;
    discTitle?: string;
    hasCueTitles?: boolean;
}

export const DivideDialog = () => {
    const dispatch = useDispatch() as AppDispatch;
    const { classes } = useStyles();

    const { visible, trackIndex, source, pasteText, cueText, cueFileName, kind, method, applyTitles } = useShallowEqualSelector(
        (state) => state.divideDialog
    );
    const toc = useShallowEqualSelector((state) => state.factory.toc);
    const exploitCapabilities = useShallowEqualSelector((state) => state.factory.exploitCapabilities);
    const loading = useShallowEqualSelector((state) => state.appState.loading);
    const disc = useShallowEqualSelector((state) => state.main.disc);

    const trackNumber = trackIndex + 1; // TOC track numbers are 1-based
    const track = useMemo(() => getSortedTracks(disc).find((t) => t.index === trackIndex), [disc, trackIndex]);
    const hasFlush = exploitCapabilities.includes(ExploitCapability.flushUTOC);

    const handleClose = useCallback(() => dispatch(divideDialogActions.setVisible(false)), [dispatch]);

    const result: PlanResult = useMemo(() => {
        if (!toc) return { plan: null, error: null, empty: true };
        const text = source === 'cue' ? cueText : pasteText;
        if (!text.trim()) return { plan: null, error: null, empty: true };
        let valuesSec: number[];
        let kindUsed = kind;
        let titles: (string | undefined)[] | undefined;
        let discTitle: string | undefined;
        let hasCueTitles = false;
        if (source === 'cue') {
            const parsed = parseCueSheet(cueText);
            if (parsed.error) return { plan: null, error: parsed.error, empty: false };
            valuesSec = parsed.cumulativeSec;
            kindUsed = 'cumulative';
            const ct = cueTitles(parsed);
            hasCueTitles = !!ct.discTitle || ct.trackTitles.some(Boolean);
            if (applyTitles) {
                titles = ct.trackTitles;
                discTitle = ct.discTitle || undefined;
            }
        } else {
            const parsed = parsePastedTimes(pasteText);
            if (parsed.error) return { plan: null, error: parsed.error, empty: false };
            valuesSec = parsed.values;
        }
        try {
            const plan = planDivision(toc, trackNumber, { valuesSec, kind: kindUsed, method, titles, discTitle });
            return { plan, error: null, empty: false, discTitle, hasCueTitles };
        } catch (e) {
            return { plan: null, error: (e as Error).message, empty: false, hasCueTitles };
        }
    }, [toc, trackNumber, source, pasteText, cueText, kind, method, applyTitles]);

    const plan = result.plan;
    const freeSlots = toc ? countFreeFragmentSlots(toc) : 0;
    const tooManySplits = !!plan && plan.offsetsGroups.length > freeSlots;
    const canWrite = !!plan && plan.offsetsGroups.length > 0 && hasFlush && !tooManySplits && !loading;

    const handleCueFile = useCallback(
        async (event: React.ChangeEvent<HTMLInputElement>) => {
            const file = event.target.files?.[0];
            if (!file) return;
            const text = await file.text();
            dispatch(divideDialogActions.setCue({ text, fileName: file.name }));
        },
        [dispatch]
    );

    const handleWrite = useCallback(() => {
        if (!plan) return;
        const msg =
            `Divide "${track?.title || `Track ${trackNumber}`}" into ${plan.pieces.length} tracks and write the TOC to disc?\n\n` +
            `This edits the disc's table of contents directly. It does not move audio, but a bad write can corrupt the disc. ` +
            `Consider backing up the TOC first.`;
        if (!window.confirm(msg)) return;
        const titles =
            plan.pieces.some((p) => p.title) || result.discTitle
                ? { discTitle: result.discTitle, trackTitles: plan.pieces.map((p) => p.title) }
                : undefined;
        dispatch(performDivide(trackNumber, plan.offsetsGroups, titles));
    }, [dispatch, plan, trackNumber, track, result.discTitle]);

    const handleBackup = useCallback(() => dispatch(downloadToc()), [dispatch]);

    const isReadingToc = visible && !toc && loading;

    return (
        <Dialog
            open={visible}
            onClose={handleClose}
            maxWidth="sm"
            fullWidth
            TransitionComponent={Transition as any}
            aria-labelledby="divide-dialog-title"
        >
            <DialogTitle id="divide-dialog-title">Divide Track {trackNumber}</DialogTitle>
            <DialogContent>
                {isReadingToc ? (
                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 2, py: 3 }}>
                        <CircularProgress size={20} color="info" />
                        <Typography variant="body2">Reading the disc's table of contents…</Typography>
                    </Box>
                ) : (
                    <>
                        <Typography variant="body2" color="textSecondary">
                            {track?.title ? `"${track.title}" · ` : ''}
                            {plan ? `${plan.codec.replace('_', ' ')} · ${formatDuration(plan.trackDurationSec)} total` : ''}
                        </Typography>

                        {plan && plan.codec !== 'SP_STEREO' && (
                            <Alert severity="warning" sx={{ mt: 1 }}>
                                This track is {plan.codec.replace('_', ' ')}. Division is validated for SP stereo; mono/LP boundary timing
                                is not yet hardware-confirmed.
                            </Alert>
                        )}

                        <Tabs
                            value={source}
                            onChange={(_e, v) => dispatch(divideDialogActions.setSource(v))}
                            sx={{ mt: 1, minHeight: 0 }}
                        >
                            <Tab value="paste" label="Paste times" sx={{ minHeight: 0 }} />
                            <Tab value="cue" label="CUE sheet" sx={{ minHeight: 0 }} />
                        </Tabs>

                        {source === 'paste' ? (
                            <TextField
                                className={classes.field}
                                label="One time per line"
                                placeholder={'3:21.00\n4:10.50\n5:02.00'}
                                helperText="With a colon it's mm:ss.ff (ff = frame, 0-85); without, it's decimal seconds. '#' starts a comment."
                                multiline
                                minRows={4}
                                maxRows={8}
                                fullWidth
                                value={pasteText}
                                onChange={(e) => dispatch(divideDialogActions.setPasteText(e.target.value))}
                            />
                        ) : (
                            <Box className={classes.field}>
                                <Button variant="outlined" component="label" size="small">
                                    {cueFileName || 'Choose .cue file'}
                                    <input type="file" accept=".cue,text/plain" hidden onChange={handleCueFile} />
                                </Button>
                                <Typography className={classes.hint} variant="caption" component="p">
                                    Uses each track's INDEX 01 as a boundary (CD 75 fps frames).
                                </Typography>
                                {result.hasCueTitles && (
                                    <FormControlLabel
                                        control={
                                            <Checkbox
                                                size="small"
                                                checked={applyTitles}
                                                onChange={(e) => dispatch(divideDialogActions.setApplyTitles(e.target.checked))}
                                            />
                                        }
                                        label="Set disc + track titles from CUE"
                                    />
                                )}
                                {applyTitles && result.discTitle && (
                                    <Typography variant="caption" component="p" className={classes.hint}>
                                        Disc title → {result.discTitle}
                                    </Typography>
                                )}
                            </Box>
                        )}

                        <Box className={classes.toggles}>
                            {source === 'paste' && (
                                <Box className={classes.toggleBlock}>
                                    <Typography variant="caption">Values are</Typography>
                                    <ToggleButtonGroup
                                        size="small"
                                        exclusive
                                        value={kind}
                                        onChange={(_e, v) => v && dispatch(divideDialogActions.setKind(v))}
                                    >
                                        <ToggleButton value="lengths">Track lengths</ToggleButton>
                                        <ToggleButton value="cumulative">Cumulative</ToggleButton>
                                    </ToggleButtonGroup>
                                </Box>
                            )}
                            <Box className={classes.toggleBlock}>
                                <Typography variant="caption">Placement</Typography>
                                <ToggleButtonGroup
                                    size="small"
                                    exclusive
                                    value={method}
                                    onChange={(_e, v) => v && dispatch(divideDialogActions.setMethod(v))}
                                >
                                    <Tooltip title="Place boundaries at exactly your times">
                                        <ToggleButton value="absolute">Absolute</ToggleButton>
                                    </Tooltip>
                                    <Tooltip title="Scale to fit the recorded track exactly">
                                        <ToggleButton value="proportional">Proportional</ToggleButton>
                                    </Tooltip>
                                </ToggleButtonGroup>
                            </Box>
                        </Box>

                        {result.error && (
                            <Alert severity="error" sx={{ mt: 2 }}>
                                {result.error}
                            </Alert>
                        )}
                        {plan?.warnings.map((w, i) => (
                            <Alert severity="warning" key={i} sx={{ mt: 1 }}>
                                {w}
                            </Alert>
                        ))}
                        {!hasFlush && !result.empty && (
                            <Alert severity="info" sx={{ mt: 1 }}>
                                This device can't commit TOC edits (no flushUTOC capability), so writing is disabled. Preview only.
                            </Alert>
                        )}

                        {plan && (
                            <Box className={classes.previewWrap}>
                                <Table size="small">
                                    <TableHead>
                                        <TableRow>
                                            <TableCell className={classes.cell}>#</TableCell>
                                            <TableCell className={classes.cell}>Start</TableCell>
                                            <TableCell className={classes.cell}>Duration</TableCell>
                                            {plan.pieces.some((p) => p.title) && <TableCell className={classes.cell}>Title</TableCell>}
                                            <TableCell className={classes.cell}>Disc addr</TableCell>
                                        </TableRow>
                                    </TableHead>
                                    <TableBody>
                                        {(() => {
                                            let startSec = 0;
                                            return plan.pieces.map((p, i) => {
                                                const row = (
                                                    <TableRow key={i}>
                                                        <TableCell className={classes.cell}>{trackNumber + i}</TableCell>
                                                        <TableCell className={classes.cell}>{formatTimecode(startSec)}</TableCell>
                                                        <TableCell className={classes.cell}>{formatTimecode(p.durationSec)}</TableCell>
                                                        {plan.pieces.some((pp) => pp.title) && (
                                                            <TableCell className={classes.cell}>{p.title ?? ''}</TableCell>
                                                        )}
                                                        <TableCell className={`${classes.cell} ${classes.addr}`}>
                                                            {fmtAddr(p.start)}
                                                        </TableCell>
                                                    </TableRow>
                                                );
                                                startSec += p.durationSec;
                                                return row;
                                            });
                                        })()}
                                    </TableBody>
                                </Table>
                            </Box>
                        )}
                    </>
                )}
            </DialogContent>
            <DialogActions>
                <Button onClick={handleClose}>Cancel</Button>
                <Tooltip title="Download the disc's current TOC as a backup before editing">
                    <span>
                        <Button onClick={handleBackup} disabled={!toc || loading}>
                            Backup TOC
                        </Button>
                    </span>
                </Tooltip>
                <Button color="primary" onClick={handleWrite} disabled={!canWrite}>
                    Write to disc
                </Button>
            </DialogActions>
        </Dialog>
    );
};

export default DivideDialog;
