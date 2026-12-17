use std::collections::{BTreeMap, BTreeSet};

use anyhow::{Context, Result, ensure};
use serde::Serialize;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

use super::plan::{Account, FiscalYear};

const REPORT_SOURCE_URL: &str = "https://lemonaid.lemontree.fi/kirjanpidon-raportit";

pub fn canonicalize(value: &Value) -> Value {
    canonicalize_at(value, &mut Vec::new())
}

fn canonicalize_at(value: &Value, path: &mut Vec<String>) -> Value {
    match value {
        Value::Object(object) => {
            let mut keys = object.keys().collect::<Vec<_>>();
            keys.sort();
            let mut result = Map::new();
            for key in keys {
                path.push(key.clone());
                if !volatile_path(path) {
                    result.insert(key.clone(), canonicalize_at(&object[key], path));
                }
                path.pop();
            }
            Value::Object(result)
        }
        Value::Array(array) => Value::Array(
            array
                .iter()
                .map(|item| canonicalize_at(item, path))
                .collect(),
        ),
        Value::String(s) if path.as_slice() == ["settings", "partner", "info", "ibanNumber"] => {
            Value::String(s.replace(' ', ""))
        }
        _ => value.clone(),
    }
}

fn volatile_path(path: &[String]) -> bool {
    path == ["tokenExpiresAt"]
        || path.ends_with(&["settings".into(), "updateTime".into()])
        || path.ends_with(&["settings".into(), "fields".into(), "date".into()])
        || path.ends_with(&["avatar".into(), "createdAt".into()])
        || path.ends_with(&["avatar".into(), "updatedAt".into()])
}

pub fn canonical_sha256(value: &Value) -> Result<String> {
    Ok(hex::encode(Sha256::digest(serde_json::to_vec(
        &canonicalize(value),
    )?)))
}

pub fn report_accounts(
    income: &Value,
    balance: &Value,
    known: &[Account],
) -> (Vec<String>, Vec<String>) {
    let mut income_accounts = four_digit_accounts(income);
    let mut balance_accounts = four_digit_accounts(balance);
    for account in known {
        match account.account_type.as_str() {
            "income-statement" => {
                income_accounts.insert(account.number.clone());
            }
            "balance-sheet" => {
                balance_accounts.insert(account.number.clone());
            }
            _ => {}
        }
    }
    (
        income_accounts.into_iter().collect(),
        balance_accounts.into_iter().collect(),
    )
}

fn four_digit_accounts(report: &Value) -> BTreeSet<String> {
    report
        .pointer("/report/r")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|row| row.get("a").and_then(Value::as_str))
        .filter(|account| account.len() == 4 && account.bytes().all(|byte| byte.is_ascii_digit()))
        .map(str::to_owned)
        .collect()
}

