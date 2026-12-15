//! Shared measure conformance vectors (`conformance/measure/*.json`).
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::cmp::Ordering;
use std::fs;
use std::path::Path;

use jiff::Timestamp;
use serde_json::Value;
use seroni_conformance::json;
use seroni_core::ServiceError;
use seroni_measure::{
    Currency, Decimal, DensityFactor, ExchangeRate, ISO4217_JSON, MeasureError, Money, Packaging,
    Quantity, RoundingMode, UNITS_JSON, Unit, UnitPrice, UnitRegistry, chargeable_weight,
};

fn root_measure(name: &str) -> String {
    let p = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../conformance/measure")
        .join(name);
    fs::read_to_string(&p).unwrap_or_else(|e| panic!("reading {}: {e}", p.display()))
}

fn parse_mode(v: &Value) -> RoundingMode {
    v.as_str().unwrap().parse().unwrap()
}

fn parse_money(v: &Value) -> Money {
    Money::parse(
        v["amount"].as_str().unwrap(),
        v["currency"].as_str().unwrap(),
    )
    .unwrap()
}

fn parse_quantity(v: &Value) -> Quantity {
    Quantity::parse(v["value"].as_str().unwrap(), v["unit"].as_str().unwrap()).unwrap()
}

fn assert_money(got: &Money, exp: &Value, ctx: &str) {
    assert_eq!(
        got.amount().to_string(),
        exp["amount"].as_str().unwrap(),
        "{ctx}: amount"
    );
    assert_eq!(
        got.currency().code(),
        exp["currency"].as_str().unwrap(),
        "{ctx}: currency"
    );
}

fn assert_quantity(got: &Quantity, exp: &Value, ctx: &str) {
    assert_eq!(
        got.value().to_string(),
        exp["value"].as_str().unwrap(),
        "{ctx}: value"
    );
    assert_eq!(
        got.unit().code(),
        exp["unit"].as_str().unwrap(),
        "{ctx}: unit"
    );
}

fn assert_err(err: &MeasureError, expected: &str, ctx: &str) {
    assert_eq!(err.http_status(), 400, "{ctx}: HTTP status");
    assert_eq!(err.code(), expected, "{ctx}: error code");
}

fn build_packaging(case: &Value) -> Result<Packaging, MeasureError> {
    let levels = case["levels"].as_array().unwrap();
    let counts = case["counts"].as_array().unwrap();
    assert_eq!(levels.len(), counts.len());
    let first = Unit::parse(levels[0].as_str().unwrap())?;
    let mut pkg = Packaging::new(first)?;
    for i in 1..levels.len() {
        let u = Unit::parse(levels[i].as_str().unwrap())?;
        let count: i64 = counts[i].as_str().unwrap().parse().unwrap();
        pkg = pkg.level(u, count)?;
    }
    Ok(pkg)
}

fn ord_i64(ord: Ordering) -> i64 {
    match ord {
        Ordering::Less => -1,
        Ordering::Equal => 0,
        Ordering::Greater => 1,
    }
}

#[test]
fn embedded_tables_match_conformance_byte_for_byte() {
    assert_eq!(ISO4217_JSON, root_measure("iso4217.json"));
    assert_eq!(UNITS_JSON, root_measure("units.json"));
}

#[test]
fn decimal_vectors() {
    let doc = json("measure/decimal.json");
    for c in doc["parse"].as_array().unwrap() {
        let input = c["input"].as_str().unwrap();
        if let Some(code) = c["error"].as_str() {
            let err = Decimal::parse(input).expect_err(input);
            assert_err(&err, code, input);
        } else {
            let d = Decimal::parse(input).unwrap();
            assert_eq!(d.to_string(), c["expect"].as_str().unwrap(), "{input}");
            assert_eq!(
                i64::from(d.scale()),
                c["scale"].as_i64().unwrap(),
                "{input}"
            );
        }
    }
    for c in doc["arithmetic"].as_array().unwrap() {
        let a = Decimal::parse(c["a"].as_str().unwrap()).unwrap();
        let b = Decimal::parse(c["b"].as_str().unwrap()).unwrap();
        let got = match c["op"].as_str().unwrap() {
            "add" => a.add(&b),
            "subtract" => a.sub(&b),
            "multiply" => a.mul(&b),
            other => panic!("unknown decimal op {other}"),
        };
        assert_eq!(got.to_string(), c["expect"].as_str().unwrap(), "{c}");
    }
    for c in doc["compare"].as_array().unwrap() {
        let a = Decimal::parse(c["a"].as_str().unwrap()).unwrap();
        let b = Decimal::parse(c["b"].as_str().unwrap()).unwrap();
        assert_eq!(ord_i64(a.cmp(&b)), c["expect"].as_i64().unwrap(), "{c}");
    }
}

