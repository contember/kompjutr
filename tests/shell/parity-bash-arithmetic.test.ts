// `$(( … ))` is compared with Bash under the controlled environment in
// shell-parity.ts: values, side effects, diagnostics, and exit status.

import { describe, expect, it } from "vitest";

import { createFilesystem } from "../../packages/do/src/fs/filesystem.js";
import { createShell } from "../../packages/do/src/shell/index.js";
import { TestDatabase } from "../helpers/db.js";
import { agreeWithBash, compareWithBash, REAL_BASH } from "../helpers/shell-parity.js";

const ENV = { x: "", y: "", i: "", a: "", e: "" };

async function compare(source: string, env: Readonly<Record<string, string>> = ENV): Promise<void> {
  agreeWithBash(await compareWithBash(source, { env }));
}

describe.skipIf(!REAL_BASH)("arithmetic expansion matches Bash", () => {
  it("follows C precedence and 64-bit wrapping", async () => {
    await compare(
      "echo $((1+2*3)) $(( 2**10 )) $((7/2)) $((-7 % 3)) $((-2**2)) $(( (1+2) * (3+4) ))",
    );
    await compare(
      "echo $((9223372036854775807 + 1)) $((1<<65)) $((-9>>1)) $((6&3)) $((6|3)) $((6^3))",
    );
    await compare(
      "echo $((3 > 2 && 2 > 3 || 1)) $((!0)) $((~0)) $((5>=5)) $((4<=3)) $((1==1)) $((1!=1))",
    );
    await compare('echo "$((1,2))" $(( 1 ? 2 : 3 )) $(( 0 ? 2 : 3 ))');
  });

  it("reads Bash's number bases", async () => {
    await compare("echo $((2#101 + 0x1f)) $((010)) $((0x)) $((64#_@)) $((36#zz)) $((10#08))");
  });

  it("assigns, increments, and evaluates variables recursively", async () => {
    await compare("x=5; echo $((x+=2)) $x $((x++)) $x $((--x)) $x", ENV);
    await compare("i=0; echo $((i++)) $((i++)) $((++i)) $i", ENV);
    await compare("x=5; y=x; echo $((y)) $((y+1)) $(( y = 2 )) $x $y", ENV);
    await compare("echo $(( x = 3, x * 2 )) $x", ENV);
    await compare("x=0; echo $(( 0 && (x = 1) )) $(( 1 || (x = 2) )) $x", ENV);
  });

  it("expands parameters and substitutions in the expression first", async () => {
    await compare('a=3; echo $(( a * $a )) "$(( $(echo 6) * 7 ))" $(( 1 + `echo 2` ))', ENV);
    await compare('echo "$(( "1" + 2 ))" $(( $(( 1 + 1 )) * 2 )) "a$((3))b"');
    await compare(`echo \${e:-$((1+2))} "\${e:-$((4))}"`, ENV);
    await compare("cat <<E\nv=$((2*21))\nE");
    await compare("echo $(( 1 + \\\n2 )) $((1 +\n2))");
  });

  it("reads `$((` as a substitution when its parentheses do not close as `))`", async () => {
    await compare("echo $((echo a) | tr a b)");
  });

  it("ends the shell with Bash's diagnostic and status 1 on an error", async () => {
    await compare("echo $((1/0)); echo after");
    await compare('echo "$(( 1 % 0 ))"; echo after');
    await compare("echo $((1 +)); echo after");
    await compare("echo $(( 08 )); echo after");
    await compare("echo $(( 1 ? : 3 )); echo after");
    await compare("echo $((2**-1)); echo after");
    await compare("x=x; echo $((x)); echo after", ENV);
  });

  it("ends only a subshell or a pipeline stage", async () => {
    await compare("( echo $((1/0)) ); echo st=$?; echo $((1/0)) | cat; echo st=$?");
  });

  it("fails an unset variable under set -u as a parameter error", async () => {
    await compare("set -u; echo $(( zz + 1 )); echo after");
  });
});

describe("arithmetic refusals", () => {
  it("refuses an array subscript instead of reading it as 0", async () => {
    const shell = createShell({ fs: createFilesystem(new TestDatabase()), cwd: "/" });
    const run = await shell.run("echo $(( a[1] ))");
    expect(run.exitCode).toBe(2);
    expect(run.stderr).toContain("array subscript in a[…] is not supported");
  });
});
