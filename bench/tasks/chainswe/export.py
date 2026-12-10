#!/usr/bin/env python3
"""Converts the ChainSWE parquet files (HF: C-lister/ChainSWE, MIT) into chains.json for the benchmark.
Needs `pip install pyarrow`. Usage: python3 export.py <dir with len_4.parquet len_5.parquet> > chains.json"""
import json, sys, pyarrow.parquet as pq
d = sys.argv[1]
rows = []
for f in ('len_4', 'len_5'):
    rows += pq.read_table(f'{d}/{f}.parquet').to_pylist()
def lst(x):
    return json.loads(x.replace("'", '"')) if isinstance(x, str) and x.startswith('[') and '"' not in x[:3] else (json.loads(x) if isinstance(x, str) else list(x))
out = []
for r in rows:
    bugs = []
    for b in sorted(r['bug_fixes'], key=lambda b: int(b['order'])):
        def L(v):
            if isinstance(v, str):
                import ast
                return list(ast.literal_eval(v))
            return list(v)
        bugs.append({k: (L(b[k]) if k in ('FAIL_TO_PASS', 'PASS_TO_PASS') else b[k]) for k in ('order', 'problem_statement', 'patch', 'test_patch', 'FAIL_TO_PASS', 'PASS_TO_PASS', 'test_cmds', 'swebench_instance_id')})
    out.append({'id': r['continuous_id'], 'repo': r['repo'], 'image': r['docker_image'], 'base_commit': r['base_commit'], 'source': r['source'], 'length': int(r['length']), 'bugs': bugs})
json.dump(out, sys.stdout)
