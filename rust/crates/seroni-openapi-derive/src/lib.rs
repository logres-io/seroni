//! Derive macro `#[derive(ApiSchema)]` for `seroni_http::openapi::ApiSchema`.

use proc_macro::TokenStream;
use proc_macro2::TokenStream as TokenStream2;
use quote::quote;
use syn::punctuated::Punctuated;
use syn::{
    Attribute, Data, DeriveInput, Error as SynError, Expr, ExprLit, Fields, GenericParam, Ident,
    Lit, LitStr, Meta, Path, Result as SynResult, Token, parse_macro_input, parse_quote,
};

/// Derives `ApiSchema` for a struct or enum to participate in deterministic OpenAPI 3.1 emission.
///
/// Supported attributes:
/// - `#[openapi(crate = path::to::openapi)]` to override the `seroni_http::openapi` path.
/// - `#[openapi(name = "CustomName")]` to override the component schema name.
/// - `#[serde(rename_all = "...")]`, `#[serde(rename = "...")]`, `#[serde(skip)]`,
///   `#[serde(tag = "...")]`, and `#[serde(untagged)]`.
#[proc_macro_derive(ApiSchema, attributes(openapi))]
pub fn derive_api_schema(input: TokenStream) -> TokenStream {
    let input = parse_macro_input!(input as DeriveInput);
    match expand(&input) {
        Ok(ts) => ts.into(),
        Err(err) => err.to_compile_error().into(),
    }
}

struct ContainerAttrs {
    crate_path: Path,
    custom_name: Option<String>,
    rename_all: Option<String>,
    tag: Option<String>,
    untagged: bool,
}

fn parse_container_attrs(attrs: &[Attribute]) -> SynResult<ContainerAttrs> {
    let mut crate_path: Path = parse_quote!(::seroni_http::openapi);
    let mut custom_name = None;
    let mut rename_all = None;
    let mut tag = None;
    let mut untagged = false;

    for attr in attrs {
        if attr.path().is_ident("openapi") {
            let nested = attr.parse_args_with(Punctuated::<Meta, Token![,]>::parse_terminated)?;
            for meta in nested {
                if let Meta::NameValue(nv) = meta {
                    if nv.path.is_ident("crate") {
                        if let Expr::Path(ep) = nv.value {
                            crate_path = ep.path;
                        } else if let Expr::Lit(ExprLit {
                            lit: Lit::Str(s), ..
                        }) = nv.value
                        {
                            crate_path = s.parse()?;
                        } else {
                            return Err(SynError::new_spanned(
                                nv.value,
                                "expected path for `crate`",
                            ));
                        }
                    } else if nv.path.is_ident("name") {
                        if let Expr::Lit(ExprLit {
                            lit: Lit::Str(s), ..
                        }) = nv.value
                        {
                            custom_name = Some(s.value());
                        } else {
                            return Err(SynError::new_spanned(
                                nv.value,
                                "expected string literal for `name`",
                            ));
                        }
                    }
                }
            }
        } else if attr.path().is_ident("serde") {
            let _res = attr.parse_nested_meta(|meta| {
                if meta.path.is_ident("rename_all") {
                    let s: LitStr = meta.value()?.parse()?;
                    rename_all = Some(s.value());
                } else if meta.path.is_ident("tag") {
                    let s: LitStr = meta.value()?.parse()?;
                    tag = Some(s.value());
                } else if meta.path.is_ident("untagged") {
                    untagged = true;
                } else if meta.path.is_ident("rename") {
                    let s: LitStr = meta.value()?.parse()?;
                    if custom_name.is_none() {
                        custom_name = Some(s.value());
                    }
                } else if meta.input.peek(Token![=]) {
                    let _expr = meta.value()?.parse::<Expr>().ok();
                }
                Ok(())
            });
            drop(_res);
        }
    }

    Ok(ContainerAttrs {
        crate_path,
        custom_name,
        rename_all,
        tag,
        untagged,
    })
}

struct FieldAttrs {
    rename: Option<String>,
    skip: bool,
}

