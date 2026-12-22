# Module boundaries

An application of several modules (a modulith) stays changeable while each module reaches the others
through what they offer, and not through their tables or their insides. A compiler checks this only in
part. This contract says what an application declares and what the check of each language reports. It is
a check of the source at build time: nothing of it runs in the service.

The vectors are `conformance/modules/sql.json` (section 4) and `conformance/modules/rules.json`
(sections 2, 3 and 5). The declaration, the findings' keys and the baseline are the same in every
language; how the code is read, and the command, follow the language (section 6).

## 1. Words

- A **module** is a set of directories with one owner of its rules and its tables: `orders`, `transport`.
- A **unit** is what the language imports: a Go or Java package, a TypeScript file, a Rust module. It is
  named by its directory (its file in TypeScript and Rust) relative to the declaration, with `/`.
- A **root** puts the application together: `main`, the one build function, the tools.
- A **shared** unit belongs to no module and knows none.

## 2. The declaration: `modules.yaml`

It is in the application's own directory, and every path in it is relative to that directory.

```yaml
version: 1
roots: [., app, tools]
shared: [internal/money]
queries: [sql]              # directories of SQL outside the modules' own directories
modules:
  orders:
    paths: [internal/orders]
  transport:
    paths: [internal/transport]
    uses: [orders]          # the modules it may import
    queries: [sql/trips.sql] # its files under a `queries` directory
    tables: [trip_notes]    # tables it owns that another module's migration created
    reads: [transport_orders] # tables of other modules its SQL may read
```

- `version` is 1; an unknown key, another version, no modules, a module without paths, a path given
  twice, a path that is absolute, not clean, outside the directory or not there, and a `uses` that names no other
  module are errors: the check does not run.
- A path covers the units at and below it, and the longest path wins, so a module inside another's
  directory can be declared. The path `.` covers the units directly in the directory, and not those below.

## 3. Imports

Tests are not checked: a test may need several modules at once. For the rest:

| Finding | Key |
|---|---|
| A unit that no entry covers | `unplaced <unit>` |
| An import of a module that the importing module's `uses` does not name, or by a shared unit | `import <unit> -> <unit>` |
| An import of a root by a unit that is not one | `import <unit> -> <unit>` |
| A `uses` that no import needs | `unneeded-use <module> -> <module>` |
| A `uses` that leads back to the module that declares it, directly or through others | `cycle <module> -> <module>` |

## 4. Tables

**Owner.** A table belongs to the module that names it in `tables`; otherwise to the module under whose
paths the migration that created it is. A migration is a `.sql` file in a migrations directory
(section 6). `CREATE TABLE` gives a table to the module, `ALTER TABLE … RENAME TO` moves the name,
`DROP TABLE` ends it, and a partition (`PARTITION OF`) is no table of its own. Files are read in the
order of their names. The longest path decides here too. A table with two owners is an error. A table
that a migration of the application creates and no module owns is a finding; a table that no migration of
the application creates (a framework's) is not checked.

**Use.** Every SQL statement of a module is read: its `.sql` files that are not migrations, and the
statements written as strings in its source (a string whose first word is `SELECT`, `INSERT`, `UPDATE`,
`DELETE`, `WITH`, `MERGE`, `TRUNCATE`, `LOCK` or `COPY`). Generated source is not read twice. The reader
is not a parser of SQL. It finds the owned tables that stand where a table stands: after `FROM`, `JOIN`,
`USING`, `INTO` and `UPDATE`, and after the commas of a `FROM` list. It leaves out comments, string
literals, the names a `WITH` defines, `IS DISTINCT FROM`, `JOIN … USING (columns)` and the `UPDATE` of a
row lock or an upsert. `sql.json` has a case for each.

Where a language's query builder names tables outside SQL text (Kysely in TypeScript), the names given to
its table calls count as well: `selectFrom`, `from`, `using` and the joins read; `insertInto`,
`replaceInto`, `updateTable`, `deleteFrom` and `mergeInto` write.

| Finding | Key |
|---|---|
| A module writes a table of another | `write <file> -> <table>` |
| A module reads a table of another that its `reads` does not name | `read <file> -> <table>` |
| A table created by a migration outside every module, that no module names in `tables` | `unowned <table>` |
| A `reads` that no statement needs | `unneeded-read <module> -> <table>` |
| A file under a `queries` directory that no module names | `unclaimed <file>` |

`reads` never allows a write. A `reads` that names no table of another module is an error.

## 5. The baseline: `modules.baseline`

An application that adopts the check records the findings it already has, one key a line, sorted;
a line that starts with `#` is a comment. It only shrinks:

- The check fails on a finding that is not in the file, and on a line whose finding is gone.
- Only `import`, `cycle`, `write` and `read` findings can be recorded. The others are mistakes in the
  declaration and are corrected at once.
- The command that rewrites the file removes the fixed lines. It adds new ones only when asked to by
  name (`accept-new`), which is for the day the check is introduced.
- An empty baseline is no file.

A key holds no line number, so moving code makes no new finding.

## 6. Each language

| | Go | Java | TypeScript | Rust |
|---|---|---|---|---|
| The check | `seronimodules` (`go/cmd/seronimodules`): `check`, `baseline`, `exports`, `init` | `ModuleBoundaries` in `seroni-testing`, called by a test | `seroni-lint modules` (`@seroni/lint`) | `cargo seroni modules check` |
| A unit | the package's directory | the package's directory under the source root | the file, without its extension | the module's file, without its extension |
| What is read | `go list` and the source | the compiled classes and the SQL resources | the imports, type-only ones included | `use` and paths that start with `crate` |
| A migrations directory | named `migrations` | a directory under `db/migration` | named `migrations`, or below one | named `migrations`, or below one |
| What keeps a module's queries to it | `<module>/internal/dbq` | package-private query interfaces | the check | `pub(in crate::<module>)` |

In Java a path is relative to the source roots, which are read as one tree (`com/example/orders`,
`db/migration/orders`), and the compiler leaves no trace of a use of another class's constant alone, so
such a use is neither found nor needs declaring.

What a test is follows the language's custom, and is not a unit. Where a unit is a file, a path of the
declaration names a directory or one file without its extension, and `.` covers the files directly in the
directory. TypeScript's units are the files of `tsconfig.json` and its referenced projects. A service's own
YAML reader may take a subset: write lists as `[a, b]` on one line, or indented under their key.

## 7. What it does not do

It does not judge a design: a module may use ten others if the file says so. It does not follow SQL
that is put together from variables, nor a table name held in one, and it does not read migrations for what they write.
