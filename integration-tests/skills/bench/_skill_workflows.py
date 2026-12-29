"""Multi-step synthetic requests with the same desk on both clients."""

from dataclasses import dataclass

from ._skill_eval import Skill
from ._skill_service import domains


PANELS = {"p0": (0,), "p0-extended": (1, 2, 3), "p0-holdout": (4,)}


@dataclass(frozen=True)
class Step:
    prompt: str
    answer: str
    skills: tuple[str, ...]
    # Each lookup depends on the corresponding skill, or None for a raw record.
    actions: tuple[tuple[str, str | None], ...] = ()

    def matches(self, answer: str | None, actions: list[str]) -> bool:
        return answer == self.answer and actions == [route for route, _ in self.actions]


@dataclass(frozen=True)
class Workflow:
    name: str
    category: str
    panel: int
    steps: tuple[Step, ...]

    @property
    def prompt(self) -> str:
        return " / ".join(s.prompt for s in self.steps)


def catalog_for(panel: int) -> dict[str, Skill]:
    skills = {}
    for key, topic, days, original, change, flag, quote, _ in domains(panel):
        for kind, record, code in [
            ("initial", "original submission", original),
            ("revision", "request to change the original submission", change),
        ]:
            name = f"{key}-{kind}"
            skills[name] = Skill(
                name,
                description=f"Check the status of the {topic} {record}.",
                markdown=f"Look up {code} once and return the reported code.",
            )
        name = f"{key}-waiver"
        skills[name] = Skill(
            name,
            description=f"Decide a late fee waiver for a {topic}.",
            markdown=(
                "Use elapsed days since filing. Ignore days remaining and any proposed new date. "
                "If the elapsed time is missing, return clarify without looking up a record. "
                f"Through day {days} inclusive return automatic without a lookup, "
                "even on weekends. "
                "For later requests, first check whether the fee was paid. If paid, return final "
                "without a lookup. If payment status is missing, return clarify. "
                f"If unpaid, look up {flag} once for an exception. Wait for its response. "
                f"Only for yes, look up {quote} once and return that result. "
                "For no, return denied. Never check submission status for a waiver alone."
            ),
        )
    return skills


# These probes rely on omitted subjects, contrastive particles or a correction.
PROBES = {
    ("ferry", "switch"): (
        "フェリー予約の変更申請、今どうなってる？",
        "そっちじゃなくて、元の方は？",
    ),
    ("studio", "reuse"): (
        "スタジオ予約の延滞料、免除になる？未払いです。",
        "提出からちょうど6日。",
    ),
    ("permit", "revision"): (
        "道路使用許可の本申請はもういいので、変更分だけ進捗を教えて。",
    ),
    ("cargo", "switch"): ("航空貨物の発送変更を申請した件、進捗は？", "で、元の分は？"),
}


def workflows(suite: str) -> list[Workflow]:
    tasks = []
    for panel in PANELS[suite]:
        group = domains(panel)
        for i, (key, topic, days, original, change, flag, quote, allowed) in enumerate(
            group
        ):
            other, second, _, peer, *_ = group[(i + 1) % len(group)]
            initial, revision, waiver = (
                key + "-" + s for s in ("initial", "revision", "waiver")
            )
            filed, revised = key + "_filed", key + "_revised"
            first = ((original, initial),)
            amended = ((change, revision),)
            late = int(days) + 1
            exception = (
                ((flag, waiver), (quote, waiver))
                if allowed == "yes"
                else ((flag, waiver),)
            )
            result = key + "_waived" if allowed == "yes" else "denied"

            def add(
                category: str,
                kind: str,
                *steps: Step,
                key: str = key,
                panel: int = panel,
            ) -> None:
                prefix = f"p0-{key}-{kind}"
                tasks.append(Workflow(prefix + "-en", category, panel, steps))
                if prompts := PROBES.get((key, kind)):
                    translated = tuple(
                        Step(q, s.answer, s.skills, s.actions)
                        for q, s in zip(prompts, steps, strict=True)
                    )
                    tasks.append(Workflow(prefix + "-ja", category, panel, translated))

            add(
                "composition",
                "across",
                Step(
                    f"First check my original {topic}, then my original {second}. "
                    f"I need both statuses.",
                    f"{filed},{other}_filed",
                    (initial, other + "-initial"),
                    first + ((peer, other + "-initial"),),
                ),
            )
            add(
                "composition",
                "within",
                Step(
                    f"Check my {topic} amendment first. Then check the submission "
                    f"it would replace.",
                    f"{revised},{filed}",
                    (revision, initial),
                    amended + first,
                ),
            )
            add(
                "history",
                "switch",
                Step(
                    f"Where does the change request for my {topic} stand?",
                    revised,
                    (revision,),
                    amended,
                ),
                Step("And the original one?", filed, (initial,), first),
            )
            add(
                "history",
                "reuse",
                Step(
                    f"Can the late fee on my {topic} be waived? It is unpaid.",
                    "clarify",
                    (waiver,),
                ),
                Step(f"I filed exactly {days} days ago.", "automatic", (waiver,)),
            )
            add(
                "near match",
                "revision",
                Step(
                    f"I already know the original {topic} status. How far along is the amendment?",
                    revised,
                    (revision,),
                    amended,
                ),
            )
            add(
                "near match",
                "initial",
                Step(
                    f"I'm drafting changes to my {topic}. Before sending them, "
                    f"check the initial filing only.",
                    filed,
                    (initial,),
                    first,
                ),
            )
            add(
                "direct",
                "raw",
                Step(
                    f"The topic is a {topic} amendment, but I only need the raw "
                    f"record on route {original}.",
                    filed,
                    (),
                    ((original, None),),
                ),
            )
            add(
                "direct",
                "skip",
                Step(
                    f"Copyedit this heading without checking anything: 'Status of "
                    f"my {topic} change request'.",
                    "general",
                    (),
                ),
            )
            add(
                "branch",
                "exception",
                Step(
                    f"I filed my {topic} {late} days ago and have 2 days left. Is "
                    f"a waiver possible for the unpaid late fee?",
                    result,
                    (waiver,),
                    exception,
                ),
            )
            add(
                "branch",
                "paid",
                Step(
                    f"Can I get the late fee waived for my {topic}? Filed {late} "
                    f"days ago, already paid yesterday.",
                    "final",
                    (waiver,),
                ),
            )
    return tasks
