package io.logres.seroni.database;

import static org.assertj.core.api.Assertions.assertThat;

import org.junit.jupiter.api.Test;

/**
 * What a statement is called on its span and in the {@code query} label (tracing contract, section
 * 6.4): the rules of {@code queryName} in {@code go/database/tracer.go}.
 */
class QueryNameTest {

  private static String name(String sql) {
    return QueryName.of(sql).label();
  }

  @Test
  void aNamedQueryIsCalledByTheNameInItsComment() {
    assertThat(name("-- name: FindOrder :one\nSELECT 1")).isEqualTo("FindOrder");
    assertThat(name("  \n\t-- name: find_order_2 :many\nSELECT 1")).isEqualTo("find_order_2");
    assertThat(name("-- name: OnlyAName")).isEqualTo("OnlyAName");
    assertThat(QueryName.of("-- name: FindOrder :one\nSELECT 1").span()).isEqualTo("db FindOrder");
  }

  @Test
  void aNameThatIsNotLettersDigitsAndUnderscoresIsOther() {
    assertThat(name("-- name: find-order :one\nSELECT 1")).isEqualTo("OTHER");
    assertThat(name("-- name: \nSELECT 1")).isEqualTo("OTHER");
    assertThat(name("-- name: " + "a".repeat(101) + " :one\nSELECT 1")).isEqualTo("OTHER");
    assertThat(name("-- name: " + "a".repeat(100) + " :one\nSELECT 1")).isEqualTo("a".repeat(100));
    // a value can never become a label: the comment's name is a fixed alphabet
    assertThat(name("-- name: O'Brien :one\nSELECT 1")).isEqualTo("OTHER");
  }

  @Test
  void anyOtherStatementIsCalledByItsFirstKeyword() {
    assertThat(name("SELECT 1")).isEqualTo("SELECT");
    assertThat(name("  select * from t")).isEqualTo("SELECT");
    assertThat(name("select*from t")).isEqualTo("SELECT");
    assertThat(name("\r\n\tInSeRt INTO t VALUES (?)")).isEqualTo("INSERT");
    assertThat(name("UPDATE t SET a = ?")).isEqualTo("UPDATE");
    assertThat(name("delete from t")).isEqualTo("DELETE");
    assertThat(name("WITH x AS (SELECT 1) SELECT * FROM x")).isEqualTo("WITH");
    assertThat(name("LISTEN fw_flags")).isEqualTo("LISTEN");
    assertThat(name("COMMIT")).isEqualTo("COMMIT");
    assertThat(name("rollback to savepoint a")).isEqualTo("ROLLBACK");
    assertThat(name("DEALLOCATE ALL")).isEqualTo("DEALLOCATE");
    assertThat(name("values (1)")).isEqualTo("VALUES");
    assertThat(QueryName.of("select 1").span()).isEqualTo("db SELECT");
  }

  @Test
  void whatStartsWithNoKnownKeywordIsOther() {
    assertThat(name("")).isEqualTo("OTHER");
    assertThat(name("   ")).isEqualTo("OTHER");
    assertThat(name("SELECTED 1")).isEqualTo("OTHER");
    assertThat(name("(SELECT 1) UNION (SELECT 2)")).isEqualTo("OTHER");
    assertThat(name("-- a comment\nSELECT 1")).isEqualTo("OTHER");
    assertThat(name("/* hint */ SELECT 1")).isEqualTo("OTHER");
    assertThat(name("frobnicate the database")).isEqualTo("OTHER");
    assertThat(name("abcdefghijklmnopqrstuvwxyz")).isEqualTo("OTHER");
    assertThat(name("42")).isEqualTo("OTHER");
  }

  @Test
  void aKeywordIsOneSharedNameSoNamingItAllocatesNothing() {
    assertThat(QueryName.of("select 1")).isSameAs(QueryName.of("SELECT 2"));
    assertThat(QueryName.of("commit")).isSameAs(QueryName.COMMIT);
    assertThat(QueryName.of("???")).isSameAs(QueryName.OTHER);
  }

  @Test
  void aJdbcCallEscapeIsCalledCall() {
    assertThat(name("{call refresh_totals(?)}")).isEqualTo("CALL");
    assertThat(name("{ ? = call upper(?) }")).isEqualTo("CALL");
    assertThat(name("{?=CALL upper(?)}")).isEqualTo("CALL");
    assertThat(name("CALL refresh_totals(?)")).isEqualTo("CALL");
    assertThat(name("{fn now()}")).isEqualTo("OTHER");
    assertThat(name("{caller}")).isEqualTo("OTHER");
    assertThat(name("{")).isEqualTo("OTHER");
    assertThat(name("{ ? call x }")).isEqualTo("OTHER");
  }

  @Test
  void namedQueriesAreCachedAndBoundedByEntriesAndSqlLength() {
    QueryName.clearCacheForTests();
    String namedSql = "-- name: FindOrderById :one\nSELECT id FROM orders WHERE id = ?";
    QueryName first = QueryName.of(namedSql);
    QueryName second = QueryName.of(namedSql);
    assertThat(second).as("repeat lookup returns the cached instance").isSameAs(first);
    assertThat(first.label()).isEqualTo("FindOrderById");
    assertThat(first.span()).isEqualTo("db FindOrderById");
    assertThat(QueryName.cacheSize()).isEqualTo(1);

    // SQL longer than CACHE_MAX_SQL_LENGTH is classified accurately without being cached.
    String longSql =
        "-- name: HugeQuery :many\nSELECT " + "x".repeat(QueryName.CACHE_MAX_SQL_LENGTH + 10);
    QueryName longFirst = QueryName.of(longSql);
    QueryName longSecond = QueryName.of(longSql);
    assertThat(longFirst.label()).isEqualTo("HugeQuery");
    assertThat(longSecond).as("oversized SQL is not cached").isNotSameAs(longFirst);
    assertThat(QueryName.cacheSize()).isEqualTo(1);

    // Cache never exceeds CACHE_MAX_ENTRIES.
    for (int i = 0; i < QueryName.CACHE_MAX_ENTRIES + 100; i++) {
      String sql = "-- name: Query_" + i + " :one\nSELECT " + i;
      assertThat(QueryName.of(sql).label()).isEqualTo("Query_" + i);
    }
    assertThat(QueryName.cacheSize()).isEqualTo(QueryName.CACHE_MAX_ENTRIES);
  }
}
