//! The crate as its source says it is: the module tree from the crate roots, what each unit names
//! through `use` and through paths, and the statements written as strings.
//!
//! Read with `syn`, so nothing is compiled: modules and paths that only a macro expansion writes are
//! not seen, and every `cfg` but `test` counts as on.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};

use proc_macro2::{Delimiter, Spacing, TokenStream, TokenTree};
use syn::punctuated::Punctuated;
use syn::visit::{self, Visit};
use syn::{Attribute, Expr, ImplItem, Item, Lit, LitStr, Meta, Token, TraitItem, UseTree};

use super::sql;

/// A statement written in the source.
pub(super) struct Statement {
    pub(super) unit: String,
    /// The file, relative to the application's directory.
    pub(super) file: String,
    pub(super) sql: String,
    pub(super) line: usize,
}

/// What the check needs of the source.
#[derive(Default)]
pub(super) struct Source {
    /// Every unit, with the units it imports.
    pub(super) units: BTreeMap<String, BTreeSet<String>>,
    pub(super) statements: Vec<Statement>,
    /// Files under `src` that no `mod` declaration reaches.
    pub(super) unreached: Vec<String>,
}

/// A module's path from its crate root, `["orders", "domain"]`, to its unit.
type ModuleMap = BTreeMap<Vec<String>, String>;

/// One file of a crate.
struct ModuleFile {
    file: String,
    unit: String,
    module: Vec<String>,
    syntax: syn::File,
}

struct Tree<'a> {
    dir: &'a Path,
    modules: ModuleMap,
    files: Vec<ModuleFile>,
    /// Files and directories of test-only modules.
    tests: Vec<PathBuf>,
}

/// The crate roots and the name the library is imported by.
struct Manifest {
    roots: Vec<PathBuf>,
    lib: Option<(PathBuf, String)>,
}

fn manifest(dir: &Path) -> Result<Manifest, String> {
    let table = match fs::read_to_string(dir.join("Cargo.toml")) {
        Ok(text) => {
            Some(toml::from_str::<toml::Table>(&text).map_err(|e| format!("Cargo.toml: {e}"))?)
        }
        Err(_) => None,
    };
    let get = |section: &str, key: &str| {
        table
            .as_ref()
            .and_then(|t| t.get(section)?.get(key)?.as_str())
    };
    let lib_path = PathBuf::from(get("lib", "path").unwrap_or("src/lib.rs"));
    let lib_name = get("lib", "name")
        .or_else(|| get("package", "name"))
        .map(|name| name.replace('-', "_"));

    // The library first: a file both it and a binary declare belongs to the library's tree.
    let mut roots = vec![lib_path.clone(), PathBuf::from("src/main.rs")];
    if let Some(bins) = table.as_ref().and_then(|t| t.get("bin")?.as_array()) {
        roots.extend(
            bins.iter()
                .filter_map(|bin| bin.get("path")?.as_str())
                .map(PathBuf::from),
        );
    }
    if let Ok(entries) = fs::read_dir(dir.join("src/bin")) {
        let mut bins: Vec<PathBuf> = entries
            .filter_map(Result::ok)
            .map(|entry| {
                let path = Path::new("src/bin").join(entry.file_name());
                if path.extension().is_some_and(|e| e == "rs") {
                    path
                } else {
                    path.join("main.rs")
                }
            })
            .collect();
        bins.sort();
        roots.extend(bins);
    }
    roots.retain(|root| dir.join(root).is_file());
    let mut seen = BTreeSet::new();
    roots.retain(|root| seen.insert(root.clone()));
    if roots.is_empty() {
        return Err(format!(
            "{} holds no crate: no src/lib.rs, src/main.rs or src/bin",
            dir.display()
        ));
    }
    let lib = lib_name
        .filter(|_| roots.contains(&lib_path))
        .map(|name| (lib_path, name));
    Ok(Manifest { roots, lib })
}

/// A relative path with `/`, `..` resolved; an error when it leaves the directory.
fn slashed(path: &Path) -> Result<String, String> {
    let mut parts: Vec<String> = Vec::new();
    for part in path.iter() {
        match part.to_string_lossy().as_ref() {
            "." => {}
            ".." => {
                parts
                    .pop()
                    .ok_or_else(|| format!("{} is outside the directory", path.display()))?;
            }
            other => parts.push(other.to_owned()),
        }
    }
    Ok(parts.join("/"))
}

fn unit_of(file: &str) -> String {
    let unit = file.strip_suffix(".rs").unwrap_or(file);
    unit.strip_suffix("/mod").unwrap_or(unit).to_owned()
}

