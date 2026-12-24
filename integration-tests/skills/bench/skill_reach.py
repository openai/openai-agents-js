"""Evaluate direct skill selection with the optional Google Skill Reach package."""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import tempfile
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from pathlib import Path
from time import perf_counter
from typing import Any

from .bridge import node
from ._skill_eval import Catalog, cases, selection_skills

# Keep the historical selection instruction for the opt-in stress test.
TASK = (
    "Decide whether a skill applies to the request below. Consult the applicable skill "
    "before answering. If none applies or clarification is needed, do not open a skill. "
    "Do not perform the underlying task. Reply briefly.\n\n"
)


@dataclass(frozen=True)
class Read:
    name: str | None
    succeeded: bool
    delivered: bool


@dataclass(frozen=True)
class Trace:
    reads: tuple[Read, ...]
    tools: tuple[str, ...]
    turns: int
    input_tokens: int
    cached_tokens: int
    output_tokens: int
    exhausted: bool

    @property
    def selections(self) -> tuple[str, ...]:
        # Preserve unknown attempts without persisting arbitrary model arguments.
        return tuple(r.name or "<unknown>" for r in self.reads)


def sdk_runtime(
    model_name: str,
    *,
    catalog: Catalog = "full",
    max_turns: int = 5,
    stress: bool = False,
    record: Callable[[str, Trace], None] | None = None,
) -> Any:
    """Build a synchronous Reach runtime for trusted catalogs. Supply a fresh model per probe."""
    from reach.runtime import AgentOptions, AgentRuntime, CatalogFit, SelectionOutcome

    class SDKRuntime(AgentRuntime):
        name = "agents-sdk-" + catalog + ("-stress" if stress else "-natural")

        names_only = catalog == "compact"

        def fit(self, catalog: Any, skills: Iterable[Any]) -> Any:
            # Reach describes the initial listing. All names remain available for later reads.
            if self.names_only:
                return CatalogFit(
                    truncated=len(catalog.skills),
                    elided_skills=catalog.skills,
                    asked=len(catalog.skills),
                    unit="initial descriptions",
                    remedy="Choose Full to show descriptions initially",
                )
            return CatalogFit()

        def install(self, catalog: Any, skills: Iterable[Any], workdir: Path) -> Path:
            by_name = {}
            for skill in skills:
                if skill.name in by_name:
                    raise ValueError("Reach requires unique skill names.")
                by_name[skill.name] = skill
            # Selection studies need only SKILL.md, even when a package bundles other files.
            self.documents = [
                dict(
                    name=k,
                    description=by_name[k].description,
                    markdown=(by_name[k].path / "SKILL.md").read_text(encoding="utf-8"),
                )
                for k in catalog.skills
            ]
            self._resident = tuple(catalog.skills)
            return workdir

        async def _run(self, text: str) -> Trace:
            data = await node(
                dict(
                    kind="reach",
                    model=self.model,
                    catalog=catalog,
                    skills=self.documents,
                    maxTurns=self.max_turns,
                    prompt=(TASK if stress else "") + text,
                )
            )
            return Trace(
                tuple(Read(**item) for item in data.pop("reads")),
                tuple(data.pop("tools")),
                **data,
            )

        def select(
            self, query_text: str, workdir: Path, target_skill: str | None = None
        ) -> Any:
            # Labels belong to the scorer. Never send them to the model or stop on a hit.
            start = perf_counter()
            try:
                trace = asyncio.run(self._run(query_text))
                if record is not None:
                    record(query_text, trace)
            except Exception as exc:
                return SelectionOutcome(
                    error=type(exc).__name__, observed_catalog=self._resident
                )
            return SelectionOutcome(
                invoked_skills=trace.selections,
                observed_catalog=self._resident,
                turns_taken=trace.turns,
                observed_tools=trace.tools,
                prompt_tokens=trace.input_tokens,
                duration_ms=max(1, round((perf_counter() - start) * 1000)),
                error="MaxTurnsExceeded" if trace.exhausted else None,
            )

    return SDKRuntime(
        options=AgentOptions(model=model_name, max_turns=max_turns, early_exit=False)
    )


def selection_study(directory: Path, runtime: Any) -> Any:
    """Evaluate the repository's synthetic panel in a fresh, private directory."""
    from reach.config import RunConfig as StudyConfig
    from reach.models import (
        Catalog as StudyCatalog,
        CatalogMode,
        Query,
        QueryKind,
        Skill as Document,
    )
    from reach.queries import QuerySet
    from reach.run import Composition, evaluate

    docs = []
    for s in sorted(selection_skills(), key=lambda s: s.name):
        folder = directory / "catalog" / s.name
        folder.mkdir(parents=True)
        (folder / "SKILL.md").write_text(
            f"---\nname: {s.name}\ndescription: {json.dumps(s.description)}\n---\n{s.markdown}\n",
            encoding="utf-8",
        )
        docs.append(Document(name=s.name, description=s.description, path=folder))
    queries = tuple(
        Query(
            query_id=c.name,
            text=c.prompt,
            expected_skill=c.target,
            kind=QueryKind.IMPLICIT if c.target else QueryKind.OUT_OF_SCOPE,
        )
        for c in cases("selection")
    )
    config = StudyConfig.model_validate(
        {
            "runtime": {
                "agent": runtime.name,
                "early_exit": False,
                "max_turns": runtime.max_turns,
            },
            "plan": {"attempts": 1, "retries": 0, "workers": 1},
            "study": {"workdir": directory / "work", "partial": True},
        }
    )
    composition = Composition(
        config=config,
        skills=tuple(docs),
        catalog=StudyCatalog(
            id="selection", mode=CatalogMode.ALL, skills=tuple(d.name for d in docs)
        ),
        query_set=QuerySet(catalog_id="selection", queries=queries),
    )
    return evaluate(
        config,
        runtime=runtime,
        composed=composition,
        resume=False,
        allow_truncation=runtime.names_only,
    )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", required=True)
    parser.add_argument("--catalog", choices=["full", "compact"], default="full")
    parser.add_argument(
        "--stress",
        action="store_true",
        help="Prepend an explicit skill selection task instead of sending each request as written.",
    )
    args = parser.parse_args()
    if (
        os.environ.get("OPENAI_API_KEY_SOURCE") != "service-account"
        or "OPENAI_API_KEY" not in os.environ
    ):
        raise SystemExit("A service account is required.")
    from reach.metrics import classification_report

    runtime = sdk_runtime(args.model, catalog=args.catalog, stress=args.stress)
    with tempfile.TemporaryDirectory() as directory:
        study = selection_study(Path(directory), runtime)
    report = classification_report(study.results, study.query_set.queries)
    print(report.model_dump_json(indent=2))
    return int(bool(report.errors))


if __name__ == "__main__":
    raise SystemExit(main())