#[test]
fn rounding_and_division_vectors() {
    let doc = json("measure/rounding.json");
    for c in doc["round"].as_array().unwrap() {
        let v = Decimal::parse(c["value"].as_str().unwrap()).unwrap();
        let scale = i32::try_from(c["scale"].as_i64().unwrap()).unwrap();
        let mode = parse_mode(&c["mode"]);
        assert_eq!(
            v.round(scale, mode).to_string(),
            c["expect"].as_str().unwrap(),
            "{c}"
        );
    }
    for c in doc["divide"].as_array().unwrap() {
        let a = Decimal::parse(c["a"].as_str().unwrap()).unwrap();
        let b = Decimal::parse(c["b"].as_str().unwrap()).unwrap();
        let scale = i32::try_from(c["scale"].as_i64().unwrap()).unwrap();
        let mode = parse_mode(&c["mode"]);
        let res = a.div(&b, scale, mode);
        if let Some(code) = c["error"].as_str() {
            assert_err(&res.expect_err(&format!("{c}")), code, &format!("{c}"));
        } else {
            assert_eq!(
                res.unwrap().to_string(),
                c["expect"].as_str().unwrap(),
                "{c}"
            );
        }
    }
}

#[test]
fn money_vectors() {
    let doc = json("measure/money.json");
    for c in doc["currency"].as_array().unwrap() {
        let res = Currency::of(c["code"].as_str().unwrap());
        if let Some(code) = c["error"].as_str() {
            assert_err(&res.expect_err(&format!("{c}")), code, &format!("{c}"));
        } else {
            assert_eq!(
                i64::from(res.unwrap().minor_units()),
                c["expect"].as_i64().unwrap(),
                "{c}"
            );
        }
    }
    for c in doc["plus"].as_array().unwrap() {
        let res = parse_money(&c["a"]).plus(&parse_money(&c["b"]));
        if let Some(code) = c["error"].as_str() {
            assert_err(&res.expect_err(&format!("{c}")), code, &format!("{c}"));
        } else {
            assert_money(&res.unwrap(), &c["expect"], &format!("{c}"));
        }
    }
    for c in doc["minus"].as_array().unwrap() {
        let res = parse_money(&c["a"]).minus(&parse_money(&c["b"]));
        if let Some(code) = c["error"].as_str() {
            assert_err(&res.expect_err(&format!("{c}")), code, &format!("{c}"));
        } else {
            assert_money(&res.unwrap(), &c["expect"], &format!("{c}"));
        }
    }
    for c in doc["compare"].as_array().unwrap() {
        let res = parse_money(&c["a"]).cmp_same(&parse_money(&c["b"]));
        if let Some(code) = c["error"].as_str() {
            assert_err(&res.expect_err(&format!("{c}")), code, &format!("{c}"));
        } else {
            assert_eq!(ord_i64(res.unwrap()), c["expect"].as_i64().unwrap(), "{c}");
        }
    }
    for c in doc["times"].as_array().unwrap() {
        let a = parse_money(&c["a"]);
        let f = Decimal::parse(c["factor"].as_str().unwrap()).unwrap();
        assert_money(&a.times(&f), &c["expect"], &format!("{c}"));
    }
    for c in doc["round"].as_array().unwrap() {
        let a = parse_money(&c["a"]);
        let mode = parse_mode(&c["mode"]);
        let got = match c["scale"].as_i64() {
            Some(s) => a.round_to(i32::try_from(s).unwrap(), mode),
            None => a.round(mode),
        };
        assert_money(&got, &c["expect"], &format!("{c}"));
    }
    for c in doc["sum"].as_array().unwrap() {
        let values: Vec<Money> = c["values"]
            .as_array()
            .unwrap()
            .iter()
            .map(parse_money)
            .collect();
        let res = Money::sum(&values);
        if let Some(code) = c["error"].as_str() {
            assert_err(&res.expect_err(&format!("{c}")), code, &format!("{c}"));
        } else {
            let exp = c["expect"].as_array().unwrap();
            assert_eq!(exp.len(), 1);
            assert_money(&res.unwrap(), &exp[0], &format!("{c}"));
        }
    }
    for c in doc["allocate"].as_array().unwrap() {
        let m = parse_money(&c["amount"]);
        let ratios: Vec<Decimal> = c["ratios"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| Decimal::parse(r.as_str().unwrap()).unwrap())
            .collect();
        let mode = parse_mode(&c["mode"]);
        let res = m.allocate(&ratios, mode);
        if let Some(code) = c["error"].as_str() {
            assert_err(&res.expect_err(&format!("{c}")), code, &format!("{c}"));
        } else {
            let got = res.unwrap();
            let exp = c["expect"].as_array().unwrap();
            assert_eq!(got.len(), exp.len(), "{c}");
            for (g, e) in got.iter().zip(exp) {
                assert_money(g, e, &format!("{c}"));
            }
        }
    }
    let as_of: Timestamp = "2026-10-18T12:00:00Z".parse().unwrap();
    for c in doc["exchange"].as_array().unwrap() {
        let from = Currency::of(c["from"].as_str().unwrap()).unwrap();
        let to = Currency::of(c["to"].as_str().unwrap()).unwrap();
        let rate_dec = Decimal::parse(c["rate"].as_str().unwrap()).unwrap();
        let res = ExchangeRate::new(from, to, rate_dec, as_of)
            .and_then(|r| r.convert(&parse_money(&c["amount"]), parse_mode(&c["mode"])));
        if let Some(code) = c["error"].as_str() {
            assert_err(&res.expect_err(&format!("{c}")), code, &format!("{c}"));
        } else {
            assert_money(&res.unwrap(), &c["expect"], &format!("{c}"));
        }
    }
}

