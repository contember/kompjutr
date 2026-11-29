// Operands searched in the order typed, when one of them is `-` (stdin) and the
// others are files: each run of file operands is one filesystem search, each
// `-` one stream search, started only when the previous one is drained.

import type { ByteStream } from "../../exec/bytes.js";

export interface SearchSegment {
  readonly stream: ByteStream;
  /** Valid once the stream is drained: 0 selected, 1 not, 2 trouble. */
  status(): number;
  matched(): boolean;
}

export interface SequencedSearch {
  readonly stream: ByteStream;
  status(): number;
  matched(): boolean;
}

export function sequenceSearches(segments: ReadonlyArray<() => SearchSegment>): SequencedSearch {
  let matched = false;
  let failed = false;
  let selected = false;
  // `-q` stops pulling mid-segment, so `matched` also asks the live one.
  let current: SearchSegment | null = null;
  const stream = (async function* (): ByteStream {
    for (const start of segments) {
      current = start();
      yield* current.stream;
      const status = current.status();
      if (status === 2) failed = true;
      if (status === 0) selected = true;
      if (current.matched()) matched = true;
      current = null;
    }
  })();
  return {
    stream,
    status: () => (failed ? 2 : selected ? 0 : 1),
    matched: () => matched || current?.matched() === true,
  };
}

/**
 * Operands split into runs, as `[start, end)` index ranges: `-` alone, or
 * consecutive file operands. Indices, because a file may be named twice.
 */
export function operandRuns(operands: readonly string[]): Array<readonly [number, number]> {
  const runs: Array<readonly [number, number]> = [];
  for (let index = 0; index < operands.length; index++) {
    const last = runs.at(-1);
    if (operands[index] === "-" || last === undefined || operands[last[0]] === "-") {
      runs.push([index, index + 1]);
    } else {
      runs[runs.length - 1] = [last[0], index + 1];
    }
  }
  return runs;
}
