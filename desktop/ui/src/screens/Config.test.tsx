import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { ConfigView } from "./Config";
import { previewConfig } from "./config.fixtures";

const text = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ");

test("Share as pack panel renders only when onShare is given (AC-16)", () => {
  const withShare = html(<ConfigView factoryId="f1" {...previewConfig("edit")} onShare={() => undefined} />);
  expect(withShare).toContain('aria-label="Share as pack"');
  expect(text(withShare)).toContain("Publish this factory's goals and workflows to the Marketplace. Commands, repos, models and your examples stay private.");
  expect(text(withShare)).toContain("Share as pack…");
  const without = html(<ConfigView factoryId="f1" {...previewConfig("edit")} />);
  expect(without).not.toContain("Share as pack");
  expect(without).not.toContain("Marketplace");
});

test("the panel is not shown while the config loads or is unreadable", () => {
  expect(html(<ConfigView factoryId="f1" {...previewConfig("loading")} onShare={() => undefined} />)).not.toContain("Share as pack");
});