#[test]
fn unit_and_conversion_vectors() {
    let doc = json("measure/conversions.json");
    for c in doc["parse"].as_array().unwrap() {
        let input = c["input"].as_str().unwrap();
        let res = Unit::parse(input);
        if let Some(code) = c["error"].as_str() {
            assert_err(&res.expect_err(input), code, input);
        } else {
            assert_eq!(
                res.unwrap().code(),
                c["expect"].as_str().unwrap(),
                "{input}"
            );
        }
    }
    for c in doc["convert"].as_array().unwrap() {
        let q = Quantity::parse(c["value"].as_str().unwrap(), c["from"].as_str().unwrap()).unwrap();
        let to = Unit::parse(c["to"].as_str().unwrap()).unwrap();
        let rounded = q.to(to, 12, RoundingMode::HalfEven).unwrap();
        assert_eq!(
            rounded.value().to_string(),
            c["round12"].as_str().unwrap(),
            "{c}"
        );
        let exact = q.to_exact(to);
        if let Some(code) = c["exactError"].as_str() {
            assert_err(&exact.expect_err(&format!("{c}")), code, &format!("{c}"));
        } else {
            assert_eq!(
                exact.unwrap().value().to_string(),
                c["exact"].as_str().unwrap(),
                "{c}"
            );
        }
    }
    for c in doc["arithmetic"].as_array().unwrap() {
        let a = parse_quantity(&c["a"]);
        let b = parse_quantity(&c["b"]);
        match c["op"].as_str().unwrap() {
            "plus" => {
                let res = a.plus(&b);
                if let Some(code) = c["error"].as_str() {
                    assert_err(&res.expect_err(&format!("{c}")), code, &format!("{c}"));
                } else {
                    assert_quantity(&res.unwrap(), &c["expect"], &format!("{c}"));
                }
            }
            "minus" => {
                let res = a.minus(&b);
                if let Some(code) = c["error"].as_str() {
                    assert_err(&res.expect_err(&format!("{c}")), code, &format!("{c}"));
                } else {
                    assert_quantity(&res.unwrap(), &c["expect"], &format!("{c}"));
                }
            }
            "compare" => {
                let res = a.cmp_quantity(&b);
                if let Some(code) = c["error"].as_str() {
                    assert_err(&res.expect_err(&format!("{c}")), code, &format!("{c}"));
                } else {
                    assert_eq!(ord_i64(res.unwrap()), c["expect"].as_i64().unwrap(), "{c}");
                }
            }
            other => panic!("unknown arithmetic op {other}"),
        }
    }
    for c in doc["times"].as_array().unwrap() {
        let a = parse_quantity(&c["a"]);
        let f = Decimal::parse(c["factor"].as_str().unwrap()).unwrap();
        let res = a.times(&f);
        if let Some(code) = c["error"].as_str() {
            assert_err(&res.expect_err(&format!("{c}")), code, &format!("{c}"));
        } else {
            assert_quantity(&res.unwrap(), &c["expect"], &format!("{c}"));
        }
    }
    for c in doc["to"].as_array().unwrap() {
        let a = parse_quantity(&c["a"]);
        let to = Unit::parse(c["to"].as_str().unwrap()).unwrap();
        let err = a
            .to(to, 6, RoundingMode::HalfEven)
            .expect_err(&format!("{c}"));
        assert_err(&err, c["error"].as_str().unwrap(), &format!("{c}"));
    }
}

