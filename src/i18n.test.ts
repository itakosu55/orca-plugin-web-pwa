import { assert, describe, test } from "orca/testing";
import {
  formatAppNameSource,
  formatIconSource,
  getMessages,
  normalizeLanguageSetting,
  normalizeLocaleTag,
  resolveLocale
} from "./i18n.ts";

describe("i18n.ts", () => {
  test("normalizes language settings and locale tags", () => {
    assert.equal(normalizeLanguageSetting("JA"), "ja");
    assert.equal(normalizeLanguageSetting("en"), "en");
    assert.equal(normalizeLanguageSetting("fr"), "auto");
    assert.equal(normalizeLocaleTag("ja-JP"), "ja");
    assert.equal(normalizeLocaleTag("ja_JP.UTF-8"), "ja");
    assert.equal(normalizeLocaleTag("en-US"), "en");
    assert.equal(normalizeLocaleTag(""), null);
  });

  test("resolves locale with auto fallback order", () => {
    assert.equal(resolveLocale("ja", { uiLocale: "en-US" }), "ja");
    assert.equal(resolveLocale("auto", { uiLocale: "ja-JP" }), "ja");
    assert.equal(
      resolveLocale("auto", { env: { LC_ALL: "ja_JP.UTF-8", LANG: "en_US.UTF-8" } }),
      "ja"
    );
    assert.equal(resolveLocale("auto", {}), "en");
  });

  test("provides English and Japanese message catalogs", () => {
    const en = getMessages("en");
    const ja = getMessages("ja");
    assert.equal(en.pluginName, "Web PWA");
    assert.equal(ja.pluginName, "Web PWA");
    assert.notEqual(en.badgeServing, ja.badgeServing);
    assert.equal(formatAppNameSource("en", "tailscale"), en.sourceTailscale);
    assert.equal(formatAppNameSource("ja", "custom"), ja.sourceCustom);
    assert.equal(formatIconSource("en", "local_orca"), en.iconSourceLocalOrca);
    assert.equal(formatIconSource("ja", "local_orca"), ja.iconSourceLocalOrca);
    assert.equal(formatIconSource("en", "bundled"), en.iconSourceBundled);
  });
});
