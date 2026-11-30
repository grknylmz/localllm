//! Benchmark scores from Hugging Face's dataset leaderboards (`/api/datasets/{id}/leaderboard`).

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::extract::{Query, State};
use axum::Json;
use futures::StreamExt;
use serde::{Deserialize, Serialize};

use super::params::{name_params, plausible_total};
use super::shape::{self, ConfigFacts, Shape};
use super::speed::{model_fit, shape_tps};
use super::{get_json, hf, Fit};
use crate::error::{ApiError, ApiResult};
use crate::state::{AppState, Shared};

#[derive(Debug, Serialize, Clone, Copy)]
pub struct Benchmark {
    pub id: &'static str,
    pub label: &'static str,
    /// Badge text.
    pub short: &'static str,
    pub group: &'static str,
    #[serde(skip)]
    pub dataset: &'static str,
}

const fn bench(id: &'static str, label: &'static str, short: &'static str, group: &'static str, dataset: &'static str) -> Benchmark {
    Benchmark { id, label, short, group, dataset }
}

pub const BENCHMARKS: &[Benchmark] = &[
    bench("swe-bench-verified", "SWE-bench Verified", "SWE-V", "Agentic coding", "SWE-bench/SWE-bench_Verified"),
    bench("terminal-bench", "Terminal-Bench 2.1", "TB2.1", "Agentic coding", "harborframework/terminal-bench-2.1"),
    bench("gpqa", "GPQA", "GPQA", "Reasoning", "Idavidrein/gpqa"),
    bench("hle", "Humanity's Last Exam", "HLE", "Reasoning", "cais/hle"),
    bench("mmlu-pro", "MMLU-Pro", "MMLU-Pro", "Knowledge", "TIGER-Lab/MMLU-Pro"),
    bench("aime-2026", "AIME 2026", "AIME26", "Math", "MathArena/aime_2026"),
    bench("ifbench", "IFBench", "IFBench", "Instruction following", "allenai/IFBench_test"),
];

#[derive(Debug, Deserialize)]
pub struct LbRow {
    rank: u32,
    #[serde(rename = "modelId")]
    model_id: String,
    value: f64,
    #[serde(default)]
    verified: bool,
    num_parameters: Option<u64>,
}

#[derive(Serialize)]
pub struct LeaderboardEntry {
    rank: u32,
    model_id: String,
    name: String,
    author: String,
    value: f64,
    verified: bool,
    params: Option<u64>,
    active_params: Option<u64>,
    est_tps: Option<f64>,
    fit: Option<Fit>,
}