fn parse_field_attrs(attrs: &[Attribute]) -> FieldAttrs {
    let mut rename = None;
    let mut skip = false;
    for attr in attrs {
        if attr.path().is_ident("serde") {
            let _res = attr.parse_nested_meta(|meta| {
                if meta.path.is_ident("rename") {
                    if let Ok(val) = meta.value()
                        && let Ok(s) = val.parse::<LitStr>()
                    {
                        rename = Some(s.value());
                    }
                } else if meta.path.is_ident("skip") || meta.path.is_ident("skip_serializing") {
                    skip = true;
                } else if meta.input.peek(Token![=]) {
                    let _expr = meta.value().and_then(|v| v.parse::<Expr>()).ok();
                }
                Ok(())
            });
            drop(_res);
        }
    }
    FieldAttrs { rename, skip }
}

fn apply_rename_all(name: &str, rule: Option<&str>) -> String {
    match rule {
        Some("camelCase") => to_camel_case(name),
        Some("PascalCase") => to_pascal_case(name),
        Some("snake_case") => to_snake_case(name),
        Some("SCREAMING_SNAKE_CASE") => to_snake_case(name).to_uppercase(),
        Some("kebab-case") => to_snake_case(name).replace('_', "-"),
        Some("lowercase") => name.to_lowercase(),
        Some("UPPERCASE") => name.to_uppercase(),
        _ => name.to_owned(),
    }
}

fn to_camel_case(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut upper_next = false;
    for (i, ch) in s.chars().enumerate() {
        if ch == '_' {
            if !out.is_empty() {
                upper_next = true;
            }
        } else if upper_next {
            out.extend(ch.to_uppercase());
            upper_next = false;
        } else if i == 0 {
            out.extend(ch.to_lowercase());
        } else {
            out.push(ch);
        }
    }
    out
}

fn to_pascal_case(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut upper_next = true;
    for ch in s.chars() {
        if ch == '_' {
            upper_next = true;
        } else if upper_next {
            out.extend(ch.to_uppercase());
            upper_next = false;
        } else {
            out.push(ch);
        }
    }
    out
}

fn to_snake_case(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 4);
    for (i, ch) in s.chars().enumerate() {
        if ch.is_uppercase() {
            if i > 0 && !out.ends_with('_') {
                out.push('_');
            }
            out.extend(ch.to_lowercase());
        } else {
            out.push(ch);
        }
    }
    out
}

