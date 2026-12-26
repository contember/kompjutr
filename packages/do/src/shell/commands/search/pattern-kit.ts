// What the pattern dialects share.

export class PatternError extends Error {
  readonly construct: string;

  constructor(construct: string, message: string) {
    super(message);
    this.name = "PatternError";
    this.construct = construct;
  }
}

/** POSIX classes JS has no syntax for. */
export const POSIX_CLASSES: ReadonlyMap<string, string> = new Map([
  ["alpha", "A-Za-z"],
  ["digit", "0-9"],
  ["alnum", "A-Za-z0-9"],
  ["upper", "A-Z"],
  ["lower", "a-z"],
  ["space", " \\t\\n\\r\\f\\v"],
  ["blank", " \\t"],
  ["punct", "!-\\/:-@\\[-`\\{-~"],
  ["xdigit", "0-9A-Fa-f"],
  ["word", "A-Za-z0-9_"],
  ["cntrl", "\\x00-\\x1f\\x7f"],
  ["print", "\\x20-\\x7e"],
  ["graph", "\\x21-\\x7e"],
]);