#[test]
fn packaging_vectors() {
    let doc = json("measure/packaging.json");
    for c in doc["new"].as_array().unwrap() {
        let res = build_packaging(c);
        if let Some(code) = c["error"].as_str() {
            assert_err(&res.expect_err(&format!("{c}")), code, &format!("{c}"));
        } else {
            assert!(res.is_ok(), "{c}");
        }
    }
    for c in doc["convert"].as_array().unwrap() {
        let pkg = build_packaging(c).unwrap();
        let q = parse_quantity(&c["quantity"]);
        let to = Unit::parse(c["to"].as_str().unwrap()).unwrap();
        if let Some(code) = c["error"].as_str() {
            let err = pkg
                .convert(&q, to, 6, RoundingMode::HalfEven)
                .expect_err(&format!("{c}"));
            assert_err(&err, code, &format!("{c}"));
            continue;
        }
        let rounded = pkg.convert(&q, to, 6, RoundingMode::HalfEven).unwrap();
        assert_eq!(
            rounded.value().to_string(),
            c["round6"].as_str().unwrap(),
            "{c}"
        );
        let exact = pkg.convert_exact(&q, to);
        if let Some(code) = c["exactError"].as_str() {
            assert_err(&exact.expect_err(&format!("{c}")), code, &format!("{c}"));
        } else {
            assert_eq!(
                exact.unwrap().value().to_string(),
                c["exact"].as_str().unwrap(),
                "{c}"
            );
        }
    }
    for c in doc["breakdown"].as_array().unwrap() {
        let pkg = build_packaging(c).unwrap();
        let q = parse_quantity(&c["quantity"]);
        let res = pkg.breakdown(&q);
        if let Some(code) = c["error"].as_str() {
            assert_err(&res.expect_err(&format!("{c}")), code, &format!("{c}"));
        } else {
            let got = res.unwrap();
            let exp = c["expect"].as_array().unwrap();
            assert_eq!(got.len(), exp.len(), "{c}");
            for (g, e) in got.iter().zip(exp) {
                assert_quantity(g, e, &format!("{c}"));
            }
        }
    }
}

#[test]
fn pricing_and_chargeable_weight_vectors() {
    let doc = json("measure/pricing.json");
    for c in doc["unitPrice"].as_array().unwrap() {
        let price = parse_money(&c["price"]);
        let per = Unit::parse(c["per"].as_str().unwrap()).unwrap();
        let scale = i32::try_from(c["scale"].as_i64().unwrap()).unwrap();
        let mode = parse_mode(&c["mode"]);
        let q = parse_quantity(&c["quantity"]);
        let up = UnitPrice::new(price, per);
        let res = up
            .as_ref()
            .map_err(Clone::clone)
            .and_then(|u| u.times(&q, scale, mode));
        if let Some(code) = c["error"].as_str() {
            assert_err(&res.expect_err(&format!("{c}")), code, &format!("{c}"));
            continue;
        }
        assert_money(&res.unwrap(), &c["expect"], &format!("{c}"));
        let exact = up.unwrap().times_exact(&q);
        if let Some(code) = c["exactError"].as_str() {
            assert_err(&exact.expect_err(&format!("{c}")), code, &format!("{c}"));
        } else {
            assert_money(&exact.unwrap(), &c["exact"], &format!("{c}"));
        }
    }
    for c in doc["chargeable"].as_array().unwrap() {
        let actual = parse_quantity(&c["actual"]);
        let volume = parse_quantity(&c["volume"]);
        let f_val = Decimal::parse(c["factor"]["value"].as_str().unwrap()).unwrap();
        let factor = match c["factor"]["kind"].as_str().unwrap() {
            "kgPerCubicMetre" => DensityFactor::kg_per_cubic_metre(f_val),
            "divisor" => DensityFactor::divisor(f_val),
            other => panic!("unknown factor kind {other}"),
        };
        let scale = i32::try_from(c["scale"].as_i64().unwrap()).unwrap();
        let mode = parse_mode(&c["mode"]);
        let res = factor.and_then(|f| chargeable_weight(&actual, &volume, &f, scale, mode));
        if let Some(code) = c["error"].as_str() {
            assert_err(&res.expect_err(&format!("{c}")), code, &format!("{c}"));
        } else {
            assert_quantity(&res.unwrap(), &c["expect"], &format!("{c}"));
        }
    }
}

