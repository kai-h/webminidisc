import { createSlice, PayloadAction } from '@reduxjs/toolkit';
import { enableBatching } from 'redux-batched-actions';
import { SplitInputKind, DivideMethod } from '../services/toc-divide';

export type DivideSource = 'paste' | 'cue';

export interface DivideDialogState {
    visible: boolean;
    /** 0-based track index as used by the disc track list (TOC track number = index + 1). */
    trackIndex: number;
    source: DivideSource;
    pasteText: string;
    cueText: string;
    cueFileName: string;
    kind: SplitInputKind;
    method: DivideMethod;
    /** When a CUE is loaded, also write disc + track titles from its metadata. */
    applyTitles: boolean;
}

const initialState: DivideDialogState = {
    visible: false,
    trackIndex: 0,
    source: 'paste',
    pasteText: '',
    cueText: '',
    cueFileName: '',
    kind: 'lengths',
    method: 'absolute',
    applyTitles: true,
};

const slice = createSlice({
    name: 'divideDialog',
    initialState,
    reducers: {
        setVisible: (state, action: PayloadAction<boolean>) => {
            state.visible = action.payload;
        },
        setTrackIndex: (state, action: PayloadAction<number>) => {
            state.trackIndex = action.payload;
        },
        setSource: (state, action: PayloadAction<DivideSource>) => {
            state.source = action.payload;
        },
        setPasteText: (state, action: PayloadAction<string>) => {
            state.pasteText = action.payload;
        },
        setCue: (state, action: PayloadAction<{ text: string; fileName: string }>) => {
            state.cueText = action.payload.text;
            state.cueFileName = action.payload.fileName;
        },
        setKind: (state, action: PayloadAction<SplitInputKind>) => {
            state.kind = action.payload;
        },
        setMethod: (state, action: PayloadAction<DivideMethod>) => {
            state.method = action.payload;
        },
        setApplyTitles: (state, action: PayloadAction<boolean>) => {
            state.applyTitles = action.payload;
        },
        reset: () => initialState,
    },
});

export const { reducer, actions } = slice;
export default enableBatching(reducer);