impl Tree<'_> {
    /// Reads the file of module `module`, and every module it declares. `owns_dir` says its modules
    /// lie beside it (a crate root, `mod.rs`, a file named by `#[path]`) and not in a directory of
    /// its own name.
    fn load(&mut self, path: &Path, module: Vec<String>, owns_dir: bool) -> Result<(), String> {
        let file = slashed(path)?;
        let text = fs::read_to_string(self.dir.join(path))
            .map_err(|e| format!("cannot read {file}: {e}"))?;
        let syntax =
            syn::parse_file(&text).map_err(|e| format!("{file}:{}: {e}", e.span().start().line))?;
        if is_test_only(&syntax.attrs) {
            self.tests.push(PathBuf::from(&file));
            return Ok(());
        }
        let unit = unit_of(&file);
        self.modules.insert(module.clone(), unit.clone());
        let file_dir = path.parent().unwrap_or(Path::new("")).to_owned();
        let child_dir = if owns_dir || path.file_name().is_some_and(|n| n == "mod.rs") {
            file_dir.clone()
        } else {
            path.with_extension("")
        };
        self.declared(&syntax.items, &module, &unit, &file_dir, &child_dir)?;
        self.files.push(ModuleFile {
            file,
            unit,
            module,
            syntax,
        });
        Ok(())
    }

    /// Follows the `mod` declarations among `items`.
    fn declared(
        &mut self,
        items: &[Item],
        module: &[String],
        unit: &str,
        path_base: &Path,
        child_dir: &Path,
    ) -> Result<(), String> {
        for item in items {
            let Item::Mod(declaration) = item else {
                continue;
            };
            let name = declaration.ident.to_string();
            let name = name.trim_start_matches("r#");
            let mut child = module.to_vec();
            child.push(name.to_owned());
            let named = path_attribute(&declaration.attrs);
            let test = is_test_only(&declaration.attrs);
            if let Some((_, inner)) = &declaration.content {
                if !test {
                    self.modules.insert(child.clone(), unit.to_owned());
                    let dir = child_dir.join(named.as_deref().unwrap_or(name));
                    self.declared(inner, &child, unit, &dir, &dir)?;
                }
                continue;
            }
            let flat = child_dir.join(format!("{name}.rs"));
            let nested = child_dir.join(name).join("mod.rs");
            let (path, owns_dir) = match &named {
                Some(named) => (path_base.join(named), true),
                None if self.dir.join(&flat).is_file() => (flat, false),
                None => (nested, true),
            };
            if test {
                self.tests.push(PathBuf::from(slashed(&path)?));
                self.tests.push(child_dir.join(name));
            } else {
                self.load(&path, child, owns_dir)?;
            }
        }
        Ok(())
    }
}

#[expect(
    clippy::wildcard_enum_match_arm,
    reason = "syn's enums are non-exhaustive"
)]
fn path_attribute(attrs: &[Attribute]) -> Option<String> {
    attrs.iter().find_map(|attr| match &attr.meta {
        Meta::NameValue(pair) if pair.path.is_ident("path") => match &pair.value {
            Expr::Lit(lit) => match &lit.lit {
                Lit::Str(s) => Some(s.value()),
                _ => None,
            },
            _ => None,
        },
        Meta::Path(_) | Meta::List(_) | Meta::NameValue(_) => None,
    })
}

/// Whether a `cfg` predicate holds only under `test`.
fn requires_test(predicate: &Meta) -> bool {
    match predicate {
        Meta::Path(path) => path.is_ident("test"),
        Meta::List(list) => {
            let Ok(inner) = list.parse_args_with(Punctuated::<Meta, Token![,]>::parse_terminated)
            else {
                return false;
            };
            if list.path.is_ident("all") {
                inner.iter().any(requires_test)
            } else {
                list.path.is_ident("any") && !inner.is_empty() && inner.iter().all(requires_test)
            }
        }
        Meta::NameValue(_) => false,
    }
}

/// `#[cfg(test)]`, `#[test]` and the test attributes of runtimes (`#[tokio::test]`).
fn is_test_only(attrs: &[Attribute]) -> bool {
    attrs.iter().any(|attr| {
        if attr.path().is_ident("cfg") {
            attr.parse_args::<Meta>()
                .is_ok_and(|predicate| requires_test(&predicate))
        } else {
            attr.path()
                .segments
                .last()
                .is_some_and(|s| s.ident == "test")
        }
    })
}

