import { StringDecoder } from 'node:string_decoder';

const mousePrefix = '\x1b[<';
const mouseReport = /^(\d{1,3});(\d{1,7});(\d{1,7})([Mm])$/;
const partialReportTimeout = 50;
const csi = '\x1b[';
const csiFields = /^[0-?]*[ -/]*/;

export interface TerminalWheelEvent {
  readonly x: number;
  readonly y: number;
  readonly direction: -1 | 1;
}

export interface TerminalSelectionEvent {
  readonly x: number;
  readonly y: number;
  readonly kind: 'down' | 'drag' | 'up';
}

export interface TerminalRightClickEvent {
  readonly x: number;
  readonly y: number;
  readonly kind: 'down' | 'up';
}

export function createTerminalInput(
  keyboard: (text: string) => void,
  wheel: (event: TerminalWheelEvent) => void,
  select?: (event: TerminalSelectionEvent) => void,
  rightClick?: (event: TerminalRightClickEvent) => void,
  escape?: () => void,
) {
  let decoder = new StringDecoder('utf8');
  let pending = '';
  let timer: ReturnType<typeof setTimeout> | undefined;

  function flushPartial() {
    const partial = pending;
    pending = '';
    // A truncated mouse report has no keyboard meaning. A bare Escape still does.
    if (partial === '\x1b' && escape) escape();
    else if (partial && !partial.startsWith(mousePrefix)) keyboard(partial);
  }

  return {
    write(chunk: Buffer | string) {
      clearTimeout(timer);
      const input = pending + (typeof chunk === 'string' ? chunk : decoder.write(chunk));
      pending = '';
      let cursor = 0;
      for (let start = input.indexOf(csi); start >= 0; start = input.indexOf(csi, cursor)) {
        if (start > cursor) keyboard(input.slice(cursor, start));
        const isMouse = input.startsWith(mousePrefix, start);
        const prefixLength = isMouse ? mousePrefix.length : csi.length;
        const fields = (isMouse ? /^[0-9;]*/ : csiFields).exec(input.slice(start + prefixLength))![0];
        const end = start + prefixLength + fields.length;
        if (end === input.length) {
          // Keep only plausible incomplete reports between input chunks.
          if (fields.length <= (isMouse ? 19 : 64)) pending = input.slice(start);
          cursor = end;
          break;
        }
        const terminator = input[end];
        cursor = end;
        if (!isMouse) {
          if (terminator! >= '@' && terminator! <= '~') cursor++;
          keyboard(input.slice(start, cursor));
          continue;
        }
        if (terminator !== 'M' && terminator !== 'm') continue;
        cursor++;
        const report = mouseReport.exec(fields + terminator);
        if (!report) continue;
        const button = Number(report[1]) & ~28; // Strip Shift, Alt and Ctrl.
        const point = { x: Number(report[2]), y: Number(report[3]) };
        if (report[4] === 'M' && (button === 64 || button === 65)) {
          wheel({ ...point, direction: button === 64 ? -1 : 1 });
        } else if (button === 0 || (button === 32 && report[4] === 'M')) {
          select?.({ ...point, kind: report[4] === 'm' ? 'up' : button === 32 ? 'drag' : 'down' });
        } else if (button === 2) {
          rightClick?.({ ...point, kind: report[4] === 'm' ? 'up' : 'down' });
        }
      }
      const tail = input.slice(cursor);
      const partialPrefix = tail.endsWith('\x1b[') ? 2 : tail.endsWith('\x1b') ? 1 : 0;
      if (partialPrefix) pending = tail.slice(-partialPrefix);
      const keys = tail.slice(0, tail.length - partialPrefix);
      if (keys) keyboard(keys);
      if (pending) {
        timer = setTimeout(flushPartial, partialReportTimeout);
        timer.unref();
      }
    },
    reset() {
      clearTimeout(timer);
      pending = '';
      decoder = new StringDecoder('utf8');
    },
  };
}
