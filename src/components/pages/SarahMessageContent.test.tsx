import React from "react";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { SarahMessageContent } from "./SarahMessageContent";

describe("SarahMessageContent", () => {
  it("renders structured Arabic-friendly markdown blocks", () => {
    const html = renderToStaticMarkup(
      <SarahMessageContent text={"## ملخص\nتم **اعتماد** العملية.\n\n- الخطوة الأولى\n- الخطوة الثانية\n\n> ملاحظة مهمة"} />,
    );
    expect(html).toContain("<strong");
    expect(html).toContain("<ul");
    expect(html).toContain("الخطوة الثانية");
    expect(html).toContain("<blockquote");
  });

  it("renders fenced code as escaped preformatted text", () => {
    const html = renderToStaticMarkup(
      <SarahMessageContent text={"```sql\nselect <script> from customers;\n```"} />,
    );
    expect(html).toContain("<pre");
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("<script>");
  });

  it("renders only safe HTTP(S) links as clickable anchors", () => {
    const html = renderToStaticMarkup(
      <SarahMessageContent text={"[افتح الرابط](https://example.com/path) أو https://example.org"} />,
    );
    expect(html).toContain('href="https://example.com/path"');
    expect(html).toContain('href="https://example.org"');
    expect(html).toContain('rel="noopener noreferrer"');
  });

  it("renders markdown tables without losing cells", () => {
    const html = renderToStaticMarkup(
      <SarahMessageContent text={"| العميل | الرصيد |\n|---|---:|\n| أحمد | 20 ₪ |"} />,
    );
    expect(html).toContain("<table");
    expect(html).toContain("<th");
    expect(html).toContain("أحمد");
    expect(html).toContain("20 ₪");
  });
});
