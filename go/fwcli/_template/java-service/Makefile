# Sample Title. `./mvnw verify` runs what CI runs; run it before every commit.
#
#   make check      compile with Error Prone, NullAway and seroni-errorprone, run all tests
#                   (including OpenAPI drift check), verify checked SQL, and compare CLAUDE.md
#   make generate   regenerate checked SQL and web/openapi.json after a schema, query or API change
#   make run        start the service with APP_ENV=local (logres start, then logres init --framework)

MVNW ?= ./mvnw
MAIN := com.example.samplegroup.Application

.PHONY: check generate run sync list config-schema env-example rules-check classpath

check: rules-check
	$(MVNW) -B verify

generate:
	$(MVNW) -B -Pgenerate-sql -DskipTests package
	$(MVNW) -B test -Dtest=ApplicationTest#theCommittedOpenApiDocumentIsCurrent -Dopenapi.update=true

classpath:
	$(MVNW) -q compile dependency:build-classpath -Dmdep.outputFile=target/classpath.txt

run: classpath
	APP_ENV=local LOGRES_ENABLED=true java -cp "target/classes:$$(cat target/classpath.txt)" $(MAIN)

sync: classpath
	APP_ENV=local LOGRES_ENABLED=true java -cp "target/classes:$$(cat target/classpath.txt)" $(MAIN) sync

list: classpath
	java -cp "target/classes:$$(cat target/classpath.txt)" $(MAIN) list

config-schema: classpath
	java -cp "target/classes:$$(cat target/classpath.txt)" $(MAIN) config-schema

# .env.example is what config-schema --env writes: every setting as a commented line.
env-example: classpath
	java -cp "target/classes:$$(cat target/classpath.txt)" $(MAIN) config-schema --env > .env.example

rules-check:
	@cmp AGENTS.md CLAUDE.md || { echo "CLAUDE.md must be a byte-identical copy of AGENTS.md"; exit 1; }