/// Reads one file's references and statements.
struct Reader<'a> {
    file: &'a ModuleFile,
    /// The crate this file is read in.
    modules: &'a ModuleMap,
    /// The library by its name, for a binary that imports it.
    library: Option<(&'a str, &'a ModuleMap)>,
    /// The module the reader is in: the file's, plus inline modules.
    module: Vec<String>,
    generated: bool,
    imports: BTreeSet<String>,
    statements: Vec<Statement>,
}

impl Reader<'_> {
    fn is_child(&self, name: &str) -> bool {
        let mut child = self.module.clone();
        child.push(name.to_owned());
        self.modules.contains_key(&child)
    }

    /// Whether a path that starts with `first` names a module of the crate.
    fn is_ours(&self, first: &str) -> bool {
        matches!(first, "crate" | "self" | "super")
            || self.is_child(first)
            || self.library.is_some_and(|(name, _)| name == first)
    }

    /// Records the unit of the longest module path that `segments` names.
    fn refer(&mut self, segments: &[String], leading_colon: bool) {
        let Some(first) = segments.first().map(String::as_str) else {
            return;
        };
        let library = self.library.filter(|(name, _)| *name == first);
        let mut modules = self.modules;
        let (mut target, mut rest) = match first {
            "crate" if !leading_colon => (Vec::new(), &segments[1..]),
            "self" if !leading_colon => (self.module.clone(), &segments[1..]),
            "super" if !leading_colon => (self.module.clone(), segments),
            _ if !leading_colon && self.is_child(first) => (self.module.clone(), segments),
            _ => {
                let Some((_, library)) = library else {
                    return;
                };
                modules = library;
                (Vec::new(), &segments[1..])
            }
        };
        while let Some((head, tail)) = rest.split_first() {
            if head != "super" {
                break;
            }
            if target.pop().is_none() {
                return;
            }
            rest = tail;
        }
        target.extend(rest.iter().cloned());
        loop {
            if let Some(unit) = modules.get(&target) {
                if *unit != self.file.unit {
                    self.imports.insert(unit.clone());
                }
                return;
            }
            if target.pop().is_none() {
                return;
            }
        }
    }

    fn use_tree(&mut self, prefix: &mut Vec<String>, tree: &UseTree, leading_colon: bool) {
        let name = |ident: &syn::Ident| ident.to_string().trim_start_matches("r#").to_owned();
        match tree {
            UseTree::Path(path) => {
                prefix.push(name(&path.ident));
                self.use_tree(prefix, &path.tree, leading_colon);
                prefix.pop();
            }
            UseTree::Name(last) => self.use_leaf(prefix, name(&last.ident), leading_colon),
            UseTree::Rename(last) => self.use_leaf(prefix, name(&last.ident), leading_colon),
            UseTree::Glob(_) => self.refer(prefix, leading_colon),
            UseTree::Group(group) => {
                for tree in &group.items {
                    self.use_tree(prefix, tree, leading_colon);
                }
            }
        }
    }

    fn use_leaf(&mut self, prefix: &mut Vec<String>, last: String, leading_colon: bool) {
        if last == "self" {
            self.refer(prefix, leading_colon);
        } else {
            prefix.push(last);
            self.refer(prefix, leading_colon);
            prefix.pop();
        }
    }

    fn statement(&mut self, sql: String, line: usize) {
        if !self.generated {
            self.statements.push(Statement {
                unit: self.file.unit.clone(),
                file: self.file.file.clone(),
                sql,
                line,
            });
        }
    }

    fn string(&mut self, literal: &LitStr) {
        let text = literal.value();
        if sql::is_statement(&text) {
            self.statement(text, literal.span().start().line);
        }
    }

    /// Reads the tokens of a macro, which `syn` leaves unparsed: paths, strings, `concat!`, and the
    /// first string of a `query` macro, which is a statement whatever it starts with.
    fn tokens(&mut self, stream: TokenStream, mut query: bool) {
        let tokens: Vec<TokenTree> = stream.into_iter().collect();
        let punct = |i: usize, c: char| matches!(tokens.get(i), Some(TokenTree::Punct(p)) if p.as_char() == c);
        let separator = |i: usize| {
            matches!(tokens.get(i), Some(TokenTree::Punct(p))
                if p.as_char() == ':' && p.spacing() == Spacing::Joint)
                && punct(i + 1, ':')
        };
        let mut i = 0;
        while let Some(token) = tokens.get(i) {
            let here = i;
            i += 1;
            match token {
                TokenTree::Group(group) => self.tokens(group.stream(), query),
                TokenTree::Literal(literal) => {
                    let Ok(literal) = syn::parse_str::<LitStr>(&literal.to_string())
                        .map(|s| LitStr::new(&s.value(), literal.span()))
                    else {
                        continue;
                    };
                    if query {
                        query = false;
                        self.statement(literal.value(), literal.span().start().line);
                    } else {
                        self.string(&literal);
                    }
                }
                TokenTree::Ident(ident) => {
                    let first = ident.to_string();
                    if first == "concat"
                        && punct(here + 1, '!')
                        && let Some(TokenTree::Group(group)) = tokens.get(here + 2)
                    {
                        self.concat(group.stream(), query);
                        query = false;
                        i = here + 3;
                    } else if !(here >= 2 && separator(here - 2))
                        && separator(here + 1)
                        && self.is_ours(&first)
                    {
                        i = self.token_path(&tokens, here, &separator);
                    }
                }
                TokenTree::Punct(_) => {}
            }
        }
    }

    /// Records the path that starts at token `start` and gives the token after it.
    fn token_path(
        &mut self,
        tokens: &[TokenTree],
        start: usize,
        separator: &dyn Fn(usize) -> bool,
    ) -> usize {
        let mut segments = Vec::new();
        let mut i = start;
        while let Some(TokenTree::Ident(ident)) = tokens.get(i) {
            segments.push(ident.to_string());
            i += 1;
            if !separator(i) {
                break;
            }
            i += 2;
        }
        // `use crate::{a, b}` written inside a macro.
        if let Some(TokenTree::Group(group)) = tokens.get(i)
            && group.delimiter() == Delimiter::Brace
            && let Ok(tree) = syn::parse2::<UseTree>(TokenTree::Group(group.clone()).into())
        {
            self.use_tree(&mut segments, &tree, false);
            return i + 1;
        }
        self.refer(&segments, false);
        i
    }

    /// The strings of a `concat!`, read as the one string they are.
    fn concat(&mut self, stream: TokenStream, query: bool) {
        let mut text = String::new();
        let mut line = 0;
        for token in stream {
            if let TokenTree::Literal(literal) = token
                && let Ok(part) = syn::parse_str::<LitStr>(&literal.to_string())
            {
                if line == 0 {
                    line = literal.span().start().line;
                }
                text.push_str(&part.value());
            }
        }
        if query || sql::is_statement(&text) {
            self.statement(text, line);
        }
    }
}

