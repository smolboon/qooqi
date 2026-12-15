import type { DesignLayerTree } from "@qooqi/contracts";
import { describe, expect, it } from "vitest";
import { designSvgAttributeProblem, designSvgUsesCurrentColor } from "./designCanvasSvg.ts";
import {
  diagnosticPayloadKind,
  redactDiagnosticText,
  sanitizeDiagnosticError,
} from "./diagnosticsRedaction.ts";
import {
  resolveAutoFeatureBranchName,
  resolveUniqueQooqiBranchName,
  sanitizeBranchFragment,
} from "./git.ts";
import { compileInlineVisualFormula } from "./inlineVisualFormula.ts";
import { normalizeLineEndings, stripTerminalControlSequences } from "./text.ts";

// Pre-optimization reference implementations for 100% output parity verification.
const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const CSI_C1 = String.fromCharCode(0x9b);
const ST_C1 = String.fromCharCode(0x9c);
const OSC_C1 = String.fromCharCode(0x9d);

const REF_CSI_PATTERN = new RegExp(`(?:${ESC}\\[|${CSI_C1})[0-?]*[ -/]*[@-~]`, "gu");
const REF_OSC_PATTERN = new RegExp(
  `(?:${ESC}\\]|${OSC_C1})[^${BEL}${ESC}${ST_C1}]*(?:${BEL}|${ESC}\\\\|${ST_C1})`,
  "gu",
);

function referenceStripTerminalControlSequences(value: string): string {
  return value.replace(REF_CSI_PATTERN, "").replace(REF_OSC_PATTERN, "");
}

function referenceNormalizeLineEndings(contents: string): string {
  return contents.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
}

