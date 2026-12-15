import { describe, expect, it } from "vitest";
import { buildArtifactReact, encodeArtifactReact } from "../scripts/buildArtifactReact.ts";
import { decodeArtifactReactRuntime, renderArtifact } from "./artifactRenderer.ts";

describe("artifactRenderer", () => {
  it("round-trips the brotli-encoded React runtime losslessly", async () => {
    const raw = buildArtifactReact();
    const encoded = encodeArtifactReact(raw);
    expect(encoded.length).toBeLessThan(raw.length);
    const decoded = await decodeArtifactReactRuntime(encoded);
    expect(decoded).toBe(raw);
  });

  it("renders raw HTML artifacts unchanged", async () => {
    const html = "<!doctype html><h1>Hello</h1>";
    expect(
      await renderArtifact({
        artifactId: "a-html",
        title: "Hello",
        language: "html",
        source: html,
      }),
    ).toBe(html);
  });

  it("transpiles JSX artifacts and embeds the React runtime", async () => {
    const html = await renderArtifact({
      artifactId: "a-jsx",
      title: "Hi",
      language: "jsx",
      source: "function App() { return <div>Hi</div>; }",
    });
    expect(html).toContain('<div id="root"></div>');
    expect(html).toContain("ReactDOM.createRoot");
    expect(html).toContain('React.createElement("div", null, "Hi")');
  });
});
