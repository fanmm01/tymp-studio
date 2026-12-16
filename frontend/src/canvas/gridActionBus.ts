import type { AuxSym } from '../editor/auxTransaction';

export type GridAction =
  | { kind: 'type'; text: string }
  | { kind: 'note_with_oct'; digit: string; octSym?: "'" | '.' }
  | { kind: 'space'; shift?: boolean }
  | { kind: 'tab'; shift?: boolean }
  | { kind: 'arrow'; dir: 'left' | 'right' | 'up' | 'down'; shift?: boolean }
  | { kind: 'backspace'; shift?: boolean }
  | { kind: 'delete' }
  | { kind: 'select_all' }
  | { kind: 'clear_selection' }
  | { kind: 'octave_shift'; dir: 1 | -1 }
  | { kind: 'copy' }
  | { kind: 'cut' }
  | { kind: 'paste'; includeAux?: boolean }
  | { kind: 'open_inline_lyric' }
  | { kind: 'open_lyric_pill' }
  | { kind: 'open_meter_pop'; preset?: string }
  | { kind: 'insert_meter'; token: string }
  | { kind: 'open_seg_pop'; initial?: string }
  | { kind: 'open_text_edit'; initial?: string; targetLine?: number; targetCol?: number; preferAux?: boolean; title?: string }
  | { kind: 'insert_chord'; token: string }
  | { kind: 'insert_directive'; token: string }
  | { kind: 'aux_sym'; sym: AuxSym }
  | { kind: 'aux_pop' }
  | { kind: 'add_aux_row'; side: 'above' | 'below'; count?: number; voiceLine?: number; focusInserted?: boolean }
  | { kind: 'set_loop_selection' }
  | { kind: 'ai_quick_selection' };

type Handler = (action: GridAction) => void | Promise<void>;

let activeHandler: Handler | null = null;

export function registerGridActionHandler(fn: Handler): () => void {
  activeHandler = fn;
  return () => {
    if (activeHandler === fn) activeHandler = null;
  };
}

export function dispatchGridAction(action: GridAction): void {
  if (activeHandler) {
    void activeHandler(action);
  }
}

export type LyricAction =
  | { kind: 'insert_text'; text: string }
  | { kind: 'insert_ruby' }
  | { kind: 'backspace' }
  | { kind: 'move_caret'; delta: -1 | 1 }
  | { kind: 'commit' }
  | { kind: 'cancel' };

type LyricHandler = (action: LyricAction) => void | Promise<void>;

let activeLyricHandler: LyricHandler | null = null;

export function registerLyricActionHandler(fn: LyricHandler): () => void {
  activeLyricHandler = fn;
  return () => {
    if (activeLyricHandler === fn) activeLyricHandler = null;
  };
}

export function dispatchLyricAction(action: LyricAction): void {
  if (activeLyricHandler) {
    void activeLyricHandler(action);
  }
}
