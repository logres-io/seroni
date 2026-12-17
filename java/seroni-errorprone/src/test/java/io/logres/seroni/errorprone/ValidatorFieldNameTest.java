package io.logres.seroni.errorprone;

import com.google.errorprone.CompilationTestHelper;
import org.junit.jupiter.api.Test;

class ValidatorFieldNameTest {

  private static final String VALIDATOR_STUB =
      """
      package io.logres.seroni.validate;
      import java.util.function.Function;
      public final class Validator<T> {
        public static <T> Validator<T> of(Class<T> type) { return new Validator<>(); }
        public <V> Validator<T> field(String name, Function<T, V> getter, Object... rules) { return this; }
        public <V> Validator<T> nested(String name, Function<T, V> getter, Validator<V> nested) { return this; }
      }
      """;

  @Test
  void flagsMismatchedFieldAndNestedNamesAndAcceptsMatches() {
    CompilationTestHelper.newInstance(ValidatorFieldName.class, getClass())
        .addSourceLines("io/logres/seroni/validate/Validator.java", VALIDATOR_STUB)
        .addSourceLines(
            "Sample.java",
            """
            import io.logres.seroni.validate.Validator;
            class Sample {
              record Address(String street) {}
              record Body(String customer, Address address) {}
              static final class Bean {
                String getDisplayName() { return ""; }
                boolean isActive() { return true; }
              }
              static final Validator<Address> ADDR =
                  Validator.of(Address.class).field("street", Address::street);
              static final Validator<Body> OK =
                  Validator.of(Body.class)
                      .field("customer", Body::customer)
                      .nested("address", Body::address, ADDR);
              static final Validator<Bean> BEAN_OK =
                  Validator.of(Bean.class)
                      .field("displayName", Bean::getDisplayName)
                      .field("active", Bean::isActive);
              static final Validator<Body> BAD =
                  Validator.of(Body.class)
                      // BUG: Diagnostic contains: does not match getter reference ::customer
                      .field("custmer", Body::customer)
                      // BUG: Diagnostic contains: does not match getter reference ::address
                      .nested("addr", Body::address, ADDR);
            }
            """)
        .doTest();
  }
}
