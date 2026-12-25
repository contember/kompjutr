// Expansion bound to one shell and one command: substitutions run against the
// shell's state and report through the stderr bound at that point, and the
// command remembers its last substitution's status, which is the status of a
// command that turns out to have no name.

import type { Plan } from "../../plan/types.js";
import type { DiagnosticPort, Frame, Runtime, SubstitutionIO } from "../compound/frame.js";
import type { ShellState } from "../compound/state.js";
import type { BoundedFs } from "../context.js";
import type { WorkingDirectory } from "../files/directory.js";
import type { Captured, Expansion, Parameters } from "./segments.js";

/** Shared by every expansion of one command. */
export interface SubstitutionStatus {
  last: number | null;
}

export class ShellExpansion implements Expansion {
  readonly fs: BoundedFs;

  constructor(
    private readonly frame: Frame,
    private readonly runtime: Runtime,
    private readonly io: SubstitutionIO,
    readonly status: SubstitutionStatus,
    readonly parameters: Parameters = frame.shell.parameters(),
  ) {
    this.fs = runtime.fs;
  }

  get directory(): WorkingDirectory {
    return this.frame.shell.directory;
  }

  async substitute(body: Plan): Promise<Captured> {
    const substituted = await this.runtime.substitute(body, this.frame, this.io);
    this.frame.shell.status = substituted.status;
    this.status.last = substituted.status;
    return substituted;
  }

  /** The same command, expanding in a copy of its shell. */
  within(shell: ShellState): ShellExpansion {
    return new ShellExpansion({ ...this.frame, shell }, this.runtime, this.io, this.status);
  }

  /** The same command, its substitutions' stderr bound to `stderr`. */
  reporting(stderr: DiagnosticPort): ShellExpansion {
    return new ShellExpansion(
      this.frame,
      this.runtime,
      { ...this.io, stderr },
      this.status,
      this.parameters,
    );
  }

  /**
   * The same command while its prefix assignments expand: each value sees the
   * ones before it, and a substitution sees them exported, as in Bash.
   * `values` grows as the assignments are made.
   */
  exporting(values: ReadonlyMap<string, string>): ShellExpansion {
    const shell = this.parameters;
    const parameters: Parameters = {
      value: (name) => values.get(name) ?? shell.value(name),
      positional: () => shell.positional(),
      assign: (name, value) => shell.assign(name, value),
      get nounset() {
        return shell.nounset;
      },
    };
    return new ShellExpansion(
      this.frame,
      this.runtime,
      { ...this.io, exports: values },
      this.status,
      parameters,
    );
  }
}

/** Where `2>/dev/null` sends a substitution's diagnostics. */
export const DROPPED: DiagnosticPort = {
  writeBytes: () => {},
  write: async (stream) => {
    for await (const _chunk of stream) {
      // Pull to completion so lazy status and cleanup settle.
    }
  },
  limit: () => 0,
  discards: true,
};
