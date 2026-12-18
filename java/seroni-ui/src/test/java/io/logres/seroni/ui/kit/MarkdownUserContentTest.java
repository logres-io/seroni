package io.logres.seroni.ui.kit;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.jsoup.Jsoup;
import org.jsoup.nodes.Document;
import org.jsoup.nodes.Element;
import org.junit.jupiter.api.Test;

/** The rules of markdown.md, "Ids from the content" (owner ruling 2026-12-18); the Go cases of TestUserContentPrefix. */
class MarkdownUserContentTest {

  private static final Map<String, String[]> CASES = new LinkedHashMap<>();

  static {
    CASES.put("rule 1: a heading's id", new String[] {"# Setup\n", "<h1 id=\"user-content-setup\">Setup</h1>"});
    CASES.put("rule 1: a repeated heading is numbered before the prefix", new String[] {"# Setup\n\n## Setup\n", "<h2 id=\"user-content-setup-1\">Setup</h2>"});
    CASES.put("rule 1: always prefixed, even when it starts with the prefix", new String[] {"# user-content-x\n", "<h1 id=\"user-content-user-content-x\">"});
    CASES.put("rule 1: an id in raw HTML", new String[] {"<p id=\"flash\">x</p>", "<p id=\"user-content-flash\">x</p>"});
    CASES.put("rule 1: a raw id on a link", new String[] {"<a id=\"top\" href=\"/a\">t</a>", "id=\"user-content-top\""});
    CASES.put("rule 2: a name the policy keeps", new String[] {"<map name=\"m\"></map>", "<map name=\"user-content-m\">"});
    CASES.put("rule 3: an in-page link", new String[] {"[go](#setup)", "<a href=\"#user-content-setup\">go</a>"});
    CASES.put("rule 3: an absolute link with a fragment stays", new String[] {"[go](https://example.com/page#setup)", "<a href=\"https://example.com/page#setup\">go</a>"});
    CASES.put("rule 3: a relative link with a fragment stays", new String[] {"[go](/docs#setup)", "<a href=\"/docs#setup\">go</a>"});
    CASES.put("rule 3: an encoded fragment keeps its encoding", new String[] {"[go](#caf%C3%A9)", "<a href=\"#user-content-caf%C3%A9\">go</a>"});
    CASES.put("rule 3: an area link", new String[] {"<map name=\"m\"><area href=\"#top\" shape=\"rect\" coords=\"1,2,3,4\"></map>", "<area href=\"#user-content-top\""});
    CASES.put("rule 3: usemap", new String[] {"<img src=\"/a.png\" usemap=\"#m\">", "usemap=\"#user-content-m\""});
    CASES.put("rule 3: a cell's headers", new String[] {"<table><tr><td headers=\"a  b\">1</td></tr></table>", "<td headers=\"user-content-a user-content-b\">"});
    CASES.put("rule 4: the value is escaped as before", new String[] {"<span id=\"a&amp;b\">z</span>", "<span id=\"user-content-a&amp;b\">z</span>"});
    CASES.put("rule 4: a refused id is not given one", new String[] {"<p id=\"\">x</p>", "<p>x</p>"});
  }

  @Test
  void everyRuleHasItsCase() {
    assertThat(CASES).hasSize(15);
    List<String> failures = new ArrayList<>();
    CASES.forEach(
        (name, c) -> {
          String out = MarkdownHtml.html(c[0]);
          if (!out.contains(c[1])) failures.add(name + ": output lacks " + c[1] + "\n" + out);
          failures.addAll(check(out));
        });
    assertThat(failures).isEmpty();
  }

  /** A hash-only link and an absolute link keep their bytes; "#" alone is not a fragment. */
  @Test
  void aBareHashAndAnythingBeforeTheHashStay() {
    assertThat(MarkdownHtml.html("[a](#)")).contains("<a href=\"#\">a</a>");
  }

  @Test
  void aTagTheRulesDoNotTouchIsWrittenAsTheSanitiserWroteIt() {
    String out = MarkdownHtml.html("<input type=checkbox disabled checked> [x](/a) `c`\n\n| a |\n|:-:|\n| 1 |\n");
    assertThat(out).contains("<a href=\"/a\">x</a>").contains("<code>c</code>").doesNotContain("user-content-");
  }

  @Test
  void hostileInputIsStillRefused() {
    String out =
        MarkdownHtml.html(
            "<p id=\"x\" onclick=\"a()\">t</p><a href=\"javascript:alert(1)\" id=\"j\">j</a><area href=\"javascript:1\" shape=\"rect\" coords=\"1,2,3,4\"><script id=\"s\">1</script><img src=x onerror=1 usemap=\"javascript:1\">");
    assertThat(out).doesNotContain("onclick").doesNotContain("javascript").doesNotContain("script").doesNotContain("onerror");
  }

  /** Every id and name carries the prefix; every in-page link or usemap does too. */
  private static List<String> check(String out) {
    List<String> bad = new ArrayList<>();
    Document doc = Jsoup.parseBodyFragment(out);
    for (Element e : doc.getAllElements()) {
      for (String a : new String[] {"id", "name"}) {
        if (e.hasAttr(a) && !e.attr(a).startsWith("user-content-")) bad.add("<" + e.tagName() + " " + a + "> lacks the prefix");
      }
      for (String a : new String[] {"href", "usemap"}) {
        String v = e.attr(a);
        if (v.length() > 1 && v.charAt(0) == '#' && !v.startsWith("#user-content-")) bad.add("<" + e.tagName() + " " + a + "=" + v + "> lacks the prefix");
      }
    }
    return bad;
  }
}
