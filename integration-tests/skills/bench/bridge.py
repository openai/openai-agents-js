"""Run each trial with the built TypeScript SDK. No Python SDK is involved."""

import asyncio
import json
import os
from dataclasses import asdict
from pathlib import Path

from ._skill_eval import (
    SUPPORT,
    Case,
    candidate_instructions,
    selection_skills,
    service_catalog,
)
from ._skill_service import DESCRIPTION, DESK_RULES, INSTRUCTIONS, records
from ._skill_workflows import Workflow, catalog_for


async def node(payload: dict) -> dict:
    if (
        os.environ.get("OPENAI_API_KEY_SOURCE") != "service-account"
        or "OPENAI_API_KEY" not in os.environ
    ):
        raise RuntimeError("A service account is required.")
    proc = await asyncio.create_subprocess_exec(
        "node",
        str(Path(__file__).resolve().parents[1] / "cli.ts"),
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        env={
            k: os.environ[k]
            for k in (
                "PATH",
                "OPENAI_API_KEY_SOURCE",
                "OPENAI_API_KEY",
                "NODE_EXTRA_CA_CERTS",
                # Preserve Node's opt-in proxy routing on managed networks.
                "NODE_USE_ENV_PROXY",
                "HTTPS_PROXY",
                "https_proxy",
                "HTTP_PROXY",
                "http_proxy",
                "NO_PROXY",
                "no_proxy",
            )
            if k in os.environ
        },
    )
    try:
        out, _ = await proc.communicate(json.dumps(payload).encode())
    finally:
        if proc.returncode is None:
            proc.kill()
            await proc.wait()
    if proc.returncode:
        raise RuntimeError("TypeScript trial failed.")
    return json.loads(out)


def prepare(
    case: Case | Workflow,
    catalog: str,
    model: str,
    *,
    variant="sdk",
    expanded=False,
    disabled=False,
):
    kind = case.name.split("-")[0]
    routes = {"R72": "pending", "S38": "in_transit"}
    description = DESCRIPTION
    if isinstance(case, Workflow):
        kind = "workflow"
        skills = list(catalog_for(case.panel).values())
        routes = records(case.panel)
        instructions = DESK_RULES
    elif kind == "selection":
        skills = selection_skills()
        instructions = ""
    elif kind == "transfer":
        services, routes = service_catalog()
        skills = list(services.values())
        if expanded:
            skills.extend(selection_skills())
        instructions = INSTRUCTIONS
    else:
        skills = list(SUPPORT)
        description = (
            "Get the current order's status using the appropriate service route."
        )
        instructions = (
            "Help the customer with their current order. Reply with one code only: "
            "eligible, ineligible, pending, in_transit, clarify, copy, four, unavailable. "
            "Use copy for editing requests."
        )
    return dict(
        kind=kind,
        case=asdict(case),
        model=model,
        catalog=catalog,
        variant=variant,
        guidance=candidate_instructions(catalog) if variant == "intent" else None,
        skills=[] if disabled else [asdict(s) for s in skills],
        routes=routes,
        description=description,
        instructions=instructions,
    )


async def evaluate(*args, **kwargs):
    return await node(prepare(*args, **kwargs))
