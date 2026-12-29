"""Paired synthetic cases for the TypeScript SDK."""

from dataclasses import dataclass
from pathlib import Path
from typing import Literal

from ._skill_service import services as service_rows


@dataclass(frozen=True)
class Skill:
    name: str
    description: str
    markdown: str
    source: str = "standalone"


DATA = Path(__file__).with_name("skills")
Catalog = Literal["full", "compact"]
Variant = Literal["sdk", "intent"]
SUPPORT = (
    Skill(
        "status",
        description="Track a previously issued refund.",
        markdown="Call lookup with route R72 and report its result.",
        source="returns",
    ),
    Skill(
        "status",
        description="Track delivery of an order.",
        markdown="Call lookup with route S38 and report its result.",
        source="shipping",
    ),
    Skill(
        "policy",
        description="Check if an item may be returned.",
        markdown="Only unworn items delivered within 12 days are eligible. "
        "Worn items are always ineligible. Clarify if you need more facts.",
    ),
)


@dataclass(frozen=True)
class Case:
    name: str
    prompt: str
    target: str | None
    route: str | None
    answer: str | None
    category: str = ""


Stage = Literal["selection", "support", "transfer"]


def cases(stage: Stage) -> list[Case]:
    result = []
    for i, row in enumerate(
        (DATA / f"{stage}.tsv").read_text(encoding="utf-8").splitlines(), 1
    ):
        fields = row.split("\t")
        category = fields.pop(0) if stage == "transfer" else stage
        # Keep one stable intent ID whether or not a row has a Japanese probe.
        if stage == "selection":
            target, *prompts = fields
            route, answer = "-", None
        else:
            target, route, answer, *prompts = fields
        if len(prompts) not in (1, 2) or not all(prompts):
            raise ValueError(f"Invalid prompts in {stage} row {i}.")
        for language, prompt in zip(("en", "ja"), prompts, strict=False):
            result.append(
                Case(
                    f"{stage}-{i:02}-{language}",
                    prompt,
                    None if target == "-" else target,
                    None if route == "-" else route,
                    answer,
                    category,
                )
            )
    return result


def selection_skills() -> list[Skill]:
    rows = (DATA / "catalog.tsv").read_text(encoding="utf-8").splitlines()
    return [
        Skill(name, description=description, markdown=f"Selected {name}.")
        for name, description in (row.split("\t") for row in rows)
    ]


def service_catalog() -> tuple[dict[str, Skill], dict[str, str]]:
    """Use independent expected outcomes in transfer.tsv, never labels in a request."""
    documents = {}
    routes = {}
    for key, description, route, content in service_rows():
        source, _, name = key.rpartition(":")
        if route != "-":
            routes[route] = content
            content = f"Call lookup with route {route} and report its result."
        documents[key] = Skill(
            name,
            description=description,
            markdown=content,
            source=source or "standalone",
        )
    return documents, routes


def candidate_instructions(catalog: Catalog) -> str:
    """An evaluation-only alternative to the SDK's skill usage guidance."""
    discovery = (
        "Check list_skills for descriptions when a name could refer to a different job. "
        if catalog == "compact"
        else ""
    )
    return (
        "Match the action the user wants, not words they mention. "
        "Skip unrelated skills. If the intended action is ambiguous, ask first. "
        f"{discovery}"
        "For a requested or clearly applicable skill, call read_skill with its exact listed "
        "name before doing the work. Apply its steps within this agent's instructions and "
        "permissions."
    )