pub struct MonthlyReports {
    pub period_start: String,
    pub period_end: String,
    pub income_accounts: Vec<String>,
    pub balance_accounts: Vec<String>,
    pub income: Value,
    pub balance: Value,
    pub income_raw_path: String,
    pub balance_raw_path: String,
    pub income_fallback: Option<Value>,
    pub balance_fallback: Option<Value>,
    pub income_fallback_raw_path: Option<String>,
    pub balance_fallback_raw_path: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Ledger {
    pub fiscal_year: String,
    pub accounts: Vec<LedgerAccount>,
    pub segments: Vec<Segment>,
    pub rows: Vec<LedgerRow>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LedgerAccount {
    pub number: String,
    pub name: String,
    #[serde(rename = "type")]
    pub account_type: String,
    pub source_url: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Segment {
    pub account_number: String,
    pub period_start: String,
    pub period_end: String,
    pub report_type: String,
    pub state: String,
    pub source_url: String,
    pub raw_json_path: String,
    pub rows: Vec<SegmentRow>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SegmentRow {
    pub ordinal: usize,
    pub document_type: Option<String>,
    pub voucher_number: String,
    pub transaction_date: String,
    pub description: Option<String>,
    pub vat_basis_points: Option<i64>,
    pub vat_code: Option<String>,
    pub debit_cents: Option<i64>,
    pub credit_cents: Option<i64>,
    pub balance_cents: Option<i64>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LedgerRow {
    pub account_number: String,
    pub ordinal: usize,
    pub document_type: Option<String>,
    pub voucher_number: String,
    pub transaction_date: String,
    pub description: Option<String>,
    pub vat_basis_points: Option<i64>,
    pub vat_code: Option<String>,
    pub debit_cents: Option<i64>,
    pub credit_cents: Option<i64>,
    pub balance_cents: Option<i64>,
    pub source_url: String,
    pub raw_json_path: String,
}

pub fn derive_ledger(months: &[MonthlyReports], fiscal_year: &FiscalYear) -> Result<Ledger> {
    let known = fiscal_year
        .accounts
        .iter()
        .map(|account| (account.number.clone(), account.clone()))
        .collect::<BTreeMap<_, _>>();
    let mut account_map = BTreeMap::<String, LedgerAccount>::new();
    let mut segments = Vec::new();

    for month in months {
        for (report_type, accounts, report, raw_path, fallback, fallback_path) in [
            (
                "income",
                &month.income_accounts,
                &month.income,
                &month.income_raw_path,
                month.income_fallback.as_ref(),
                month.income_fallback_raw_path.as_ref(),
            ),
            (
                "balance",
                &month.balance_accounts,
                &month.balance,
                &month.balance_raw_path,
                month.balance_fallback.as_ref(),
                month.balance_fallback_raw_path.as_ref(),
            ),
        ] {
            let report_rows = report
                .pointer("/report/r")
                .and_then(Value::as_array)
                .context("Ledger report has no rows.")?;
            for account_number in accounts {
                let monthly_account_row = report_rows.iter().find(|row| {
                    row.get("a").and_then(Value::as_str) == Some(account_number.as_str())
                });
                let fallback_account_row = fallback
                    .and_then(|report| report.pointer("/report/r"))
                    .and_then(Value::as_array)
                    .and_then(|rows| {
                        rows.iter().find(|row| {
                            row.get("a").and_then(Value::as_str) == Some(account_number.as_str())
                        })
                    });
                let account_row = monthly_account_row.or(fallback_account_row);
                let evidence_path = if monthly_account_row.is_some() {
                    raw_path
                } else {
                    fallback_path.unwrap_or(raw_path)
                };
                let fallback = known.get(account_number);
                let name = account_row
                    .and_then(|row| row.get("n"))
                    .and_then(Value::as_str)
                    .map(|name| {
                        name.strip_prefix(&format!("{account_number} "))
                            .unwrap_or(name)
                            .to_owned()
                    })
                    .or_else(|| fallback.map(|account| account.name.clone()))
                    .unwrap_or_else(|| account_number.clone());
                let account_type = if report_type == "income" {
                    "income-statement"
                } else {
                    "balance-sheet"
                };
                account_map.insert(
                    account_number.clone(),
                    LedgerAccount {
                        number: account_number.clone(),
                        name,
                        account_type: account_type.to_owned(),
                        source_url: REPORT_SOURCE_URL.to_owned(),
                    },
                );
                let all_rows = account_row
                    .and_then(|row| row.get("d"))
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(|row| parse_report_row(row, "0000-00-00", "9999-99-99").transpose())
                    .collect::<Result<Vec<_>>>()?;
                if let Some(account_row) = account_row {
                    validate_account_totals(account_row, &all_rows)?;
                }
                let mut rows = all_rows
                    .into_iter()
                    .filter(|row| {
                        row.transaction_date >= month.period_start
                            && row.transaction_date <= month.period_end
                    })
                    .collect::<Vec<_>>();
                for (index, row) in rows.iter_mut().enumerate() {
                    row.ordinal = index + 1;
                }
                segments.push(Segment {
                    account_number: account_number.clone(),
                    period_start: month.period_start.clone(),
                    period_end: month.period_end.clone(),
                    report_type: report_type.to_owned(),
                    state: if rows.is_empty() { "empty" } else { "complete" }.to_owned(),
                    source_url: REPORT_SOURCE_URL.to_owned(),
                    raw_json_path: evidence_path.clone(),
                    rows,
                });
            }
        }
    }

    segments.sort_by(|left, right| {
        (&left.account_number, &left.period_start, &left.report_type).cmp(&(
            &right.account_number,
            &right.period_start,
            &right.report_type,
        ))
    });
    let mut ordinals = BTreeMap::<String, usize>::new();
    let mut rows = Vec::new();
    for segment in &segments {
        for row in &segment.rows {
            let ordinal = ordinals.entry(segment.account_number.clone()).or_default();
            *ordinal += 1;
            rows.push(LedgerRow {
                account_number: segment.account_number.clone(),
                ordinal: *ordinal,
                document_type: row.document_type.clone(),
                voucher_number: row.voucher_number.clone(),
                transaction_date: row.transaction_date.clone(),
                description: row.description.clone(),
                vat_basis_points: row.vat_basis_points,
                vat_code: row.vat_code.clone(),
                debit_cents: row.debit_cents,
                credit_cents: row.credit_cents,
                balance_cents: row.balance_cents,
                source_url: REPORT_SOURCE_URL.to_owned(),
                raw_json_path: segment.raw_json_path.clone(),
            });
        }
    }
    validate_full_year_totals(months, &rows, fiscal_year)?;
    Ok(Ledger {
        fiscal_year: fiscal_year.label.clone(),
        accounts: account_map.into_values().collect(),
        segments,
        rows,
    })
}

fn validate_full_year_totals(
    months: &[MonthlyReports],
    rows: &[LedgerRow],
    fiscal_year: &FiscalYear,
) -> Result<()> {
    let Some(first) = months.first() else {
        return Ok(());
    };
    for (accounts, fallback) in [
        (&first.income_accounts, first.income_fallback.as_ref()),
        (&first.balance_accounts, first.balance_fallback.as_ref()),
    ] {
        let report_rows = fallback
            .and_then(|report| report.pointer("/report/r"))
            .and_then(Value::as_array)
            .context("Full-year ledger control has no rows.")?;
        for account in accounts {
            let Some(account_row) = report_rows
                .iter()
                .find(|row| row.get("a").and_then(Value::as_str) == Some(account.as_str()))
            else {
                continue;
            };
            let expected = account_row
                .get("d")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|row| {
                    parse_report_row(row, &fiscal_year.starts_on, &fiscal_year.ends_on).transpose()
                })
                .collect::<Result<Vec<_>>>()?;
            let expected_debit = expected
                .iter()
                .map(|row| row.debit_cents.unwrap_or(0))
                .sum::<i64>();
            let expected_credit = expected
                .iter()
                .map(|row| row.credit_cents.unwrap_or(0))
                .sum::<i64>();
            let actual_debit = rows
                .iter()
                .filter(|row| row.account_number == *account)
                .map(|row| row.debit_cents.unwrap_or(0))
                .sum::<i64>();
            let actual_credit = rows
                .iter()
                .filter(|row| row.account_number == *account)
                .map(|row| row.credit_cents.unwrap_or(0))
                .sum::<i64>();
            ensure!(
                actual_debit == expected_debit && actual_credit == expected_credit,
                "Monthly ledger rows do not match the full-year account control for {account}."
            );
        }
    }
    Ok(())
}

fn parse_report_row(row: &Value, start: &str, end: &str) -> Result<Option<SegmentRow>> {
    let voucher = match row.get("n").and_then(Value::as_str) {
        Some(voucher) if !voucher.is_empty() => voucher,
        _ => return Ok(None),
    };
    let date = match row.get("p").and_then(Value::as_i64) {
        Some(date) => provider_date(date)?,
        None => return Ok(None),
    };
    if date.as_str() < start || date.as_str() > end {
        return Ok(None);
    }
    let debit_cents = money(row.get("d"), false)?;
    let credit_cents = money(row.get("k"), false)?;
    ensure!(
        debit_cents.is_some() || credit_cents.is_some(),
        "Ledger transaction has no debit or credit."
    );
    let balance_cents = money(row.get("s"), true)?;
    let vat_code = row
        .get("v")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .map(|value| value.to_uppercase());
    let vat_basis_points = vat_code.as_deref().and_then(vat_basis_points);
    let description = [
        row.get("r").and_then(Value::as_str),
        row.get("e").and_then(Value::as_str),
    ]
    .into_iter()
    .flatten()
    .filter(|value| !value.is_empty())
    .collect::<Vec<_>>()
    .join(" ");
    Ok(Some(SegmentRow {
        ordinal: 0,
        document_type: row.get("ma").and_then(Value::as_str).map(str::to_owned),
        voucher_number: voucher.to_owned(),
        transaction_date: date,
        description: (!description.is_empty()).then_some(description),
        vat_basis_points,
        vat_code,
        debit_cents,
        credit_cents,
        balance_cents,
    }))
}

fn provider_date(value: i64) -> Result<String> {
    let text = format!("{value:06}");
    let year = 2000 + text[0..2].parse::<i32>()?;
    let month = text[2..4].parse::<u32>()?;
    let day = text[4..6].parse::<u32>()?;
    let date = chrono::NaiveDate::from_ymd_opt(year, month, day)
        .context("Ledger transaction date is invalid.")?;
    Ok(date.format("%Y-%m-%d").to_string())
}

fn money(value: Option<&Value>, balance: bool) -> Result<Option<i64>> {
    let Some(value) = value else { return Ok(None) };
    if value.is_null() {
        return Ok(None);
    }
    let text = value
        .as_number()
        .context("Ledger amount is not numeric.")?
        .to_string();
    let (coefficient, scale) = decimal_coefficient(&text)?;
    let absolute = coefficient.unsigned_abs() as i128;
    let cents = if scale <= 2 {
        absolute
            .checked_mul(power_of_ten(2 - scale)?)
            .context("Ledger amount exceeds supported range.")?
    } else {
        let divisor = power_of_ten(scale - 2)?;
        let quotient = absolute / divisor;
        let remainder = absolute % divisor;
        quotient
            .checked_add(i128::from(remainder * 2 >= divisor))
            .context("Ledger amount exceeds supported range.")?
    };
    if scale > 2 {
        let divisor = power_of_ten(scale - 2)?;
        let rounded = cents
            .checked_mul(divisor)
            .context("Ledger amount exceeds supported range.")?;
        let difference = (absolute - rounded).abs();
        let precision = if balance { 4 } else { 6 };
        let tolerance = if scale >= precision {
            power_of_ten(scale - precision)?
        } else {
            0
        };
        ensure!(
            difference <= tolerance,
            "Ledger amount has unsupported precision: {text}"
        );
    }
    let signed = if coefficient < 0 { -cents } else { cents };
    Ok(Some(
        i64::try_from(signed).context("Ledger amount exceeds supported range.")?,
    ))
}

fn decimal_coefficient(value: &str) -> Result<(i128, u32)> {
    let (mantissa, exponent) = if let Some((mantissa, exponent)) = value.split_once(['e', 'E']) {
        (mantissa, exponent.parse::<i32>()?)
    } else {
        (value, 0)
    };
    let negative = mantissa.starts_with('-');
    let mantissa = mantissa.trim_start_matches(['-', '+']);
    let (whole, fraction) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    ensure!(
        !whole.is_empty()
            && whole.bytes().all(|byte| byte.is_ascii_digit())
            && fraction.bytes().all(|byte| byte.is_ascii_digit()),
        "Ledger amount is not numeric."
    );
    let digits = format!("{whole}{fraction}");
    let mut coefficient = digits.parse::<i128>()?;
    if negative {
        coefficient = -coefficient;
    }
    let scale = i32::try_from(fraction.len())? - exponent;
    if scale < 0 {
        coefficient = coefficient
            .checked_mul(power_of_ten(scale.unsigned_abs())?)
            .context("Ledger amount exceeds supported range.")?;
        Ok((coefficient, 0))
    } else {
        Ok((coefficient, u32::try_from(scale)?))
    }
}

fn power_of_ten(exponent: u32) -> Result<i128> {
    10_i128
        .checked_pow(exponent)
        .context("Ledger amount has unsupported precision.")
}

fn vat_basis_points(code: &str) -> Option<i64> {
    let digits = code
        .chars()
        .skip_while(|character| !character.is_ascii_digit())
        .collect::<String>();
    if digits.is_empty() {
        return None;
    }
    let value = digits.parse::<i64>().ok()?;
    Some(if digits.len() == 3 {
        value * 10
    } else {
        value * 100
    })
}

fn validate_account_totals(account: &Value, rows: &[SegmentRow]) -> Result<()> {
    let debit = rows
        .iter()
        .map(|row| row.debit_cents.unwrap_or(0))
        .sum::<i64>();
    let credit = rows
        .iter()
        .map(|row| row.credit_cents.unwrap_or(0))
        .sum::<i64>();
    if let Some(expected) = money(account.get("dds"), true)? {
        ensure!(
            debit == expected,
            "Ledger account debit control does not match rows."
        );
    }
    if let Some(expected) = money(account.get("dks"), true)? {
        ensure!(
            credit == expected,
            "Ledger account credit control does not match rows."
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn canonicalization_excludes_only_proven_volatile_paths() {
        let value = json!({
            "tokenExpiresAt":"a",
            "settings":{"updateTime":"b","fields":{"date":"c","name":"kept"}},
            "otherPartyInfo":{"avatar":{"createdAt":"d","updatedAt":"e","url":"kept"}},
            "updateTime":"kept"
        });
        assert_eq!(
            canonicalize(&value),
            json!({
                "otherPartyInfo":{"avatar":{"url":"kept"}},
                "settings":{"fields":{"name":"kept"}},
                "updateTime":"kept"
            })
        );
    }

    #[test]
    fn partner_iban_spacing_is_not_an_inventory_change() {
        let inventory = |iban| json!({"settings":{"partner":{"info":{"ibanNumber":iban}}}});
        assert_eq!(canonicalize(&inventory("FI12 3456")), inventory("FI123456"));
        assert_ne!(canonicalize(&inventory("FI12 3456")), inventory("FI123457"));
        assert_eq!(
            canonicalize(&json!({"ibanNumber":"A B"})),
            json!({"ibanNumber":"A B"})
        );
    }

    #[test]
    fn parses_exact_money_and_binary_artifacts() {
        assert_eq!(
            money(Some(&json!(8.569999999999999)), false).unwrap(),
            Some(857)
        );
        assert_eq!(
            money(Some(&json!(173.55999999999992)), true).unwrap(),
            Some(17356)
        );
        assert!(money(Some(&json!(1.234)), false).is_err());
    }
}
