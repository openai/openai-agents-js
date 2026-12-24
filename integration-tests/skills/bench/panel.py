"""Emit selection and service trial rows suitable for bench.skill_report."""

import argparse
import asyncio
import json

from ._skill_panel import PANELS, assignments
from .bridge import evaluate, prepare


async def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--panel", choices=PANELS, default="standard")
    parser.add_argument("--model", required=True)
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--limit", type=int)
    args = parser.parse_args()
    if args.limit is not None and args.limit < 1:
        parser.error("Use a positive trial limit.")
    trials = assignments(args.panel)[: args.limit]
    for trial in trials:
        params = (trial.case, trial.catalog, args.model)
        options = dict(variant=trial.variant, expanded=trial.expanded)
        if args.dry_run:
            prepare(*params, **options)
            continue
        row = await evaluate(*params, **options)
        row.update(model=args.model, panel=args.panel, attempt=trial.attempt)
        print("skill-eval " + json.dumps(row, allow_nan=False), flush=True)
    if args.dry_run:
        print(f"{len(trials)} trials")


if __name__ == "__main__":
    asyncio.run(main())
