// FILE: inlineVisualFormula.ts
// Purpose: Parses and evaluates the arithmetic formulas of an inline visual calculator
//          block. Agent text, so no eval: a small recursive-descent parser over numbers,
//          input ids, + - * / % ^, parentheses, and a fixed set of functions.
// Layer: Shared runtime utility (gateway validation, web rendering)
// Exports: compileInlineVisualFormula, InlineVisualFormula

type Evaluator = (values: Readonly<Record<string, number>>) => number;

const FUNCTION_ARITIES = {
  min: [1, 16],
  max: [1, 16],
  round: [1, 2],
  floor: [1, 1],
  ceil: [1, 1],
  abs: [1, 1],
  sqrt: [1, 1],
} as const satisfies Record<string, readonly [number, number]>;
type FunctionName = keyof typeof FUNCTION_ARITIES;

const isFunctionName = (name: string): name is FunctionName =>
  Object.hasOwn(FUNCTION_ARITIES, name);

export interface InlineVisualFormula {
  /** NaN when the result is not a finite number (division by zero, sqrt of a negative). */
  readonly evaluate: (values: Readonly<Record<string, number>>) => number;
}

export type CompiledInlineVisualFormula =
  | { readonly ok: true; readonly formula: InlineVisualFormula }
  | { readonly ok: false; readonly error: string };

const TOKEN_NUMBER = 0;
const TOKEN_IDENT = 1;
const TOKEN_SYMBOL = 2;
type TokenKind = typeof TOKEN_NUMBER | typeof TOKEN_IDENT | typeof TOKEN_SYMBOL;

const UNICODE_WHITESPACE = /^\s/;

function isAsciiDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function isIdentStart(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || code === 0x5f;
}

function isIdentContinue(code: number): boolean {
  return isIdentStart(code) || isAsciiDigit(code);
}

function isAllowedSymbol(code: number): boolean {
  return (
    code === 0x2b || // +
    code === 0x2d || // -
    code === 0x2a || // *
    code === 0x2f || // /
    code === 0x25 || // %
    code === 0x5e || // ^
    code === 0x28 || // (
    code === 0x29 || // )
    code === 0x2c // ,
  );
}

interface TokenStream {
  readonly kinds: TokenKind[];
  readonly values: string[];
  readonly numbers: number[];
}

function tokenize(source: string): TokenStream | string {
  const kinds: TokenKind[] = [];
  const values: string[] = [];
  const numbers: number[] = [];
  const len = source.length;
  let i = 0;

  while (i < len) {
    // Skip whitespace (fast path for ASCII, exact fallback for Unicode \s)
    let code = source.charCodeAt(i);
    while (i < len) {
      if (
        code === 0x20 ||
        code === 0x09 ||
        code === 0x0a ||
        code === 0x0d ||
        code === 0x0b ||
        code === 0x0c
      ) {
        i += 1;
        code = i < len ? source.charCodeAt(i) : 0;
      } else if (code >= 0x80 && UNICODE_WHITESPACE.test(source[i]!)) {
        i += 1;
        code = i < len ? source.charCodeAt(i) : 0;
      } else {
        break;
      }
    }
    if (i >= len) break;

    if (
      isAsciiDigit(code) ||
      (code === 0x2e && i + 1 < len && isAsciiDigit(source.charCodeAt(i + 1)))
    ) {
      const start = i;
      if (code === 0x2e) {
        i += 1;
        while (i < len && isAsciiDigit(source.charCodeAt(i))) i += 1;
      } else {
        i += 1;
        while (i < len && isAsciiDigit(source.charCodeAt(i))) i += 1;
        if (
          i + 1 < len &&
          source.charCodeAt(i) === 0x2e &&
          isAsciiDigit(source.charCodeAt(i + 1))
        ) {
          i += 2;
          while (i < len && isAsciiDigit(source.charCodeAt(i))) i += 1;
        }
      }
      const raw = source.slice(start, i);
      kinds.push(TOKEN_NUMBER);
      values.push(raw);
      numbers.push(Number(raw));
      continue;
    }

    if (isIdentStart(code)) {
      const start = i;
      i += 1;
      while (i < len && isIdentContinue(source.charCodeAt(i))) i += 1;
      kinds.push(TOKEN_IDENT);
      values.push(source.slice(start, i));
      numbers.push(0);
      continue;
    }

    if (isAllowedSymbol(code)) {
      kinds.push(TOKEN_SYMBOL);
      values.push(source[i]!);
      numbers.push(0);
      i += 1;
      continue;
    }

    return `unexpected "${source[i]!}"`;
  }

  return { kinds, values, numbers };
}

