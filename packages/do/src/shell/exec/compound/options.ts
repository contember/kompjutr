// The names that start a nested shell, and the options that `set` and they take.

import type { ShellOptions } from "./state.js";

export const NESTED_SHELLS: ReadonlySet<string> = new Set(["bash", "sh"]);

export const OPTION_LETTERS: ReadonlyMap<string, keyof ShellOptions> = new Map([
  ["e", "errexit"],
  ["u", "nounset"],
]);

export const OPTION_NAMES: ReadonlyMap<string, keyof ShellOptions> = new Map([
  ["errexit", "errexit"],
  ["nounset", "nounset"],
  ["pipefail", "pipefail"],
]);

// Bash 5.2's `set -o` names; the unimplemented ones are refused, not rejected as unknown.
export const BASH_OPTION_NAMES = new Set([
  "allexport",
  "braceexpand",
  "emacs",
  "errtrace",
  "functrace",
  "hashall",
  "histexpand",
  "history",
  "ignoreeof",
  "interactive-comments",
  "keyword",
  "monitor",
  "noclobber",
  "noexec",
  "noglob",
  "nolog",
  "notify",
  "onecmd",
  "physical",
  "posix",
  "privileged",
  "verbose",
  "vi",
  "xtrace",
]);