#[expect(
    clippy::wildcard_enum_match_arm,
    reason = "syn's enums are non-exhaustive"
)]
fn item_attrs(item: &Item) -> &[Attribute] {
    match item {
        Item::Const(i) => &i.attrs,
        Item::Enum(i) => &i.attrs,
        Item::ExternCrate(i) => &i.attrs,
        Item::Fn(i) => &i.attrs,
        Item::ForeignMod(i) => &i.attrs,
        Item::Impl(i) => &i.attrs,
        Item::Macro(i) => &i.attrs,
        Item::Mod(i) => &i.attrs,
        Item::Static(i) => &i.attrs,
        Item::Struct(i) => &i.attrs,
        Item::Trait(i) => &i.attrs,
        Item::TraitAlias(i) => &i.attrs,
        Item::Type(i) => &i.attrs,
        Item::Union(i) => &i.attrs,
        Item::Use(i) => &i.attrs,
        _ => &[],
    }
}

#[expect(
    clippy::wildcard_enum_match_arm,
    reason = "syn's enums are non-exhaustive"
)]
impl<'ast> Visit<'ast> for Reader<'_> {
    // Not read: a doc comment that starts with "Delete" is no statement.
    fn visit_attribute(&mut self, _: &'ast Attribute) {}

    // `pub(in crate::orders)` restricts, it does not import.
    fn visit_visibility(&mut self, _: &'ast syn::Visibility) {}

    fn visit_item(&mut self, item: &'ast Item) {
        if !is_test_only(item_attrs(item)) {
            visit::visit_item(self, item);
        }
    }

    fn visit_impl_item(&mut self, item: &'ast ImplItem) {
        let attrs = match item {
            ImplItem::Const(i) => &i.attrs[..],
            ImplItem::Fn(i) => &i.attrs,
            ImplItem::Type(i) => &i.attrs,
            ImplItem::Macro(i) => &i.attrs,
            _ => &[],
        };
        if !is_test_only(attrs) {
            visit::visit_impl_item(self, item);
        }
    }

    fn visit_trait_item(&mut self, item: &'ast TraitItem) {
        let attrs = match item {
            TraitItem::Const(i) => &i.attrs[..],
            TraitItem::Fn(i) => &i.attrs,
            TraitItem::Type(i) => &i.attrs,
            TraitItem::Macro(i) => &i.attrs,
            _ => &[],
        };
        if !is_test_only(attrs) {
            visit::visit_trait_item(self, item);
        }
    }

    fn visit_local(&mut self, local: &'ast syn::Local) {
        if !is_test_only(&local.attrs) {
            visit::visit_local(self, local);
        }
    }

    fn visit_stmt_macro(&mut self, statement: &'ast syn::StmtMacro) {
        if !is_test_only(&statement.attrs) {
            visit::visit_stmt_macro(self, statement);
        }
    }

    fn visit_item_mod(&mut self, item: &'ast syn::ItemMod) {
        let name = item.ident.to_string();
        self.module.push(name.trim_start_matches("r#").to_owned());
        visit::visit_item_mod(self, item);
        self.module.pop();
    }

    fn visit_item_use(&mut self, item: &'ast syn::ItemUse) {
        self.use_tree(&mut Vec::new(), &item.tree, item.leading_colon.is_some());
    }

    fn visit_path(&mut self, path: &'ast syn::Path) {
        let segments: Vec<String> = path
            .segments
            .iter()
            .map(|s| s.ident.to_string().trim_start_matches("r#").to_owned())
            .collect();
        if segments.len() > 1 {
            self.refer(&segments, path.leading_colon.is_some());
        }
        visit::visit_path(self, path);
    }

    fn visit_macro(&mut self, invocation: &'ast syn::Macro) {
        self.visit_path(&invocation.path);
        let name = invocation
            .path
            .segments
            .last()
            .map(|s| s.ident.to_string())
            .unwrap_or_default();
        if name == "concat" {
            self.concat(invocation.tokens.clone(), false);
        } else {
            let query = name.starts_with("query") && !name.contains("file");
            self.tokens(invocation.tokens.clone(), query);
        }
    }

    fn visit_lit_str(&mut self, literal: &'ast LitStr) {
        self.string(literal);
    }
}

/// Generated code repeats what it was generated from; its statements are not read twice.
fn is_generated(dir: &Path, file: &str) -> bool {
    fs::read_to_string(dir.join(file)).is_ok_and(|text| {
        text.lines()
            .take(5)
            .any(|line| line.contains("@generated") || line.starts_with("// Code generated "))
    })
}

fn rust_files(dir: &Path, relative: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir.join(relative)) else {
        return;
    };
    for entry in entries.filter_map(Result::ok) {
        let path = relative.join(entry.file_name());
        if dir.join(&path).is_dir() {
            if !dir.join(&path).join("Cargo.toml").is_file() {
                rust_files(dir, &path, out);
            }
        } else if path.extension().is_some_and(|e| e == "rs") {
            out.push(path);
        }
    }
}

