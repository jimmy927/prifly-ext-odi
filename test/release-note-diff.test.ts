import { describe, expect, test } from "bun:test";
import { comparePage, compareTabs } from "../release-note-compare";
import { changesPage, referencedPictures, splitTitle, wordDiff } from "../release-note-diff";

const files = (en: string, fields: Record<string, unknown>) => ({
  "en.md": en,
  "release.json": JSON.stringify(fields),
});
const BASE = { audience: "all", level: "small", summary_en: "S.", picture: "a.webp" };
const META = { editedBy: null, editedAt: null, pictures: ["a.webp"] };

describe("the Changes tab", () => {
  test("unchanged fields say so; changed ones are struck and inserted", () => {
    const html = changesPage(
      "2026-11-27-x",
      files("# Old\n\nSame text.\n", BASE),
      files("# New\n\nSame text.\n", { ...BASE, level: "large" }),
      META,
    );
    expect(html).toContain("<del>Old</del>");
    expect(html).toContain("<ins>New</ins>");
    expect(html).toContain("<del>small</del>");
    expect(html).toContain("<ins>large</ins>");
    expect(html).toMatch(/Summary<\/div><div class="same">S\.<\/div><div class="same">unchanged/);
    expect(html).toContain("Not edited or approved by staff yet");
  });

  test("every value is escaped", () => {
    const html = changesPage(
      "<x>",
      files("# <b>a</b>\n\nx\n", BASE),
      files("# <script>b</script>\n\nx\n", BASE),
      { ...META, editedBy: "<i>Eve</i>" },
    );
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<i>Eve");
    expect(html).toContain("&lt;script&gt;");
  });

  test("pictures: a stem on prod is kept, a new one added, an unreferenced one stays", () => {
    const next = files("# T\n\n![](a.png) ![](c.png)\n", { ...BASE, picture: "c.png" });
    expect(referencedPictures(next)).toEqual(["c.png", "a.png"]);
    const html = changesPage("x", files("# T\n\n", BASE), next, {
      ...META,
      pictures: ["a.webp", "old.webp"],
    });
    expect(html).toContain("a.png · kept");
    expect(html).toContain("c.png · added");
    expect(html).toContain("old.webp · stays, unused");
  });

  test("splitTitle and wordDiff", () => {
    expect(splitTitle("# T\n\nbody\n")).toEqual({ title: "T", body: "body" });
    const diff = wordDiff("a b c", "a x c");
    expect(diff.before).toBe("a <del>b</del> c");
    expect(diff.after).toBe("a <ins>x</ins> c");
  });
});

describe("the side-by-side page", () => {
  const captions = { now: "On prod now", nowNote: "n", next: "After Confirm", nextNote: "m" };

  test("both pages go into escaped srcdoc, prod first", () => {
    const html = comparePage('<p class="a">old & "q"</p>', "<p>new</p>", captions);
    expect(html).toContain(
      'srcdoc="&lt;p class=&quot;a&quot;&gt;old &amp; &quot;q&quot;&lt;/p&gt;"',
    );
    expect(html.indexOf("&gt;old")).toBeLessThan(html.indexOf("&gt;new"));
    expect(html).toContain("On prod now");
    expect(html).toContain("After Confirm");
  });

  test("a view prod lacks shows only the new page", () => {
    const tabs = compareTabs(
      [{ label: "A", html: "old" }],
      [
        { label: "A", html: "new" },
        { label: "B", html: "only" },
      ],
      captions,
    );
    expect(tabs[0]?.html).toContain("srcdoc");
    expect(tabs[1]?.html).toBe("only");
  });
});