function buildCallEvaluator(name: FunctionName, args: readonly Evaluator[]): Evaluator {
  switch (name) {
    case "floor": {
      const arg0 = args[0]!;
      return (values) => Math.floor(arg0(values));
    }
    case "ceil": {
      const arg0 = args[0]!;
      return (values) => Math.ceil(arg0(values));
    }
    case "abs": {
      const arg0 = args[0]!;
      return (values) => Math.abs(arg0(values));
    }
    case "sqrt": {
      const arg0 = args[0]!;
      return (values) => Math.sqrt(arg0(values));
    }
    case "round": {
      const arg0 = args[0]!;
      if (args.length === 1) {
        return (values) => Math.round(arg0(values));
      }
      const arg1 = args[1]!;
      return (values) => {
        const value = arg0(values);
        const digits = arg1(values);
        const factor = 10 ** Math.max(0, Math.min(10, Math.trunc(digits)));
        return Math.round(value * factor) / factor;
      };
    }
    case "min": {
      if (args.length === 1) {
        const arg0 = args[0]!;
        return (values) => Math.min(arg0(values));
      }
      if (args.length === 2) {
        const arg0 = args[0]!;
        const arg1 = args[1]!;
        return (values) => Math.min(arg0(values), arg1(values));
      }
      if (args.length === 3) {
        const arg0 = args[0]!;
        const arg1 = args[1]!;
        const arg2 = args[2]!;
        return (values) => Math.min(arg0(values), arg1(values), arg2(values));
      }
      return (values) => {
        let best = args[0]!(values);
        for (let i = 1; i < args.length; i += 1) {
          best = Math.min(best, args[i]!(values));
        }
        return best;
      };
    }
    case "max": {
      if (args.length === 1) {
        const arg0 = args[0]!;
        return (values) => Math.max(arg0(values));
      }
      if (args.length === 2) {
        const arg0 = args[0]!;
        const arg1 = args[1]!;
        return (values) => Math.max(arg0(values), arg1(values));
      }
      if (args.length === 3) {
        const arg0 = args[0]!;
        const arg1 = args[1]!;
        const arg2 = args[2]!;
        return (values) => Math.max(arg0(values), arg1(values), arg2(values));
      }
      return (values) => {
        let best = args[0]!(values);
        for (let i = 1; i < args.length; i += 1) {
          best = Math.max(best, args[i]!(values));
        }
        return best;
      };
    }
  }
}

/** Compiles once; unknown names and syntax errors are reported, never evaluated. */
export function compileInlineVisualFormula(
  source: string,
  variables: ReadonlySet<string>,
): CompiledInlineVisualFormula {
  const stream = tokenize(source);
  if (typeof stream === "string") return { ok: false, error: stream };
  const { kinds, values: tokens, numbers } = stream;
  const tokenCount = tokens.length;
  let position = 0;

  const fail = (message: string): never => {
    throw new FormulaSyntaxError(message);
  };
  const expect = (token: string) => {
    if (tokens[position] !== token) fail(`expected "${token}"`);
    position += 1;
  };

  const parseAdditive = (): Evaluator => {
    let left = parseMultiplicative();
    while (position < tokenCount) {
      const op = tokens[position];
      if (op !== "+" && op !== "-") break;
      position += 1;
      const rhs = parseMultiplicative();
      const lhs = left;
      left =
        op === "+" ? (values) => lhs(values) + rhs(values) : (values) => lhs(values) - rhs(values);
    }
    return left;
  };

  const parseMultiplicative = (): Evaluator => {
    let left = parseUnary();
    while (position < tokenCount) {
      const op = tokens[position];
      if (op !== "*" && op !== "/" && op !== "%") break;
      position += 1;
      const rhs = parseUnary();
      const lhs = left;
      if (op === "*") {
        left = (values) => lhs(values) * rhs(values);
      } else if (op === "/") {
        left = (values) => lhs(values) / rhs(values);
      } else {
        left = (values) => lhs(values) % rhs(values);
      }
    }
    return left;
  };

  const parseUnary = (): Evaluator => {
    const token = tokens[position];
    if (token === "-") {
      position += 1;
      const operand = parseUnary();
      return (values) => -operand(values);
    }
    if (token === "+") {
      position += 1;
      return parseUnary();
    }
    return parsePower();
  };

  const parsePower = (): Evaluator => {
    const base = parsePrimary();
    if (tokens[position] !== "^") return base;
    position += 1;
    const exponent = parseUnary();
    return (values) => base(values) ** exponent(values);
  };

  const parsePrimary = (): Evaluator => {
    if (position >= tokenCount) return fail("formula ends early");
    const kind = kinds[position]!;
    const token = tokens[position]!;
    const numeric = numbers[position]!;
    position += 1;

    if (kind === TOKEN_NUMBER) {
      return () => numeric;
    }
    if (kind === TOKEN_IDENT) {
      if (tokens[position] === "(") {
        if (!isFunctionName(token)) return fail(`unknown function "${token}"`);
        position += 1;
        const args: Evaluator[] = [];
        if (tokens[position] !== ")") {
          args.push(parseAdditive());
          while (tokens[position] === ",") {
            position += 1;
            args.push(parseAdditive());
          }
        }
        expect(")");
        const [minimum, maximum] = FUNCTION_ARITIES[token];
        if (args.length < minimum || args.length > maximum) {
          const count = minimum === maximum ? `${minimum}` : `${minimum} to ${maximum}`;
          fail(`${token} takes ${count} value${count === "1" ? "" : "s"}`);
        }
        return buildCallEvaluator(token, args);
      }
      if (!variables.has(token)) return fail(`unknown input "${token}"`);
      return (values) => values[token] ?? Number.NaN;
    }
    if (token === "(") {
      const inner = parseAdditive();
      expect(")");
      return inner;
    }
    return fail(`unexpected "${token}"`);
  };

  try {
    const evaluateRoot = parseAdditive();
    if (position < tokenCount) fail(`unexpected "${tokens[position]}"`);
    return {
      ok: true,
      formula: {
        evaluate: (values) => {
          const result = evaluateRoot(values);
          return Number.isFinite(result) ? result : Number.NaN;
        },
      },
    };
  } catch (error) {
    if (error instanceof FormulaSyntaxError) return { ok: false, error: error.message };
    throw error;
  }
}

class FormulaSyntaxError extends Error {}
