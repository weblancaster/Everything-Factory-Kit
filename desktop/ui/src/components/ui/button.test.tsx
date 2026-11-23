import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { Button } from "./button";

test("AC-4: ui/button without type renders type=\"button\"", () => {
  expect(html(<Button>Go</Button>)).toContain('type="button"');
  expect(html(<Button type="submit">Go</Button>)).toContain('type="submit"');
});