fn expand(input: &DeriveInput) -> SynResult<TokenStream2> {
    let attrs = parse_container_attrs(&input.attrs)?;
    let krate = &attrs.crate_path;
    let ident = &input.ident;
    let base_name = attrs
        .custom_name
        .clone()
        .unwrap_or_else(|| ident.to_string());

    let mut generics = input.generics.clone();
    let mut type_param_idents: Vec<Ident> = Vec::new();
    for gp in &mut generics.params {
        if let GenericParam::Type(tp) = gp {
            tp.bounds.push(parse_quote!(#krate::ApiSchema));
            type_param_idents.push(tp.ident.clone());
        }
    }
    let (impl_generics, ty_generics, where_clause) = generics.split_for_impl();

    let name_expr = if type_param_idents.is_empty() || attrs.custom_name.is_some() {
        quote! { ::std::string::String::from(#base_name) }
    } else {
        let appends = type_param_idents.iter().map(|tp| {
            quote! { name.push_str(&<#tp as #krate::ApiSchema>::type_name()); }
        });
        quote! {{
            let mut name = ::std::string::String::from(#base_name);
            #(#appends)*
            name
        }}
    };

    match &input.data {
        Data::Struct(s) => {
            let Fields::Named(named) = &s.fields else {
                return Err(SynError::new_spanned(
                    input,
                    "ApiSchema derive only supports structs with named fields",
                ));
            };
            let mut field_entries = Vec::new();
            for field in &named.named {
                let fa = parse_field_attrs(&field.attrs);
                if fa.skip {
                    continue;
                }
                let raw_name = field
                    .ident
                    .as_ref()
                    .map(ToString::to_string)
                    .unwrap_or_default();
                let raw_name = raw_name.strip_prefix("r#").unwrap_or(&raw_name);
                let json_name = fa
                    .rename
                    .unwrap_or_else(|| apply_rename_all(raw_name, attrs.rename_all.as_deref()));
                let fty = &field.ty;
                field_entries.push(quote! {
                    #krate::FieldSchema {
                        name: ::std::string::String::from(#json_name),
                        required: !<#fty as #krate::ApiSchema>::IS_OPTIONAL,
                        schema: <#fty as #krate::ApiSchema>::type_schema(),
                    }
                });
            }
            Ok(quote! {
                impl #impl_generics #krate::ApiSchema for #ident #ty_generics #where_clause {
                    fn type_name() -> ::std::string::String {
                        #name_expr
                    }

                    fn type_schema() -> #krate::TypeSchema {
                        #krate::TypeSchema::Object {
                            type_id: ::std::any::TypeId::of::<Self>(),
                            name: <Self as #krate::ApiSchema>::type_name(),
                            fields: ::std::vec![#(#field_entries),*],
                        }
                    }
                }
            })
        }
        Data::Enum(e) => {
            if let Some(tag) = &attrs.tag {
                let mut variants = Vec::new();
                for v in &e.variants {
                    let fa = parse_field_attrs(&v.attrs);
                    let raw = v.ident.to_string();
                    let wire = fa
                        .rename
                        .unwrap_or_else(|| apply_rename_all(&raw, attrs.rename_all.as_deref()));
                    let Fields::Unnamed(u) = &v.fields else {
                        return Err(SynError::new_spanned(
                            v,
                            "tagged union variant must be a single-field tuple variant Variant(T)",
                        ));
                    };
                    if u.unnamed.len() != 1 {
                        return Err(SynError::new_spanned(
                            v,
                            "tagged union variant must have exactly one inner type",
                        ));
                    }
                    let inner_ty = &u.unnamed[0].ty;
                    variants.push(quote! {
                        #krate::UnionVariant {
                            tag_value: ::std::string::String::from(#wire),
                            schema: <#inner_ty as #krate::ApiSchema>::type_schema(),
                        }
                    });
                }
                Ok(quote! {
                    impl #impl_generics #krate::ApiSchema for #ident #ty_generics #where_clause {
                        fn type_name() -> ::std::string::String {
                            #name_expr
                        }

                        fn type_schema() -> #krate::TypeSchema {
                            #krate::TypeSchema::TaggedUnion {
                                type_id: ::std::any::TypeId::of::<Self>(),
                                name: <Self as #krate::ApiSchema>::type_name(),
                                property_name: ::std::string::String::from(#tag),
                                variants: ::std::vec![#(#variants),*],
                            }
                        }
                    }
                })
            } else if attrs.untagged {
                let mut variants = Vec::new();
                for v in &e.variants {
                    let Fields::Unnamed(u) = &v.fields else {
                        return Err(SynError::new_spanned(
                            v,
                            "untagged union variant must be a single-field tuple variant Variant(T)",
                        ));
                    };
                    if u.unnamed.len() != 1 {
                        return Err(SynError::new_spanned(
                            v,
                            "untagged union variant must have exactly one inner type",
                        ));
                    }
                    let inner_ty = &u.unnamed[0].ty;
                    variants.push(quote! { <#inner_ty as #krate::ApiSchema>::type_schema() });
                }
                Ok(quote! {
                    impl #impl_generics #krate::ApiSchema for #ident #ty_generics #where_clause {
                        fn type_name() -> ::std::string::String {
                            #name_expr
                        }

                        fn type_schema() -> #krate::TypeSchema {
                            #krate::TypeSchema::OneOf {
                                type_id: ::std::any::TypeId::of::<Self>(),
                                name: <Self as #krate::ApiSchema>::type_name(),
                                variants: ::std::vec![#(#variants),*],
                            }
                        }
                    }
                })
            } else {
                let mut values = Vec::new();
                for v in &e.variants {
                    if !matches!(v.fields, Fields::Unit) {
                        return Err(SynError::new_spanned(
                            v,
                            "non-unit enums require `#[serde(tag = \"...\")]` or `#[serde(untagged)]`",
                        ));
                    }
                    let fa = parse_field_attrs(&v.attrs);
                    let raw = v.ident.to_string();
                    let wire = fa
                        .rename
                        .unwrap_or_else(|| apply_rename_all(&raw, attrs.rename_all.as_deref()));
                    values.push(wire);
                }
                Ok(quote! {
                    impl #impl_generics #krate::ApiSchema for #ident #ty_generics #where_clause {
                        fn type_name() -> ::std::string::String {
                            #name_expr
                        }

                        fn type_schema() -> #krate::TypeSchema {
                            #krate::TypeSchema::Enum {
                                values: ::std::vec![#(::std::string::String::from(#values)),*],
                            }
                        }
                    }
                })
            }
        }
        Data::Union(_) => Err(SynError::new_spanned(
            input,
            "ApiSchema cannot be derived for Rust unions",
        )),
    }
}
