# Contract: build, BOM and publishing (MA item 1)

Status: built 2026-10-10; Maven Central added 2026-12-21 (the first `v*` tag after that change is the
first Central release). No credentials are in the repository.

## 1. What an application needs

An application outside this repository needs **only**:

1. the `framework-bom` import in `dependencyManagement`, at the framework's version;
2. the framework modules it uses, without versions;
3. Java 25 (`maven.compiler.release` 25) and a surefire that runs JUnit 6 (3.x; the framework's own
   build uses 3.6.0);
4. a repository that serves the artifacts (Maven Central, which every build already has; GitHub
   Packages; or the local repository after `./mvnw install`, noting that the poms carry
   `0.1.0-SNAPSHOT` even at a release tag), section 3.

It does **not** need `framework-parent`, Error Prone, NullAway or `.mvn/jvm.config`. Those are the
framework's own build strictness; the framework jars are ordinary Java 25 bytecode. (The first
application copied them because the stop-gap told it to import `framework-parent`.) An application
may still choose Error Prone and NullAway; the guide shows how, as an option.

`examples/locks-demo` is built in the reactor **shaped exactly like such an application**: no
parent, the BOM import, the compiler and surefire plugins, nothing else. If the BOM stops being
enough, the framework's own build fails.

## 2. `framework-bom`

- Artifact `io.logres:seroni-bom`, packaging `pom`, **no parent**. A BOM that
  inherited `framework-parent` would export whatever the parent's `dependencyManagement` holds and
  tie its version to the parent; stand-alone, what an application imports is exactly this file.
- Manages: every framework artifact at the BOM's own version (`${project.version}`), the published
  test-jars (`framework-database`, `framework-redis`, `framework-locks`, `framework-flowcatalyst`,
  `<type>test-jar</type>`, scope `test`), and the versions of every library the framework artifacts
  are built and tested with: jspecify, slf4j-api and slf4j-simple, snakeyaml-engine, HikariCP, the
  PostgreSQL driver, Jedis, Jackson 3 (`jackson-databind`), Jetty (`jetty-server`), the FlowCatalyst
  Java SDK, AssertJ, and the JUnit and Testcontainers BOMs (imported), because the published
  test-jars are compiled against them. Libraries added by later items (Vert.x for the HTTP client)
  are added here.
- `framework-parent` imports `framework-bom` (scope `import`, `${project.version}`). The BOM is the
  **one place versions live**; the parent keeps only build-plugin versions. Maven 3.9 resolves the
  import from the reactor (checked against an empty local repository), so no install step is needed.
  If the two versions ever differ the import cannot resolve and the build fails.
- The Maven plugin `framework-sql-maven-plugin` cannot be managed by a BOM (plugins are not
  imported); an application writes its version, normally a `framework.version` property.

## 3. Publishing (Maven Central and GitHub Packages)

- Maven Central, group `io.logres` (namespace verified on the Central Portal by a DNS TXT record on
  `logres.io`), and GitHub Packages (`distributionManagement` in `seroni-parent`, `seroni-bom` and
  `seroni-app-parent`, which do not inherit one another: repository id `github`, URL
  `https://maven.pkg.github.com/logres-io/seroni`). Every release goes to both, at the same version.
- Published: `seroni-parent`, `seroni-bom`, `seroni-app-parent`, every `seroni-*` jar with its
  sources jar and javadoc jar (profile `release`: `maven-source-plugin` `jar-no-fork`,
  `maven-javadoc-plugin` `jar` with doclint off; `seroni-errorprone` gives javadoc the same
  `jdk.compiler` exports as its compiler), the test-jars, and `seroni-sql-maven-plugin`. Not
  published: the examples (`maven.deploy.skip=true`, and the Central bundle excludes
  `orders-demo`, `orders-demo-jte` and `tickets-trial`, which inherit the `central` profile).