#[test]
fn error_code_vectors_and_json_roundtrip() {
    let as_of: Timestamp = "2026-10-18T12:00:00Z".parse().unwrap();
    for c in json("measure/errors.json")["cases"].as_array().unwrap() {
        let expected = c["error"].as_str().unwrap();
        let err: MeasureError = match c["op"].as_str().unwrap() {
            "decimal.parse" => Decimal::parse(c["input"].as_str().unwrap()).unwrap_err(),
            "decimal.divide" => Decimal::parse(c["a"].as_str().unwrap())
                .unwrap()
                .div(
                    &Decimal::parse(c["b"].as_str().unwrap()).unwrap(),
                    2,
                    RoundingMode::HalfEven,
                )
                .unwrap_err(),
            "currency.of" => Currency::of(c["code"].as_str().unwrap()).unwrap_err(),
            "money.plus" => parse_money(&c["a"])
                .plus(&parse_money(&c["b"]))
                .unwrap_err(),
            "money.sum" => {
                let vals: Vec<Money> = c["values"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(parse_money)
                    .collect();
                Money::sum(&vals).unwrap_err()
            }
            "money.allocate" => {
                let ratios: Vec<Decimal> = c["ratios"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|r| Decimal::parse(r.as_str().unwrap()).unwrap())
                    .collect();
                parse_money(&c["amount"])
                    .allocate(&ratios, RoundingMode::HalfEven)
                    .unwrap_err()
            }
            "exchange.new" => ExchangeRate::new(
                Currency::of(c["from"].as_str().unwrap()).unwrap(),
                Currency::of(c["to"].as_str().unwrap()).unwrap(),
                Decimal::parse(c["rate"].as_str().unwrap()).unwrap(),
                as_of,
            )
            .unwrap_err(),
            "unit.of" => Unit::parse(c["input"].as_str().unwrap()).unwrap_err(),
            "quantity.to" => parse_quantity(&c["quantity"])
                .to(
                    Unit::parse(c["to"].as_str().unwrap()).unwrap(),
                    6,
                    RoundingMode::HalfEven,
                )
                .unwrap_err(),
            "quantity.toExact" => parse_quantity(&c["quantity"])
                .to_exact(Unit::parse(c["to"].as_str().unwrap()).unwrap())
                .unwrap_err(),
            "quantity.plus" => parse_quantity(&c["a"])
                .plus(&parse_quantity(&c["b"]))
                .unwrap_err(),
            "quantity.times" => parse_quantity(&c["quantity"])
                .times(&Decimal::parse(c["factor"].as_str().unwrap()).unwrap())
                .unwrap_err(),
            "packaging.new" => build_packaging(c).unwrap_err(),
            "packaging.convert" => build_packaging(c)
                .unwrap()
                .convert(
                    &parse_quantity(&c["quantity"]),
                    Unit::parse(c["to"].as_str().unwrap()).unwrap(),
                    6,
                    RoundingMode::HalfEven,
                )
                .unwrap_err(),
            "unitPrice.new" => UnitPrice::new(
                parse_money(&c["price"]),
                Unit::parse(c["per"].as_str().unwrap()).unwrap(),
            )
            .unwrap_err(),
            other => panic!("unknown error vector op {other}"),
        };
        assert_err(&err, expected, &format!("{c}"));
    }

    // Wire JSON rejects bare numbers and unknown fields.
    assert!(serde_json::from_str::<Decimal>("12.34").is_err());
    assert_eq!(
        serde_json::to_string(&Decimal::parse("3132.40").unwrap()).unwrap(),
        "\"3132.40\""
    );
    let m = Money::parse("3132.48", "ZAR").unwrap();
    let json_m = serde_json::to_string(&m).unwrap();
    assert_eq!(json_m, r#"{"amount":"3132.48","currency":"ZAR"}"#);
    assert_eq!(serde_json::from_str::<Money>(&json_m).unwrap(), m);
    assert!(serde_json::from_str::<Money>(r#"{"amount":3132.48,"currency":"ZAR"}"#).is_err());
    assert!(
        serde_json::from_str::<Money>(r#"{"amount":"1.00","currency":"ZAR","extra":1}"#).is_err()
    );

    // Custom unit registry aliases work case-insensitively and reject built-in collisions.
    let reg = UnitRegistry::builtin().with("PLT", Unit::XPX).unwrap();
    assert_eq!(reg.parse("plt").unwrap(), Unit::XPX);
    assert!(reg.with("kg", Unit::KGM).is_err());
}
