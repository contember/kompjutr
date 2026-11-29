// The lexical half of Bash's arithmetic: tokens, constants, and the 64-bit
// operations the evaluator shares.

export type Token =
  | { readonly kind: "number" | "name" | "operator"; readonly text: string; readonly start: number }
  | { readonly kind: "end"; readonly text: ""; readonly start: number };

export const wrap = (value: bigint): bigint => BigInt.asIntN(64, value);

const OPERATORS = [
  "<<=",
  ">>=",
  "**",
  "<<",
  ">>",
  "<=",
  ">=",
  "==",
  "!=",
  "&&",
  "||",
  "*=",
  "/=",
  "%=",
  "+=",
  "-=",
  "&=",
  "^=",
  "|=",
];

/**
 * A constant: decimal, `0` octal, `0x` hex, or `BASE#digits` with bases 2 to
 * 64. A string is Bash's message for a malformed one.
 */
export function parseConstant(text: string): bigint | string {
  let base = 10n;
  let rest = text;
  let foundBase = false;
  if (rest.startsWith("0")) {
    rest = rest.slice(1);
    if (rest === "") return 0n;
    if (rest.startsWith("x") || rest.startsWith("X")) {
      base = 16n;
      rest = rest.slice(1);
    } else {
      base = 8n;
    }
    foundBase = true;
  }
  let value = 0n;
  for (let index = 0; index < rest.length; index++) {
    const char = rest.charAt(index);
    if (char === "#") {
      if (foundBase) return "invalid number";
      if (value < 2n || value > 64n) return "invalid arithmetic base";
      base = value;
      value = 0n;
      foundBase = true;
      if (!/^[A-Za-z0-9@_]$/.test(rest.charAt(index + 1))) return "invalid integer constant";
      continue;
    }
    const digit = digitValue(char, base);
    if (digit >= base) return "value too great for base";
    value = wrap(value * base + digit);
  }
  return value;
}

function digitValue(char: string, base: bigint): bigint {
  const code = char.charCodeAt(0);
  if (char >= "0" && char <= "9") return BigInt(code - 48);
  if (char >= "a" && char <= "z") return BigInt(code - 97 + 10);
  if (char >= "A" && char <= "Z") return BigInt(code - 65 + (base <= 36n ? 10 : 36));
  if (char === "@") return 62n;
  return 63n;
}

/** Square-and-multiply under the 64-bit wrap, so a huge exponent costs 64 steps. */
export function power(base: bigint, exponent: bigint): bigint {
  let result = 1n;
  let factor = base;
  let remaining = exponent;
  while (remaining > 0n) {
    if ((remaining & 1n) === 1n) result = wrap(result * factor);
    factor = wrap(factor * factor);
    remaining >>= 1n;
  }
  return result;
}

export function tokenize(expression: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  while (index < expression.length) {
    const char = expression.charAt(index);
    if (char === " " || char === "\t" || char === "\n") {
      index++;
      continue;
    }
    const start = index;
    if (/[0-9]/.test(char)) {
      while (/[A-Za-z0-9#@_]/.test(expression.charAt(index))) index++;
      tokens.push({ kind: "number", text: expression.slice(start, index), start });
      continue;
    }
    if (/[A-Za-z_]/.test(char)) {
      while (/[A-Za-z0-9_]/.test(expression.charAt(index))) index++;
      tokens.push({ kind: "name", text: expression.slice(start, index), start });
      continue;
    }
    const previous = tokens.at(-1);
    const pair = expression.slice(index, index + 2);
    if (pair === "++" || pair === "--") {
      // After a name it is a postfix step; before one a prefix step; otherwise two signs.
      const after = expression
        .slice(index + 2)
        .trimStart()
        .charAt(0);
      if (previous?.kind === "name" || /[A-Za-z_]/.test(after)) {
        tokens.push({ kind: "operator", text: pair, start });
        index += 2;
        continue;
      }
    }
    const operator = OPERATORS.find((candidate) => expression.startsWith(candidate, index));
    const text = operator ?? char;
    tokens.push({ kind: "operator", text, start });
    index += text.length;
  }
  return tokens;
}
