// Pathspecs that name the repository's root or a submodule, and those that only look like it.

import { describe, expect, it } from "vitest";
import type { Op } from "../helpers/differential/ops.js";
import { expectAgreement } from "../helpers/differential/run.js";

const write = (path: string, text: string): Op => ({ op: "write", path, content: { text } });
const ENGINES = ["local", "durable-object"] as const;

describe("rm of the root", () => {
  const setup: Op[] = [
    write("a.txt", "one\n"),
    write("dir/b.txt", "one\n"),
    { op: "addAll" },
    { op: "commit", message: "one" },
  ];

  it.each(["/", "//", "", "/a.txt", "/dir", ".", "./", ".//", "./."])(
    "as Git: '%s'",
    async (path) => {
      for (const engine of ENGINES) {
        for (const more of [{}, { cached: true }, { force: true }]) {
          for (const paths of [[path], ["a.txt", path]]) {
            const rm: Op = { op: "rm", paths, recursive: true, ...more };
            await expectAgreement({ start: "init", engine, setup, ops: [rm] });
          }
        }
      }
    },
  );
});