- Profile `central`, in each of the three POMs above: `maven-gpg-plugin` signs every file with the
  Bouncy Castle signer (key from `MAVEN_GPG_KEY`, passphrase from `MAVEN_GPG_PASSPHRASE`, empty for
  a key without one; no `gpg` binary), and `central-publishing-maven-plugin` replaces the deploy
  step with one bundle uploaded to the Central Portal (server id `central`), published
  automatically once Central has validated it (`autoPublish`, `waitUntil=published`). A version on
  Central can never be deleted or replaced.
- Workflow `.github/workflows/publish.yml`, on a pushed tag `v<major>.<minor>.<patch>[-qualifier]`:
  JDK 25 (Temurin) with a `github` server entry from the workflow's own `GITHUB_TOKEN`
  (permissions `contents: read`, `packages: write`); builds and installs the Logres Java SDK
  from the platform repository's `java-sdk/v<sdk version>` tag (section 4); sets every module's
  version from the tag with `versions-maven-plugin:2.19.1:set -DprocessAllModules=true
  -DgenerateBackupPoms=false` (this moves the BOM, the parent, every module and the example's BOM
  import together, checked on a copy of the repository); runs `./mvnw -B -Prelease verify`, the
  whole build including tests (Docker is available on GitHub's Ubuntu runners), before anything is
  uploaded; stops if the organisation secrets `MAVEN_CENTRAL_USERNAME`, `MAVEN_CENTRAL_PASSWORD`
  (a Central Portal user token) or `GPG_SIGNING_KEY` are missing (`GPG_SIGNING_PASSWORD` is the
  key's passphrase, optional); then `./mvnw -B -Prelease,central deploy -DskipTests` (Central) and
  `./mvnw -B -Prelease deploy -DskipTests` (GitHub Packages).
- Versions on `main` stay `-SNAPSHOT`; the tag's version is set only inside the workflow run and is
  not committed back.
- Reading the packages: from Maven Central, a consuming build needs nothing beyond the BOM import.
  GitHub Packages still serves every release but requires authentication for Maven reads even for
  public packages: a `settings.xml` server `github` with a username and a token that has
  `read:packages`. Releases before the first Central one are on GitHub Packages only.

## 4. The Logres Java SDK dependency

`seroni-logres` (and `seroni-data`) depend on `io.logres:logres-sdk` at `seroni-bom`'s
`logres-sdk.version`. The platform repository (`logres-io/logres`) publishes the SDK, on a
`java-sdk/vX.Y.Z` tag, to Maven Central and to its GitHub Packages registry; Maven Central has it
from 0.9.1. The BOM pins 0.9.2, so an application from Maven Central resolves the SDK with no extra
repository. The publish workflow still builds the SDK from the platform repository's tag to compile
the framework (it needs no registry for that) and does not publish it.

## Rulings pending owner

1. **Publishing the SDK.** Settled 2026-12-21: the platform repository publishes `io.logres:logres-sdk`
   to Maven Central (from 0.9.1) and GitHub Packages; this workflow only builds it.
2. **Group id and naming**: group id `io.logres`,
   artifacts `seroni-*` (rebranded from `io.flowcatalyst.framework` / `framework-*`).
3. **First version number**: settled 2026-10-21. `v0.1.0` was tagged first and its publish run failed
   midway (framework-http's rate-limit conformance test depended on the host having an `eth0` network
   interface), leaving ten modules uploaded as 0.1.0; **0.1.0 is incomplete, do not use it**. The release is
   `v0.1.1`, which published all 27 artifacts. The workflow now runs `verify` (everything built and tested)
   before a separate `deploy -DskipTests`, and a `workflow_dispatch` dry run builds and tests without
   uploading, so a test failure cannot leave a half-published version again.
   **`v0.10.0` was tagged (2026-12-10) but never published**: both attempts of its publish run failed in
   `verify` on a race in a test (`LifecycleTest.adoptExistingWritesTheFirstListingActive`, the
   client-lifecycle fill loop listing the test platform before the test served its client), so nothing was
   uploaded as 0.10.0. The tag stays where it is; the release is `v0.10.1`.
4. **Javadoc jars** are produced in profile `release` since publishing moved to Maven Central, which requires them.