function referenceSanitizeBranchFragment(raw: string): string {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/['"`]/g, "")
    .replace(/^[./\s_-]+|[./\s_-]+$/g, "");

  const branchFragment = normalized
    .replace(/[^a-z0-9/_-]+/g, "-")
    .replace(/\/+/g, "/")
    .replace(/-+/g, "-")
    .replace(/^[./_-]+|[./_-]+$/g, "")
    .slice(0, 64)
    .replace(/[./_-]+$/g, "");

  return branchFragment.length > 0 ? branchFragment : "update";
}

function referenceResolveUniqueBranchName(
  existingBranchNames: readonly string[],
  resolvedBase: string,
): string {
  const existingNames = new Set(existingBranchNames.map((branch) => branch.toLowerCase()));
  const conflictComponent = (name: string): number | undefined => {
    const components = name.split("/");
    for (let index = 0; index < components.length; index += 1) {
      if (existingNames.has(components.slice(0, index + 1).join("/"))) {
        return index;
      }
    }
    if ([...existingNames].some((branch) => branch.startsWith(`${name}/`))) {
      return components.length - 1;
    }
    return undefined;
  };
  let component = conflictComponent(resolvedBase);
  if (component === undefined) return resolvedBase;
  const components = resolvedBase.split("/");
  let suffix = 2;
  while (true) {
    const candidateComponents = [...components];
    candidateComponents[component] = `${components[component]}-${suffix}`;
    const candidate = candidateComponents.join("/");
    const conflict = conflictComponent(candidate);
    if (conflict === undefined) return candidate;
    if (conflict < component) {
      component = conflict;
      suffix = 2;
    } else {
      suffix += 1;
    }
  }
}

function referenceDesignSvgUsesCurrentColor(tree: DesignLayerTree, svgLayerId: string): boolean {
  const nodes = new Map(tree.nodes.map((node) => [node.id, node]));
  const seen = new Set<string>();
  const visit = (id: string): boolean => {
    const node = nodes.get(id);
    if (node?.type !== "element" || seen.has(id)) return false;
    seen.add(id);
    return (
      Object.values(node.attributes).some((value) => /currentcolor/i.test(value)) ||
      node.children.some(visit)
    );
  };
  return visit(svgLayerId);
}

describe("Wave 7 shared hot-path optimization parity", () => {
  describe("text", () => {
    it("matches reference normalizeLineEndings across LF, CRLF, CR, and Unicode inputs", () => {
      const cases = [
        "",
        "plain line",
        "line1\nline2\nline3",
        "line1\r\nline2\r\n",
        "line1\rline2\r",
        "mixed\r\nline\rnext\nend\r\r\n",
        "emoji 📌\r\nsecond\rthird\n",
        "no cr ".repeat(500),
      ];
      for (const input of cases) {
        expect(normalizeLineEndings(input), JSON.stringify(input.slice(0, 40))).toBe(
          referenceNormalizeLineEndings(input),
        );
      }
    });

    it("matches reference stripTerminalControlSequences across CSI, OSC, C1, nested, and malformed sequences", () => {
      const cases = [
        "",
        "plain text with [brackets] and (parens) 100%",
        `${ESC}[38;2;215;119;87mTransmuting...${ESC}[0m${ESC}[?25l`,
        `${ESC}[0;1;31mRed${ESC}[0m and ${ESC}[32mGreen${ESC}[m`,
        `${ESC}[1 2"pintermediate${ESC}[0m`,
        `${ESC}]8;;https://example.com${BEL}link${ESC}]8;;${BEL}`,
        `${ESC}]8;;https://example.com${ESC}\\link${ESC}]8;;${ESC}\\`,
        `${ESC}]8;;https://example.com${ST_C1}link${ESC}]8;;${ST_C1}`,
        `${CSI_C1}31mred${CSI_C1}0m`,
        `${OSC_C1}8;;https://example.com${ST_C1}visible${OSC_C1}8;;${ST_C1}`,
        // Nested CSI inside OSC body (CSI stripped first in original two-pass regex)
        `before${ESC}]title${ESC}[31mrest${BEL}after`,
        `before${ESC}]title${CSI_C1}31mrest${BEL}after`,
        // Unterminated / stray ESC sequences
        `${ESC}[123`,
        `${ESC}[123${ESC}[0mkeep`,
        `${ESC}]unterminated`,
        `${ESC}]outer${ESC}]inner${BEL}tail`,
        `${ESC}${ESC}[31mcolored${ESC}[0m`,
        `${ESC}Xnot-csi-or-osc`,
        `${ESC}]empty${ESC}`,
        `prefix ${CSI_C1}bad\n${ESC}[32mok${ESC}[0m suffix`,
        `mixed ${OSC_C1}0;title${BEL} and ${ESC}[?2004hready${ESC}[?2004l`,
        // CSI ending on `]` (0x5d is in @-~)
        `${ESC}[]after`,
      ];
      for (const input of cases) {
        expect(stripTerminalControlSequences(input), JSON.stringify(input)).toBe(
          referenceStripTerminalControlSequences(input),
        );
      }
    });
  });

  describe("inlineVisualFormula", () => {
    const vars = new Set(["a", "b", "c", "d", "total", "tip", "people", "x", "y"]);

    it("evaluates arithmetic, unary chains, powers, and all functions with exact numeric parity", () => {
      const evalCases: Array<[string, Record<string, number>, number]> = [
        ["1 + 2 * 3 - 4 / 2", {}, 5],
        ["2 ^ 3 ^ 2", {}, 512],
        ["-2 ^ 2", {}, -4],
        ["(-2) ^ 2", {}, 4],
        ["--a + +b", { a: 3, b: 4 }, 7],
        ["10 % 4 - .5 + 0.25", {}, 1.75],
        ["round(total * (1 + tip / 100) / people, 2)", { total: 100, tip: 15, people: 3 }, 38.33],
        ["round(3.6)", {}, 4],
        ["round(1.23456, 0)", {}, 1],
        ["round(1.23456, -3)", {}, 1],
        ["round(1.23456, 20)", {}, 1.23456],
        ["floor(a) + ceil(b) + abs(c) + sqrt(d)", { a: 2.9, b: 1.1, c: -5, d: 9 }, 12],
        ["min(a)", { a: 7 }, 7],
        ["min(a, b)", { a: 7, b: 3 }, 3],
        ["min(a, b, c)", { a: 7, b: 3, c: 5 }, 3],
        ["min(a, b, c, d, 1)", { a: 7, b: 3, c: 5, d: 2 }, 1],
        ["max(a)", { a: -4 }, -4],
        ["max(a, b)", { a: -4, b: 2 }, 2],
        ["max(a, b, c)", { a: -4, b: 2, c: 9 }, 9],
        ["max(a, b, c, d, 10)", { a: 1, b: 2, c: 3, d: 4 }, 10],
        // Unicode whitespace around tokens
        ["\u00A0a\u00A0+\u00A0b\u00A0", { a: 10, b: 20 }, 30],
      ];

      for (const [source, values, expected] of evalCases) {
        const compiled = compileInlineVisualFormula(source, vars);
        expect(compiled.ok, source).toBe(true);
        if (compiled.ok) {
          expect(compiled.formula.evaluate(values), source).toBe(expected);
        }
      }

      // NaN / non-finite & signed-zero parity
      const minNegZero = compileInlineVisualFormula("min(a, b, c, d)", vars);
      expect(minNegZero.ok).toBe(true);
      if (minNegZero.ok) {
        expect(Object.is(minNegZero.formula.evaluate({ a: 0, b: -0, c: 1, d: 2 }), -0)).toBe(true);
        expect(minNegZero.formula.evaluate({ a: 1, b: Number.NaN, c: 2, d: 3 })).toBeNaN();
      }
      const missingVar = compileInlineVisualFormula("a + b", vars);
      expect(missingVar.ok).toBe(true);
      if (missingVar.ok) {
        expect(missingVar.formula.evaluate({ a: 1 })).toBeNaN();
      }
      const divZero = compileInlineVisualFormula("a / b", vars);
      expect(divZero.ok).toBe(true);
      if (divZero.ok) {
        expect(divZero.formula.evaluate({ a: 1, b: 0 })).toBeNaN();
      }
    });

    it("preserves exact syntax, arity, and error-priority messages", () => {
      const errorCases: Array<[string, string]> = [
        ["", "formula ends early"],
        ["   ", "formula ends early"],
        ["1 +", "formula ends early"],
        ["(1 + 2", 'expected ")"'],
        ["1 2", 'unexpected "2"'],
        ["1..2", 'unexpected "."'],
        ["1.2.3", 'unexpected ".3"'],
        ["1a", 'unexpected "a"'],
        [") @", 'unexpected "@"'],
        ["unknown_var + 1", 'unknown input "unknown_var"'],
        ["constructor + 1", 'unknown input "constructor"'],
        ["eval(1)", 'unknown function "eval"'],
        ["sqrt()", "sqrt takes 1 value"],
        ["sqrt(1, 2)", "sqrt takes 1 value"],
        ["round()", "round takes 1 to 2 values"],
        ["round(1, 2, 3)", "round takes 1 to 2 values"],
        ["min()", "min takes 1 to 16 values"],
      ];

      for (const [source, expectedError] of errorCases) {
        const compiled = compileInlineVisualFormula(source, vars);
        expect(compiled, source).toEqual({ ok: false, error: expectedError });
      }
    });
  });

  describe("git", () => {
    it("matches reference sanitizeBranchFragment across quotes, separators, length caps, and Unicode", () => {
      const cases = [
        "",
        "   ",
        "'''\"\"\"```",
        "...///___---",
        "simple",
        "Fix 'quoted' API/retry_logic -- handle UTF8 & edge-cases!!!",
        '".leading-dot-in-quotes"',
        "a'b\"c`d",
        "a///b///c",
        "a---b   c...d",
        "a__b___c",
        "a/ /b",
        "feature/foo_bar-baz/123",
        "a".repeat(64),
        `${"a".repeat(63)}-b`,
        `${"a".repeat(60)}____b`,
        `${"a".repeat(63)}/b`,
        `${"a".repeat(80)}`,
        "!@#foo$%^",
        "Über/Café-Bränch",
        "İstanbul/test",
        "hello\u00A0world",
        "🚀 launch feature",
      ];

      for (const input of cases) {
        expect(sanitizeBranchFragment(input), JSON.stringify(input)).toBe(
          referenceSanitizeBranchFragment(input),
        );
      }
    });

    it("matches reference resolveUniqueBranchName across collisions, hierarchies, case, and Unicode", () => {
      const scenarios: Array<{
        readonly existing: readonly string[];
        readonly preferred?: string;
        readonly kind: "feature" | "qooqi";
      }> = [
        { existing: ["main"], preferred: "cache/retry", kind: "feature" },
        { existing: ["feature/cache"], preferred: "cache/retry", kind: "feature" },
        { existing: ["FEATURE/CACHE"], preferred: "cache/retry", kind: "feature" },
        { existing: ["feature/cache/retry"], preferred: "cache", kind: "feature" },
        {
          existing: ["feature/cache", "feature/cache-2/retry/child"],
          preferred: "cache/retry",
          kind: "feature",
        },
        { existing: ["feature", "feature-2"], preferred: "cache/retry", kind: "feature" },
        {
          existing: ["feature/cached", "feature/cacheable/child"],
          preferred: "cache",
          kind: "feature",
        },
        {
          existing: [
            "main",
            ...Array.from({ length: 120 }, (_, i) => `feature/work-${i}/sub`),
            "feature/cache",
            "feature/cache-2/retry",
            "feature/cache-3/retry/leaf",
          ],
          preferred: "cache/retry",
          kind: "feature",
        },
        // Non-ASCII Kelvin sign U+212A lowercases to ASCII "k"
        { existing: ["feature/\u212Aey"], preferred: "key", kind: "feature" },
        { existing: ["qooqi", "qooqi-2"], preferred: "fix-bug", kind: "qooqi" },
        {
          existing: ["qooqi/update", "qooqi/update-2", "qooqi/update-3/child"],
          preferred: "   ",
          kind: "qooqi",
        },
      ];

      for (const scenario of scenarios) {
        if (scenario.kind === "feature") {
          const sanitized = sanitizeBranchFragment(scenario.preferred?.trim() || "feature/update");
          const base = sanitized.startsWith("feature/") ? sanitized : `feature/${sanitized}`;
          expect(resolveAutoFeatureBranchName(scenario.existing, scenario.preferred)).toBe(
            referenceResolveUniqueBranchName(scenario.existing, base),
          );
        } else {
          const base = `qooqi/${sanitizeBranchFragment(scenario.preferred?.trim() || "update")}`;
          expect(resolveUniqueQooqiBranchName(scenario.existing, scenario.preferred)).toBe(
            referenceResolveUniqueBranchName(scenario.existing, base),
          );
        }
      }
    });
  });

  describe("diagnosticsRedaction", () => {
    it("redacts every credential, path, URL, email, IP, and PEM shape consistently", () => {
      const syntheticKey = `${["s", "k"].join("")}-${"A1b2C3d4E5f6G7h8I9j0"}`;
      const syntheticGh = `${["g", "h", "p"].join("")}_${"0123456789abcdefghij"}`;
      const syntheticSlack = `${["x", "o", "x", "b"].join("")}-${"123456-abcdef"}`;
      const syntheticJwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.signaturePart123";
      const pem =
        "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtest\n-----END RSA PRIVATE KEY-----";

      expect(
        redactDiagnosticText("Plain startup log with no sensitive markers at all", {
          homeDir: "/Users/alice",
          maxLength: 200,
        }),
      ).toBe("Plain startup log with no sensitive markers at all");

      expect(redactDiagnosticText(`key ${pem} after`, { maxLength: 64 })).toBe(
        "key [redacted private key] after",
      );

      expect(
        redactDiagnosticText(
          `git@github.com:org/repo.git ssh://git@host/org/repo https://u:p@127.0.0.1:8080/a/b?token=1#frag alice@example.com`,
          { maxLength: 512 },
        ),
      ).toBe("<git-url> <git-url> https://<redacted>@localhost:8080/… <email>");

      expect(
        redactDiagnosticText(
          `bEaReR secret123 Cookie: a=1; b=2 password="top" safeField=ok 10.0.0.1 2001:db8::1 12:34:56`,
          { maxLength: 512 },
        ),
      ).toBe(`Bearer [redacted] Cookie: [redacted]`);

      expect(
        redactDiagnosticText(
          `password="top" safeField=ok 10.0.0.1 2001:db8::1 12:34:56 ${syntheticKey} ${syntheticGh} ${syntheticSlack} ${syntheticJwt}`,
          { maxLength: 512 },
        ),
      ).toBe(
        'password="[redacted]" safeField=ok <ip> <ip> 12:34:56 [redacted] [redacted] [redacted] [redacted]',
      );

      expect(
        redactDiagnosticText("at /Users/alice/dev/project/file.ts\nand C:\\Users\\Bob\\app\\x.ts", {
          homeDir: "/Users/alice",
          maxLength: 512,
        }),
      ).toBe("at ~/…/file.ts\nand ~/…/x.ts");
    });

    it("caps sanitized error stack frames to 30 and preserves payload kinds", () => {
      const stackLines = [
        "RangeError: overflow",
        ...Array.from(
          { length: 45 },
          (_, i) => `    at fn${i} (/Users/alice/app/file${i}.ts:${10 + i}:${i + 1})`,
        ),
      ].join("\n");
      const sanitized = sanitizeDiagnosticError({
        source: "renderer",
        message: "RangeError: boom",
        stack: stackLines,
      });
      expect(sanitized.message).toBe("RangeError at renderer:10:1");
      const frames = sanitized.stack?.split("\n") ?? [];
      expect(frames).toHaveLength(30);
      expect(frames[0]).toBe("at renderer:10:1");
      expect(frames[29]).toBe("at renderer:39:30");

      expect(diagnosticPayloadKind("update.check")).toBe("update");
      expect(diagnosticPayloadKind("update.error")).toBe("update");
      expect(diagnosticPayloadKind("app.start")).toBe("lifecycle");
      expect(diagnosticPayloadKind("app.error")).toBe("error");
      expect(diagnosticPayloadKind("app.renderer-crash")).toBe("crash");
      expect(diagnosticPayloadKind("usage.daily")).toBe("usage");
      expect(diagnosticPayloadKind("beta.installed")).toBe("beta");
      expect(diagnosticPayloadKind("unknown.event")).toBeUndefined();
    });
  });

  describe("designCanvasSvg", () => {
    it("preserves SVG attribute validation and currentColor detection including cycles", () => {
      expect(designSvgAttributeProblem("svg", "viewBox", "0 0 24 24")).toBeNull();
      expect(designSvgAttributeProblem("svg", "viewBox", "0 0 24")).not.toBeNull();
      expect(designSvgAttributeProblem("path", "stroke-dasharray", "none")).toBeNull();
      expect(designSvgAttributeProblem("path", "stroke-dasharray", "4 2")).toBeNull();
      expect(designSvgAttributeProblem("path", "stroke-dasharray", "4 bad")).not.toBeNull();
      expect(designSvgAttributeProblem("path", "fill", "url(#g) rgb(1, 2, 3)")).toBeNull();
      expect(
        designSvgAttributeProblem("path", "fill", "URL(https://evil.example/x)"),
      ).not.toBeNull();
      expect(designSvgAttributeProblem("path", "ONCLICK", "x()")).not.toBeNull();
      expect(designSvgAttributeProblem("path", "XMLNS", "http://example.com")).not.toBeNull();
      expect(designSvgAttributeProblem("path", "data-test_1", "ok")).toBeNull();

      const cyclicWithCurrentColor: DesignLayerTree = {
        roots: ["s"],
        nodes: [
          { id: "s", type: "element", tag: "svg", attributes: {}, children: ["g1", "g2"] },
          { id: "g1", type: "element", tag: "g", attributes: {}, children: ["s"] },
          {
            id: "g2",
            type: "element",
            tag: "path",
            attributes: { stroke: "CURRENTCOLOR" },
            children: [],
          },
        ],
      };
      const cyclicWithoutCurrentColor: DesignLayerTree = {
        roots: ["s"],
        nodes: [
          { id: "s", type: "element", tag: "svg", attributes: {}, children: ["g1"] },
          {
            id: "g1",
            type: "element",
            tag: "path",
            attributes: { fill: "#123456", stroke: "none" },
            children: ["s"],
          },
        ],
      };
      expect(designSvgUsesCurrentColor(cyclicWithCurrentColor, "s")).toBe(
        referenceDesignSvgUsesCurrentColor(cyclicWithCurrentColor, "s"),
      );
      expect(designSvgUsesCurrentColor(cyclicWithoutCurrentColor, "s")).toBe(
        referenceDesignSvgUsesCurrentColor(cyclicWithoutCurrentColor, "s"),
      );
      expect(designSvgUsesCurrentColor(cyclicWithoutCurrentColor, "missing")).toBe(false);
    });
  });
});
