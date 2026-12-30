# Benchmarks

Benchmark scripts comparing plain Ollama calls against `deepthink-js` (scripts default to `BENCH_MODEL` or `gemma4:31b-cloud`, overrideable via `--model`). `run.js`, `freshRun.js`, `codingRun.js`, `gradeCheck.js`, and `join.js` are plain Node. `all.js`, `checkModes.js`, and `verify.js` check math answers with Python + sympy (using the AST-whitelisted `safe_parse`); when sympy is missing, simple numeric answers fall back to the pure-Node evaluator and symbolic forms report `ok:false` with the reason instead of guessing.

## Datasets

| Source | File | License | Origin |
|---|---|---|---|
| [Maxwell-Jia/AIME_2024](https://huggingface.co/datasets/Maxwell-Jia/AIME_2024) | `data/aime2024.jsonl` | CC-BY-4.0 | AIME 2024 I+II contest problems |
| [openai/grade-school-math](https://github.com/openai/grade-school-math) | `data/gsm8k.jsonl` | MIT | GSM8K grade-school word problems |
| [HuggingFaceH4/MATH-500](https://huggingface.co/datasets/HuggingFaceH4/MATH-500) | `data/math500.jsonl` | MIT | MATH-500 competition problems |

The data files are not committed. To regenerate them:

```bash
curl -fsSL "https://huggingface.co/datasets/Maxwell-Jia/AIME_2024/resolve/main/aime_2024_problems.parquet" -o /tmp/aime.parquet
python3 -c "import pandas as pd, json; df=pd.read_parquet('/tmp/aime.parquet'); [print(json.dumps({'id':r.ID,'source':'AIME 2024','kind':'math','problem':r.Problem,'answer':str(r.Answer).strip()})) for r in df.itertuples()]" > benchmarks/data/aime2024.jsonl

curl -fsSL "https://raw.githubusercontent.com/openai/grade-school-math/master/grade_school_math/data/test.jsonl" -o /tmp/gsm8k.jsonl
python3 -c "import json; [print(json.dumps({'id':f'gsm8k-{i}','source':'GSM8K','kind':'math','problem':r['question'],'answer':r['answer'].split('####')[-1].strip().replace(',','')})) for i,r in enumerate((json.loads(l) for l in open('/tmp/gsm8k.jsonl'))[:200])]" > benchmarks/data/gsm8k.jsonl

curl -fsSL "https://huggingface.co/datasets/HuggingFaceH4/MATH-500/resolve/main/test.jsonl?download=true" -o /tmp/math500.jsonl
python3 -c "import json,re; [(lambda r: print(json.dumps({'id':r['unique_id'],'source':'MATH-500','kind':'math','problem':r['problem'],'answer':(re.findall(r'\\\\boxed\\{([^}]*)\}', r['solution']) or [r['answer']])[-1]})))(json.loads(l)) for l in list(open('/tmp/math500.jsonl'))[:200]]" > benchmarks/data/math500.jsonl
```

## Run

```bash
node scripts/benchmarks/run.js --bench aime2024 --depth 3 --checks 2 --out benchmarks/results_aime2024.csv
node scripts/benchmarks/run.js --bench gsm8k --depth 3 --checks 2 --out benchmarks/results_gsm8k.csv
node scripts/benchmarks/run.js --bench math500 --depth 3 --checks 2 --out benchmarks/results_math500.csv
node scripts/benchmarks/join.js
```

`join.js` reads `results_<bench>.csv` (`results_aime2024.csv`, `results_gsm8k.csv`, `results_math500.csv`), taking the bench name from the CSV's `bench` column. It joins rows into `benchmarks/results.csv`, writes `benchmarks/results.summary.json`, and updates `benchmarks/results.table.md`.

Proof contests (USAMO 2024, IMO 2024) emit `kind: "math-proof"` rows with no objective answer key. Those rows stay ungraded (`graded: false`) and outside the accuracy denominator.

## Output

`results.csv` columns:

```
bench,id,gold,plain_answer,plain_correct,dt_answer,dt_correct,dt_seconds
```

`results.summary.json` stores per-bench totals and the plain-vs-deepthink delta. `results.table.md` holds the rendered markdown table.