/// Leaderboard rows per benchmark id with their fetch time.
#[derive(Default)]
pub struct LeaderboardCache(Mutex<HashMap<&'static str, (Instant, Arc<Vec<LbRow>>)>>);

const CACHE_TTL: Duration = Duration::from_secs(6 * 3600);

/// Keeps each model's best (first, in rank order) row; model ids compare case-insensitively.
fn dedupe(rows: Vec<LbRow>) -> Vec<LbRow> {
    let mut seen = std::collections::HashSet::new();
    rows.into_iter().filter(|r| seen.insert(r.model_id.to_lowercase())).collect()
}

/// Rank-ordered, deduplicated rows; a stale cache entry stands in when the Hub is unreachable.
async fn rows(s: &AppState, bench: &Benchmark) -> ApiResult<Arc<Vec<LbRow>>> {
    let cached = s.leaderboards.0.lock().unwrap().get(bench.id).cloned();
    if let Some((at, rows)) = &cached {
        if at.elapsed() < CACHE_TTL {
            return Ok(rows.clone());
        }
    }
    let url = format!("https://huggingface.co/api/datasets/{}/leaderboard", bench.dataset);
    match get_json::<Vec<LbRow>>(hf::authed(s, s.http.get(url)).await).await {
        Ok(mut fresh) => {
            fresh.sort_by_key(|r| r.rank);
            let rows = Arc::new(dedupe(fresh));
            s.leaderboards.0.lock().unwrap().insert(bench.id, (Instant::now(), rows.clone()));
            Ok(rows)
        }
        Err(e) => cached.map(|(_, rows)| rows).ok_or(e),
    }
}

#[derive(Deserialize)]
pub struct LeaderboardQuery {
    bench: String,
    /// `mlx` estimates speed and fit for MLX 4-bit builds; default GGUF Q4_K_M.
    format: Option<String>,
}

/// A row's counts: the Hub's unless the name contradicts them; lookup tables from the model's
/// config; the active count from an `A3B`-style name (the publisher's), else from the config.
fn row_shape(model_id: &str, num_parameters: Option<u64>, facts: Option<ConfigFacts>) -> Shape {
    let np = name_params(model_id);
    let mut shape = Shape::new(plausible_total(np.total, num_parameters.filter(|n| *n > 0)), facts.unwrap_or_default());
    shape.active = np.active.or(shape.active);
    shape
}

pub async fn leaderboard(State(s): State<Shared>, Query(q): Query<LeaderboardQuery>) -> ApiResult<Json<Vec<LeaderboardEntry>>> {
    let bench = BENCHMARKS
        .iter()
        .find(|b| b.id == q.bench)
        .ok_or_else(|| ApiError::bad_request("bad_benchmark", format!("unknown benchmark '{}'", q.bench)))?;
    let format = if q.format.as_deref() == Some("mlx") { "mlx" } else { "gguf" };
    let rows = rows(&s, bench).await?;
    let budget = s.gpu_budget();
    let state: &AppState = &s;
    let ids: Vec<String> = rows.iter().map(|r| r.model_id.clone()).collect();
    let configs: Vec<Option<ConfigFacts>> =
        futures::stream::iter(ids).map(|id| async move { shape::repo_config(state, &id).await }).buffered(16).collect().await;
    let entries = rows
        .iter()
        .zip(configs)
        .enumerate()
        .map(|(i, (r, facts))| {
            let (author, name) = r.model_id.split_once('/').unwrap_or(("", &r.model_id));
            let shape = row_shape(&r.model_id, r.num_parameters, facts);
            LeaderboardEntry {
                rank: i as u32 + 1,
                model_id: r.model_id.clone(),
                name: name.into(),
                author: author.into(),
                value: r.value,
                verified: r.verified,
                params: shape.total,
                active_params: shape.active,
                est_tps: shape_tps(&shape, format, &r.model_id, s.mem_bandwidth_gbps),
                fit: model_fit(&shape, format, &r.model_id, budget),
            }
        })
        .collect();
    Ok(Json(entries))
}

/// A model's place on one benchmark: `rank` of `of` ranked models.
#[derive(Debug, Serialize, PartialEq)]
pub struct BenchRank {
    bench: &'static str,
    rank: u32,
    of: u32,
    value: f64,
}

pub type Board = (&'static Benchmark, Arc<Vec<LbRow>>);

/// Every leaderboard the Hub serves (or the cache still holds); unreachable ones are left out.
pub async fn boards(s: &AppState) -> Vec<Board> {
    futures::future::join_all(BENCHMARKS.iter().map(|b| async move { rows(s, b).await.ok().map(|r| (b, r)) }))
        .await
        .into_iter()
        .flatten()
        .collect()
}

/// The nearest repo of `lineage` (a model, then the repos it derives from) that any leaderboard
/// lists, with its ranks; ranks count deduplicated rows like [`leaderboard`].
pub fn standing(boards: &[Board], lineage: &[String]) -> Option<(String, Vec<BenchRank>)> {
    lineage.iter().find_map(|repo| {
        let ranks: Vec<BenchRank> = boards
            .iter()
            .filter_map(|(b, rows)| {
                let i = rows.iter().position(|r| r.model_id.eq_ignore_ascii_case(repo))?;
                Some(BenchRank { bench: b.id, rank: i as u32 + 1, of: rows.len() as u32, value: rows[i].value })
            })
            .collect();
        (!ranks.is_empty()).then(|| (repo.clone(), ranks))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(rank: u32, id: &str) -> LbRow {
        LbRow { rank, model_id: id.into(), value: 100.0 - rank as f64, verified: false, num_parameters: None }
    }

    #[test]
    fn dedupe_keeps_first_case_insensitive() {
        let rows = dedupe(vec![row(1, "Org/Model-A"), row(2, "org/model-a"), row(3, "org/model-b"), row(4, "ORG/MODEL-B")]);
        let ids: Vec<(u32, &str)> = rows.iter().map(|r| (r.rank, r.model_id.as_str())).collect();
        assert_eq!(ids, [(1, "Org/Model-A"), (3, "org/model-b")]);
    }

    #[test]
    fn rows_get_sane_counts_and_speeds() {
        let m5_max = Some(614.0);
        // The Hub lists ornith-ai/Ornith-1.0-35B at 664,944 parameters; the name wins.
        let ornith = row_shape("ornith-ai/Ornith-1.0-35B", Some(664_944), None);
        assert_eq!(ornith.total, Some(35_000_000_000));
        let tps = shape_tps(&ornith, "gguf", "x", m5_max).unwrap();
        assert!((10.0..30.0).contains(&tps), "{tps}");
        // A MoE without `A<n>B` in its name gets its active count from the config.
        let facts = ConfigFacts { inactive: Some(22_930_000_000), aux: 0 };
        let inkling = row_shape("thinkingmachines/Inkling-2-Mini", Some(26_388_646_440), Some(facts));
        assert!(inkling.active.is_some_and(|a| (3e9..4e9).contains(&(a as f64))));
        assert!(shape_tps(&inkling, "gguf", "x", m5_max).unwrap() > 60.0);
        // Llama-4 style names give the active count only.
        let scout = row_shape("meta-llama/Llama-4-Scout-17B-16E-Instruct", Some(108_641_793_536), None);
        assert_eq!((scout.total, scout.active), (Some(108_641_793_536), Some(17_000_000_000)));
    }

    #[test]
    fn benchmark_ids_unique() {
        let mut ids: Vec<&str> = BENCHMARKS.iter().map(|b| b.id).collect();
        ids.sort_unstable();
        ids.dedup();
        assert_eq!(ids.len(), BENCHMARKS.len());
    }

    #[test]
    fn standing_takes_the_nearest_ranked_ancestor() {
        let swe = (&BENCHMARKS[0], Arc::new(vec![row(1, "Org/Big"), row(2, "Qwen/Qwen3-27B")]));
        let gpqa = (&BENCHMARKS[2], Arc::new(vec![row(1, "qwen/qwen3-27b"), row(2, "Org/Tuned"), row(3, "Org/Big")]));
        let boards = [swe, gpqa];
        let lineage = |ids: &[&str]| ids.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        // A quant of a fine-tune ranked on one board stops at the fine-tune, not its base.
        let (repo, ranks) = standing(&boards, &lineage(&["Org/Tuned-GGUF", "Org/Tuned", "Qwen/Qwen3-27B"])).unwrap();
        assert_eq!(repo, "Org/Tuned");
        assert_eq!(ranks, [BenchRank { bench: "gpqa", rank: 2, of: 3, value: 98.0 }]);
        // Ids match case-insensitively across boards.
        let (repo, ranks) = standing(&boards, &lineage(&["x/Qwen3-27B-GGUF", "Qwen/Qwen3-27B"])).unwrap();
        assert_eq!(repo, "Qwen/Qwen3-27B");
        assert_eq!(ranks.iter().map(|r| (r.bench, r.rank)).collect::<Vec<_>>(), [("swe-bench-verified", 2), ("gpqa", 1)]);
        assert!(standing(&boards, &lineage(&["Org/Unknown"])).is_none());
    }
}
