// Line and column filters: cut, tr, nl, rev, tac, paste, comm, seq.

import type { Command } from "../../exec/context.js";
import { comm } from "./comm.js";
import { cut } from "./cut.js";
import { nl } from "./nl.js";
import { paste } from "./paste.js";
import { rev } from "./rev.js";
import { seq } from "./seq.js";
import { tac } from "./tac.js";
import { tr } from "./tr.js";

export const columnCommands: ReadonlyMap<string, Command> = new Map([
  ["comm", comm],
  ["cut", cut],
  ["nl", nl],
  ["paste", paste],
  ["rev", rev],
  ["seq", seq],
  ["tac", tac],
  ["tr", tr],
]);
