import { describe, expect, it } from "vitest";
import { formatPrRef, parsePrRef, repoSlug } from "../../src/github/pr-ref.js";

describe("parsePrRef", () => {
  it("parses a PR URL", () => {
    expect(parsePrRef("https://github.com/acme/shop-api/pull/42")).toEqual({ owner: "acme", repo: "shop-api", number: 42 });
  });

  it("parses a PR URL with a sub-page, query or trailing slash", () => {
    expect(parsePrRef("https://github.com/acme/shop.web/pull/7/files?diff=split").number).toBe(7);
    expect(parsePrRef("https://github.com/acme/shop/pull/7/").repo).toBe("shop");
  });

  it("parses owner/repo#n shorthand with surrounding whitespace", () => {
    const r = parsePrRef("  acme/shop_api#123 ");
    expect(r).toEqual({ owner: "acme", repo: "shop_api", number: 123 });
    expect(repoSlug(r)).toBe("acme/shop_api");
    expect(formatPrRef(r)).toBe("acme/shop_api#123");
  });

  it.each(["", "acme/shop", "#12", "acme/shop#0", "https://github.com/acme/shop/issues/3", "https://gitlab.com/a/b/pull/1", "acme/shop#12; rm -rf /"])(
    "rejects %j",
    (input) => {
      expect(() => parsePrRef(input)).toThrow(/Invalid PR/);
    },
  );
});