/// Reads the crate in `dir`.
pub(super) fn read(dir: &Path) -> Result<Source, String> {
    let manifest = manifest(dir)?;
    let mut trees = Vec::new();
    for root in &manifest.roots {
        let mut tree = Tree {
            dir,
            modules: ModuleMap::new(),
            files: Vec::new(),
            tests: Vec::new(),
        };
        tree.load(root, Vec::new(), true)?;
        trees.push((root, tree));
    }
    let library = manifest.lib.as_ref().and_then(|(path, name)| {
        trees
            .iter()
            .find(|(root, _)| *root == path)
            .map(|(_, tree)| (path, name.as_str(), &tree.modules))
    });

    let mut source = Source::default();
    let mut read = BTreeSet::new();
    let mut tests = Vec::new();
    for (root, tree) in &trees {
        tests.extend(tree.tests.iter().cloned());
        for file in &tree.files {
            if !read.insert(file.file.clone()) {
                continue;
            }
            let mut reader = Reader {
                file,
                modules: &tree.modules,
                library: library
                    .filter(|(path, _, _)| path != root)
                    .map(|(_, name, modules)| (name, modules)),
                module: file.module.clone(),
                generated: is_generated(dir, &file.file),
                imports: BTreeSet::new(),
                statements: Vec::new(),
            };
            reader.visit_file(&file.syntax);
            source
                .units
                .entry(file.unit.clone())
                .or_default()
                .append(&mut reader.imports);
            source.statements.append(&mut reader.statements);
        }
    }

    let mut all = Vec::new();
    rust_files(dir, Path::new("src"), &mut all);
    for path in all {
        let file = slashed(&path)?;
        if !read.contains(&file) && !tests.iter().any(|t| path.starts_with(t)) {
            source.unreached.push(file);
        }
    }
    source.unreached.sort();
    Ok(source)
}
