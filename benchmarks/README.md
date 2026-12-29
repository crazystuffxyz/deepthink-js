# Benchmarks

Public benchmark numbers for `deepthink-js` against
`gemma4:31b-cloud` on Ollama. `run.js`, `freshRun.js`, `codingRun.js`,
`gradeCheck.js` and `join.js` are plain Node. `all.js`, `checkModes.js` and
`verify.js` check math answers with Python + sympy (the shared AST-safe
`safe_parse`); when sympy is not installed, simple numeric answers fall back
to the pure-Node evaluator and anything else reports `ok:false` with the
reason instead of guessing. The harness pulls questions from public official
sources (HuggingFace + openai/grade-school-math github), runs each question
through both **plain ollama** and **Deepthink** with `depth=3, checks=2`,
then writes a per-row CSV and a summary JSON.

## Datasets

| Source | File | License | Origin |
|---|---|---|---|
| [Maxwell-Jia/AIME_2024](https://huggingface.co/datasets/Maxwell-Jia/AIME_2024) | `data/aime2024.jsonl` | CC-BY-4.0 | AIME 2024 I+II contest problems |
| [openai/grade-school-math](https://github.com/openai/grade-school-math) | `data/gsm8k.jsonl` | MIT | GSM8K grade-school word problems |
| [HuggingFaceH4/MATH-500](https://huggingface.co/datasets/HuggingFaceH4/MATH-500) | `data/math500.jsonl` | MIT | MATH-500 competition problems |

The data files are not committed. To regenerate them:

```bash
# from the repo root
curl -fsSL "https://huggingface.co/datasets/Maxwell-Jia/AIME_2024/resolve/main/aime_2024_problems.parquet" -o /tmp/aime.parquet
python3 -c "import pandas as pd, json; df=pd.read_parquet('/tmp/aime.parquet'); [print(json.dumps({'id':r.ID,'source':'AIME 2024','kind':'math','problem':r.Problem,'answer':str(r.Answer).strip()})) for r in df.itertuples()]" > benchmarks/data/aime2024.jsonl

curl -fsSL "https://raw.githubusercontent.com/openai/grade-school-math/master/grade_school_math/data/test.jsonl" -o /tmp/gsm8k.jsonl
python3 -c "import json; [print(json.dumps({'id':f'gsm8k-{i}','source':'GSM8K','kind':'math','problem':r['question'],'answer':r['answer'].split('####')[-1].strip().replace(',','')})) for i,r in enumerate((json.loads(l) for l in open('/tmp/gsm8k.jsonl'))[:200])]" > benchmarks/data/gsm8k.jsonl

curl -fsSL "https://huggingface.co/datasets/HuggingFaceH4/MATH-500/resolve/main/test.jsonl?download=true" -o /tmp/math500.jsonl
python3 -c "import json,re; [(lambda r: print(json.dumps({'id':r['unique_id'],'source':'MATH-500','kind':'math','problem':r['problem'],'answer':(re.findall(r'\\\\boxed\\{([^}]*)\}', r['solution']) or [r['answer']])[-1]})))(json.loads(l)) for l in list(open('/tmp/math500.jsonl'))[:200]]" > benchmarks/data/math500.jsonl
```

## Run

```bash
# one benchmark
node scripts/benchmarks/run.js --bench aime2024 --depth 3 --checks 2 --out benchmarks/results_aime2024.csv

# all three, then join
node scripts/benchmarks/run.js --bench gsm8k --depth 3 --checks 2 --out benchmarks/results_gsm8k.csv
node scripts/benchmarks/run.js --bench math500 --depth 3 --checks 2 --out benchmarks/results_math500.csv
node scripts/benchmarks/join.js
```

`join.js` expects per-bench files named `results_<bench>.csv` (`results_aime2024.csv`,
`results_gsm8k.csv`, `results_math500.csv`); the bench name is read from the
CSV's own `bench` column, so the file name must match the bench id used with
`run.js --bench`. It concatenates them into `benchmarks/results.csv`, writes
`benchmarks/results.summary.json`, and regenerates the README table at
`benchmarks/results.table.md`.

Proof contests (USAMO 2024, IMO 2024) produce `kind: "math-proof"` rows with
no objective answer key. Those rows are ungraded (`graded: false`): keyword
hits never count as solved, and they stay out of the accuracy denominator.

## Output

`results.csv` columns:

```
bench,id,gold,plain_answer,plain_correct,dt_answer,dt_correct,dt_seconds
```

`results.summary.json` has per-bench accuracy totals and the
plain-vs-deepthink delta. `results.table.md` is the rendered markdown
table for the README.
